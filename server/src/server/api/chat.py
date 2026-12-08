"""对话流式路由：提供 /api/chat 端点与重试前序轮次清理。

流式中继实现位于 server.chat.streaming，本模块负责请求入口编排
（会话鉴权、幂等去重、并发互斥抢占、前置中止判断、后台中继任务注册及 SSE 响应返回）。
"""

import asyncio
import logging
import time
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Cookie, HTTPException, Response, status
from fastapi.responses import StreamingResponse

from server import attachments as attachment_store
from server.api.schemas import ChatRequest
from server.auth import COOKIE_NAME, authorize_session
from server.chat import messages as chat_messages
from server.chat.history import records_cache
from server.chat.reply_store import (
    claim_round,
    current_turn_id,
    discard_reply,
    mark_aborted,
    round_in_flight,
    stop_requested,
)
from server.chat.status import ABORTED
from server.chat.streaming.framing import SSE_HEADERS, done_chunk
from server.chat.streaming.registry import forget, running
from server.chat.streaming.relay import Relay
from server.chat.streaming.sse import empty_sse, sse_stream
from server.chat.streaming.turn import (
    log_turn_summary,
    record_stopped_round,
    relay_turn,
)
from server.core.logging import set_turn_context
from server.upstream import FastGPT, FastGPTUploadError, require_client

logger = logging.getLogger("server.api.chat")

router = APIRouter()

_ROUND_BUSY = "当前会话正在生成回复，请等待完成后再发送"


async def _clear_failed_turn(
    chat_id: UUID,
    turn_id: UUID,
    fastgpt: FastGPT,
) -> None:
    """清理被重试的上一轮在本地数据库与上游历史中留下的消息记录。

    重试发送会再次提交相同提问，若不预先删除上一轮记录，会话历史中将出现重复问答。
    上游同一轮次的提问与回复共享本服务传入的轮次编号（responseChatItemId），无论上一轮
    处于已完成、中途停止或异常失败状态，按该编号执行一次删除即可清理干净且不影响其他轮次；
    本地 message 表中的对应记录同步删除。
    """
    await asyncio.to_thread(chat_messages.delete_round, chat_id, turn_id)

    if not await fastgpt.delete_round(chat_id, str(turn_id)):
        logger.warning("删除上游轮次记录失败 turn_id=%s", turn_id)
        return
    records_cache.pop(chat_id, None)


