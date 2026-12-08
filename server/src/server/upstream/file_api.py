"""上游聊天文件上传混入类：提供预签名申请、单文件直传（< 32 MB）与分片上传（>= 32 MB）。

由 client.py 中的 FastGPT 客户端类继承组合；预签名申请走携带 API Key 的 _client，
实际字节流上传与分片合并走不携带 API Key 且读写超时独立的 _upload_client。
"""

import asyncio
import json
import logging
from collections.abc import AsyncIterator, Callable
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit
from uuid import UUID

import httpx2

from server.upstream.parsing import (
    FastGPTUploadError,
    UploadFailureReason,
    is_authorized_chat_file_key,
)
from server.upstream.url import join_url

# 保持统一的日志器名称 "server.fastgpt"，与日志输出格式中的 %(name)s 字段约定一致。
logger = logging.getLogger("server.fastgpt")

# 按字节偏移与长度产出文件切片流的工厂函数：(start, length) -> AsyncIterator[bytes]。
type RangeStreamFactory = Callable[[int, int], AsyncIterator[bytes]]

_MAX_CONCURRENCY = 4
_MAX_RETRY_CAP = 3
_RETRY_BASE_SECONDS = 0.5


def _append_part_number(url: str, part_number: int) -> str:
    parts = urlsplit(url)
    query = [
        *parse_qsl(parts.query, keep_blank_values=True),
        ("partNumber", str(part_number)),
    ]
    return urlunsplit(
        (parts.scheme, parts.netloc, parts.path, urlencode(query), parts.fragment)
    )


def _is_http_url(value: object) -> bool:
    return isinstance(value, str) and (
        value.startswith("https://") or value.startswith("http://")
    )


def _classify_failure(status_code: int | None, body_text: str) -> UploadFailureReason:
    if status_code == 413 or "EntityTooLarge" in body_text:
        return "too_large"
    if "UploadFileTypeMismatch" in body_text:
        return "type_mismatch"
    if "InvalidUploadFileType" in body_text:
        return "invalid_type"
    if "EmptyUploadFile" in body_text:
        return "empty_file"
    if "FileUploadDisabled" in body_text:
        return "disabled"
    try:
        parsed = json.loads(body_text)
    except json.JSONDecodeError:
        return "upstream"
    if isinstance(parsed, dict):
        code = parsed.get("code")
        status_text = str(parsed.get("statusText") or "")
        if code == 413 or "EntityTooLarge" in status_text:
            return "too_large"
        if code == 510000 or "InvalidUploadFileType" in status_text:
            return "invalid_type"
        if code == 510001 or "UploadFileTypeMismatch" in status_text:
            return "type_mismatch"
        if code == 510002 or "FileUploadDisabled" in status_text:
            return "disabled"
        if code == 510003 or "EmptyUploadFile" in status_text:
            return "empty_file"
    return "upstream"


def _parse_envelope(response: httpx2.Response, step: str) -> dict[str, object]:
    body_text = response.text
    if response.status_code != 200:
        reason = _classify_failure(response.status_code, body_text)
        raise FastGPTUploadError(
            step,
            reason=reason,
            upstream_status=response.status_code,
            snippet=body_text,
        )
    try:
        payload = response.json()
    except json.JSONDecodeError:
        raise FastGPTUploadError(step, upstream_status=response.status_code) from None
    if not isinstance(payload, dict):
        raise FastGPTUploadError(step, upstream_status=response.status_code)
    code = payload.get("code")
    if isinstance(code, bool) or not isinstance(code, int) or code != 200:
        reason = _classify_failure(
            code if isinstance(code, int) and not isinstance(code, bool) else 200,
            body_text,
        )
        raise FastGPTUploadError(
            step,
            reason=reason,
            upstream_status=response.status_code,
            snippet=body_text,
        )
    data = payload.get("data")
    if not isinstance(data, dict):
        raise FastGPTUploadError(step, upstream_status=response.status_code)
    return data


def _string_headers(raw: object) -> dict[str, str]:
    if not isinstance(raw, dict):
        return {}
    return {
        str(k): str(v)
        for k, v in raw.items()
        if isinstance(k, str) and isinstance(v, str)
    }


