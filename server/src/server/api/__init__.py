"""HTTP 接口层：汇总全部 APIRouter 并暴露请求与响应模型契约（schemas）。"""

from server.api import (
    admin,
    attachments,
    auth,
    chat,
    events,
    profile,
    sessions,
    status,
)

routers = [
    auth.router,
    admin.router,
    profile.router,
    status.router,
    events.router,
    sessions.router,
    attachments.router,
    chat.router,
]

__all__ = ["routers"]
