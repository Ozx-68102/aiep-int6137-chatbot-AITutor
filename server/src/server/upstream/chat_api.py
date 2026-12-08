"""上游对话与流控制接口混入类：提供 events（流式对话）、stop_chat（停止生成）与
is_generating（查询上游会话生成锁状态）三个方法。

由 client.py 中的 FastGPT 客户端类继承组合；底层连接属性（_client、_base_url、_app_id）
在 FastGPT.__init__ 中初始化。
"""

import json
import logging
from collections.abc import AsyncIterator, Sequence
from uuid import UUID

import httpx2

from server.upstream.parsing import (
    STREAM_DONE,
    FastGPTError,
    ProgressEvent,
    StreamDone,
    UpstreamAttachment,
    _piece,
    _progress_event,
    _read_body,
)
from server.upstream.url import join_url

# 保持统一的日志器名称 "server.fastgpt"，与日志输出格式中的 %(name)s 字段约定一致。
logger = logging.getLogger("server.fastgpt")


# 以下事件载荷含学生输入与历史摘要：任何日志级别（含 DEBUG）均不得记录完整行内容，
# 仅输出事件名称与字节长度，且绝不向下游调用方产出（flowResponses 为整轮节点输出汇总）。
_SENSITIVE_EVENTS = frozenset({"flowNodeResponse", "flowResponses", "updateVariables"})
_FLOW_NODE_STATUS = "flowNodeStatus"
# stream:true 模式下，上游业务异常（鉴权、配额、chatIsGenerating、ID 冲突或工作流异常）
# 仍以 HTTP 200 返回响应头，并在 SSE 流内下发一帧 event: error 事件后关闭连接。
_ERROR_EVENT = "error"


def _json(payload: object) -> str:
    return json.dumps(payload, ensure_ascii=False, separators=(",", ":"))


