import asyncio
import logging
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Cookie, HTTPException, Request, Response, status
from fastapi.responses import JSONResponse
from sqlalchemy import delete
from sqlalchemy.orm import Session

from server.api.schemas import (
    AdminLoginResponse,
    LoginRequest,
    LoginResponse,
    PasswordChange,
)
from server.auth import (
    ADMIN_COOKIE_NAME,
    COOKIE_NAME,
    RATE_LIMITED,
    RATELIMIT_ACCOUNT_SCOPE,
    RATELIMIT_IP_SCOPE,
    ROLE_ADMIN,
    ROLE_CHAT,
    clear_cookie,
    login_account_key,
    new_token,
    password_account,
    pushbus,
    raise_if_login_locked,
    register_login_failure,
    require_role,
    revoke_login_token,
    set_cookie,
    verified_account,
)
from server.auth.passwords import (
    check_password_policy,
    hash_password,
    min_length_for_role,
    verify_password,
)
from server.auth.ratelimit import clear_failures, is_locked, register_failure
from server.auth.turnstile import ACTION_ADMIN_LOGIN, ACTION_LOGIN, ensure_human
from server.chat.sessions import session_items
from server.core.errors import LOGIN_REQUIRED, NO_LANGUAGE, REASON_EXPIRED
from server.db import LoginToken, db_session

router = APIRouter()
logger = logging.getLogger("server.api.auth")

_OLD_PASSWORD_WRONG = "旧密码不正确"
_NEW_PASSWORD_MISMATCH = "两次输入的新密码不一致"


@router.post("/api/login")
async def login(
    body: LoginRequest, request: Request, response: Response
) -> LoginResponse:
    # 前置执行 Turnstile 人机验证：未通过校验的请求不访问限流缓存、数据库或 Argon2，
    # 亦不计入登录失败次数（校验逻辑见 server/auth/turnstile.py）。
    await ensure_human(body.turnstile_response, ACTION_LOGIN, request)
    # 在执行高开销的 Argon2 密码校验前先行检查限流锁定状态。
    await raise_if_login_locked(body.username, request)
    # 端点采用 async def 以支持异步等待 Redis 限流操作；同步的数据库查询与 Argon2
    # 哈希校验封装在 _login_account_row 中交由线程池执行，避免阻塞事件循环。
    try:
        result, token = await asyncio.to_thread(
            _login_account_row, body.username, body.password
        )
    except HTTPException as exc:
        await register_login_failure(exc, body.username, request)
        raise

    # 登录成功后仅清除该账号维度的失败计数；来源 IP 维度的计数保留至窗口自然过期，
    # 避免清空共享同一公网 IP 下其他账号已累积的失败计数（与修改密码端点一致）。
    await clear_failures(RATELIMIT_ACCOUNT_SCOPE, login_account_key(body.username))
    set_cookie(response, COOKIE_NAME, token)
    return result


@router.post("/api/admin/login")
async def admin_login(
    body: LoginRequest, request: Request, response: Response
) -> AdminLoginResponse:
    """管理员控制台登录端点：仅允许 admin 角色账号登录，并签发 admin_login cookie。

    认证与限流策略与 /api/login 保持一致：先校验密码再检查账号角色，
    账号不存在或密码错误统一返回「用户名或密码不正确」。
    """
    # 前置执行 Turnstile 人机验证，未通过校验时不查询限流状态或访问数据库。
    await ensure_human(body.turnstile_response, ACTION_ADMIN_LOGIN, request)
    await raise_if_login_locked(body.username, request)
    try:
        username, token = await asyncio.to_thread(
            _admin_login_row, body.username, body.password
        )
    except HTTPException as exc:
        await register_login_failure(exc, body.username, request)
        raise

    await clear_failures(RATELIMIT_ACCOUNT_SCOPE, login_account_key(body.username))
    set_cookie(response, ADMIN_COOKIE_NAME, token)
    return AdminLoginResponse(username=username)


