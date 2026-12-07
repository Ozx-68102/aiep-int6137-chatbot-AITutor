"""请求级认证上下文：在单次 HTTP 请求生命周期内传递中间件已校验的账号身份信息。"""

import contextvars
from uuid import UUID

# 保存中间件已校验的账号上下文（含 cookie 原文、账号 UUID 与 must_change_password）。
# 路由层的 account_from_cookie 直接读取该上下文，将单次认证请求的令牌表读写缩减为一次。
# asyncio.to_thread 与同步路由线程池均自动复制 contextvars，同步与异步端点均可读取；
# 中间件在每次请求入口处显式重置该变量，确保不同请求之间严格隔离。
REQUEST_ACCOUNT: contextvars.ContextVar[tuple[str, UUID, bool] | None] = (
    contextvars.ContextVar("request_account", default=None)
)
