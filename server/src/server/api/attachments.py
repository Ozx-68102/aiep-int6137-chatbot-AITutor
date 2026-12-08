"""对话附件上传与图片鉴权读取路由。

- POST /api/sessions/{session_id}/attachments：流式读取原始二进制文件请求体
  （文件名经查询参数传入），前置完成登录鉴权与大小校验，避免向 /tmp 写入大体积临时文件；
- GET /api/attachments/{attachment_id}/thumbnail：读取所属账号的图片低分辨率缩略图；
- GET /api/attachments/{attachment_id}：按 4 MB 分块流式读取所属账号的完整原图。
"""

import asyncio
import logging
from collections.abc import AsyncIterator
from typing import Annotated
from uuid import UUID

from fastapi import (
    APIRouter,
    Cookie,
    Header,
    HTTPException,
    Query,
    Request,
    Response,
    status,
)
from fastapi.responses import StreamingResponse
from starlette.requests import ClientDisconnect

from server import attachments as attachment_store
from server.api.schemas import AttachmentItem
from server.attachments import AttachmentError, OwnedImageMeta
from server.auth import COOKIE_NAME, account_from_cookie, authorize_session
from server.db import db_session
from server.upstream import FastGPTUploadError, require_client

logger = logging.getLogger("server.api.attachments")

router = APIRouter()

_MEMORY_SLICE_BYTES = 1024 * 1024


def _parse_content_length(raw: str | None) -> int | None:
    if raw is None or raw.strip() == "":
        return None
    try:
        parsed = int(raw.strip())
    except ValueError:
        return None
    return parsed if parsed >= 0 else None


def _raise_upstream_upload_error(error: FastGPTUploadError) -> HTTPException:
    if error.reason == "type_mismatch":
        return HTTPException(
            status.HTTP_400_BAD_REQUEST,
            "文件内容与扩展名不匹配，请上传有效的文件",
        )
    if error.reason == "invalid_type":
        return HTTPException(status.HTTP_400_BAD_REQUEST, "不支持的文件格式")
    if error.reason == "empty_file":
        return HTTPException(status.HTTP_400_BAD_REQUEST, "上传的文件为空")
    if error.reason == "too_large":
        return HTTPException(
            status.HTTP_413_CONTENT_TOO_LARGE,
            "单个文件大小不能超过 500 MB",
        )
    if error.reason == "disabled":
        return HTTPException(
            status.HTTP_400_BAD_REQUEST,
            "当前对话应用未开启该类型文件上传",
        )
    logger.warning("上传文件至 FastGPT 失败：%s", error)
    return HTTPException(
        status.HTTP_502_BAD_GATEWAY,
        "文件上传服务暂时不可用，请稍后重试",
    )


def _memory_range_stream(data: bytes, start: int, length: int) -> AsyncIterator[bytes]:
    async def _gen() -> AsyncIterator[bytes]:
        end = min(len(data), start + length)
        for offset in range(start, end, _MEMORY_SLICE_BYTES):
            yield data[offset : min(end, offset + _MEMORY_SLICE_BYTES)]

    return _gen()


def _etag_matches(if_none_match: str | None, etag: str) -> bool:
    if if_none_match is None:
        return False
    if if_none_match.strip() == "*":
        return True
    target = _strip_etag(etag)
    return any(_strip_etag(item) == target for item in if_none_match.split(","))


def _strip_etag(value: str) -> str:
    value = value.strip()
    if value[:2].upper() == "W/":
        value = value[2:].strip()
    return value.strip('"')


def _owned_image_meta(attachment_id: UUID, login_cookie: str | None) -> OwnedImageMeta:
    with db_session() as session:
        account = account_from_cookie(session, login_cookie)
        return attachment_store.read_owned_image_meta(
            session, attachment_id, account.id
        )


def _owned_image_thumbnail(
    attachment_id: UUID, login_cookie: str | None
) -> tuple[bytes, str]:
    with db_session() as session:
        account = account_from_cookie(session, login_cookie)
        return attachment_store.read_owned_image_thumbnail(
            session, attachment_id, account.id
        )


