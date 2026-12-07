"""会话路由：列表、创建、改名、置顶、删除、停止、半截读取、消息与反馈。

从 app.py 抽出：路径、状态码与端点行为原样保留。session_items/session_item
是公开辅助（routes/auth.py 组装登录响应时要用）。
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
from server.db import Account, ChatMessage, ChatSession, db_session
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

# /partial 只回答「还在写吗」：其余一切情况的 404 都是这句话。
_PARTIAL_NOT_STREAMING = "当前会话无正在生成的回复"
# 点赞点踩（第四期）：轮次找不到、上游没收到，各一句。detail 一律字符串。
_FEEDBACK_TURN_MISSING = "未找到对应的对话记录，无法提交反馈"
_FEEDBACK_UPSTREAM_ERROR = "反馈提交失败，请稍后重试"
# 读端点碰上数据库读不出来时的 503：不能把错误吞成 200 加空列表，
# 那会把数据库故障伪装成「没有记录」，页面分不清。
_SESSIONS_READ_ERROR = "暂时无法加载会话列表，请稍后重试"
_MESSAGES_READ_ERROR = "暂时无法加载会话记录，请稍后重试"
# 删会话：本地数据库出错回 503，此时上游一点没动，会话完好可重试。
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
        # 数据库读不出来：如实报 503。忽略的话页面会以为这个账号
        # 一场会话都没有。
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
    """删会话：先删本地，再删上游（维护者决定的顺序）。

    原有顺序是先删上游历史再删本地行：上游成功、本地失败时，会留下一个
    用户看得见、却删不掉的会话。新顺序保证：会话从用户眼前消失时，
    本地一定已经删掉了；上游的残留用户看不见，删失败只记日志。
    """
    await asyncio.to_thread(authorize_session, session_id, login_cookie)
    # 配置检查放在鉴权之后（同 /api/chat 的理由）。
    fastgpt = require_client()

    # (a) 先删本地行。数据库出错 → 503：这时上游一点没动，会话完好，
    # 用户可以稍后重试。
    try:
        outcome = await asyncio.to_thread(_delete_session_row, session_id, login_cookie)
    except SQLAlchemyError:
        logger.warning(
            "删除会话失败 session_id=%s：本地数据库异常", session_id, exc_info=True
        )
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE, _DELETE_DB_ERROR
        ) from None

    # (d) 走到这里会话必定从用户眼前消失：清掉 Redis 里半截的回答缓存。
    # 上面 503 那条路不清——会话还活着，半截内容要原样留着。
    await discard_reply(session_id)

    # (b) 本地行刚删掉、或者本来就没有（outcome == "missing"），都照样
    # 接着删上游。上游的删除接口对已删的会话是幂等的（delHistory 对
    # 不存在的会话回 404，delete_history 把 404 当成功），多叫一次没有
    # 副作用。「本来就没有」覆盖的是上次尝试留下的中间态：上次删掉了
    # 本地行、没删成上游（进程死在半路，或并发的两个删除请求一前一后），
    # 这次要是跳过，上游那份残留就永远没人清了。
    # (c) 上游删失败不再改响应：会话已经从用户眼前消失，回错误码只会让
    # 页面把一场已经不存在的会话显示成「删除失败」。异常文本自带
    # step/状态码/响应开头，记一行 warning，照样回 204。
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
    """用户按了停止：中止这一轮的上游任务。已经写出来的半截文字留着。

    先把停止记下来，再取消任务：这样即使这一轮还没开始（停止请求先到），
    后到的对话请求也会看到这个编号，不再开这一轮。
    """
    await asyncio.to_thread(authorize_session, session_id, login_cookie)

    turn_id = str(body.turn_id) if body is not None and body.turn_id is not None else ""
    if turn_id == "":
        # 页面没带编号就用当前这一轮的编号。
        turn_id = await current_turn_id(session_id)
    # 停止这一侧的日志行也带上轮次编号，跟对话那一侧的日志对得上。
    set_turn_context(turn_id)
    await request_stop(session_id, turn_id)

    task = registry.running.get(session_id)
    if not task:
        # 这一轮已经结束了，或者还没开始。不用改状态。
        return Response(status_code=status.HTTP_204_NO_CONTENT)

    # 告诉上游停下。v2 的停止是运行态标记，上游看到就收手；v1 只能靠断连接，
    # 那一招在 v2 上不管用。叫停在后台跑，不压这个接口的返回；wait=True
    # 让用户停完马上重试或接着问时，新一轮先等上游放开生成锁再开始，
    # 不然上游会回 chatIsGenerating（FastGPT v4.17.4 起有会话级生成锁）。
    ask_upstream_to_stop(session_id, wait=True)

    for running in task:
        running.cancel()
    # 等这一轮真的收尾（状态改成 aborted），页面随后读到的才是最终状态，
    # 不会读到还在写的中间状态。
    await asyncio.wait(task, timeout=2.0)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get("/api/sessions/{session_id}/partial")
async def read_session_partial(
    session_id: UUID,
    login_cookie: Annotated[str | None, Cookie(alias=COOKIE_NAME)] = None,
) -> PartialReplyResponse:
    """「还在写吗」——只回答这一个问题。

    Redis 里这场会话的状态是 streaming 才回 200（半截文字、轮次编号、
    提问）；其余一切情况（写完了/失败/被停/键不存在）一律 404，页面去
    读数据库。结局语义不再由这个接口承担：即时结局随流的 done 帧走，永久
    结局在库的 message.status 上（docs/CHAT_STREAM_PROTOCOL.md
    「刷新续传与断流恢复」一节，2026-11-05 维护者决定）。Redis 读不通照旧抛错（500）：
    那是「问不到服务器」，不是「没在写」，客户端靠状态码区分这两种。
    """
    # 端点改成 async def：读半截文字要 await 异步 Redis 客户端。
    # 鉴权那步（查数据库）仍丢进线程跑：authorize_session 里面就是
    # account_from_cookie + require_session，和原来的写法一致。
    await asyncio.to_thread(authorize_session, session_id, login_cookie)

    partial = await read_partial(session_id)
    if partial.status != STREAMING:
        raise HTTPException(status.HTTP_404_NOT_FOUND, _PARTIAL_NOT_STREAMING)
    return PartialReplyResponse(
        status=STREAMING,
        text=partial.text,
        turn_id=partial.turn_id,
        question=partial.question,
    )


@router.get("/api/sessions/{session_id}/messages")
async def read_session_messages(
    session_id: UUID,
    login_cookie: Annotated[str | None, Cookie(alias=COOKIE_NAME)] = None,
) -> HistoryResponse:
    """一场会话的完整线程：我们自己存的记录，加上正在写的这一轮。

    历史来自我们自己的表，不是 FastGPT：它清库、上游挂掉，页面照样看得见。
    旧会话第一次读到的时候，把上游那一份复制一份过来。
    """
    await asyncio.to_thread(authorize_session, session_id, login_cookie)

    try:
        stored = await asyncio.to_thread(chat_log.read_messages, session_id)
        if not stored:
            stored = await backfill_session(session_id)
    except SQLAlchemyError:
        # read_messages 的数据库错误现在如实上抛（见 chat_log.read_messages
        # 的 docstring）：这里捕获后回 503，不让数据库故障伪装成「空会话」。
        # 上游失败由 backfill_session 自己转成 502（HTTPException），
        # 不会被这个 except 截住。
        logger.warning("读取会话消息记录失败 session_id=%s", session_id, exc_info=True)
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE, _MESSAGES_READ_ERROR
        ) from None

    # read_partial 读 Redis 在上面数据库 try 块的外面：Redis 不通时
    # 整个接口回 500。这是维护者确认过的故意设计，与 /partial 端点同一
    # 语义——读不通就如实报错，让页面分清「服务器没有正在写的这一轮」
    # 和「问不到服务器」，不把读不通静默当成没有在写。依据见
    # reply_store.read_partial 的 docstring 和 docs/CHAT_STREAM_PROTOCOL.md。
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
    """把一轮的点赞/点踩送到上游并同步记进本地 message 表（docs/MESSAGE_ACTIONS.md）。

    上游按 dataId（就是我们的轮次编号）记在那条回答上；上游收到后再写本地表，
    确保上游失败（502）时本地不留不一致的状态。没有轮次编号、或者这场会话的
    表里没有这一轮，都是 404——映射不到上游的 dataId，发过去也不会生效。
    """
    await asyncio.to_thread(authorize_session, session_id, login_cookie)
    # 配置检查放在鉴权之后（同 /api/chat 的理由）。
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
    """删掉本地的会话行。三种结果，调用方分开对待。

    - "deleted"：行在，删掉了；
    - "missing"：行本来就没有（并发的重复删除，或上次尝试已删掉本地
      行），调用方仍要接着删上游；
    - 数据库错误：SQLAlchemyError 如实上抛，调用方回 503，上游一点不动。

    不用 require_session：它的 404 是「会话不存在」的端点语义，而这里
    「不存在」是幂等删除的正常结果，不是错误。鉴权在前面
    authorize_session 已经做过，这里再按账号对一遍是第二道保险——
    别人的会话碰都不碰。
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
        # 消息先删：它有外键指着这场会话。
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
