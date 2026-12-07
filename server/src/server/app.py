"""应用入口装配：创建 FastAPI 实例，挂载生命周期、中间件、异常处理器与路由。

业务逻辑按职责划分在各子模块中：routes/（HTTP 端点）、streaming/（流式中继）、
security/（账号鉴权、令牌与 cookie）、history.py（上游历史缓存与当前轮次合并）、
errors.py（全局异常处理器与共用提示文案）以及 upstream/（FastGPT 客户端管理）；
本模块仅负责顶层应用装配。
"""

from fastapi import FastAPI

from server.errors import install_handlers
from server.lifespan import lifespan
from server.middleware import RefreshLoginCookie
from server.routes import routers
from server.security.headers import SecurityHeaders

app = FastAPI(lifespan=lifespan)

app.add_middleware(RefreshLoginCookie)
app.add_middleware(SecurityHeaders)
install_handlers(app)
for _router in routers:
    app.include_router(_router)
