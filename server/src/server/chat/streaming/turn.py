import asyncio
import logging
import time
from collections.abc import Sequence
from uuid import UUID

from server.chat import history, messages, reply_store
from server.chat.status import ABORTED, COMPLETED, FAILED, TurnStatus
from server.chat.streaming import framing, registry, stopping
from server.chat.streaming.relay import Relay
from server.upstream import FastGPT, FastGPTError, ProgressEvent, UpstreamAttachment

logger = logging.getLogger("server.chat.streaming.turn")


async def relay_turn(
    chat_id: UUID,
    message: str,
    turn_id: str,
    relay: Relay,
    fastgpt: FastGPT,
    attachments: Sequence[UpstreamAttachment] = (),
) -> None:
    # 预先在本地数据库写入本轮提问行与 streaming 占位回复行，
    # 避免服务进程在生成中途异常退出时丢失用户已提交的提问记录。
    await asyncio.to_thread(messages.begin_round, chat_id, UUID(turn_id), message)
    try:
        # 向上游发起新生成请求前，须先等待前序轮次挂起的上游停止任务完成：
        # FastGPT v2 在新轮次启动时清除停止标记，若前序停止请求晚于新轮次启动送达，
        # 将导致新轮次被误中止。该等待操作置于后台流式中继任务内而非路由返回响应头之前，
        # 使 SSE 响应头可立即返回并由前端展示等待占位气泡（等待上限 7 秒低于 15 秒心跳，
        # 耗时计入日志摘要的 first_byte_ms）。同时置于 try 内，确保等待期若触发停止，
        # 可正常进入下方 CancelledError 分支更新 aborted 状态并下发 done 事件帧。
        await stopping.wait_for_stop(chat_id)
        async for event in fastgpt.events(chat_id, message, turn_id, attachments):
            if isinstance(event, ProgressEvent):
                # 节点进度帧仅透传至前端展示，不计入正文：不写入 Redis 增量文本缓存、
                # 不累加 relay.text 与 bytes_sent，亦不改变 relay.sent 状态。
                # 进度帧入队可自然刷新 sse_stream 的等待计时器，无需额外抑制空闲心跳。
                relay.progress += 1
                outgoing = framing.progress_chunk(event)
                logger.debug("下发 SSE 进度帧 %s", outgoing.removesuffix("\n\n"))
                await relay.queue.put(outgoing)
                continue
            if isinstance(event, str):
                if relay.first_content_at is None:
                    relay.first_content_at = time.monotonic()
                await reply_store.append_chunk(chat_id, event)
                relay.text += event
                outgoing = framing.chunk(event)
                logger.debug("下发 SSE 帧 %s", outgoing.removesuffix("\n\n"))
                await relay.queue.put(outgoing)
                relay.sent = True
                continue

            await reply_store.mark_finished(chat_id)
            # 轮次正常结束，标记 done 帧终态为 completed（边界说明见 sse_stream）。
            relay.done_status = COMPLETED
            logger.debug("下发 SSE 帧 %s", framing.DONE_FRAME)
            await relay.queue.put(framing.DONE_FRAME)
            relay.sent = True
            break
        else:
            # 上游响应流未发送 [DONE] 即提前关闭，判定为上游异常并在 done 帧中报告。
            relay.failed = True
            relay.done_status = FAILED
            relay.done_reason = "upstream"
    except asyncio.CancelledError:
        # 用户主动中止当前轮次：在此处将状态更新为 aborted 并继续重抛 CancelledError。
        logger.info("轮次已中止 chat_id=%s", chat_id)
        relay.status = ABORTED
        relay.done_status = ABORTED
        relay.done_reason = "stop"
        # 中止端点在取消当前任务前已向上游发起停止请求，此处同步标记供日志摘要记录。
        relay.stop_sent = True
        # 当前取消异常已被捕获，此处可安全 await 带短超时的 Redis 更新，随后原样重抛。
        await reply_store.mark_aborted(chat_id)
        raise
    except FastGPTError:
        relay.failed = True
        relay.done_status = FAILED
        relay.done_reason = "upstream"
    except Exception as exc:
        logger.error("FastGPT 读取失败 %s", chat_id, exc_info=exc)
        relay.failed = True
        relay.done_status = FAILED
        relay.done_reason = "internal"
    finally:
        # 暂存写入失败状态期间可能收到的二次取消异常，待全部收尾步骤完成后再重新抛出。
        cleanup_cancel: asyncio.CancelledError | None = None
        try:
            if relay.failed:
                try:
                    if relay.sent:
                        await reply_store.mark_failed(chat_id)
                    else:
                        await reply_store.discard_reply(chat_id)
                except asyncio.CancelledError as exc:
                    # 写失败状态时再收取消信号：先暂存异常，继续完成队列关闭、上游停止与
                    # 数据库写入收尾，防 Redis 状态键滞留在 streaming 致后续请求在 TTL
                    # 到期前持续返回 409；收尾结束后在末尾原样重抛取消异常。
                    logger.info(
                        "记录失败状态期间收到二次取消信号 chat_id=%s，继续完成收尾",
                        chat_id,
                    )
                    cleanup_cancel = exc
        finally:
            # 使用非阻塞的 put_nowait 写入结束哨兵，避免在取消上下文中再次触发 await。
            relay.queue.put_nowait(None)
        # 流式读取异常后同样需通知上游停止：FastGPT v2 不因下游断连而终止工作流，
        # 若不显式发送停止请求，上游将继续执行并消耗配额，同时向历史写入延迟生成的回复。
        # 置于结束哨兵之后以避免阻塞流关闭，并设 wait=True 确保后续新轮次等待完成。
        if relay.failed:
            relay.stop_sent = True
            stopping.ask_upstream_to_stop(chat_id, wait=True)
        # 启动独立后台任务将本轮终态与回复文本持久化至本地数据库。
        settle_round(chat_id, turn_id, relay, fastgpt)
        if cleanup_cancel is not None:
            raise cleanup_cancel


