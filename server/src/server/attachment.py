"""对话附件校验、图片自动转码与缩略图生成、定长分块入库及轮次绑定管理。

设计约束：
- 单文件最大 500 MB（与上游 maxSize 及 Nginx 600m 对齐），单轮最多 3 个附件。
- 文件二进制按 4 MB 定长切块写入 attachment_chunk 表，避免单行大块 BYTEA 引发内存暴涨。
- 图片仅开放常规位图（JPEG、PNG、GIF、BMP、WebP）及 HEIC/HEIF（自动转码为 JPEG/PNG），
  拒绝 SVG；仅图片生成 320px WebP 缩略图并提供同源读取接口，文档仅展示胶囊。
"""

import asyncio
import logging
import mimetypes
from collections.abc import AsyncIterator, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from io import BytesIO
from pathlib import PurePosixPath
from typing import Literal
from uuid import UUID, uuid4

import pillow_heif
from fastapi import HTTPException, status
from PIL import Image, ImageOps, UnidentifiedImageError
from sqlalchemy import CursorResult, delete, select, update

from server.db import (
    ChatAttachment,
    ChatAttachmentChunk,
    ChatMessage,
    ChatSession,
    db_session,
)
from server.security import account_from_cookie
from server.turn_status import COMPLETED
from server.types import AttachmentItem
from server.upstream import FastGPT, UpstreamAttachment, is_authorized_chat_file_key

pillow_heif.register_heif_opener()

logger = logging.getLogger("server.attachment")

type AttachmentKind = Literal["image", "document"]

# 与上游 FastGPT 实例返回的 maxSize（500 MB）保持一致。
MAX_ATTACHMENT_BYTES = 500 * 1024 * 1024
MAX_ATTACHMENTS_PER_TURN = 3
CHUNK_BYTES = 4 * 1024 * 1024

# 图片解码与缩略图生成的安全阈值：限制单张位图体积与总像素数，防止解压炸弹耗尽内存。
MAX_IMAGE_BYTES = 80 * 1024 * 1024
MAX_IMAGE_PIXELS = 50_000_000
THUMBNAIL_MAX_SIDE = 320

# 悬空附件（已上传但未通过 /api/chat 绑定至任何轮次）的保留时长，超时由后台任务清理。
_UNCLAIMED_TTL = timedelta(hours=2)
# 上游对未归档对话文件设 1 小时过期；超过 50 分钟的未归档附件在发起对话前自动补传。
_UPSTREAM_TEMP_REFRESH_AGE = timedelta(minutes=50)

_MAX_FILENAME_CHARS = 200

IMAGE_EXTENSIONS: frozenset[str] = frozenset(
    {".jpg", ".jpeg", ".png", ".gif", ".bmp", ".webp", ".heic", ".heif"}
)

DOCUMENT_EXTENSIONS: frozenset[str] = frozenset(
    {
        ".txt",
        ".docx",
        ".csv",
        ".xlsx",
        ".pdf",
        ".md",
        ".html",
        ".pptx",
        ".ofd",
        ".doc",
        ".wps",
        ".docm",
        ".ppt",
        ".pps",
        ".pot",
        ".pptm",
        ".ppsx",
        ".ppsm",
        ".xls",
        ".xlsm",
        ".xlsb",
        ".odt",
        ".ods",
        ".odp",
        ".rtf",
        ".epub",
    }
)

_DOCUMENT_CONTENT_TYPES: dict[str, str] = {
    ".txt": "text/plain",
    ".md": "text/markdown",
    ".csv": "text/csv",
    ".html": "text/html",
    ".pdf": "application/pdf",
    ".rtf": "application/rtf",
    ".epub": "application/epub+zip",
    ".ofd": "application/ofd",
    ".doc": "application/msword",
    ".wps": "application/vnd.ms-works",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".docm": "application/vnd.ms-word.document.macroEnabled.12",
    ".xls": "application/vnd.ms-excel",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ".xlsm": "application/vnd.ms-excel.sheet.macroEnabled.12",
    ".xlsb": "application/vnd.ms-excel.sheet.binary.macroEnabled.12",
    ".ppt": "application/vnd.ms-powerpoint",
    ".pps": "application/vnd.ms-powerpoint",
    ".pot": "application/vnd.ms-powerpoint",
    ".pptx": (
        "application/vnd.openxmlformats-officedocument.presentationml.presentation"
    ),
    ".pptm": "application/vnd.ms-powerpoint.presentation.macroEnabled.12",
    ".ppsx": "application/vnd.openxmlformats-officedocument.presentationml.slideshow",
    ".ppsm": "application/vnd.ms-powerpoint.slideshow.macroEnabled.12",
    ".odt": "application/vnd.oasis.opendocument.text",
    ".ods": "application/vnd.oasis.opendocument.spreadsheet",
    ".odp": "application/vnd.oasis.opendocument.presentation",
}

