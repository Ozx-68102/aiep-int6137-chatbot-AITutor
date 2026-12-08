"""应用入口装配：创建 FastAPI 实例，挂载生命周期、中间件、异常处理器与路由。

后端代码按职责划分为七个子包：
- core/：全局环境配置、日志轮转、异常处理器、安全响应头与 Redis 客户端；
- db/：PostgreSQL 引擎、ORM 表模型与新库建表初始化；
- upstream/：FastGPT 上游 HTTP 客户端与响应解析；
- auth/：登录 cookie、令牌、密码策略、失败限流、Turnstile、头像与状态推送总线；
- attachments/：对话图片与文档校验转码、分块存储与轮次同步；
- chat/：会话管理、本地消息读写、进行中回复缓存、历史合并与单轮流式中继；
- api/：对外暴露的全部 /api/* HTTP 路由与请求/响应契约。
"""

from fastapi import FastAPI

from server.api import routers
from server.auth import RefreshLoginCookie
from server.core import SecurityHeaders, install_handlers
from server.lifespan import lifespan

app = FastAPI(lifespan=lifespan)

app.add_middleware(RefreshLoginCookie)
app.add_middleware(SecurityHeaders)
install_handlers(app)
for _router in routers:
    app.include_router(_router)
