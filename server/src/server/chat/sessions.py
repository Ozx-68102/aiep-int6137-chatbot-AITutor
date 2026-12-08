"""会话列表查询与本地会话记录删除操作。

供会话路由（api/sessions.py）与聊天端登录响应组装（api/auth.py）共用，
消除路由模块之间的横向依赖。
"""

from datetime import datetime
from typing import Literal
from uuid import UUID

from sqlalchemy import delete, func, select
from sqlalchemy.orm import Session

from server.chat.models import SessionItem
from server.db import ChatAttachment, ChatMessage, ChatSession


def last_message_at(session: Session, session_id: UUID) -> datetime | None:
    return session.scalar(
        select(func.max(ChatMessage.created_at)).where(
            ChatMessage.session_id == session_id
        )
    )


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


def session_items(session: Session, account_id: UUID) -> list[SessionItem]:
    rows = session.execute(
        select(ChatSession, func.max(ChatMessage.created_at))
        .outerjoin(ChatMessage, ChatMessage.session_id == ChatSession.id)
        .where(ChatSession.account_id == account_id)
        .group_by(ChatSession.id)
        .order_by(ChatSession.created_at)
    ).all()
    return [session_item(item, last_message_at=latest_at) for item, latest_at in rows]


def delete_session_rows(
    session: Session,
    session_id: UUID,
    account_id: UUID,
) -> Literal["deleted", "missing"]:
    """删除账号名下的指定本地会话及关联附件与消息记录。

    - "deleted"：目标会话存在且已完成删除；
    - "missing"：本地会话已不存在（并发重复删除或前次已删本地），仍需继续清理上游；
    - SQLAlchemyError：数据库异常原样上抛，由路由层返回 503 且不触碰上游历史。
    """
    chat_session = session.scalar(
        select(ChatSession).where(
            ChatSession.id == session_id,
            ChatSession.account_id == account_id,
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
