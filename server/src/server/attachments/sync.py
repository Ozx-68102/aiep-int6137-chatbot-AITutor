"""对话发起前的附件归属校验、过期临时对象补传及轮次绑定提交。"""

import asyncio
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import PurePosixPath
from uuid import UUID

from fastapi import HTTPException, status
from sqlalchemy import delete, select, update

from server.attachments.media import replace_ext
from server.attachments.models import AttachmentItem, AttachmentKind, attachment_item
from server.attachments.store import stream_attachment_range
from server.db import ChatAttachment, db_session
from server.upstream import FastGPT, UpstreamAttachment, is_authorized_chat_file_key

# 上游对未归档对话文件设 1 小时过期；超过 50 分钟的未归档附件在发起对话前自动补传。
_UPSTREAM_TEMP_REFRESH_AGE = timedelta(minutes=50)


@dataclass(frozen=True)
class _AttachmentRecord:
    id: UUID
    turn_id: UUID | None
    kind: AttachmentKind
    name: str
    content_type: str
    size_bytes: int
    upstream_key: str
    created_at: datetime


def _load_candidate_records(
    session_id: UUID,
    attachment_ids: Sequence[UUID],
) -> list[_AttachmentRecord]:
    """按调用方传入顺序读取待绑定附件元数据，校验均属于当前会话。"""
    with db_session() as session:
        rows = session.execute(
            select(
                ChatAttachment.id,
                ChatAttachment.turn_id,
                ChatAttachment.kind,
                ChatAttachment.name,
                ChatAttachment.content_type,
                ChatAttachment.size_bytes,
                ChatAttachment.upstream_key,
                ChatAttachment.created_at,
            ).where(
                ChatAttachment.session_id == session_id,
                ChatAttachment.id.in_(attachment_ids),
            )
        ).all()
        by_id: dict[UUID, _AttachmentRecord] = {}
        for row in rows:
            kind: AttachmentKind = "image" if row[2] == "image" else "document"
            by_id[row[0]] = _AttachmentRecord(
                id=row[0],
                turn_id=row[1],
                kind=kind,
                name=row[3],
                content_type=row[4],
                size_bytes=row[5],
                upstream_key=row[6],
                created_at=row[7],
            )
        ordered: list[_AttachmentRecord] = []
        for item_id in attachment_ids:
            found = by_id.get(item_id)
            if found is None:
                raise HTTPException(
                    status.HTTP_400_BAD_REQUEST, "所选附件不存在或不属于当前会话"
                )
            ordered.append(found)
        return ordered


def _update_upstream_key(attachment_id: UUID, upstream_key: str) -> None:
    with db_session() as session:
        session.execute(
            update(ChatAttachment)
            .where(ChatAttachment.id == attachment_id)
            .values(upstream_key=upstream_key, created_at=datetime.now(UTC))
        )


async def prepare_turn_attachments(
    *,
    session_id: UUID,
    turn_id: UUID,
    retry_of: UUID | None,
    previous_completed: bool = False,
    attachment_ids: Sequence[UUID],
    fastgpt: FastGPT,
) -> tuple[list[UpstreamAttachment], list[AttachmentItem]]:
    """校验本轮引用的附件归属与状态，必要时补传即将过期的临时对象，返回上游与前端引用。"""
    if not attachment_ids:
        return [], []

    records = await asyncio.to_thread(
        _load_candidate_records, session_id, attachment_ids
    )
    allowed_turns = {None, turn_id}
    if retry_of is not None:
        allowed_turns.add(retry_of)

    now = datetime.now(UTC)
    upstream_items: list[UpstreamAttachment] = []
    api_items: list[AttachmentItem] = []

    for rec in records:
        if rec.turn_id not in allowed_turns or rec.upstream_key == "":
            raise HTTPException(
                status.HTTP_400_BAD_REQUEST, "所选附件无效或已绑定至其他对话轮次"
            )
        if not is_authorized_chat_file_key(
            rec.upstream_key, fastgpt.app_id, session_id
        ):
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "附件存储标识校验未通过")

        key = rec.upstream_key
        created_at = (
            rec.created_at
            if rec.created_at.tzinfo is not None
            else rec.created_at.replace(tzinfo=UTC)
        )
        needs_reupload = (
            rec.turn_id is None or (rec.turn_id == retry_of and not previous_completed)
        ) and (now - created_at >= _UPSTREAM_TEMP_REFRESH_AGE)

        if needs_reupload:
            upload_name = (
                replace_ext(
                    rec.name, ".png" if rec.content_type == "image/png" else ".jpg"
                )
                if rec.kind == "image"
                and PurePosixPath(rec.name).suffix.lower() in {".heic", ".heif"}
                else rec.name
            )
            key = await fastgpt.upload_chat_file(
                chat_id=session_id,
                filename=upload_name,
                content_type=rec.content_type,
                size=rec.size_bytes,
                stream_range=lambda start, length, aid=rec.id: stream_attachment_range(
                    aid, start, length
                ),
            )
            await asyncio.to_thread(_update_upstream_key, rec.id, key)

        upstream_items.append(UpstreamAttachment(kind=rec.kind, name=rec.name, key=key))
        api_items.append(
            attachment_item(
                attachment_id=rec.id,
                name=rec.name,
                kind=rec.kind,
                content_type=rec.content_type,
                size_bytes=rec.size_bytes,
            )
        )
    return upstream_items, api_items


def commit_turn_attachments(
    *,
    session_id: UUID,
    turn_id: UUID,
    retry_of: UUID | None,
    attachment_ids: Sequence[UUID],
) -> None:
    """将本轮附件绑定至新 turn_id 并写入顺序；重试或编辑重发时删除被移除的旧附件。"""
    if not attachment_ids and retry_of is None:
        return
    with db_session() as session:
        for position, item_id in enumerate(attachment_ids):
            session.execute(
                update(ChatAttachment)
                .where(
                    ChatAttachment.id == item_id,
                    ChatAttachment.session_id == session_id,
                )
                .values(turn_id=turn_id, position=position)
            )
        if retry_of is not None and retry_of != turn_id:
            # 保留项已迁移至新 turn_id；仍指向 retry_of 的即为编辑时移除的旧附件。
            session.execute(
                delete(ChatAttachment)
                .where(
                    ChatAttachment.session_id == session_id,
                    ChatAttachment.turn_id == retry_of,
                )
                .execution_options(synchronize_session=False)
            )
