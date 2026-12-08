"""会话管理路由：提供会话列表、创建、重命名、置顶、删除、中止、进行中回复查询与消息反馈端点。

session_items 与 session_item 同时作为公开辅助函数，供 routes/auth.py 组装登录响应复用。
"""

import asyncio
import logging
from datetime import datetime
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Cookie, HTTPException, Response, status
from sqlalchemy import delete, func, select
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from server import chat_log
from server.db import Account, ChatAttachment, ChatMessage, ChatSession, db_session
from server.history import backfill_session, merge_current_turn
from server.log import set_turn_context
from server.reply_store import (
    current_turn_id,
    discard_reply,
    read_partial,
    request_stop,
)
from server.security import (
    COOKIE_NAME,
    account_from_cookie,
    authorize_session,
    require_session,
)
from server.streaming import registry
from server.streaming.stopping import ask_upstream_to_stop
from server.turn_status import STREAMING
from server.types import (
    AbortRequest,
    FeedbackUpdate,
    HistoryResponse,
    PartialReplyResponse,
    SessionCreate,
    SessionItem,
    SessionPin,
    SessionRename,
)
from server.upstream import FastGPTError, require_client

logger = logging.getLogger("server.routes.sessions")

router = APIRouter()

# /partial 仅在会话存在处于 streaming 状态的轮次时返回 200，其余情况统一返回 404。
_PARTIAL_NOT_STREAMING = "当前会话无正在生成的回复"
# 消息反馈（点赞与点踩）异常提示文案，错误响应 detail 字段统一为单条字符串。
_FEEDBACK_TURN_MISSING = "未找到对应的对话记录，无法提交反馈"
_FEEDBACK_UPSTREAM_ERROR = "反馈提交失败，请稍后重试"
# 读取端点遇到数据库异常时返回 503，不可降级为 200 加空数组，以免将故障掩盖为空记录。
_SESSIONS_READ_ERROR = "暂时无法加载会话列表，请稍后重试"
_MESSAGES_READ_ERROR = "暂时无法加载会话记录，请稍后重试"
# 删除会话时若本地数据库异常则返回 503，此时尚未调用上游删除接口，会话保持完整可重试。
_DELETE_DB_ERROR = "暂时无法删除会话，请稍后重试"


@router.get("/api/sessions")
def list_sessions(
    login_cookie: Annotated[str | None, Cookie(alias=COOKIE_NAME)] = None,
) -> list[SessionItem]:
    try:
        with db_session() as session:
            account = account_from_cookie(session, login_cookie)
            return session_items(session, account)
    except SQLAlchemyError:
        # 数据库读取失败时返回 503，避免前端将数据库异常误判为账号下无任何会话。
        logger.warning("读取会话列表失败", exc_info=True)
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE, _SESSIONS_READ_ERROR
        ) from None


@router.post("/api/sessions")
def create_session(
    body: SessionCreate | None = None,
    login_cookie: Annotated[str | None, Cookie(alias=COOKIE_NAME)] = None,
) -> SessionItem:
    with db_session() as session:
        account = account_from_cookie(session, login_cookie)
        created = ChatSession(account=account)
        if body is not None:
            created.title = body.title
        session.add(created)
        session.flush()
        session.refresh(created)
        return session_item(created, last_message_at=None)


@router.patch("/api/sessions/{session_id}")
def rename_session(
    session_id: UUID,
    body: SessionRename,
    login_cookie: Annotated[str | None, Cookie(alias=COOKIE_NAME)] = None,
) -> SessionItem:
    with db_session() as session:
        account = account_from_cookie(session, login_cookie)
        chat_session = require_session(session, account, session_id)
        chat_session.title = body.title
        return session_item(
            chat_session,
            last_message_at=_last_message_at(session, chat_session.id),
        )