class FileApiMixin:
    _client: httpx2.AsyncClient
    _upload_client: httpx2.AsyncClient
    _base_url: str
    _app_id: str

    @property
    def app_id(self) -> str:
        return self._app_id

    async def upload_chat_file(
        self,
        *,
        chat_id: UUID,
        filename: str,
        content_type: str,
        size: int,
        stream_range: RangeStreamFactory,
    ) -> str:
        """向上游申请聊天文件上传短链并流式传输字节，成功后返回已校验归属的 S3 key。"""
        presign = await self._presign_chat_file(
            chat_id=chat_id,
            filename=filename,
            content_type=content_type,
            size=size,
        )
        key = presign.get("key")
        if not isinstance(key, str) or not is_authorized_chat_file_key(
            key, self._app_id, chat_id
        ):
            logger.error("FastGPT 返回了不符合当前会话归属的文件 key")
            raise FastGPTUploadError("presign_file")

        mode = presign.get("uploadMode")
        url = presign.get("url")
        if not _is_http_url(url) or not isinstance(url, str):
            raise FastGPTUploadError("presign_file")
        headers = _string_headers(presign.get("headers"))

        if mode == "single":
            await self._upload_single(
                url=url,
                headers=headers,
                size=size,
                stream_range=stream_range,
            )
            return key

        if mode == "multipart":
            complete_url = presign.get("completeUrl")
            abort_url = presign.get("abortUrl")
            part_size = presign.get("partSize")
            raw_concurrency = presign.get("concurrency", 2)
            raw_retry = presign.get("maxRetry", 2)
            if (
                not _is_http_url(complete_url)
                or not isinstance(complete_url, str)
                or not _is_http_url(abort_url)
                or not isinstance(abort_url, str)
                or isinstance(part_size, bool)
                or not isinstance(part_size, int)
                or part_size <= 0
            ):
                raise FastGPTUploadError("presign_file")
            concurrency = (
                max(1, min(raw_concurrency, _MAX_CONCURRENCY))
                if isinstance(raw_concurrency, int)
                and not isinstance(raw_concurrency, bool)
                else 2
            )
            max_retry = (
                max(0, min(raw_retry, _MAX_RETRY_CAP))
                if isinstance(raw_retry, int) and not isinstance(raw_retry, bool)
                else 2
            )
            await self._upload_multipart(
                url=url,
                complete_url=complete_url,
                abort_url=abort_url,
                headers=headers,
                size=size,
                part_size=part_size,
                concurrency=concurrency,
                max_retry=max_retry,
                stream_range=stream_range,
            )
            return key

        logger.error("FastGPT 返回未知的上传模式 %r", mode)
        raise FastGPTUploadError("presign_file")

    async def _presign_chat_file(
        self,
        *,
        chat_id: UUID,
        filename: str,
        content_type: str,
        size: int,
    ) -> dict[str, object]:
        try:
            response = await self._client.post(
                join_url(self._base_url, "core/chat/file/presignChatFilePostUrl"),
                json={
                    "appId": self._app_id,
                    "chatId": str(chat_id),
                    "filename": filename,
                    "contentType": content_type,
                    "size": size,
                },
            )
        except httpx2.HTTPError as exc:
            logger.error("FastGPT 预签名请求异常 chat_id=%s：%s", chat_id, exc)
            raise FastGPTUploadError("presign_file") from None
        return _parse_envelope(response, "presign_file")

    async def _upload_single(
        self,
        *,
        url: str,
        headers: dict[str, str],
        size: int,
        stream_range: RangeStreamFactory,
    ) -> None:
        put_headers = {**headers, "content-length": str(size)}
        try:
            response = await self._upload_client.put(
                url,
                headers=put_headers,
                content=stream_range(0, size),
            )
        except httpx2.HTTPError as exc:
            logger.error("FastGPT 文件直传网络或超时异常：%s", exc)
            raise FastGPTUploadError("upload_file") from None
        _parse_envelope(response, "upload_file")

    async def _upload_multipart(
        self,
        *,
        url: str,
        complete_url: str,
        abort_url: str,
        headers: dict[str, str],
        size: int,
        part_size: int,
        concurrency: int,
        max_retry: int,
        stream_range: RangeStreamFactory,
    ) -> None:
        part_count = (size + part_size - 1) // part_size
        semaphore = asyncio.Semaphore(min(concurrency, max(1, part_count)))
        etags: dict[int, str] = {}

        async def upload_one(part_number: int) -> None:
            start = (part_number - 1) * part_size
            length = size - start if part_number == part_count else part_size
            part_url = _append_part_number(url, part_number)
            put_headers = {**headers, "content-length": str(length)}
            async with semaphore:
                for attempt in range(max_retry + 1):
                    try:
                        response = await self._upload_client.put(
                            part_url,
                            headers=put_headers,
                            content=stream_range(start, length),
                        )
                        data = _parse_envelope(response, "upload_part")
                        etag = data.get("etag")
                        if not isinstance(etag, str) or etag == "":
                            raise FastGPTUploadError("upload_part")
                        etags[part_number] = etag
                        return
                    except FastGPTUploadError as exc:
                        # 文件类型不符等 4xx 校验拒绝不可通过重试恢复，直接中止。
                        if exc.reason != "upstream" or attempt >= max_retry:
                            raise
                    except httpx2.HTTPError as exc:
                        if attempt >= max_retry:
                            logger.error(
                                "FastGPT 分片 %d 上传失败：%s", part_number, exc
                            )
                            raise FastGPTUploadError("upload_part") from None
                    await asyncio.sleep(_RETRY_BASE_SECONDS * (2**attempt))

        try:
            async with asyncio.TaskGroup() as group:
                for number in range(1, part_count + 1):
                    group.create_task(upload_one(number))

            parts = [
                {"partNumber": number, "etag": etags[number]}
                for number in range(1, part_count + 1)
            ]
            for attempt in range(max_retry + 1):
                try:
                    response = await self._upload_client.post(
                        complete_url,
                        json={"parts": parts},
                    )
                    if response.status_code == 409 and attempt < max_retry:
                        await asyncio.sleep(_RETRY_BASE_SECONDS * (2**attempt))
                        continue
                    _parse_envelope(response, "complete_multipart")
                    break
                except httpx2.HTTPError as exc:
                    if attempt >= max_retry:
                        logger.error("FastGPT 合并分片请求失败：%s", exc)
                        raise FastGPTUploadError("complete_multipart") from None
                    await asyncio.sleep(_RETRY_BASE_SECONDS * (2**attempt))
        except BaseException as exc:
            # 尽力通知上游释放未完成的分片会话；若 TaskGroup 包装了 ExceptionGroup，
            # 提取首个 FastGPTUploadError 向上抛出以保留具体拒绝原因。
            try:
                await self._upload_client.post(abort_url)
            except Exception:
                logger.debug("清理未完成的 FastGPT 分片上传会话失败", exc_info=True)
            if isinstance(exc, BaseExceptionGroup):
                for item in exc.exceptions:
                    if isinstance(item, FastGPTUploadError):
                        raise item from None
                raise FastGPTUploadError("upload_part") from None
            raise
