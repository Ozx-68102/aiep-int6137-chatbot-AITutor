"""账号鉴权与登录限流辅助：提供 cookie 会话校验、账号角色隔离检查及多维登录限流。"""

from uuid import UUID

from fastapi import HTTPException, Request, status
from sqlalchemy import select
from sqlalchemy.orm import Session

from server.auth.context import REQUEST_ACCOUNT
from server.auth.passwords import hash_password, needs_rehash, verify_password
from server.auth.ratelimit import is_locked, register_failure
from server.auth.tokens import renew_login_token
from server.core.errors import LOGIN_REQUIRED, SessionUnauthorized
from server.db import Account, ChatSession, db_session

UNAUTHORIZED = "用户名或密码不正确"
ROLE_CHAT = "chat"
ROLE_ADMIN = "admin"
ROLE_DENIED_CHAT = "该账号无权登录聊天端"
ROLE_DENIED_ADMIN = "该账号无权登录管理员控制台"
RATE_LIMITED = "尝试次数过多，请 15 分钟后再试"
# 限流计数按账号与来源 IP 两个独立维度分别统计锁定，scope 将拼入 Redis 键名
# （h2botapp-chat:ratelimit:{scope}:{identifier}，详见 auth/ratelimit.py）。
# 登录与修改密码共用以下两个 scope：账号维度在登录时使用归一化用户名作为标识，
# 修改密码时使用账号 UUID，两者键名互不冲突；来源 IP 维度则共享同一计数窗口。
RATELIMIT_ACCOUNT_SCOPE = "password"
RATELIMIT_IP_SCOPE = "password:ip"


def require_session(
    session: Session,
    account: Account,
    session_id: UUID,
) -> ChatSession:
    found = session.scalar(
        select(ChatSession).where(
            ChatSession.id == session_id,
            ChatSession.account_id == account.id,
        ),
    )
    if not isinstance(found, ChatSession):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "会话不存在")
    return found


def authorize_session(session_id: UUID, login_cookie: str | None) -> str:
    """校验指定会话是否归属于当前登录账号，并返回账号主键字符串。

    数据库查询为同步操作，异步端点调用本函数时须放入线程池执行，避免阻塞事件循环及流式输出；
    返回的账号主键供日志摘要行记录，无需使用的调用方可忽略返回值。
    """
    with db_session() as session:
        account = account_from_cookie(session, login_cookie)
        require_session(session, account, session_id)
        return str(account.id)


def verified_account(session: Session, username: str, password: str) -> Account:
    """校验用户名与密码并返回账号实体；若存储的哈希参数过期则顺带升级重写哈希。

    账号不存在与密码错误统一返回相同的 401 错误提示，防止用户名枚举探测；
    账号角色校验须在密码验证通过后执行（详见 docs/ACCOUNT_MANAGEMENT.md
    「账号角色与端侧隔离」一节）。
    """
    account = session.scalar(select(Account).where(Account.username == username))
    if not isinstance(account, Account):
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, UNAUTHORIZED)

    if not verify_password(account.password_hash, password):
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, UNAUTHORIZED)

    if needs_rehash(account.password_hash):
        account.password_hash = hash_password(password)

    return account


def require_role(account: Account, role: str) -> None:
    """校验账号是否具备目标端侧角色；密码正确但角色不符时返回 403，与密码错误区分。"""
    if account.role == role:
        return
    denied = ROLE_DENIED_CHAT if role == ROLE_CHAT else ROLE_DENIED_ADMIN
    raise HTTPException(status.HTTP_403_FORBIDDEN, denied)


def login_account_key(username: str) -> str:
    """生成登录限流在账号维度的规范化标识键（去除首尾空白并转为小写）。

    数据库中大小写不同或带尾随空格的字符串不匹配同一账号；若直接使用原始输入作为限流键，
    攻击者可通过变换大小写或空白字符分散失败计数并绕过锁定。
    """
    return username.strip().lower()


def login_client_ip(request: Request) -> str:
    client = request.client
    return client.host if client else "unknown"


