"""本地持久化的会话消息记录读写模块。

上游 FastGPT 的历史记录仅反映工作流执行副产物（上游清理数据时即丢失，且被中止的
轮次可能仅残留用户提问行）。本模块维护本地 message 表作为前端展示的数据源。

模块职责边界：
- 模型上下文：由 FastGPT 根据传入的 chatId 自行拼接最近历史轮次。
- 前端历史展示：统一以本地 message 表为准。
"""

import logging
from collections.abc import Callable
from dataclasses import dataclass
from typing import Literal, cast
from uuid import UUID, uuid4

from sqlalchemy import CursorResult, delete, func, select, update
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from server.attachments import AttachmentItem, AttachmentKind, attachment_item
from server.chat.status import ABORTED, COMPLETED, FAILED, STREAMING
from server.db import ChatAttachment, ChatMessage, db_session
from server.upstream import ChatRecord

logger = logging.getLogger("server.chat.messages")

ROLE_USER = "user"
ROLE_ASSISTANT = "assistant"
type FeedbackValue = Literal["good", "bad"]


@dataclass(frozen=True)
class StoredMessage:
    id: str
    turn_id: str
    role: Literal["user", "assistant"]
    text: str
    status: str
    # 会话内的递增消息序号，供诊断工具（server.chat.dump）按序对齐输出。
    seq: int
    feedback: FeedbackValue | None = None
    attachments: tuple[AttachmentItem, ...] = ()


@dataclass(frozen=True)
class StoredRound:
    """单轮问答记录。answer 为 None 表示该轮仅包含用户提问而无助手回复。"""

    turn_id: UUID
    question: str
    answer: str | None
    status: str


def begin_round(session_id: UUID, turn_id: UUID, question: str) -> bool:
    """记录新轮次开始，返回提问与助手占位记录是否成功写入数据库。

    预先写入用户提问行与状态为 streaming 的助手空占位行：若服务进程在流式生成
    中途异常退出，该轮次将保留 streaming 状态，供后续启动核对或上游归档核对识别。

    调用方需保留返回值：若初始写入失败，轮次结束时的 finish_round 将无法匹配到
    待更新行，日志摘要（turn_summary）需据此如实记录 db_written=no。
    """

    def action(session: Session) -> None:
        _delete_turn_rows(session, session_id, turn_id)
        base = _next_seq(session, session_id)
        session.add(
            ChatMessage(
                session_id=session_id,
                turn_id=turn_id,
                role=ROLE_USER,
                text=question,
                status=STREAMING,
                seq=base,
            )
        )
        session.add(
            ChatMessage(
                session_id=session_id,
                turn_id=turn_id,
                role=ROLE_ASSISTANT,
                text="",
                status=STREAMING,
                seq=base + 1,
            )
        )

    return _write("begin_round", session_id, action)


def finish_round(session_id: UUID, turn_id: UUID, text: str, status: str) -> bool:
    """在轮次结束时更新最终状态与助手回复文本，返回是否成功持久化写入。

    仅凭数据库事务提交成功不足以确认本轮已入库：若轮次开始时初始写入失败
    （begin_round 返回 False，未创建占位行），本函数的查询更新将匹配不到任何记录，
    但空事务仍会正常提交。此处将匹配行数为 0 的情况一并判定为未写入，避免日志摘要
    在数据库无该轮记录时误报 db_written=yes。
    """
    matched = 0

    def action(session: Session) -> None:
        nonlocal matched
        rows = _turn_rows(session, session_id, turn_id)
        matched = len(rows)
        for row in rows:
            row.status = status
            if row.role == ROLE_ASSISTANT:
                row.text = text

    written = _write("finish_round", session_id, action)
    if written and matched == 0:
        logger.warning(
            "未找到待更新的轮次记录（可能初始写入未成功） session_id=%s turn_id=%s",
            session_id,
            turn_id,
        )
        return False
    return written


def delete_round(session_id: UUID, turn_id: UUID) -> None:
    """删除指定轮次的本地消息记录（重试发送时与上游历史清理同步执行）。"""

    def action(session: Session) -> None:
        _delete_turn_rows(session, session_id, turn_id)

    _write("delete_round", session_id, action)


def set_feedback(
    session_id: UUID,
    turn_id: UUID,
    feedback: FeedbackValue | None,
) -> None:
    """写入或清除指定轮次助手回复的反馈评价（点赞或点踩）。"""

    def action(session: Session) -> None:
        session.execute(
            update(ChatMessage)
            .where(
                ChatMessage.session_id == session_id,
                ChatMessage.turn_id == turn_id,
                ChatMessage.role == ROLE_ASSISTANT,
            )
            .values(feedback=feedback)
        )

    _write("set_feedback", session_id, action)