def _logout_response(cookie_name: str, cookie_value: str | None) -> Response:
    """退出登录共用实现：吊销当前登录令牌；未命中或已过期返回 401，成功返回 204。"""
    with db_session() as session:
        if not revoke_login_token(session, cookie_value):
            content: dict[str, str] = {"detail": LOGIN_REQUIRED}
            if cookie_value:
                # 携带已失效令牌退出属于会话过期语义，附带 reason=expired；
                # 未携带 cookie 的匿名请求不附带该字段。
                content["reason"] = REASON_EXPIRED
            result = JSONResponse(
                status_code=status.HTTP_401_UNAUTHORIZED, content=content
            )
            clear_cookie(result, cookie_name)
            return result

    result = Response(status_code=status.HTTP_204_NO_CONTENT)
    clear_cookie(result, cookie_name)
    return result


@router.post("/api/admin/logout", status_code=status.HTTP_204_NO_CONTENT)
def admin_logout(
    admin_cookie: Annotated[str | None, Cookie(alias=ADMIN_COOKIE_NAME)] = None,
) -> Response:
    """管理员控制台退出登录：复用通用退出逻辑并清除 admin_login cookie。"""
    return _logout_response(ADMIN_COOKIE_NAME, admin_cookie)


@router.post("/api/logout", status_code=status.HTTP_204_NO_CONTENT)
def logout(
    login_cookie: Annotated[str | None, Cookie(alias=COOKIE_NAME)] = None,
) -> Response:
    return _logout_response(COOKIE_NAME, login_cookie)


@router.post("/api/password", status_code=status.HTTP_204_NO_CONTENT)
async def change_password(
    body: PasswordChange,
    request: Request,
    login_cookie: Annotated[str | None, Cookie(alias=COOKIE_NAME)] = None,
    admin_cookie: Annotated[str | None, Cookie(alias=ADMIN_COOKIE_NAME)] = None,
) -> Response:
    """自助修改密码：校验旧密码、写入新密码哈希，并吊销该账号名下的全部活跃登录令牌。

    数据库读写与 Argon2 密码校验、哈希计算均通过 asyncio.to_thread 在线程池中执行，
    避免阻塞异步事件循环；失败次数限流通过异步 Redis 客户端执行。请求体包含明文密码，
    日志仅记录账号 ID。聊天端与管理员控制台共用本端点完成密码修改。
    """
    client = request.client
    client_ip = client.host if client else "unknown"

    # 第一步（线程池）：根据两侧 cookie 识别当前账号，提取主键、用户名、角色与旧哈希。
    account_id, username, role, password_hash = await asyncio.to_thread(
        _password_snapshot, login_cookie, admin_cookie
    )

    # 处于限流锁定窗口内时直接拒绝请求，防止在锁定期间继续尝试爆破旧密码。
    if await is_locked(RATELIMIT_ACCOUNT_SCOPE, account_id) or await is_locked(
        RATELIMIT_IP_SCOPE, client_ip
    ):
        raise HTTPException(status.HTTP_429_TOO_MANY_REQUESTS, RATE_LIMITED)

    # 在线程池中校验旧密码哈希；若不匹配则在账号与来源 IP 两个维度分别累加失败计数。
    verified = await asyncio.to_thread(
        verify_password, password_hash, body.old_password
    )
    if not verified:
        await register_failure(RATELIMIT_ACCOUNT_SCOPE, account_id)
        await register_failure(RATELIMIT_IP_SCOPE, client_ip)
        raise HTTPException(status.HTTP_400_BAD_REQUEST, _OLD_PASSWORD_WRONG)

    if body.new_password != body.new_password_confirm:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, _NEW_PASSWORD_MISMATCH)

    policy_error = check_password_policy(
        body.new_password,
        username,
        min_length=min_length_for_role(role),
    )
    if policy_error is not None:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, policy_error)

    # 更新密码哈希与吊销全部登录令牌在同一数据库事务内提交（_apply_password_change），
    # 确保密码变更后所有已登录设备（含当前设备）的旧令牌同步失效并需重新登录。
    revoked_id = await asyncio.to_thread(
        _apply_password_change, login_cookie, admin_cookie, body.new_password
    )
    # 事务提交后向该账号的所有 SSE 连接广播登录态失效事件（reason=password_changed）。
    # 服务端不区分触发改密的当前标签页与其他标签页，统一向该账号的全部订阅连接下发通知，
    # 由前端按上下文处理提示。发布调用置于 to_thread 返回之后，确保事务已提交。
    pushbus.publish(revoked_id, {"reason": pushbus.REASON_PASSWORD_CHANGED})

    # 仅清除该账号维度的失败计数；IP 维度计数保留至自然过期，不影响同 IP 其他账号。
    await clear_failures(RATELIMIT_ACCOUNT_SCOPE, account_id)
    logger.info("密码已修改 %s", account_id)
    result = Response(status_code=status.HTTP_204_NO_CONTENT)
    # 全部令牌均已吊销，同时清除聊天端与控制台两侧的登录 cookie。
    clear_cookie(result, COOKIE_NAME)
    clear_cookie(result, ADMIN_COOKIE_NAME)
    return result


