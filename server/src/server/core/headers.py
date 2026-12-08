"""应用层安全响应头中间件。

CSP、HSTS 等与 TLS 证书及反向代理拓扑相关的响应头由 Nginx 统一配置，
避免反向代理与应用服务重复下发或产生策略冲突；本中间件仅补充应用层固定的三项响应头：

- X-Content-Type-Options: nosniff，禁止浏览器进行 MIME 类型嗅探；
- X-Frame-Options: DENY，禁止任何站点通过 iframe 嵌套本应用页面；
- Referrer-Policy: same-origin，跨源跳转不携带 Referer 请求头。
"""

from starlette.datastructures import MutableHeaders
from starlette.types import ASGIApp, Message, Receive, Scope, Send

_HEADERS = (
    ("X-Content-Type-Options", "nosniff"),
    ("X-Frame-Options", "DENY"),
    ("Referrer-Policy", "same-origin"),
)

# SSE 响应公共头：no-store 禁止缓存流响应；X-Accel-Buffering: no 指示反向代理
# 禁用响应缓冲并即时透传数据块，避免流式增量帧与空闲心跳被代理层积压。
SSE_HEADERS = {"Cache-Control": "no-store", "X-Accel-Buffering": "no"}


class SecurityHeaders:
    """纯 ASGI 中间件：给所有响应附加安全头（端点已设的不覆盖）。"""

    def __init__(self, asgi_app: ASGIApp) -> None:
        self._asgi_app = asgi_app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self._asgi_app(scope, receive, send)
            return

        async def send_with_headers(message: Message) -> None:
            if message["type"] == "http.response.start":
                headers = MutableHeaders(raw=message["headers"])
                for name, value in _HEADERS:
                    if name not in headers:
                        headers.append(name, value)
            await send(message)

        await self._asgi_app(scope, receive, send_with_headers)