@router.patch("/api/sessions/{session_id}/pin")
def pin_session(
    session_id: UUID,
    body: SessionPin,
    login_cookie: Annotated[str | None, Cookie(alias=COOKIE_NAME)] = None,
) -> SessionItem:
    with db_session() as session:
        account = account_from_cookie(session, login_cookie)
        chat_session = require_session(session, account, session_id)
        chat_session.pinned = body.pinned
        chat_session.pinned_at = body.pinned_at
        return session_item(
            chat_session,
            last_message_at=_last_message_at(session, chat_session.id),
        )


@router.delete("/api/sessions/{session_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_session(
    session_id: UUID,
    login_cookie: Annotated[str | None, Cookie(alias=COOKIE_NAME)] = None,
) -> Response:
    """删除指定会话：按「先删除本地数据库记录、再清理上游历史」的顺序执行。

    若先删除上游历史再删除本地记录，当上游成功而本地失败时，用户侧仍可见该会话但历史已丢失。
    先删本地、后删上游可确保：一旦会话在用户侧列表中移除，本地持久化记录必已删除；
    后续上游历史清理若失败仅记录警告日志，不影响用户侧展示。
    """
    await asyncio.to_thread(authorize_session, session_id, login_cookie)
    # 上游客户端配置校验置于会话鉴权之后（与 /api/chat 保持一致）。
    fastgpt = require_client()

    # (a) 先删本地会话及消息；数据库异常则返回 503，上游未受影响，客户端可安全重试。
    try:
        outcome = await asyncio.to_thread(_delete_session_row, session_id, login_cookie)
    except SQLAlchemyError:
        logger.warning(
            "删除会话失败 session_id=%s：本地数据库异常", session_id, exc_info=True
        )
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE, _DELETE_DB_ERROR
        ) from None

    # (b) 本地记录已删除，同步清除 Redis 进行中回复缓存（上方 503 分支不执行此清理）。
    await discard_reply(session_id)

    # (c) 无论本地记录为刚删除（"deleted"）或原本不存在（"missing"），均继续清理上游。
    # 上游 delHistory 对不存在的会话幂等（返回 404 时由 delete_history 视为成功）。
    # 对 "missing" 仍调用上游清理，用于补偿前次删完本地后因服务进程异常退出或并发请求
    # 而尚未完成上游清理的中间状态。
    # (d) 若上游清理失败，仅记 warning 日志（含步骤、状态码与响应片段）并返回 204，
    # 避免对本地已不存在的会话向前端报错。
    try:
        await fastgpt.delete_history(session_id)
    except FastGPTError as exc:
        logger.warning(
            "删除会话 session_id=%s：本地已处理（%s），清理上游历史失败：%s",
            session_id,
            outcome,
            exc,
        )
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/api/sessions/{session_id}/abort", status_code=status.HTTP_204_NO_CONTENT)
async def abort_session_reply(
    session_id: UUID,
    body: AbortRequest | None = None,
    login_cookie: Annotated[str | None, Cookie(alias=COOKIE_NAME)] = None,
) -> Response:
    """中止指定会话当前正在生成的轮次，保留已生成的流式增量内容。

    先在 Redis 中写入该轮次的停止标记，再取消本进程内的流式中继任务：
    即便停止请求先于对话请求到达服务端，后到达的请求检测到停止标记后也不会启动生成。
    """
    await asyncio.to_thread(authorize_session, session_id, login_cookie)

    turn_id = str(body.turn_id) if body is not None and body.turn_id is not None else ""
    if turn_id == "":
        # 客户端未显式传入轮次编号时，读取 Redis 中当前活跃轮次的编号。
        turn_id = await current_turn_id(session_id)
    # 将轮次编号绑定至当前日志上下文，便于与 /api/chat 请求日志关联追踪。
    set_turn_context(turn_id)
    await request_stop(session_id, turn_id)

    task = registry.running.get(session_id)
    if not task:
        # 当前无运行中的中继任务（轮次已结束或尚未启动），直接返回 204。
        return Response(status_code=status.HTTP_204_NO_CONTENT)

    # 异步通知上游停止会话生成：FastGPT v2 依赖运行态停止标记在工作流节点边界终止执行，
    # 仅断开 HTTP 流连接不会停止上游后台生成。停止请求在后台异步执行以加快本接口响应；
    # 设置 wait=True 记录停止任务，确保紧接着重试或新提问时先等待上游释放会话生成锁，
    # 避免触发 FastGPT v4.17.4 的 chatIsGenerating 并发锁冲突。
    ask_upstream_to_stop(session_id, wait=True)

    for running in task:
        running.cancel()
    # 等待流式中继任务完成取消收尾并更新为 aborted，确保客户端紧随其后的查询读到终态。
    await asyncio.wait(task, timeout=2.0)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get("/api/sessions/{session_id}/partial")