def record_stopped_round(session_id: UUID, turn_id: UUID, question: str) -> bool:
    """记录在向上游发起请求前即已被中止的轮次：写入用户提问并将终态设为 aborted。

    返回提问与终态记录是否均成功持久化写入数据库，供日志摘要行使用。
    """
    started = messages.begin_round(session_id, turn_id, question)
    finished = messages.finish_round(session_id, turn_id, "", ABORTED)
    return started and finished


def settle_round(
    chat_id: UUID,
    turn_id: str,
    relay: Relay,
    fastgpt: FastGPT,
) -> None:
    """创建独立后台任务将本轮最终状态与回复文本持久化写入本地 message 表。

    使用独立任务执行持久化收尾，避免因当前流式中继任务正处于取消状态而导致异步清理与数据库写入中断。
    """
    outcome: TurnStatus = FAILED if relay.failed else relay.status
    task = asyncio.create_task(
        _write_round_end(chat_id, turn_id, relay, outcome, fastgpt)
    )
    registry.settle_tasks.add(task)
    task.add_done_callback(registry.settle_tasks.discard)


async def _write_round_end(
    chat_id: UUID,
    turn_id: str,
    relay: Relay,
    outcome: TurnStatus,
    fastgpt: FastGPT,
) -> None:
    """执行轮次结束后的归档状态核对、数据库持久化写入及结构化日志摘要输出。

    即时提示与持久化归档职责边界：客户端流式阶段的即时终态由 SSE done 事件帧负责，
    该帧在本后台任务执行前已随流下发且不作回改。下方针对 FAILED 轮次的上游历史核对仅用于
    数据库归档修正（供客户端后续刷新或加载 /messages 时展示完整记录），不影响实时流。
    """
    text = relay.text
    if outcome == FAILED:
        # 归档状态核对：当流中途断开（如未收到 [DONE]）时，上游可能已完成完整回复写入；
        # 等待前序发出的上游停止任务结束后，绕过缓存按轮次编号查询一次上游历史记录。
        await stopping.wait_for_stop(chat_id)
        answer = await _upstream_answer(chat_id, turn_id, fastgpt)
        if answer is not None and answer.startswith(text):
            # 上游已保存以已接收前缀开头的完整回复，说明仅下游流传输在收尾阶段中断；
            # 使用上游完整文本更新本地归档并将数据库状态修正为 completed。
            text = answer
            outcome = COMPLETED
    written = await asyncio.to_thread(
        messages.finish_round, chat_id, UUID(turn_id), text, outcome
    )
    # 轮次收尾完毕，单点输出一行结构化 turn_summary 摘要日志（不随归档核对重复输出）。
    log_turn_summary(
        turn_id=turn_id,
        chat_id=chat_id,
        account_id=relay.account_id,
        outcome=outcome,
        started_at=relay.started_at,
        first_content_at=relay.first_content_at,
        bytes_sent=relay.sent_bytes(),
        stop_sent=relay.stop_sent,
        db_written=written,
        progress_events=relay.progress,
        done_status=relay.done_status,
    )


def log_turn_summary(
    *,
    turn_id: str,
    chat_id: UUID,
    account_id: str | None,
    outcome: str,
    started_at: float,
    first_content_at: float | None,
    bytes_sent: int,
    stop_sent: bool,
    db_written: bool,
    progress_events: int,
    done_status: str | None,
) -> None:
    """输出每轮单行的键值对格式结构化摘要日志，便于按字段检索统计。

    outcome 取值为 chat/status 定义的状态常量（completed / failed / aborted）；
    first_byte_ms 为请求开始至收到首个正文内容帧的耗时毫秒数，未产出正文时记为 "-"；
    progress_events 为向前端转发的节点进度帧数；done_status 为 SSE done 帧下发的
    即时终态，当归档核对将异常断流修正为 completed 时可能与数据库最终状态 outcome 不同。
    """
    duration_ms = int((time.monotonic() - started_at) * 1000)
    first_byte_ms = (
        "-"
        if first_content_at is None
        else str(int((first_content_at - started_at) * 1000))
    )
    logger.info(
        "turn_summary turn_id=%s chat_id=%s account_id=%s outcome=%s "
        "duration_ms=%d first_byte_ms=%s bytes_sent=%d stop_sent=%s "
        "db_written=%s progress_events=%d done_status=%s",
        turn_id,
        chat_id,
        account_id or "-",
        outcome,
        duration_ms,
        first_byte_ms,
        bytes_sent,
        "yes" if stop_sent else "no",
        "yes" if db_written else "no",
        progress_events,
        done_status or "-",
    )


async def _upstream_answer(
    chat_id: UUID,
    turn_id: str,
    fastgpt: FastGPT,
) -> str | None:
    """绕过缓存查询上游历史中指定轮次的助手回复正文；未命中或请求失败时返回 None。"""
    try:
        records = await history.session_records(chat_id, fastgpt, cached=False)
    except FastGPTError:
        logger.warning("获取上游历史记录失败，跳过归档状态核对 chat_id=%s", chat_id)
        return None
    for record in records:
        if record.role == "assistant" and record.id == turn_id:
            return record.text
    return None
