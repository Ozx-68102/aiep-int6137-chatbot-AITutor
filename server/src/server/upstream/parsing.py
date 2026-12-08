"""上游响应解析与数据结构定义：包含 SSE 数据行解析、JSON 响应外层状态校验等纯函数。

上游模块对外暴露的类型（FastGPTError、ProgressEvent、ChatRecord 等）统一定义在此处；
本模块不依赖包内其他子模块，作为 upstream 包的基础层。
"""

import json
import logging
from dataclasses import dataclass
from typing import Literal
from uuid import UUID

import httpx2

# 保持统一的日志器名称 "server.fastgpt"，与日志输出格式中的 %(name)s 字段约定一致。
logger = logging.getLogger("server.fastgpt")


# 错误正文摘要截断上限，防止上游返回完整 HTML 错误页导致异常消息过长。
_SNIPPET_LIMIT = 200


class FastGPTError(Exception):
    """上游 FastGPT 接口调用异常，携带上下文元数据以便捕获方直接输出完整的单行错误日志。

    - step：触发异常的步骤名（"events"、"records"、"feedback"、"delete_round" 等）。
    - upstream_status：上游返回的 HTTP 状态码；网络不可达或请求未发出时为 None。
    - snippet：上游错误正文前 200 字符单行摘要。仅在 HTTP 非 200 或显式错误帧时附带：
      请求头中的 API 密钥绝不写入异常；records 等 HTTP 200 响应正文包含学生对话数据，
      因此在响应结构解析失败时仅记录 step 而不附带 snippet。
    """

    def __init__(
        self,
        step: str,
        *,
        upstream_status: int | None = None,
        snippet: str | None = None,
    ) -> None:
        self.step = step
        self.upstream_status = upstream_status
        self.snippet = _snippet(snippet)
        super().__init__(_describe(step, upstream_status, self.snippet))


type UploadFailureReason = Literal[
    "invalid_type",
    "type_mismatch",
    "empty_file",
    "too_large",
    "disabled",
    "upstream",
]


class FastGPTUploadError(FastGPTError):
    """上游文件预签名或代理上传异常，附带归一化后的拒绝原因供路由层映射 HTTP 状态码。"""

    def __init__(
        self,
        step: str,
        *,
        reason: UploadFailureReason = "upstream",
        upstream_status: int | None = None,
        snippet: str | None = None,
    ) -> None:
        self.reason: UploadFailureReason = reason
        super().__init__(step, upstream_status=upstream_status, snippet=snippet)


@dataclass(frozen=True)
class UpstreamAttachment:
    """发往上游 v2/chat/completions 的已上传附件引用。"""

    kind: Literal["image", "document"]
    name: str
    key: str


def is_authorized_chat_file_key(key: str, app_id: str, chat_id: UUID) -> bool:
    """校验上游对象键是否严格归属当前应用与当前已鉴权的会话。

    上游签发的聊天文件键固定为 chat/app/{appId}/{tmbId}/{chatId}/file/{objectName}；
    由于所有学生在应用级 API Key 下共用同一 tmbId，此处强制核对第 3 段应用 ID 与第 5 段
    会话 UUID，并拒绝包含空段或相对路径跳转的异常键值，防止跨会话串用他人上传的文件。
    """
    if not key or "\\" in key:
        return False
    segments = key.split("/")
    if len(segments) < 7:
        return False
    if any(seg in ("", ".", "..") for seg in segments):
        return False
    return (
        segments[0] == "chat"
        and segments[1] == "app"
        and segments[2] == app_id
        and segments[4] == str(chat_id)
        and segments[5] == "file"
    )


class StreamDone:
    pass


STREAM_DONE = StreamDone()


@dataclass(frozen=True)
class ProgressEvent:
    """开启 detail:true 时上游推送的工作流节点运行状态事件（flowNodeStatus）。

    载荷仅包含 name 与 status 两个字符串字段，供中继层构造进度帧透传至前端。
    包含学生对话数据的节点输出详情（flowNodeResponse）与工作流变量（updateVariables）
    不会解析为本类型，亦绝不向下游转发（详见 docs/CHAT_STREAM_PROTOCOL.md
    「上游整块返回答案」一节）。
    """

    name: str
    status: str


@dataclass(frozen=True)
class ChatRecord:
    id: str
    role: Literal["user", "assistant"]
    text: str


@dataclass(frozen=True)
class ChatRecordPage:
    total: int
    records: list[ChatRecord]


def _snippet(text: str | None) -> str | None:
    """提取响应正文前缀并折叠空白字符，生成适合单行日志输出的简短片段。"""
    if text is None:
        return None
    clipped = " ".join(text.split())[:_SNIPPET_LIMIT]
    return clipped or None


def _describe(step: str, upstream_status: int | None, snippet: str | None) -> str:
    """构造可直接写入日志的单行异常摘要字符串。"""
    parts = [f"FastGPT {step} 失败"]
    if upstream_status is not None:
        parts.append(f"上游状态 {upstream_status}")
    if snippet:
        parts.append(f"响应片段：{snippet}")
    return "，".join(parts)