def _password_snapshot(
    login_cookie: str | None, admin_cookie: str | None
) -> tuple[str, str, str, str]:
    """修改密码前置读取（线程池）：根据两侧 cookie 识别当前账号并读取校验所需字段。

    返回 (账号 ID, 用户名, 角色, 当前密码哈希)。本步骤仅执行只读查询：后续限流锁定检查
    需在事件循环中异步访问 Redis，实际写入事务放在 _apply_password_change 中执行。
    """
    with db_session() as session:
        account = password_account(session, login_cookie, admin_cookie)
        return str(account.id), account.username, account.role, account.password_hash


def _apply_password_change(
    login_cookie: str | None,
    admin_cookie: str | None,
    new_password: str,
) -> UUID:
    """修改密码提交事务（线程池）：在同一事务内写入新哈希、清除强制改密标记并吊销令牌。

    提交前再次通过 cookie 校验账号状态，若账号已删或令牌已吊销则按会话过期报错。
    返回账号主键，供调用方在事务成功提交后触发事件推送。
    """
    with db_session() as session:
        account = password_account(session, login_cookie, admin_cookie)
        account.password_hash = hash_password(new_password)
        # 用户已完成自助密码修改，在同一事务内清除 must_change_password 标记。
        account.must_change_password = False
        session.execute(delete(LoginToken).where(LoginToken.account_id == account.id))
        # 在数据库会话关闭前提取主键返回。
        return account.id


def _login_account_row(username: str, password: str) -> tuple[LoginResponse, str]:
    """聊天端登录同步逻辑（运行于线程池）：开启数据库会话、校验密码并签发登录令牌。"""
    with db_session() as session:
        return _login_account(session, username, password)


def _admin_login_row(username: str, password: str) -> tuple[str, str]:
    """控制台登录同步逻辑（运行于线程池）：开启数据库会话、校验密码与角色并签发登录令牌。"""
    with db_session() as session:
        account = verified_account(session, username, password)
        require_role(account, ROLE_ADMIN)
        token = new_token(session, account)
        return account.username, token


def _login_account(
    session: Session,
    username: str,
    password: str,
) -> tuple[LoginResponse, str]:
    account = verified_account(session, username, password)
    require_role(account, ROLE_CHAT)

    language = account.language_setting
    if language is None:
        raise HTTPException(status.HTTP_500_INTERNAL_SERVER_ERROR, NO_LANGUAGE)

    token = new_token(session, account)
    result = LoginResponse(
        locale=language.locale,
        sessions=session_items(session, account.id),
        # 返回当前账号的强制改密状态，供前端判断是否需要先进入修改密码流程。
        must_change_password=account.must_change_password,
    )
    return result, token