def delete_session_messages(session_id: UUID) -> None:
    """删除指定会话下的全部本地消息记录。"""

    def action(session: Session) -> None:
        session.execute(delete(ChatMessage).where(ChatMessage.session_id == session_id))

    _write("delete_session_messages", session_id, action)


def fail_stuck_rounds() -> int:
    """服务启动状态核对：将 message 表中所有残留的 streaming 记录批量更新为 failed。

    基于单进程部署前提（详见 docs/CHAT_STREAM_PROTOCOL.md「单进程前提」一节），
    服务进程启动时不存在正在执行的流式轮次，表中状态仍为 streaming 的记录均为
    上次服务进程异常退出前未能完成收尾的轮次。读取路径（history.merge_current_turn）
    同样会对这类记录做降级展示，本函数在启动阶段一次性修正数据库持久化状态。
    返回受影响的行数；写入失败时仅记录警告日志。
    """
    try:
        with db_session() as session:
            result = cast(
                CursorResult,
                session.execute(
                    update(ChatMessage)
                    .where(ChatMessage.status == STREAMING)
                    .values(status=FAILED)
                ),
            )
            return int(result.rowcount or 0)
    except SQLAlchemyError:
        logger.warning("启动状态修正失败，残留的 streaming 记录未更新", exc_info=True)
        return 0


def read_messages(session_id: UUID) -> list[StoredMessage]:
    """按序号升序读取指定会话的全部本地消息记录，数据库异常原样向上抛出。

    本函数服务于 HTTP 历史读取路径（GET messages 以及 history.backfill_session
    回填后的重读），SQLAlchemyError 由路由层捕获并转换为 HTTP 503。此处不可吞没
    异常并返回空列表，否则路由层会返回 HTTP 200 与空数组，使客户端无法区分数据库
    故障与空会话。这与下方 _write 在流式轮次中容忍持久化写入失败（降级为仅依赖
    上游历史回填数据源）的设计方向不同。
    """
    with db_session() as session:
        rows = session.scalars(
            select(ChatMessage)
            .where(ChatMessage.session_id == session_id)
            .order_by(ChatMessage.seq)
        ).all()
        attachment_rows = session.execute(
            select(
                ChatAttachment.id,
                ChatAttachment.turn_id,
                ChatAttachment.kind,
                ChatAttachment.name,
                ChatAttachment.content_type,
                ChatAttachment.size_bytes,
            )
            .where(
                ChatAttachment.session_id == session_id,
                ChatAttachment.turn_id.is_not(None),
                ChatAttachment.upstream_key != "",
            )
            .order_by(ChatAttachment.position, ChatAttachment.created_at)
        ).all()
        by_turn: dict[str, list[AttachmentItem]] = {}
        for att_id, att_turn, att_kind, att_name, att_type, att_size in attachment_rows:
            if att_turn is None:
                continue
            kind: AttachmentKind = "image" if att_kind == "image" else "document"
            by_turn.setdefault(str(att_turn), []).append(
                attachment_item(
                    attachment_id=att_id,
                    name=att_name,
                    kind=kind,
                    content_type=att_type,
                    size_bytes=att_size,
                )
            )
        # 在 SQLAlchemy Session 关闭前提取属性构造值对象，避免会话关闭后访问属性报错。
        return [
            StoredMessage(
                id=str(row.id),
                turn_id=str(row.turn_id),
                role=ROLE_USER if row.role == ROLE_USER else ROLE_ASSISTANT,
                text=row.text,
                status=row.status,
                seq=row.seq,
                feedback=_feedback_of(row.feedback),
                attachments=(
                    tuple(by_turn.get(str(row.turn_id), ()))
                    if row.role == ROLE_USER
                    else ()
                ),
            )
            for row in rows
        ]


def has_turn(session_id: UUID, turn_id: UUID) -> bool:
    """检查指定会话在本地表中是否存在该轮次记录（供消息反馈端点校验）。

    数据库读取异常时按未找到处理，由调用方返回 HTTP 404，避免在本地无法确认轮次
    归属时向上游转发反馈请求；需要原样上抛数据库异常的读取路径见 read_messages。
    """
    try:
        with db_session() as session:
            found = session.scalar(
                select(ChatMessage.id)
                .where(
                    ChatMessage.session_id == session_id,
                    ChatMessage.turn_id == turn_id,
                )
                .limit(1)
            )
            return found is not None
    except SQLAlchemyError:
        logger.warning(
            "查询轮次记录失败 session_id=%s turn_id=%s",
            session_id,
            turn_id,
            exc_info=True,
        )
        return False


