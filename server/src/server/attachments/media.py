"""对话附件文件名清洗、格式校验、图片自动转码与缩略图生成。

设计约束：
- 单文件最大 500 MB（与上游 maxSize 及 Nginx 600m 对齐），单轮最多 3 个附件。
- 图片仅开放常规位图（JPEG、PNG、GIF、BMP、WebP）及 HEIC/HEIF（自动转码为 JPEG/PNG），
  拒绝 SVG；仅图片生成 320px WebP 缩略图并提供同源读取接口，文档仅展示胶囊。
"""

import mimetypes
from io import BytesIO
from pathlib import PurePosixPath

import pillow_heif
from fastapi import status
from PIL import Image, ImageOps, UnidentifiedImageError

from server.attachments.models import AttachmentError, AttachmentKind, PreparedImage

pillow_heif.register_heif_opener()

# 与上游 FastGPT 实例返回的 maxSize（500 MB）保持一致。
MAX_ATTACHMENT_BYTES = 500 * 1024 * 1024
MAX_ATTACHMENTS_PER_TURN = 3

# 图片解码与缩略图生成的安全阈值：限制单张位图体积与总像素数，防止解压炸弹耗尽内存。
MAX_IMAGE_BYTES = 80 * 1024 * 1024
MAX_IMAGE_PIXELS = 50_000_000
THUMBNAIL_MAX_SIDE = 320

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


def replace_ext(filename: str, new_ext: str) -> str:
    suffix = PurePosixPath(filename).suffix
    stem = filename[: len(filename) - len(suffix)] if suffix else filename
    return f"{stem or 'image'}{new_ext}"


def _has_alpha(image: Image.Image) -> bool:
    if image.mode in ("RGBA", "LA", "PA"):
        return True
    return image.mode == "P" and "transparency" in image.info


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
                        upload_filename=replace_ext(display_name, ".png"),
                        thumbnail=thumbnail_bytes,
                        thumbnail_content_type="image/webp",
                    )
                transposed.convert("RGB").save(
                    converted_out, format="JPEG", quality=92, optimize=True
                )
                return PreparedImage(
                    data=converted_out.getvalue(),
                    content_type="image/jpeg",
                    upload_filename=replace_ext(display_name, ".jpg"),
                    thumbnail=thumbnail_bytes,
                    thumbnail_content_type="image/webp",
                )

            media_type, canonical_ext = _PIL_FORMAT_TO_MEDIA[fmt]
            upload_name = (
                display_name
                if ext == canonical_ext or (canonical_ext == ".jpg" and ext == ".jpeg")
                else replace_ext(display_name, canonical_ext)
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
