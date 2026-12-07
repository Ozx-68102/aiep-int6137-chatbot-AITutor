import logging
from typing import Annotated

from fastapi import APIRouter, Cookie, HTTPException, status
from sqlalchemy import delete, select

from server import pushbus
from server.db import Account, LoginToken, db_session
from server.passwords import generate_password, hash_password
from server.security import ADMIN_COOKIE_NAME, admin_from_cookie
from server.types import (
    AdminAccountItem,
    AdminAccountsResponse,
    AdminPasswordResetRequest,
    AdminPasswordResetResponse,
)

router = APIRouter()
logger = logging.getLogger("server.routes.admin")

# 管理员重置密码时目标账号不存在的错误提示。
_ADMIN_ACCOUNT_NOT_FOUND = "未找到指定账号"

# 服务端不对管理员控制台接口（/api/admin/*）强制拦截 must_change_password 标记。
# 设计依据：控制台不设强制改密拦截流程，避免在控制台无独立改密引导时阻断管理员访问；
# 重置密码操作仍会在账号记录上将 must_change_password 置为 True，聊天端账号使用临时密码
# 访问聊天端接口时由中间件统一拦截并返回 403。


@router.get("/api/admin/accounts")
def admin_list_accounts(
    admin_cookie: Annotated[str | None, Cookie(alias=ADMIN_COOKIE_NAME)] = None,
) -> AdminAccountsResponse:
    """查询管理员控制台账号列表：返回全部账号并按用户名升序排列。"""
    with db_session() as session:
        admin_from_cookie(session, admin_cookie)
        rows = session.scalars(select(Account).order_by(Account.username))
        return AdminAccountsResponse(
            accounts=[
                AdminAccountItem(username=row.username, role=row.role) for row in rows
            ],
        )


@router.post("/api/admin/accounts/reset-password")
def admin_reset_password(
    body: AdminPasswordResetRequest,
    admin_cookie: Annotated[str | None, Cookie(alias=ADMIN_COOKIE_NAME)] = None,
) -> AdminPasswordResetResponse:
    """管理员重置指定账号密码：生成随机临时密码、吊销该账号全部登录令牌，并置位强制改密标记。

    完成自助改密前，目标账号无法访问聊天端业务接口。支持重置任意账号（含管理员自身）；
    新生成的临时密码仅在本次响应中返回一次，服务端日志仅记录目标账号 ID。
    """
    with db_session() as session:
        admin_from_cookie(session, admin_cookie)
        account = session.scalar(
            select(Account).where(Account.username == body.username),
        )
        if not isinstance(account, Account):
            raise HTTPException(status.HTTP_404_NOT_FOUND, _ADMIN_ACCOUNT_NOT_FOUND)
        password = generate_password(10)
        # 更新密码哈希、置位强制改密标记与删除全部登录令牌在同一事务内原子提交，
        # 确保密码更新后旧令牌立即失效且强制改密状态同步生效。
        account.password_hash = hash_password(password)
        account.must_change_password = True
        session.execute(delete(LoginToken).where(LoginToken.account_id == account.id))
        # 在数据库会话提交关闭前提前读取主键，避免提交后访问过期 ORM 实例触发额外查询。
        account_id = account.id

    # 事务提交后向目标账号的活跃 SSE 连接发布登录态失效事件（reason=admin_reset）。
    # 本端点为同步函数（运行在线程池中），pushbus.publish 内部通过 call_soon_threadsafe
    # 将入队操作跨线程调度回主事件循环执行，保证线程安全且不阻塞当前工作线程。
    pushbus.publish(account_id, {"reason": pushbus.REASON_ADMIN_RESET})

    logger.info("控制台重置了密码 %s", account_id)
    return AdminPasswordResetResponse(username=body.username, password=password)
