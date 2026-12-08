"""上游 FastGPT 客户端实例管理：在应用启动阶段初始化，供各业务路由按需获取。

定义 FastGPT 客户端组合类（管理连接池、超时与鉴权头）及工厂函数 open_fastgpt；
业务接口分别实现于 chat_api、history_api 与 feedback_api，响应解析位于 parsing。
"""

import logging

import httpx2
from fastapi import HTTPException, status

from server.errors import SERVER_ERROR
from server.settings import load_settings
from server.types import Settings, empty_fastgpt_fields
from server.upstream.chat_api import ChatApiMixin
from server.upstream.feedback_api import FeedbackApiMixin
from server.upstream.file_api import FileApiMixin
from server.upstream.history_api import HistoryApiMixin

logger = logging.getLogger("server.upstream")


class FastGPT(ChatApiMixin, FileApiMixin, HistoryApiMixin, FeedbackApiMixin):
    def __init__(
        self,
        client: httpx2.AsyncClient,
        upload_client: httpx2.AsyncClient,
        base_url: str,
        app_id: str,
    ) -> None:
        self._client = client
        self._upload_client = upload_client
        self._base_url = base_url
        self._app_id = app_id

    async def aclose(self) -> None:
        await self._client.aclose()
        await self._upload_client.aclose()


def open_fastgpt(settings: Settings) -> FastGPT | None:
    if empty_fastgpt_fields(settings):
        return None

    # 连接超时设为 10 秒；读取超时约束等待首字节响应及流式相邻数据块的最大间隔。
    # 上游实测间隔约 0.3 至 5.2 秒，默认 30 秒可覆盖正常耗时并避免无响应时长期阻塞。
    # 可通过环境变量 FASTGPT_READ_TIMEOUT_SECONDS 调整，默认值为 30 秒。
    client = httpx2.AsyncClient(
        timeout=httpx2.Timeout(10.0, read=settings.fastgpt_read_timeout_seconds),
        headers={
            "Authorization": f"Bearer {settings.fastgpt_api_key.get_secret_value()}",
        },
    )
    # 文件直传与分片上传使用独立客户端：不附带 API Key 请求头（凭一次性上传短链鉴权），
    # 并放宽单次分片或直传的读写超时以适配大文件传输。
    upload_client = httpx2.AsyncClient(
        timeout=httpx2.Timeout(10.0, read=180.0, write=180.0),
    )
    return FastGPT(
        client, upload_client, settings.fastgpt_base_url, settings.fastgpt_app_id
    )


_client: FastGPT | None = None


def set_client(client: FastGPT | None) -> None:
    global _client
    _client = client


def require_client() -> FastGPT:
    missing = empty_fastgpt_fields(load_settings())
    if missing:
        logger.error("FastGPT 配置为空：%s", "、".join(missing))
        raise HTTPException(status.HTTP_500_INTERNAL_SERVER_ERROR, SERVER_ERROR)

    client = _client
    if not isinstance(client, FastGPT):
        logger.error("FastGPT 客户端未建立")
        raise HTTPException(status.HTTP_500_INTERNAL_SERVER_ERROR, SERVER_ERROR)
    return client


def optional_client() -> FastGPT | None:
    """获取当前已初始化的上游客户端实例；若未配置或未初始化则返回 None。

    供后台尽力而为的上游停止请求使用：当上游未配置或不可用时不阻断本地停止接口返回，
    前端状态读取以本地 Redis 停止标记为准。
    """
    client = _client
    if not isinstance(client, FastGPT):
        return None
    return client


async def shutdown() -> None:
    """在应用关停阶段关闭底层 HTTP 连接池并清空全局客户端引用（由 lifespan 调用）。"""
    client = _client
    if isinstance(client, FastGPT):
        await client.aclose()
    set_client(None)