def is_round_completed(session_id: UUID, turn_id: UUID) -> bool:
    """检查指定轮次在本地 message 表中的状态是否为 completed（供重试附件补传判断）。"""
    with db_session() as session:
        prev_status = session.scalar(
            select(ChatMessage.status)
            .where(
                ChatMessage.session_id == session_id,
                ChatMessage.turn_id == turn_id,
            )
            .limit(1)
        )
        return prev_status == COMPLETED


def backfill(session_id: UUID, rounds: list[StoredRound]) -> bool:
    """将上游历史轮次批量回填至本地 message 表，返回是否成功写入数据库。

    存量旧会话首次被读取时尚无本地记录，通过本函数回填后即统一以本地表为准。
    调用方须检查返回值：若回填写入失败，不可继续按空表返回空历史列表，以免将数据库
    写入故障掩盖为空会话。
    """

    def action(session: Session) -> None:
        if _has_rows(session, session_id):
            # 若该会话已存在本地消息记录（例如并发产生了新轮次），则跳过回填。
            return
        seq = _next_seq(session, session_id)
        for item in rounds:
            session.add(
                ChatMessage(
                    session_id=session_id,
                    turn_id=item.turn_id,
                    role=ROLE_USER,
                    text=item.question,
                    status=item.status,
                    seq=seq,
                )
            )
            seq += 1
            if item.answer is not None:
                session.add(
                    ChatMessage(
                        session_id=session_id,
                        turn_id=item.turn_id,
                        role=ROLE_ASSISTANT,
                        text=item.answer,
                        status=item.status,
                        seq=seq,
                    )
                )
                seq += 1

    return _write("backfill", session_id, action)


def rounds_from_records(records: list[ChatRecord]) -> list[StoredRound]:
    """将上游扁平消息列表按先后顺序配对整理为问答轮次列表。

    上游历史中，助手回复的记录 ID 即本服务请求时传入的 responseChatItemId（轮次编号），
    用户提问则带有上游生成的记录 ID；本函数按顺序将相邻的提问与回复配对为单轮记录。
    """
    rounds: list[StoredRound] = []
    question = ""
    has_question = False
    for record in records:
        if record.role == "user":
            question = record.text
            has_question = True
            continue
        rounds.append(
            StoredRound(
                turn_id=_turn_id_of(record.id),
                question=question if has_question else "",
                answer=record.text,
                status=COMPLETED,
            )
        )
        question = ""
        has_question = False

    if has_question:
        # 末尾仅有用户提问而无助手回复，表示该轮次在生成回复前已被中止。
        rounds.append(
            StoredRound(
                turn_id=uuid4(),
                question=question,
                answer=None,
                status=ABORTED,
            )
        )
    return rounds


def _turn_id_of(record_id: str) -> UUID:
    """将上游回复记录 ID 解析为轮次 UUID；若非合法 UUID 格式则生成新 UUID。"""
    try:
        return UUID(record_id)
    except ValueError:
        return uuid4()


def _feedback_of(value: str | None) -> FeedbackValue | None:
    if value == "good":
        return "good"
    if value == "bad":
        return "bad"
    return None


def _write(
    operation: str,
    session_id: UUID,
    action: Callable[[Session], None],
) -> bool:
    """执行本地消息表写入事务并捕获数据库异常，避免因本地归档写入失败中断主对话流程。

    返回事务是否成功提交，供日志摘要行等需要感知持久化状态的调用方使用。
    """
    try:
        with db_session() as session:
            action(session)
        return True
    except SQLAlchemyError:
        logger.warning(
            "写入会话记录失败 operation=%s session_id=%s",
            operation,
            session_id,
            exc_info=True,
        )
        return False


def _has_rows(session: Session, session_id: UUID) -> bool:
    found = session.scalar(
        select(ChatMessage.id).where(ChatMessage.session_id == session_id).limit(1)
    )
    return found is not None


def _next_seq(session: Session, session_id: UUID) -> int:
    current: int | None = session.scalar(
        select(func.max(ChatMessage.seq)).where(ChatMessage.session_id == session_id)
    )
    return 0 if current is None else int(current) + 1


def _turn_rows(session: Session, session_id: UUID, turn_id: UUID) -> list[ChatMessage]:
    return list(
        session.scalars(
            select(ChatMessage).where(
                ChatMessage.session_id == session_id,
                ChatMessage.turn_id == turn_id,
            )
        )
    )


def _delete_turn_rows(session: Session, session_id: UUID, turn_id: UUID) -> None:
    session.execute(
        delete(ChatMessage).where(
            ChatMessage.session_id == session_id,
            ChatMessage.turn_id == turn_id,
        )
    )
