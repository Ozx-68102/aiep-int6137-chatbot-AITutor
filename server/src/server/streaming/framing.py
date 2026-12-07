import json

from server.turn_status import DoneReason, DoneStatus
from server.types import TurnDoneEvent
from server.upstream import ProgressEvent

# SSE 响应公共头：no-store 禁止缓存流响应；X-Accel-Buffering: no 指示反向代理
# 禁用响应缓冲并即时透传数据块，避免流式增量帧与空闲心跳被代理层积压。
SSE_HEADERS = {"Cache-Control": "no-store", "X-Accel-Buffering": "no"}
# 标准流结束标记帧：与上游 FastGPT 的 [DONE] 格式一致；
# 正常完成时在 event: done 事件帧之后发出，失败或被中止的流不下发此帧。
DONE_FRAME = "data: [DONE]\n\n"


def progress_chunk(event: ProgressEvent) -> str:
    """构造与前端约定的节点进度帧：event: progress 加 {"name","status"} 载荷。

    节点名称与状态按上游原值透传，不做服务端文案重映射；
    旧版仅解析默认事件 data 行的客户端会自动忽略命名事件。
    """
    payload = json.dumps(
        {"name": event.name, "status": event.status},
        ensure_ascii=False,
        separators=(",", ":"),
    )
    return f"event: progress\ndata: {payload}\n\n"


def done_chunk(
    turn_id: str, outcome: DoneStatus, reason: DoneReason | None, bytes_sent: int
) -> str:
    """构造与前端约定的轮次结束事件帧：event: done 加 TurnDoneEvent JSON 载荷。

    采用与进度帧相同的紧凑 JSON 序列化格式（ensure_ascii=False）；
    不支持该命名事件的旧版解析器会整帧忽略，保持向后兼容。
    """
    event = TurnDoneEvent(
        turn_id=turn_id,
        status=outcome,
        reason=reason,
        bytes_sent=bytes_sent,
    )
    return f"event: done\ndata: {event.model_dump_json()}\n\n"


def chunk(content: str) -> str:
    payload = json.dumps(
        {"choices": [{"delta": {"content": content}}]},
        ensure_ascii=False,
        separators=(",", ":"),
    )
    return f"data: {payload}\n\n"