@router.post("/api/sessions/{session_id}/attachments")
async def upload_session_attachment(
    session_id: UUID,
    request: Request,
    filename: Annotated[str, Query(min_length=1, max_length=512)],
    login_cookie: Annotated[str | None, Cookie(alias=COOKIE_NAME)] = None,
) -> AttachmentItem:
    await asyncio.to_thread(authorize_session, session_id, login_cookie)
    fastgpt = require_client()

    try:
        display_name, ext, kind = attachment_store.sanitize_filename(filename)
    except AttachmentError as error:
        raise HTTPException(error.status_code, error.detail) from None

    declared_length = _parse_content_length(request.headers.get("content-length"))
    if declared_length == 0:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "上传的文件为空")
    if (
        kind == "image"
        and declared_length is not None
        and declared_length > attachment_store.MAX_IMAGE_BYTES
    ):
        raise HTTPException(
            status.HTTP_413_CONTENT_TOO_LARGE, "单张图片大小不能超过 80 MB"
        )
    if (
        declared_length is not None
        and declared_length > attachment_store.MAX_ATTACHMENT_BYTES
    ):
        raise HTTPException(
            status.HTTP_413_CONTENT_TOO_LARGE, "单个文件大小不能超过 500 MB"
        )

    if kind == "image":
        raw_buf = bytearray()
        try:
            async for piece in request.stream():
                if not piece:
                    continue
                raw_buf.extend(piece)
                if len(raw_buf) > attachment_store.MAX_IMAGE_BYTES:
                    raise HTTPException(
                        status.HTTP_413_CONTENT_TOO_LARGE,
                        "单张图片大小不能超过 80 MB",
                    )
        except ClientDisconnect:
            raise HTTPException(499, "客户端已取消上传") from None

        try:
            prepared = await asyncio.to_thread(
                attachment_store.prepare_image, bytes(raw_buf), display_name, ext
            )
        except AttachmentError as error:
            raise HTTPException(error.status_code, error.detail) from None
        raw_buf.clear()

        try:
            upstream_key = await fastgpt.upload_chat_file(
                chat_id=session_id,
                filename=prepared.upload_filename,
                content_type=prepared.content_type,
                size=len(prepared.data),
                stream_range=lambda start, length: _memory_range_stream(
                    prepared.data, start, length
                ),
            )
        except FastGPTUploadError as error:
            raise _raise_upstream_upload_error(error) from None

        return await asyncio.to_thread(
            attachment_store.save_complete_attachment,
            session_id=session_id,
            kind="image",
            name=display_name,
            content_type=prepared.content_type,
            data=prepared.data,
            upstream_key=upstream_key,
            thumbnail=prepared.thumbnail,
            thumbnail_content_type=prepared.thumbnail_content_type,
        )

    # 文档上传路径：按 4 MB 定长分块流式写入 PostgreSQL，再流式或分片转发至上游。
    content_type = attachment_store.document_content_type(
        ext, request.headers.get("content-type")
    )
    attachment_id = await asyncio.to_thread(
        attachment_store.create_placeholder_attachment,
        session_id=session_id,
        kind="document",
        name=display_name,
        content_type=content_type,
    )
    try:
        chunk_buf = bytearray()
        total_bytes = 0
        seq = 0
        try:
            async for piece in request.stream():
                if not piece:
                    continue
                total_bytes += len(piece)
                if total_bytes > attachment_store.MAX_ATTACHMENT_BYTES:
                    raise AttachmentError(
                        status.HTTP_413_CONTENT_TOO_LARGE,
                        "单个文件大小不能超过 500 MB",
                    )
                chunk_buf.extend(piece)
                while len(chunk_buf) >= attachment_store.CHUNK_BYTES:
                    block = bytes(chunk_buf[: attachment_store.CHUNK_BYTES])
                    del chunk_buf[: attachment_store.CHUNK_BYTES]
                    await asyncio.to_thread(
                        attachment_store.append_attachment_chunk,
                        attachment_id,
                        seq,
                        block,
                    )
                    seq += 1
        except ClientDisconnect:
            raise AttachmentError(499, "客户端已取消上传") from None

        if total_bytes == 0:
            raise AttachmentError(status.HTTP_400_BAD_REQUEST, "上传的文件为空")
        if chunk_buf:
            await asyncio.to_thread(
                attachment_store.append_attachment_chunk,
                attachment_id,
                seq,
                bytes(chunk_buf),
            )
            chunk_buf.clear()

        try:
            upstream_key = await fastgpt.upload_chat_file(
                chat_id=session_id,
                filename=display_name,
                content_type=content_type,
                size=total_bytes,
                stream_range=lambda start, length: (
                    attachment_store.stream_attachment_range(
                        attachment_id, start, length
                    )
                ),
            )
        except FastGPTUploadError as error:
            raise _raise_upstream_upload_error(error) from None

        return await asyncio.to_thread(
            attachment_store.finalize_attachment,
            attachment_id=attachment_id,
            name=display_name,
            kind="document",
            content_type=content_type,
            size_bytes=total_bytes,
            upstream_key=upstream_key,
        )
    except AttachmentError as error:
        await asyncio.to_thread(attachment_store.delete_attachment, attachment_id)
        raise HTTPException(error.status_code, error.detail) from None
    except BaseException:
        await asyncio.to_thread(attachment_store.delete_attachment, attachment_id)
        raise


@router.get("/api/attachments/{attachment_id}/thumbnail")
async def read_attachment_thumbnail(
    attachment_id: UUID,
    login_cookie: Annotated[str | None, Cookie(alias=COOKIE_NAME)] = None,
    if_none_match: Annotated[str | None, Header(alias="If-None-Match")] = None,
) -> Response:
    meta = await asyncio.to_thread(_owned_image_meta, attachment_id, login_cookie)
    etag = f'"{meta.id.hex}-thumb"'
    if _etag_matches(if_none_match, etag):
        return Response(
            status_code=status.HTTP_304_NOT_MODIFIED,
            headers={"ETag": etag},
        )
    data, media_type = await asyncio.to_thread(
        _owned_image_thumbnail, attachment_id, login_cookie
    )
    return Response(
        content=data,
        media_type=media_type,
        headers={
            "Cache-Control": "private, max-age=86400",
            "ETag": etag,
            "Content-Disposition": "inline",
        },
    )


@router.get("/api/attachments/{attachment_id}")
async def read_attachment_image(
    attachment_id: UUID,
    login_cookie: Annotated[str | None, Cookie(alias=COOKIE_NAME)] = None,
    if_none_match: Annotated[str | None, Header(alias="If-None-Match")] = None,
) -> Response:
    meta = await asyncio.to_thread(_owned_image_meta, attachment_id, login_cookie)
    etag = f'"{meta.id.hex}"'
    if _etag_matches(if_none_match, etag):
        return Response(
            status_code=status.HTTP_304_NOT_MODIFIED,
            headers={"ETag": etag},
        )
    return StreamingResponse(
        attachment_store.stream_attachment_range(meta.id, 0, meta.size_bytes),
        media_type=meta.content_type,
        headers={
            "Cache-Control": "private, max-age=86400",
            "ETag": etag,
            "Content-Length": str(meta.size_bytes),
            "Content-Disposition": "inline",
        },
    )