async def raise_if_login_locked(username: str, request: Request) -> None:
    """在执行密码校验前先行查询账号与来源 IP 两个维度的限流锁定状态。

    底层限流计数通过异步 Redis 客户端读取，达到锁定阈值时抛出 HTTP 429。
    """
    account_key = login_account_key(username)
    client_ip = login_client_ip(request)
    locked = await is_locked(RATELIMIT_ACCOUNT_SCOPE, account_key) or await is_locked(
        RATELIMIT_IP_SCOPE, client_ip
    )
    if locked:
        raise HTTPException(status.HTTP_429_TOO_MANY_REQUESTS, RATE_LIMITED)


async def register_login_failure(
    exc: HTTPException, username: str, request: Request
) -> None:
    """在登录认证返回 401 时，向账号与来源 IP 两个维度分别累加一次失败计数。

    账号不存在与密码错误均返回 401 且统一计入失败次数，防止通过 429 探测用户名是否存在；
    返回 403（密码正确但账号角色无权访问当前端侧）表明密码校验已通过，不计入失败次数。
    """
    if exc.status_code != status.HTTP_401_UNAUTHORIZED:
        return
    await register_failure(RATELIMIT_ACCOUNT_SCOPE, login_account_key(username))
    await register_failure(RATELIMIT_IP_SCOPE, login_client_ip(request))


def _cached_account(session: Session, login_cookie: str | None) -> Account | None:
    """读取请求中间件已校验缓存的账号实体；若无缓存或 cookie 值不匹配则返回 None。"""
    cached = REQUEST_ACCOUNT.get()
    if cached is None or login_cookie is None or cached[0] != login_cookie:
        return None
    return _account_by_id(session, cached[1])


def _account_by_id(session: Session, account_id: UUID) -> Account | None:
    account = session.get(Account, account_id)
    return account if isinstance(account, Account) else None


def account_from_cookie(session: Session, login_cookie: str | None) -> Account:
    """从聊天端 login cookie 解析并校验 chat 角色账号。

    统一在鉴权入口校验 chat 角色，覆盖全部聊天端业务接口。
    若请求已由中间件完成令牌校验与续期，则直接按缓存的账号主键查询，省去重复的令牌校验与续期写入。
    """
    account = _cached_account(session, login_cookie)
    if account is None:
        renewed = renew_login_token(session, login_cookie)
        account = None if renewed is None else _account_by_id(session, renewed[0])
    if account is None:
        # 未携带 cookie 的匿名请求返回普通 401（不含 reason）；
        # 携带 cookie 但令牌无效、已过期或已吊销时，抛出带 reason=expired 的 401。
        if not login_cookie:
            raise HTTPException(status.HTTP_401_UNAUTHORIZED, LOGIN_REQUIRED)
        raise SessionUnauthorized()
    require_role(account, ROLE_CHAT)
    return account


def admin_from_cookie(session: Session, admin_cookie: str | None) -> Account:
    """从管理员控制台 admin_login cookie 解析并校验 admin 角色账号。

    令牌无效或关联角色非 admin 时统一返回 401：admin_login 仅由控制台登录接口签发，
    无需区分角色不符。中间件缓存仅针对聊天端 login cookie，此处独立执行令牌校验与续期。
    """
    renewed = renew_login_token(session, admin_cookie)
    account = None if renewed is None else _account_by_id(session, renewed[0])
    if account is None or account.role != ROLE_ADMIN:
        # 与 account_from_cookie 一致：匿名请求回普通 401，无效 cookie 按过期处理。
        if not admin_cookie:
            raise HTTPException(status.HTTP_401_UNAUTHORIZED, LOGIN_REQUIRED)
        raise SessionUnauthorized()
    return account


def password_account(
    session: Session,
    login_cookie: str | None,
    admin_cookie: str | None,
) -> Account:
    """解析修改密码调用账号：同时支持聊天端 login 与控制台 admin_login cookie。

    聊天端用户与管理员共用 /api/password 修改密码；两侧凭证均不匹配有效账号时抛出 401。
    """
    account = _cached_account(session, login_cookie)
    if account is not None and account.role == ROLE_CHAT:
        return account
    renewed = renew_login_token(session, login_cookie)
    account = None if renewed is None else _account_by_id(session, renewed[0])
    if account is not None and account.role == ROLE_CHAT:
        return account
    renewed = renew_login_token(session, admin_cookie)
    account = None if renewed is None else _account_by_id(session, renewed[0])
    if account is not None and account.role == ROLE_ADMIN:
        return account
    if not login_cookie and not admin_cookie:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, LOGIN_REQUIRED)
    raise SessionUnauthorized()
