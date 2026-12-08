"""上游会话历史接口混入类：提供 records（分页读取历史）、delete_round（删除单轮记录）
与 delete_history（删除整场会话历史）三个方法。

由 client.py 中的 FastGPT 客户端类继承组合；底层连接属性（_client、_base_url、_app_id）
在 FastGPT.__init__ 中初始化。
"""

import logging
from uuid import UUID

import httpx2

from server.upstream.parsing import (
    ChatRecordPage,
    FastGPTError,
    _read_body,
    _record_page,
)
from server.upstream.url import join_url

# 保持统一的日志器名称 "server.fastgpt"，与日志输出格式中的 %(name)s 字段约定一致。
logger = logging.getLogger("server.fastgpt")


class HistoryApiMixin:
    # 实例连接属性在 client.py 的 FastGPT.__init__ 中初始化，此处仅声明类型注解。
    _client: httpx2.AsyncClient
    _base_url: str
    _app_id: str

    async def records(
        self,
        chat_id: UUID,
        offset: int,
        page_size: int,
    ) -> ChatRecordPage:
        try:
            response = await self._client.post(
                join_url(self._base_url, "core/chat/record/getPaginationRecords"),
                json={
                    "appId": self._app_id,
                    "chatId": str(chat_id),
                    "offset": offset,
                    "pageSize": page_size,
                },
            )
        except httpx2.HTTPError as exc:
            logger.error("FastGPT 请求网络或超时异常 chat_id=%s：%s", chat_id, exc)
            raise FastGPTError("records") from None
        if response.status_code != 200:
            logger.error("FastGPT 返回 %s", response.status_code)
            raise FastGPTError(
                "records",
                upstream_status=response.status_code,
                snippet=response.text,
            )

        return _record_page(_read_body(response, "records"), "records")

    async def delete_round(self, chat_id: UUID, turn_id: str) -> bool:
        """在上游历史中软删除指定会话内某一轮次的提问与回复记录。

        在 FastGPT v4.17.4 中，同一轮次的用户提问与助手回复共享本服务传入的
        responseChatItemId（即 turn_id），按该编号执行一次删除即可同时标记删除两条记录；
        目标编号不存在时上游同样返回成功。参数须置于 JSON 请求体（查询参数会返回 400）。
        """
        try:
            response = await self._client.request(
                "DELETE",
                join_url(self._base_url, "core/chat/record/delete"),
                json={
                    "appId": self._app_id,
                    "chatId": str(chat_id),
                    "contentIds": [turn_id],
                },
            )
        except httpx2.HTTPError as exc:
            logger.error("FastGPT 请求网络或超时异常 chat_id=%s：%s", chat_id, exc)
            return False
        if response.status_code != 200:
            logger.error("FastGPT 删除记录返回 %s", response.status_code)
            return False
        try:
            body = _read_body(response, "delete_round")
        except FastGPTError:
            return False
        return isinstance(body, dict)

    async def delete_history(self, chat_id: UUID) -> None:
        try:
            response = await self._client.delete(
                join_url(self._base_url, "core/chat/history/delHistory"),
                params={"appId": self._app_id, "chatId": str(chat_id)},
            )
        except httpx2.HTTPError as exc:
            logger.error("FastGPT 请求网络或超时异常 chat_id=%s：%s", chat_id, exc)
            raise FastGPTError("delete_history") from None
        if response.status_code == 404:
            # 目标会话在上游已不存在时视为删除成功，保证会话删除重试与补偿清理的幂等性。
            return
        if response.status_code != 200:
            logger.error("FastGPT 返回 %s", response.status_code)
            raise FastGPTError(
                "delete_history",
                upstream_status=response.status_code,
                snippet=response.text,
            )
        _read_body(response, "delete_history")