async def read_session_partial(
    session_id: UUID,
    login_cookie: Annotated[str | None, Cookie(alias=COOKIE_NAME)] = None,
) -> PartialReplyResponse:
    """查询指定会话当前是否存在正在流式生成的回复缓存。

    仅当 Redis 中该会话的状态为 streaming 时返回 200（携带增量文本、轮次编号与提问）；
    其余状态（已完成、失败、已中止或键不存在）统一返回 404，由前端改为读取数据库记录。
    本端点不承载终态通知职责：流式期间的即时终态由 SSE done 事件帧传递，持久化终态保存在
    数据库 message.status 列中（见 docs/CHAT_STREAM_PROTOCOL.md 相关章节）。
    当 Redis 不可达时原样抛错（返回 500），供客户端区分缓存故障与当前无活跃生成轮次。
    """
    # 会话鉴权涉及同步数据库查询，通过线程池执行以避免阻塞事件循环，随后异步读 Redis。
    await asyncio.to_thread(authorize_session, session_id, login_cookie)

    partial = await read_partial(session_id)
    if partial.status != STREAMING:
        raise HTTPException(status.HTTP_404_NOT_FOUND, _PARTIAL_NOT_STREAMING)
    return PartialReplyResponse(
        status=STREAMING,
        text=partial.text,
        turn_id=partial.turn_id,
        question=partial.question,
        attachments=list(partial.attachments),
    )


@router.get("/api/sessions/{session_id}/messages")
async def read_session_messages(
    session_id: UUID,
    login_cookie: Annotated[str | None, Cookie(alias=COOKIE_NAME)] = None,
) -> HistoryResponse:
    """读取指定会话的完整消息列表：合并数据库持久化记录与 Redis 当前进行中回复缓存。

    会话历史优先从本地 message 表读取，即使上游清理记录或不可用，前端仍可加载已有历史；
    存量旧会话首次被读取时从上游拉取历史并回填至本地表。
    """
    await asyncio.to_thread(authorize_session, session_id, login_cookie)

    try:
        stored = await asyncio.to_thread(chat_log.read_messages, session_id)
        if not stored:
            stored = await backfill_session(session_id)
    except SQLAlchemyError:
        # read_messages 数据库故障时原样上抛异常（见 chat_log.read_messages），
        # 此处捕获并转换为 503，防止将数据库读取失败掩盖为空会话；
        # 上游回填异常已在 backfill_session 内转换为 502，不会被本分支拦截。
        logger.warning("读取会话消息记录失败 session_id=%s", session_id, exc_info=True)
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE, _MESSAGES_READ_ERROR
        ) from None

    # read_partial 置于上方数据库异常捕获块之外：当 Redis 不可达时整个接口返回 500，
    # 与 /partial 端点保持一致，使客户端可区分当前无活跃轮次与服务端缓存不可用
    # （详见 reply_store.read_partial 说明与 docs/CHAT_STREAM_PROTOCOL.md）。
    messages = merge_current_turn(stored, await read_partial(session_id))
    return HistoryResponse(total=len(messages), messages=messages)


