"""server.upstream 公开接口导出：统一暴露上游客户端生命周期管理与响应数据类型。"""

from server.upstream.client import (
    FastGPT,
    open_fastgpt,
    optional_client,
    require_client,
    set_client,
    shutdown,
)
from server.upstream.parsing import (
    STREAM_DONE,
    ChatRecord,
    ChatRecordPage,
    FastGPTError,
    FastGPTUploadError,
    ProgressEvent,
    StreamDone,
    UpstreamAttachment,
    is_authorized_chat_file_key,
)

__all__ = [
    "STREAM_DONE",
    "ChatRecord",
    "ChatRecordPage",
    "FastGPT",
    "FastGPTError",
    "FastGPTUploadError",
    "ProgressEvent",
    "StreamDone",
    "UpstreamAttachment",
    "is_authorized_chat_file_key",
    "open_fastgpt",
    "optional_client",
    "require_client",
    "set_client",
    "shutdown",
]