@router.post("/api/chat")
async def chat(
    body: ChatRequest,
    login_cookie: Annotated[str | None, Cookie(alias=COOKIE_NAME)] = None,
) -> Response:
    started = time.monotonic()
    turn_id = str(body.turn_id)
    # 绑定当前请求的轮次编号至日志上下文；asyncio 创建后台任务时自动复制上下文，
    # 使流式中继与数据库持久化收尾任务输出的日志自动携带该 turn_id。
    set_turn_context(turn_id)
    # INFO 仅记录脱敏元数据；完整请求 JSON 仅在 DEBUG=1 时输出（请求体不含 cookie）。
    logger.info(
        "对话请求 chat_id=%s turn_id=%s retry_of=%s message_len=%d attachments=%d",
        body.chat_id,
        turn_id,
        body.retry_of,
        len(body.message),
        len(body.attachment_ids),
    )
    logger.debug("对话请求全文 %s", body.model_dump_json(by_alias=True))

    account_id = await asyncio.to_thread(authorize_session, body.chat_id, login_cookie)
    # 上游配置校验置于会话鉴权之后：未登录请求统一返回 401，不因 500 暴露配置状态。
    fastgpt = require_client()

    # 幂等去重（重复点击或重发同一 turn_id）：若该轮次已登记，不可重复向上游发起生成；
    # 若该轮次仍在生成中则返回 409，已结束则返回空 SSE 流供前端读取持久化状态。
    if await current_turn_id(body.chat_id) == turn_id:
        if await round_in_flight(body.chat_id):
            raise HTTPException(status.HTTP_409_CONFLICT, _ROUND_BUSY)
        logger.info("收到已登记的重复轮次请求 chat_id=%s，返回空流", body.chat_id)
        return StreamingResponse(
            empty_sse(), media_type="text/event-stream", headers=SSE_HEADERS
        )

    # 在抢占 Redis 轮次锁前先校验附件归属与可用性，避免非法附件参数遗留占用状态。
    previous_completed = False
    if body.attachment_ids and body.retry_of is not None:
        previous_completed = await asyncio.to_thread(
            chat_messages.is_round_completed, body.chat_id, body.retry_of
        )
    try:
        (
            upstream_attachments,
            api_attachments,
        ) = await attachment_store.prepare_turn_attachments(
            session_id=body.chat_id,
            turn_id=body.turn_id,
            retry_of=body.retry_of,
            previous_completed=previous_completed,
            attachment_ids=body.attachment_ids,
            fastgpt=fastgpt,
        )
    except FastGPTUploadError:
        raise HTTPException(
            status.HTTP_502_BAD_GATEWAY,
            "文件上传服务暂时不可用，请稍后重试",
        ) from None

    # 单会话并发互斥控制：通过 claim_round 单步原子完成活跃轮次检查与新轮次状态登记，
    # 消除先读后写两步操作间的竞态窗口，防止同一会话同时启动两个不同编号的生成轮次。
    # 若抢占失败（已有活跃轮次，或在残留状态自愈裁决中未赢得本轮）则返回 HTTP 409；
    # Redis 不可用时按 claim_round 的可用性策略降级放行。
    if not await claim_round(body.chat_id, turn_id, body.message, api_attachments):
        raise HTTPException(status.HTTP_409_CONFLICT, _ROUND_BUSY)

    try:
        await asyncio.to_thread(
            attachment_store.commit_turn_attachments,
            session_id=body.chat_id,
            turn_id=body.turn_id,
            retry_of=body.retry_of,
            attachment_ids=body.attachment_ids,
        )
    except BaseException:
        await discard_reply(body.chat_id)
        raise

    if await stop_requested(body.chat_id, turn_id):
        # 停止请求先于对话请求到达服务端：不再向上游发起生成。
        # claim_round 已完成 Redis 轮次元数据登记，此处将 Redis 状态更新为 aborted，
        # 并在本地库中记录一条无回复的已中止轮次，确保刷新后仍保留提问记录与中止状态。
        # 先执行 claim_round 再检查停止标记，保证会话繁忙（409）优先级高于中止判定，
        # 且不会覆盖其他并发轮次的登记。
        await mark_aborted(body.chat_id)
        written = await asyncio.to_thread(
            record_stopped_round, body.chat_id, body.turn_id, body.message
        )
        logger.info("轮次在请求上游前已被中止 chat_id=%s", body.chat_id)
        log_turn_summary(
            turn_id=turn_id,
            chat_id=body.chat_id,
            account_id=account_id,
            outcome=ABORTED,
            started_at=started,
            first_content_at=None,
            bytes_sent=0,
            stop_sent=False,
            db_written=written,
            progress_events=0,
            done_status=ABORTED,
        )
        # 轮次在请求上游前已被中止，仍在 SSE 流中下发 status=aborted 的 done 事件帧。
        done = done_chunk(turn_id, ABORTED, "stop", 0)
        return StreamingResponse(
            empty_sse(done), media_type="text/event-stream", headers=SSE_HEADERS
        )

    # 重试发送清理：删除被重试轮次在本地与上游的历史记录，避免会话中出现重复问答。
    # 该清理在返回响应头前执行，而等待上一轮上游停止完成则置于 relay_turn 内执行：
    # 删除历史记录不影响停止标记，发起上游新请求前的时序约束由 relay_turn 保证。
    # 即便上一轮在上游尚未完全收尾也可安全执行软删除：FastGPT v4.17.4 在轮次启动前
    # 即已创建记录，收尾阶段（finalizeChatRound）仅更新正文而不重置已写入的删除标记。
    if body.retry_of is not None:
        try:
            await _clear_failed_turn(body.chat_id, body.retry_of, fastgpt)
        except BaseException:
            # 历史记录清理过程中发生异常时，回滚刚在 Redis 中抢占登记的轮次状态，
            # 避免遗留无后台任务执行的虚假占用状态导致该会话在 TTL 到期前持续返回 409。
            await discard_reply(body.chat_id)
            raise

    # 轮次状态与进行中回复缓存已在 claim_round 抢占成功时初始化，供断流后恢复状态。
    relay = Relay()
    relay.account_id = account_id
    relay.turn_id = turn_id
    task = asyncio.create_task(
        relay_turn(
            body.chat_id,
            body.message,
            turn_id,
            relay,
            fastgpt,
            upstream_attachments,
        )
    )
    running.setdefault(body.chat_id, set()).add(task)
    task.add_done_callback(lambda finished: forget(body.chat_id, finished))
    # 立即返回 SSE 响应头，使前端可即时展示等待状态；等待上一轮上游生成锁释放的耗时操作
    # 放在 relay_turn 后台任务内执行，不阻塞响应头下发。上游异常中断时流不发 [DONE] 帧，
    # 并通过 done 事件帧通知前端。
    return StreamingResponse(
        sse_stream(relay), media_type="text/event-stream", headers=SSE_HEADERS
    )
