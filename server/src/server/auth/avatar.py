"""用户头像解码、校验与归一化处理。

上传的图片统一裁剪并重编码为 256x256 的 PNG 格式存入数据库，以控制存储体积、
固定响应 MIME 类型，并在重编码过程中自动剥离原始文件的 EXIF 元数据。

支持 PNG、JPEG 与 HEIC 格式（iOS 默认照片格式，需通过 pillow-heif 注册解码器）。
拒绝同源环境下可内嵌可执行脚本的 SVG 格式。
"""

from io import BytesIO

import pillow_heif
from PIL import Image, ImageOps, UnidentifiedImageError

pillow_heif.register_heif_opener()

MAX_UPLOAD_BYTES = 5 * 1024 * 1024
MAX_PIXELS = 20_000_000
SIZE = 256
_ALLOWED_FORMATS = frozenset({"PNG", "JPEG", "HEIF"})


class AvatarError(Exception):
    """上传的头像文件不符合格式、体积或分辨率要求时抛出。"""


def normalize(data: bytes) -> bytes:
    """校验上传图片并归一化为 256x256 PNG 字节流，校验失败时抛出 AvatarError。"""
    if len(data) == 0:
        raise AvatarError("上传的文件为空")
    if len(data) > MAX_UPLOAD_BYTES:
        raise AvatarError("图片大小不能超过 5 MB")

    try:
        image = Image.open(BytesIO(data))
        image_format = image.format
        if image_format is None or image_format not in _ALLOWED_FORMATS:
            raise AvatarError("仅支持 PNG、JPEG、HEIC 格式的图片")
        if image.width * image.height > MAX_PIXELS:
            raise AvatarError("图片分辨率过高，请上传不超过 2000 万像素的图片")
        image.load()
    except AvatarError:
        raise
    except (UnidentifiedImageError, OSError, ValueError) as error:
        raise AvatarError("无法识别的图片文件，请上传有效的图片") from error

    # 依据 EXIF 方向信息旋转校正并转为 RGBA 模式，重编码后不包含原始 EXIF 数据。
    image = ImageOps.exif_transpose(image).convert("RGBA")
    # 居中裁剪为正方形并缩放至目标头像尺寸。
    image = ImageOps.fit(image, (SIZE, SIZE), method=Image.Resampling.LANCZOS)

    out = BytesIO()
    image.save(out, format="PNG", optimize=True)
    return out.getvalue()