class ChatApiMixin:
    # 实例连接属性在 client.py 的 FastGPT.__init__ 中初始化，此处仅声明类型注解。
    _client: httpx2.AsyncClient
    _base_url: str
    _app_id: str

    async def events(
        self,
        chat_id: UUID,
        message: str,
        turn_id: str,
        attachments: Sequence[UpstreamAttachment] = (),
    ) -> AsyncIterator[str | StreamDone | ProgressEvent]:
        user_content: object
        if not attachments:
            user_content = message
        else:
            parts: list[dict[str, object]] = []
            for item in attachments:
                if item.kind == "image":
                    parts.append(
                        {
                            "type": "image_url",
                            "key": item.key,
                            "image_url": {"url": ""},
                        }
                    )
                else:
                    parts.append(
                        {
                            "type": "file_url",
                            "name": item.name,
                            "url": "",
                            "key": item.key,
                        }
                    )
            if message != "":
                parts.append({"type": "text", "text": message})
            user_content = parts

        payload = {
            "appId": self._app_id,
            "chatId": str(chat_id),
            "stream": True,
            # 开启 detail:true 使上游一并推送工作流节点事件；中继层仅提取 flowNodeStatus
            # 作为进度帧转发至前端，其余命名事件均不向下游输出
            # （详见 docs/CHAT_STREAM_PROTOCOL.md「上游整块返回答案」一节）。
            "detail": True,
            # 将本服务分配的轮次编号作为 responseChatItemId 传给 FastGPT 保存，
            # 使上游历史中的助手回复直接携带该编号，便于刷新页面或归档核对时精确关联。
            "responseChatItemId": turn_id,
            "messages": [{"role": "user", "content": user_content}],
        }
        # INFO 仅记元数据；完整请求体仅在 DEBUG 下输出（请求头中的密钥绝不记入日志）。
        logger.info(
            "FastGPT 请求 chat_id=%s turn_id=%s message_len=%d attachments=%d",
            chat_id,
            turn_id,
            len(message),
            len(attachments),
        )
        logger.debug("FastGPT 请求全文 %s", _json(payload))
        try:
            async with self._client.stream(
                "POST",
                join_url(self._base_url, "v2/chat/completions"),
                json=payload,
            ) as response:
                logger.info(
                    "FastGPT 响应状态 %s %s",
                    response.status_code,
                    response.headers.get("content-type", ""),
                )
                if response.status_code != 200:
                    error_body = (await response.aread()).decode(
                        "utf-8", errors="replace"
                    )
                    # 截断至前 500 字符，防止上游返回完整 HTML 错误页导致单条日志过长。
                    logger.error("FastGPT 错误正文 %s", error_body[:500])
                    raise FastGPTError(
                        "events",
                        upstream_status=response.status_code,
                        snippet=error_body,
                    )

                current_event = ""
                async for line in response.aiter_lines():
                    stripped = line.strip()
                    if stripped == "":
                        # 空行标志当前 SSE 事件帧结束，按 SSE 规范重置当前事件名。
                        current_event = ""
                        continue
                    if current_event in _SENSITIVE_EVENTS:
                        # 敏感事件含学生数据与历史摘要，仅记录事件名与 UTF-8 字节数。
                        logger.debug(
                            "FastGPT 上游 %s %d 字节",
                            current_event,
                            len(line.encode("utf-8")),
                        )
                    else:
                        # 上游原始 SSE 行数量大且包含对话正文，仅在 DEBUG 级别输出。
                        logger.debug("FastGPT 上游 %s", line)
                    if stripped.startswith("event:"):
                        current_event = stripped.removeprefix("event:").strip()
                        continue
                    if not stripped.startswith("data:"):
                        continue
                    if current_event == _FLOW_NODE_STATUS:
                        progress = _progress_event(stripped)
                        if progress is not None:
                            yield progress
                        continue
                    if current_event == _ERROR_EVENT:
                        # 错误载荷形如 {"code":504001,"statusText":"chatIsGenerating"}，
                        # 不含密钥或提问原文，截断后输出至 error 日志以定位失败原因。
                        error_body = stripped.removeprefix("data:").strip()
                        logger.error("FastGPT 流内错误 %s", error_body[:500])
                        raise FastGPTError(
                            "events",
                            upstream_status=response.status_code,
                            snippet=error_body,
                        )
                    piece = _piece(stripped)
                    if piece is None:
                        continue
                    yield piece
                    if piece is STREAM_DONE:
                        return
        except httpx2.HTTPError as exc:
            # 连接失败或读取超时归为上游通信异常，输出单行错误日志并转为 FastGPTError。
            logger.error("FastGPT 请求网络或超时异常 chat_id=%s：%s", chat_id, exc)
            raise FastGPTError("events") from None

    async def stop_chat(self, chat_id: UUID) -> bool:
        """向上游发送停止当前会话工作流生成的请求。

        FastGPT v2 通过写 Redis 运行态停止标记控制终止：工作流引擎按 100 毫秒轮询标记，
        检测到标记后在下一节点边界结束执行（仅断开下游 HTTP 连接不会停止 v2 工作流）。

        v4.17.4 停止接口写入标记后即刻返回（实测约 130 毫秒），不等待工作流完成收尾；
        返回时上游通常仍持有该会话的生成锁，需配合 is_generating 轮询确认锁已释放。
        """
        try:
            response = await self._client.post(
                join_url(self._base_url, "v2/chat/stop"),
                json={
                    "appId": self._app_id,
                    "chatId": str(chat_id),
                },
            )
        except httpx2.HTTPError as exc:
            logger.error("FastGPT 停止请求异常 chat_id=%s：%s", chat_id, exc)
            return False
        if response.status_code != 200:
            logger.error("FastGPT 停止返回 %s", response.status_code)
            return False
        body = _read_body(response, "stop_chat")
        if isinstance(body, dict):
            data = body.get("data")
            if isinstance(data, dict) and data.get("success") is True:
                return True
        return False

    async def is_generating(self, chat_id: UUID) -> bool:
        """查询指定会话在上游是否仍持有生成锁（chatGenerateStatus == 0）。

        上游尚未释放生成锁时若发起新对话请求，流内将返回 chatIsGenerating 错误。
        当会话在上游不存在时返回空列表，视为未在生成；查询异常时同样降级返回 False，
        避免因状态查询失败阻塞后续请求。
        """
        try:
            response = await self._client.post(
                join_url(self._base_url, "core/chat/history/getHistoryStatus"),
                json={"appId": self._app_id, "chatIds": [str(chat_id)]},
            )
            if response.status_code != 200:
                logger.warning("FastGPT 状态查询返回 %s", response.status_code)
                return False
            body = _read_body(response, "is_generating")
        except (httpx2.HTTPError, FastGPTError) as exc:
            logger.warning("FastGPT 状态查询失败 %s：%s", chat_id, exc)
            return False
        data = body.get("data") if isinstance(body, dict) else None
        items = data.get("list") if isinstance(data, dict) else None
        if not isinstance(items, list):
            return False
        return any(
            isinstance(item, dict) and item.get("chatGenerateStatus") == 0
            for item in items
        )
