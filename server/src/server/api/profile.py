import hashlib
from typing import Annotated

from fastapi import (
    APIRouter,
    Cookie,
    File,
    Header,
    HTTPException,
    Response,
    UploadFile,
    status,
)

from server.api.schemas import ProfileResponse, ProfileUpdate
from server.auth import COOKIE_NAME, account_from_cookie
from server.auth import avatar as avatar_image
from server.core.errors import NO_LANGUAGE
from server.db import Account, db_session

router = APIRouter()

_NO_AVATAR = "当前账号未设置自定义头像"
# 默认头像直接引用前端静态资源路径 /avatar-default.svg，不在后端重复维护静态副本。
_DEFAULT_AVATAR_URL = "/avatar-default.svg"


@router.get("/api/profile")
def read_profile(
    login_cookie: Annotated[str | None, Cookie(alias=COOKIE_NAME)] = None,
) -> ProfileResponse:
    with db_session() as session:
        return _profile_response(account_from_cookie(session, login_cookie))


@router.patch("/api/profile")
def update_profile(
    body: ProfileUpdate,
    login_cookie: Annotated[str | None, Cookie(alias=COOKIE_NAME)] = None,
) -> ProfileResponse:
    with db_session() as session:
        account = account_from_cookie(session, login_cookie)
        language = account.language_setting
        if language is None:
            raise HTTPException(status.HTTP_500_INTERNAL_SERVER_ERROR, NO_LANGUAGE)
        language.locale = body.locale
        return _profile_response(account)


@router.post("/api/avatar")
def upload_avatar(
    file: Annotated[UploadFile, File()],
    login_cookie: Annotated[str | None, Cookie(alias=COOKIE_NAME)] = None,
) -> ProfileResponse:
    with db_session() as session:
        account = account_from_cookie(session, login_cookie)
        # 最多读取上限加 1 字节：超限时由 normalize 拒绝，避免将超大文件完整读入内存。
        data = file.file.read(avatar_image.MAX_UPLOAD_BYTES + 1)
        try:
            account.avatar = avatar_image.normalize(data)
        except avatar_image.AvatarError as error:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, str(error)) from error
        return _profile_response(account)


@router.get("/api/avatar")
def read_avatar(
    login_cookie: Annotated[str | None, Cookie(alias=COOKIE_NAME)] = None,
    if_none_match: Annotated[str | None, Header(alias="If-None-Match")] = None,
) -> Response:
    with db_session() as session:
        account = account_from_cookie(session, login_cookie)
        data = account.avatar

    if data is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, _NO_AVATAR)

    etag = f'"{_avatar_version(data)}"'
    # 处理 HTTP 条件请求：若客户端缓存的 ETag 与当前头像哈希一致，直接返回 304，
    # 省略响应正文传输；否则返回完整 PNG 数据。
    if _etag_matches(if_none_match, etag):
        return Response(
            status_code=status.HTTP_304_NOT_MODIFIED,
            headers={"ETag": etag},
        )

    return Response(
        content=data,
        media_type="image/png",
        headers={
            "Cache-Control": "private, max-age=86400",
            "ETag": etag,
        },
    )


def _etag_matches(if_none_match: str | None, etag: str) -> bool:
    """判断 If-None-Match 中是否包含与当前 ETag 相等的标识（忽略 W/ 前缀与双引号）。"""
    if if_none_match is None:
        return False
    if if_none_match.strip() == "*":
        # 通配符 * 按 HTTP 规范匹配任意当前实体表示。
        return True
    current = _strip_etag(etag)
    # 按逗号拆分多个候选 ETag 逐一比对（本服务生成的十六进制哈希不含逗号）。
    return any(_strip_etag(item) == current for item in if_none_match.split(","))


def _strip_etag(value: str) -> str:
    """剥离可选的弱校验前缀 W/ 与首尾双引号，提取用于比对的哈希字符串。"""
    value = value.strip()
    if value[:2].upper() == "W/":
        value = value[2:].strip()
    return value.strip('"')


def _profile_response(account: Account) -> ProfileResponse:
    language = account.language_setting
    if language is None:
        raise HTTPException(status.HTTP_500_INTERNAL_SERVER_ERROR, NO_LANGUAGE)

    locale = language.locale
    if locale != "zh-CN" and locale != "zh-TW" and locale != "en":
        raise HTTPException(status.HTTP_500_INTERNAL_SERVER_ERROR, NO_LANGUAGE)
    return ProfileResponse(
        id=account.id,
        username=account.username,
        locale=locale,
        avatar_url=_avatar_url(account),
        must_change_password=account.must_change_password,
    )


def _avatar_url(account: Account) -> str:
    data = account.avatar
    if data is None:
        return _DEFAULT_AVATAR_URL
    return f"/api/avatar?v={_avatar_version(data)}"


def _avatar_version(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()[:16]
