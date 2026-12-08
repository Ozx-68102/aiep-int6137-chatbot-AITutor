"""对话附件的数据库定长分块持久化、Range 流读取与未绑定过期清扫。"""

import asyncio
import logging
from collections.abc import AsyncIterator
from datetime import UTC, datetime, timedelta
from uuid import UUID, uuid4

from fastapi import HTTPException, status
from sqlalchemy import CursorResult, delete, select, update
from sqlalchemy.orm import Session

from server.attachments.models import (
    AttachmentError,
    AttachmentItem,
    AttachmentKind,
    OwnedImageMeta,
    attachment_item,
)
from server.db import ChatAttachment, ChatAttachmentChunk, ChatSession, db_session

logger = logging.getLogger("server.attachments.store")

# 文件二进制按 4 MB 定长切块写入 attachment_chunk 表，避免单行大块 BYTEA 引发内存暴涨。
CHUNK_BYTES = 4 * 1024 * 1024

# 已上传但未通过 /api/chat 绑定至任何轮次的附件保留时长，超时由后台任务清理。
_UNCLAIMED_TTL = timedelta(hours=2)


def save_complete_attachment(
    *,
    session_id: UUID,
    kind: AttachmentKind,
    name: str,
    content_type: str,
    data: bytes,
    upstream_key: str,
    thumbnail: bytes | None = None,
    thumbnail_content_type: str | None = None,
) -> AttachmentItem:
    """在单个数据库事务中写入完整附件元数据及 4 MB 定长分块（适用于已校验的图片）。"""
    attachment_id = uuid4()
    size_bytes = len(data)
    with db_session() as session:
        session.add(
            ChatAttachment(
                id=attachment_id,
                session_id=session_id,
                turn_id=None,
                position=0,
                kind=kind,
                name=name,
                content_type=content_type,
                size_bytes=size_bytes,
                upstream_key=upstream_key,
                thumbnail=thumbnail,
                thumbnail_content_type=thumbnail_content_type,
            )
        )
        session.flush()
        for seq, offset in enumerate(range(0, size_bytes, CHUNK_BYTES)):
            session.add(
                ChatAttachmentChunk(
                    attachment_id=attachment_id,
                    seq=seq,
                    data=data[offset : offset + CHUNK_BYTES],
                )
            )
    return attachment_item(
        attachment_id=attachment_id,
        name=name,
        kind=kind,
        content_type=content_type,
        size_bytes=size_bytes,
    )


def create_placeholder_attachment(
    *,
    session_id: UUID,
    kind: AttachmentKind,
    name: str,
    content_type: str,
) -> UUID:
    """为流式分块落库的大文档预先插入占位元数据行，返回新生成的附件 UUID。"""
    attachment_id = uuid4()
    with db_session() as session:
        session.add(
            ChatAttachment(
                id=attachment_id,
                session_id=session_id,
                turn_id=None,
                position=0,
                kind=kind,
                name=name,
                content_type=content_type,
                size_bytes=0,
                upstream_key="",
            )
        )
    return attachment_id


def append_attachment_chunk(attachment_id: UUID, seq: int, data: bytes) -> None:
    """追加写入单个 4 MB 附件分块。"""
    with db_session() as session:
        session.add(
            ChatAttachmentChunk(
                attachment_id=attachment_id,
                seq=seq,
                data=data,
            )
        )


def finalize_attachment(
    *,
    attachment_id: UUID,
    name: str,
    kind: AttachmentKind,
    content_type: str,
    size_bytes: int,
    upstream_key: str,
) -> AttachmentItem:
    """文档流式上传至上游成功后，写入最终字节数与上游对象键。"""
    with db_session() as session:
        session.execute(
            update(ChatAttachment)
            .where(ChatAttachment.id == attachment_id)
            .values(size_bytes=size_bytes, upstream_key=upstream_key)
        )
    return attachment_item(
        attachment_id=attachment_id,
        name=name,
        kind=kind,
        content_type=content_type,
        size_bytes=size_bytes,
    )