def _progress_event(line: str) -> ProgressEvent | None:
    """将 flowNodeStatus 事件的 data 行解析为 ProgressEvent；格式不符时跳过并返回 None。

    预期载荷仅含 name 与 status 两个字符串字段（见 docs/FASTGPT_API.md「流式行为」）；
    字段缺失或类型非字符串时直接丢弃该帧，且不在日志中打印原始载荷内容。
    """
    data = line.strip()
    if not data.startswith("data:"):
        return None

    data = data.removeprefix("data:").strip()
    try:
        payload = json.loads(data)
    except json.JSONDecodeError:
        logger.error("FastGPT 返回了无法解析的进度数据行")
        return None

    if not isinstance(payload, dict):
        return None

    name = payload.get("name")
    node_status = payload.get("status")
    if not isinstance(name, str) or not isinstance(node_status, str):
        return None

    return ProgressEvent(name=name, status=node_status)


def _piece(line: str) -> str | StreamDone | None:
    data = line.strip()
    if not data.startswith("data:"):
        return None

    data = data.removeprefix("data:").strip()
    if data == "[DONE]":
        return STREAM_DONE

    try:
        payload = json.loads(data)
    except json.JSONDecodeError:
        logger.error("FastGPT 返回了无法解析的数据行")
        return None

    return _content(payload)


def _content(payload: object) -> str | None:
    if not isinstance(payload, dict):
        return None

    choices = payload.get("choices")
    if not isinstance(choices, list):
        return None

    if not choices:
        return None

    first = choices[0]
    if not isinstance(first, dict):
        return None

    delta = first.get("delta")
    if not isinstance(delta, dict):
        return None

    content = delta.get("content")
    if not isinstance(content, str) or content == "":
        return None

    return content


def _read_body(response: httpx2.Response, step: str) -> dict[str, object]:
    """将上游 HTTP 响应解析为 JSON 字典并校验外层状态码；step 为调用方步骤名。

    JSON 解析或结构校验失败时不附带 snippet：进入本函数时 HTTP 状态码已为 200，
    响应正文（如 records 接口）可能含学生对话内容，不可写入异常（原因见 logger.error）。
    """
    try:
        payload = response.json()
    except json.JSONDecodeError:
        logger.error("FastGPT 返回了无法解析的正文")
        raise FastGPTError(step) from None
    return _ok_body(payload, step)


def _ok_body(payload: object, step: str) -> dict[str, object]:
    if not isinstance(payload, dict):
        raise FastGPTError(step)

    code = payload.get("code")
    if isinstance(code, bool) or not isinstance(code, int):
        logger.error("FastGPT 返回 code 无效")
        raise FastGPTError(step)
    if code != 200:
        logger.error("FastGPT 返回 code %s", code)
        raise FastGPTError(step)
    return payload


def _record_page(payload: dict[str, object], step: str) -> ChatRecordPage:
    # 数据结构不符时同样不带 snippet，防止 code==200 响应中的学生对话内容进入异常消息。
    data = payload.get("data")
    if not isinstance(data, dict):
        raise FastGPTError(step)

    total = data.get("total")
    if isinstance(total, bool) or not isinstance(total, int):
        raise FastGPTError(step)

    raw_list = data.get("list")
    if not isinstance(raw_list, list):
        raise FastGPTError(step)

    records: list[ChatRecord] = []
    for item in raw_list:
        record = _record(item)
        if record is not None:
            records.append(record)

    return ChatRecordPage(total=total, records=records)


def _record(item: object) -> ChatRecord | None:
    if not isinstance(item, dict):
        return None

    obj = item.get("obj")
    role: Literal["user", "assistant"]
    if obj == "Human":
        role = "user"
    elif obj == "AI":
        role = "assistant"
    else:
        return None

    text = _record_text(item.get("value"))
    if text is None:
        return None

    data_id = item.get("dataId")
    if isinstance(data_id, str) and data_id != "":
        record_id = data_id
    else:
        record_id = item.get("_id")

    if not isinstance(record_id, str) or record_id == "":
        return None

    return ChatRecord(id=record_id, role=role, text=text)


def _record_text(value: object) -> str | None:
    items = value if isinstance(value, list) else [value]
    parts: list[str] = []
    has_media = False
    for item in items:
        if not isinstance(item, dict):
            continue
        if isinstance(item.get("file"), dict) or isinstance(item.get("image"), dict):
            has_media = True
        if item.get("type") in ("file", "image"):
            has_media = True
        text = item.get("text")
        if not isinstance(text, dict):
            continue
        content = text.get("content")
        if isinstance(content, str) and content != "":
            parts.append(content)

    if parts:
        return "".join(parts)
    # 仅包含图片或文档而无文字的历史消息返回空字符串，保证轮次配对不丢失。
    return "" if has_media else None
