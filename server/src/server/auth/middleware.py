"""登录态校验与续期中间件：每个请求校验并续期登录令牌，必要时回写新 cookie。"""

import asyncio
from uuid import UUID

from fastapi import Request, Response
from fastapi.responses import JSONResponse
from starlette.datastructures import MutableHeaders
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from server.auth.context import REQUEST_ACCOUNT
from server.auth.cookies import COOKIE_NAME, set_cookie
from server.auth.tokens import renew_cookie_token

_STATUS_PATH = "/api/status"

# 处于「必须修改密码」状态（must_change_password=True）的账号允许访问的接口白名单：
# - /api/password 与 /api/logout：供用户完成密码修改或主动退出登录；
# - /api/login：重新登录时需正常校验密码并在响应体中返回 must_change_password 标记；
# - /api/profile、/api/status、/api/avatar：供强制改密页面及顶栏加载账号资料与服务状态；
# - /api/events：只读 SSE 状态推送通道；控制台重置密码后会置位 must_change_password，
#   该通道需保持可连，以便向已打开的页面推送登录态失效事件（否则断线重连将收到 403）。
# 白名单之外的 /api/* 请求统一返回 HTTP 403；非 /api 静态资源与页面路径正常放行。
_MUST_CHANGE_EXEMPT_PATHS = frozenset(
    {
        "/api/login",
        "/api/password",
        "/api/logout",
        "/api/profile",
        "/api/status",
        "/api/avatar",
        "/api/events",
    }
)

_MUST_CHANGE_DETAIL = "请先修改密码，然后才能继续使用"
_MUST_CHANGE_CODE = "must_change_password"


class RefreshLoginCookie:
    def __init__(self, asgi_app: ASGIApp) -> None:
        self._asgi_app = asgi_app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self._asgi_app(scope, receive, send)
            return

        cookie = Request(scope).cookies.get(COOKIE_NAME)
        path: str = scope.get("path", "")
        # /api/status 为周期性健康检查探针，不触发登录令牌续期。令牌校验与续期由单条 SQL
        # 完成（renew_login_token，同时返回账号的 must_change_password 标记）；
        # 同步数据库操作通过线程池执行，避免阻塞异步事件循环。
        renewed: tuple[UUID, bool] | None = None
        if path != _STATUS_PATH and cookie is not None:
            renewed = await asyncio.to_thread(renew_cookie_token, cookie)
        # 每次请求显式覆盖上下文变量，确保不会残留前序请求的账号缓存。
        must_change_password = False
        if renewed is not None and cookie is not None:
            account_id, must_change_password = renewed
            REQUEST_ACCOUNT.set((cookie, account_id, must_change_password))
        else:
            REQUEST_ACCOUNT.set(None)
        refresh = renewed is not None

        async def send_with_refresh(message: Message) -> None:
            starting = message["type"] == "http.response.start"
            if starting and refresh and cookie is not None:
                headers = MutableHeaders(raw=message["headers"])
                already_set = any(
                    value.startswith(f"{COOKIE_NAME}=")
                    for value in headers.getlist("set-cookie")
                )
                if not already_set:
                    fresh = Response()
                    set_cookie(fresh, COOKIE_NAME, cookie)
                    headers.append("set-cookie", fresh.headers["set-cookie"])
            await send(message)

        # 处于强制改密状态的账号访问白名单之外的 /api/* 接口时直接返回 403；
        # 非 /api 路径正常放行。
        if (
            must_change_password
            and path.startswith("/api/")
            and path not in _MUST_CHANGE_EXEMPT_PATHS
        ):
            blocked = JSONResponse(
                status_code=403,
                content={"detail": _MUST_CHANGE_DETAIL, "code": _MUST_CHANGE_CODE},
            )
            # 403 拦截响应同样经过 send_with_refresh 发送：前面已在库中顺延了
            # 令牌过期时间，需在 http.response.start 阶段同步下发 Set-Cookie。
            await blocked(scope, receive, send_with_refresh)
            return

        await self._asgi_app(scope, receive, send_with_refresh)
