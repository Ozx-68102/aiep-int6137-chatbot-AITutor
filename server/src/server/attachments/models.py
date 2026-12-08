"""对话附件领域模型与异常定义。"""

from dataclasses import dataclass
from typing import Literal
from uuid import UUID

from pydantic import BaseModel

type AttachmentKind = Literal["image", "document"]


class AttachmentItem(BaseModel):
    """会话消息及上传接口返回的附件轻量元数据模型（不含上游对象键与二进制内容）。"""

    id: UUID
    name: str
    kind: Literal["image", "document"]
    content_type: str
    size_bytes: int
    thumbnail_url: str | None = None
    preview_url: str | None = None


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
