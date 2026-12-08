"""本地消息记录、Redis 进行中回复缓存与上游历史回填合并模块。"""

import asyncio
import time
from uuid import UUID

from fastapi import HTTPException, status

from server import upstream
from server.chat import messages as chat_messages
from server.chat.models import HistoryMessageResponse
from server.chat.reply_store import PartialReply
from server.chat.status import ABORTED, FAILED, STREAMING
from server.upstream import ChatRecord, FastGPT, FastGPTError

RECORDS_CACHE_SECONDS = 5.0
RECORDS_PAGE_SIZE = 100
records_cache: dict[UUID, tuple[float, list[ChatRecord]]] = {}
_UPSTREAM_ERROR = "对话历史服务暂时不可用，请稍后重试"
_BACKFILL_WRITE_ERROR = "暂时无法读取会话记录，请稍后重试"


async def session_records(
    session_id: UUID,
    fastgpt: FastGPT,
    cached: bool = True,
) -> list[ChatRecord]:
    """分页拉取指定会话在上游 FastGPT 中的完整对话记录。

    高频刷新页面会触发重复历史查询，增加上游负担并在上游故障时产生大量异常日志，
    因此默认启用短时内存缓存（RECORDS_CACHE_SECONDS），合并短时间内的重复读取请求。

    执行轮次删除等需要最新记录写状态的操作时须传入 cached=False 绕过缓存，
    避免读取到写入前的旧快照。
    """
    now = time.monotonic()
    if cached:
        stored = records_cache.get(session_id)
        if stored is not None and now - stored[0] < RECORDS_CACHE_SECONDS:
            return stored[1]

    records: list[ChatRecord] = []
    offset = 0
    while True:
        page = await fastgpt.records(session_id, offset, RECORDS_PAGE_SIZE)
        records.extend(page.records)
        offset += RECORDS_PAGE_SIZE
        if offset >= page.total:
            break

    records_cache[session_id] = (now, records)
    _drop_stale_records(now)
    return records


def _drop_stale_records(now: float) -> None:
    for key in [
        key
        for key, (stamp, _) in records_cache.items()
        if now - stamp > RECORDS_CACHE_SECONDS * 20
    ]:
        del records_cache[key]


async def backfill_session(session_id: UUID) -> list[chat_messages.StoredMessage]:
    """从上游拉取存量旧会话的历史记录并回填至本地 message 表。

    本地表建立前的旧会话尚无本地消息记录，首次读取时执行一次回填，
    此后会话历史统一由本地表提供。
    """
    fastgpt = upstream.require_client()
    try:
        records = await session_records(session_id, fastgpt)
    except FastGPTError:
        raise HTTPException(
            status.HTTP_502_BAD_GATEWAY,
            _UPSTREAM_ERROR,
        ) from None

    copied = await asyncio.to_thread(
        chat_messages.backfill,
        session_id,
        chat_messages.rounds_from_records(records),
    )
    if not copied:
        # 回填写入数据库失败时返回 503，不可按空表返回空历史列表，
        # 以免将数据库写入故障掩盖为空会话。
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            _BACKFILL_WRITE_ERROR,
        )
    return await asyncio.to_thread(chat_messages.read_messages, session_id)


def merge_current_turn(
    stored: list[chat_messages.StoredMessage],
    partial: PartialReply,
) -> list[HistoryMessageResponse]:
    """将本地数据库历史消息与 Redis 中的当前进行中回复缓存合并。

    已结束的轮次均保存在本地 message 表中；尚处于流式生成阶段的当前轮次在 Redis
    中持有最新的流式增量内容与实时状态，此处用其补齐或覆盖本地表中的占位记录。
    """
    # 轮次状态标记（waiting / failed / aborted）仅附加在助手回复行上：同一轮次的
    # 提问行与回复行在库中共用 status 字段，若两行同时标记会导致前端重复渲染状态脚注。
    # 仅当某轮次只有用户提问而无助手回复行（如生成前被中止或从上游回填的单提问轮次）时，
    # 才将状态标记保留在提问行上。
    turns_with_answer = {
        item.turn_id for item in stored if item.role == chat_messages.ROLE_ASSISTANT
    }

    def status_row(item: chat_messages.StoredMessage) -> bool:
        return (
            item.role == chat_messages.ROLE_ASSISTANT
            or item.turn_id not in turns_with_answer
        )

    messages: list[HistoryMessageResponse] = []
    for item in stored:
        # 读取路径降级展示：若本地记录状态仍为 streaming，但 Redis 进行中回复缓存为空
        # 或轮次编号不匹配，说明该轮次已随服务进程异常退出或缓存键过期而中止，展示层将其
        # 降级标记为 failed（不修改数据库记录；服务重启时由 messages.fail_stuck_rounds
        # 批量清理）。若轮次编号匹配，则保留原状态并由下方逻辑写入最新增量文本。
        stuck = item.status == STREAMING and partial.turn_id != item.turn_id
        row = status_row(item)
        messages.append(
            HistoryMessageResponse(
                id=item.id,
                role=item.role,
                text=item.text,
                turn_id=item.turn_id,
                waiting=item.status == STREAMING and not stuck and row,
                failed=(item.status == FAILED or stuck) and row,
                aborted=item.status == ABORTED and row,
                feedback=(
                    item.feedback if item.role == chat_messages.ROLE_ASSISTANT else None
                ),
                attachments=list(item.attachments),
            )
        )
    if partial.turn_id is None:
        return messages

    for index, item in enumerate(messages):
        if item.turn_id != partial.turn_id or item.role != "assistant":
            continue
        if not item.waiting:
            # 本地表中该轮次已处于终态，直接以数据库持久化状态为准。
            return messages
        # 该轮次仍在流式生成中，使用 Redis 缓存中的最新增量文本与状态覆盖占位记录。
        messages[index] = item.model_copy(
            update={
                "text": partial.text,
                "waiting": partial.status == STREAMING,
                "failed": partial.status == FAILED,
                "aborted": partial.status == ABORTED,
            }
        )
        return messages

    # 若本地表中尚不存在该轮次记录（例如初始数据库写入失败），
    # 则将 Redis 缓存中的提问与进行中回复直接追加至消息列表末尾。
    last = messages[-1] if messages else None
    if (partial.question is not None or len(partial.attachments) > 0) and not (
        last is not None and last.role == "user" and last.turn_id == partial.turn_id
    ):
        messages.append(
            HistoryMessageResponse(
                id=f"{partial.turn_id}-q",
                role="user",
                text=partial.question or "",
                turn_id=partial.turn_id,
                attachments=list(partial.attachments),
            )
        )

    messages.append(
        HistoryMessageResponse(
            id=partial.turn_id,
            role="assistant",
            text=partial.text,
            turn_id=partial.turn_id,
            waiting=partial.status == STREAMING,
            failed=partial.status == FAILED,
            aborted=partial.status == ABORTED,
        )
    )
    return messages