def delete_attachment(attachment_id: UUID) -> None:
    """删除指定附件（关联的 attachment_chunk 分块通过外键级联删除自动清除）。"""
    try:
        with db_session() as session:
            session.execute(
                delete(ChatAttachment)
                .where(ChatAttachment.id == attachment_id)
                .execution_options(synchronize_session=False)
            )
    except Exception:
        logger.warning(
            "清理附件记录失败 attachment_id=%s", attachment_id, exc_info=True
        )


def read_single_chunk(attachment_id: UUID, seq: int) -> bytes | None:
    """按附件 ID 与分块序号读取单块字节流。"""
    with db_session() as session:
        return session.scalar(
            select(ChatAttachmentChunk.data).where(
                ChatAttachmentChunk.attachment_id == attachment_id,
                ChatAttachmentChunk.seq == seq,
            )
        )


async def stream_attachment_range(
    attachment_id: UUID,
    start: int,
    length: int,
) -> AsyncIterator[bytes]:
    """从数据库定长分块表中按偏移与长度异步流式产出数据，内存仅驻留单个 4 MB 分块。"""
    if length <= 0:
        return
    remaining = length
    seq = start // CHUNK_BYTES
    offset_in_chunk = start % CHUNK_BYTES
    while remaining > 0:
        chunk = await asyncio.to_thread(read_single_chunk, attachment_id, seq)
        if chunk is None or offset_in_chunk >= len(chunk):
            raise AttachmentError(
                status.HTTP_500_INTERNAL_SERVER_ERROR, "附件内容分块不完整"
            )
        piece = chunk[offset_in_chunk : offset_in_chunk + remaining]
        if not piece:
            raise AttachmentError(
                status.HTTP_500_INTERNAL_SERVER_ERROR, "附件内容读取异常"
            )
        yield piece
        remaining -= len(piece)
        seq += 1
        offset_in_chunk = 0


def read_owned_image_meta(
    session: Session,
    attachment_id: UUID,
    account_id: UUID,
) -> OwnedImageMeta:
    """校验附件归属指定账号且为已完成上传的图片，返回轻量元数据（不加载二进制列）。"""
    row = session.execute(
        select(
            ChatAttachment.id,
            ChatAttachment.kind,
            ChatAttachment.content_type,
            ChatAttachment.size_bytes,
            ChatAttachment.thumbnail_content_type,
        )
        .join(ChatSession, ChatSession.id == ChatAttachment.session_id)
        .where(
            ChatAttachment.id == attachment_id,
            ChatSession.account_id == account_id,
            ChatAttachment.upstream_key != "",
        )
    ).first()
    if row is None or row[1] != "image":
        raise HTTPException(status.HTTP_404_NOT_FOUND, "未找到对应的图片附件")
    return OwnedImageMeta(
        id=row[0],
        content_type=row[2],
        size_bytes=row[3],
        thumbnail_content_type=row[4],
    )


def read_owned_image_thumbnail(
    session: Session,
    attachment_id: UUID,
    account_id: UUID,
) -> tuple[bytes, str]:
    """校验图片附件归属指定账号并加载其低分辨率缩略图字节流与 MIME 类型。"""
    attachment = session.scalar(
        select(ChatAttachment)
        .join(ChatSession, ChatSession.id == ChatAttachment.session_id)
        .where(
            ChatAttachment.id == attachment_id,
            ChatSession.account_id == account_id,
            ChatAttachment.kind == "image",
            ChatAttachment.upstream_key != "",
        )
    )
    if attachment is None or attachment.thumbnail is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "未找到对应的图片缩略图")
    return (
        attachment.thumbnail,
        attachment.thumbnail_content_type or "image/webp",
    )


def sweep_unclaimed_attachments() -> int:
    """清理上传超过 2 小时仍未绑定至任何对话轮次的残留附件记录，返回清理条数。"""
    deadline = datetime.now(UTC) - _UNCLAIMED_TTL
    with db_session() as session:
        result = session.execute(
            delete(ChatAttachment)
            .where(
                ChatAttachment.turn_id.is_(None),
                ChatAttachment.created_at <= deadline,
            )
            .execution_options(synchronize_session=False)
        )
        return int(
            result.rowcount
            if isinstance(result, CursorResult) and result.rowcount
            else 0
        )