_PIL_FORMAT_TO_MEDIA: dict[str, tuple[str, str]] = {
    "JPEG": ("image/jpeg", ".jpg"),
    "MPO": ("image/jpeg", ".jpg"),
    "PNG": ("image/png", ".png"),
    "GIF": ("image/gif", ".gif"),
    "BMP": ("image/bmp", ".bmp"),
    "WEBP": ("image/webp", ".webp"),
}


class AttachmentError(Exception):
    """附件格式、体积或归属不满足要求时抛出，携带对应的 HTTP 状态码与中文提示。"""

    def __init__(self, status_code: int, detail: str) -> None:
        self.status_code = status_code
        self.detail = detail
        super().__init__(detail)


@dataclass(frozen=True)
class PreparedImage:
    data: bytes
    content_type: str
    upload_filename: str
    thumbnail: bytes
    thumbnail_content_type: str


@dataclass(frozen=True)
class OwnedImageMeta:
    id: UUID
    content_type: str
    size_bytes: int
    thumbnail_content_type: str | None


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


def sanitize_filename(raw: str) -> tuple[str, str, AttachmentKind]:
    """清洗上传文件名并校验扩展名白名单，返回 (清洗后显示名, 小写扩展名, 附件分类)。"""
    cleaned = raw.replace("\\", "/").split("/")[-1]
    cleaned = "".join(ch for ch in cleaned if ord(ch) >= 32 and ch != "\x7f").strip()
    if not cleaned:
        raise AttachmentError(status.HTTP_400_BAD_REQUEST, "文件名不能为空")
    if cleaned.startswith("~$"):
        raise AttachmentError(
            status.HTTP_400_BAD_REQUEST, "不支持上传 Office 临时锁文件"
        )

    suffix = PurePosixPath(cleaned).suffix.lower()
    if suffix in IMAGE_EXTENSIONS:
        kind: AttachmentKind = "image"
    elif suffix in DOCUMENT_EXTENSIONS:
        kind = "document"
    else:
        raise AttachmentError(
            status.HTTP_400_BAD_REQUEST,
            "不支持的文件格式，请上传常规位图或支持的文档格式",
        )

    if len(cleaned) > _MAX_FILENAME_CHARS:
        stem_budget = max(1, _MAX_FILENAME_CHARS - len(suffix))
        stem = cleaned[: len(cleaned) - len(suffix)][:stem_budget]
        cleaned = f"{stem}{suffix}"
    return cleaned, suffix, kind


def document_content_type(ext: str, declared: str | None) -> str:
    """根据文档后缀确定发送给上游与保存入库的规范 MIME 类型。"""
    if ext in _DOCUMENT_CONTENT_TYPES:
        return _DOCUMENT_CONTENT_TYPES[ext]
    guessed, _ = mimetypes.guess_type(f"file{ext}")
    if guessed:
        return guessed
    if declared:
        base = declared.split(";")[0].strip().lower()
        if base and "/" in base:
            return base
    return "application/octet-stream"


def _has_alpha(image: Image.Image) -> bool:
    if image.mode in ("RGBA", "LA", "PA"):
        return True
    return image.mode == "P" and "transparency" in image.info


def _replace_ext(filename: str, new_ext: str) -> str:
    suffix = PurePosixPath(filename).suffix
    stem = filename[: len(filename) - len(suffix)] if suffix else filename
    return f"{stem or 'image'}{new_ext}"