@router.post(
    "/api/sessions/{session_id}/feedback", status_code=status.HTTP_204_NO_CONTENT
)
async def update_feedback(
    session_id: UUID,
    body: FeedbackUpdate,
    login_cookie: Annotated[str | None, Cookie(alias=COOKIE_NAME)] = None,
) -> Response:
    """将指定轮次的点赞或点踩反馈同步至上游并更新本地表（见 docs/MESSAGE_ACTIONS.md）。

    上游按 dataId（即本服务 turn_id）关联助手回复记录；须待上游确认接收后再更新本地表，
    确保上游失败返回 502 时本地不产生状态不一致。若未传 turn_id 或本地无此轮次，
    均无法映射至上游记录，统一返回 404。
    """
    await asyncio.to_thread(authorize_session, session_id, login_cookie)
    # 上游客户端配置校验置于会话鉴权之后（与 /api/chat 保持一致）。
    fastgpt = require_client()
    if body.turn_id is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, _FEEDBACK_TURN_MISSING)
    has_turn = await asyncio.to_thread(chat_log.has_turn, session_id, body.turn_id)
    if not has_turn:
        raise HTTPException(status.HTTP_404_NOT_FOUND, _FEEDBACK_TURN_MISSING)
    try:
        await fastgpt.update_feedback(session_id, str(body.turn_id), body.feedback)
    except FastGPTError:
        raise HTTPException(
            status.HTTP_502_BAD_GATEWAY,
            _FEEDBACK_UPSTREAM_ERROR,
        ) from None
    await asyncio.to_thread(
        chat_log.set_feedback, session_id, body.turn_id, body.feedback
    )
    return Response(status_code=status.HTTP_204_NO_CONTENT)


def _delete_session_row(
    session_id: UUID, login_cookie: str | None
) -> Literal["deleted", "missing"]:
    """在事务中删除本地会话记录及关联消息，按三种结果返回或上抛供调用方分别处理：

    - "deleted"：目标会话存在且已完成删除；
    - "missing"：本地会话已不存在（并发重复删除或前次已删本地），仍需继续清理上游；
    - SQLAlchemyError：数据库异常原样上抛，由调用方返回 503 且不触碰上游历史。

    此处不调用 require_session（其未命中时抛出 404），以保证删除操作的幂等语义；
    查询同时校验 account_id 以确保仅能删除当前登录账号名下的会话。
    """
    with db_session() as session:
        account = account_from_cookie(session, login_cookie)
        chat_session = session.scalar(
            select(ChatSession).where(
                ChatSession.id == session_id,
                ChatSession.account_id == account.id,
            )
        )
        if not isinstance(chat_session, ChatSession):
            return "missing"
        # 先删除存在外键依赖的关联附件与消息行，再删除会话行（分块随附件级联删除）。
        session.execute(
            delete(ChatAttachment)
            .where(ChatAttachment.session_id == session_id)
            .execution_options(synchronize_session=False)
        )
        session.execute(delete(ChatMessage).where(ChatMessage.session_id == session_id))
        session.delete(chat_session)
        return "deleted"


def _last_message_at(session: Session, session_id: UUID) -> datetime | None:
    return session.scalar(
        select(func.max(ChatMessage.created_at)).where(
            ChatMessage.session_id == session_id
        )
    )


def session_items(session: Session, account: Account) -> list[SessionItem]:
    rows = session.execute(
        select(ChatSession, func.max(ChatMessage.created_at))
        .outerjoin(ChatMessage, ChatMessage.session_id == ChatSession.id)
        .where(ChatSession.account_id == account.id)
        .group_by(ChatSession.id)
        .order_by(ChatSession.created_at)
    ).all()
    return [
        session_item(item, last_message_at=last_message_at)
        for item, last_message_at in rows
    ]


def session_item(
    item: ChatSession,
    *,
    last_message_at: datetime | None,
) -> SessionItem:
    return SessionItem(
        id=item.id,
        title=item.title,
        pinned=item.pinned,
        pinned_at=item.pinned_at,
        created_at=item.created_at,
        last_message_at=last_message_at,
    )