def prepare_image(raw_bytes: bytes, display_name: str, ext: str) -> PreparedImage:
    """校验位图合法性、按需将 HEIC/HEIF 转码为 JPEG/PNG，并生成 320px WebP 缩略图。"""
    if len(raw_bytes) == 0:
        raise AttachmentError(status.HTTP_400_BAD_REQUEST, "上传的文件为空")
    if len(raw_bytes) > MAX_IMAGE_BYTES:
        raise AttachmentError(
            status.HTTP_413_CONTENT_TOO_LARGE, "单张图片大小不能超过 80 MB"
        )

    try:
        with Image.open(BytesIO(raw_bytes)) as image:
            fmt = (image.format or "").upper()
            if fmt not in _PIL_FORMAT_TO_MEDIA and fmt != "HEIF":
                raise AttachmentError(
                    status.HTTP_400_BAD_REQUEST,
                    "不支持的图片格式，仅支持 JPG、PNG、GIF、BMP、WebP 与 HEIC 格式",
                )
            if (
                image.width <= 0
                or image.height <= 0
                or image.width * image.height > MAX_IMAGE_PIXELS
            ):
                raise AttachmentError(
                    status.HTTP_400_BAD_REQUEST,
                    "图片分辨率过高，请上传不超过 5000 万像素的图片",
                )
            transposed = ImageOps.exif_transpose(image)
            alpha = _has_alpha(transposed)

            # 生成低分辨率缩略图（前端气泡与待发送区常显，体积仅数 KB 至二十余 KB）。
            thumb = transposed.copy()
            thumb = thumb.convert("RGBA" if alpha else "RGB")
            thumb.thumbnail(
                (THUMBNAIL_MAX_SIDE, THUMBNAIL_MAX_SIDE),
                Image.Resampling.LANCZOS,
            )
            thumb_out = BytesIO()
            thumb.save(thumb_out, format="WEBP", quality=80)
            thumbnail_bytes = thumb_out.getvalue()

            # HEIC/HEIF 不在上游默认白名单内且部分浏览器无法原生渲染，统一自动转码。
            if fmt == "HEIF" or ext in {".heic", ".heif"}:
                converted_out = BytesIO()
                if alpha:
                    transposed.convert("RGBA").save(
                        converted_out, format="PNG", optimize=True
                    )
                    return PreparedImage(
                        data=converted_out.getvalue(),
                        content_type="image/png",
                        upload_filename=_replace_ext(display_name, ".png"),
                        thumbnail=thumbnail_bytes,
                        thumbnail_content_type="image/webp",
                    )
                transposed.convert("RGB").save(
                    converted_out, format="JPEG", quality=92, optimize=True
                )
                return PreparedImage(
                    data=converted_out.getvalue(),
                    content_type="image/jpeg",
                    upload_filename=_replace_ext(display_name, ".jpg"),
                    thumbnail=thumbnail_bytes,
                    thumbnail_content_type="image/webp",
                )

            media_type, canonical_ext = _PIL_FORMAT_TO_MEDIA[fmt]
            upload_name = (
                display_name
                if ext == canonical_ext or (canonical_ext == ".jpg" and ext == ".jpeg")
                else _replace_ext(display_name, canonical_ext)
            )
            return PreparedImage(
                data=raw_bytes,
                content_type=media_type,
                upload_filename=upload_name,
                thumbnail=thumbnail_bytes,
                thumbnail_content_type="image/webp",
            )
    except AttachmentError:
        raise
    except (
        UnidentifiedImageError,
        Image.DecompressionBombError,
        OSError,
        ValueError,
    ) as error:
        raise AttachmentError(
            status.HTTP_400_BAD_REQUEST, "无法识别的图片文件，请上传有效的图片"
        ) from error


def attachment_item(
    *,
    attachment_id: UUID,
    name: str,
    kind: AttachmentKind,
    content_type: str,
    size_bytes: int,
) -> AttachmentItem:
    is_image = kind == "image"
    return AttachmentItem(
        id=attachment_id,
        name=name,
        kind=kind,
        content_type=content_type,
        size_bytes=size_bytes,
        thumbnail_url=f"/api/attachments/{attachment_id}/thumbnail"
        if is_image
        else None,
        preview_url=f"/api/attachments/{attachment_id}" if is_image else None,
    )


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
    attachment_id: UUID,
    login_cookie: str | None,
) -> OwnedImageMeta:
    """校验附件归属当前登录账号且为已完成上传的图片，返回轻量元数据（不加载二进制列）。"""
    with db_session() as session:
        account = account_from_cookie(session, login_cookie)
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
                ChatSession.account_id == account.id,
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
    attachment_id: UUID,
    login_cookie: str | None,
) -> tuple[bytes, str]:
    """校验图片附件归属并加载其低分辨率缩略图字节流与 MIME 类型。"""
    with db_session() as session:
        account = account_from_cookie(session, login_cookie)
        attachment = session.scalar(
            select(ChatAttachment)
            .join(ChatSession, ChatSession.id == ChatAttachment.session_id)
            .where(
                ChatAttachment.id == attachment_id,
                ChatSession.account_id == account.id,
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


def _load_candidate_records(
    session_id: UUID,
    retry_of: UUID | None,
    attachment_ids: Sequence[UUID],
) -> tuple[list[_AttachmentRecord], bool]:
    """读取待绑定附件元数据及被重试前序轮次是否已完成。"""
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

        previous_completed = False
        if retry_of is not None:
            prev_status = session.scalar(
                select(ChatMessage.status)
                .where(
                    ChatMessage.session_id == session_id,
                    ChatMessage.turn_id == retry_of,
                )
                .limit(1)
            )
            previous_completed = prev_status == COMPLETED
        return ordered, previous_completed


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
    attachment_ids: Sequence[UUID],
    fastgpt: FastGPT,
) -> tuple[list[UpstreamAttachment], list[AttachmentItem]]:
    """校验本轮引用的附件归属与状态，必要时补传即将过期的临时对象，返回上游与前端引用。"""
    if not attachment_ids:
        return [], []

    records, previous_completed = await asyncio.to_thread(
        _load_candidate_records, session_id, retry_of, attachment_ids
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
                _replace_ext(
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
