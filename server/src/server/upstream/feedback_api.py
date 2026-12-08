"""上游消息反馈接口混入类：提供 update_feedback 方法。

由 client.py 中的 FastGPT 客户端类继承组合；底层连接属性（_client、_base_url、_app_id）
在 FastGPT.__init__ 中初始化。
"""

import logging
from typing import Literal
from uuid import UUID

import httpx2

from server.upstream.parsing import FastGPTError, _read_body
from server.upstream.url import join_url

# 保持统一的日志器名称 "server.fastgpt"，与日志输出格式中的 %(name)s 字段约定一致。
logger = logging.getLogger("server.fastgpt")


class FeedbackApiMixin:
    # 实例连接属性在 client.py 的 FastGPT.__init__ 中初始化，此处仅声明类型注解。
    _client: httpx2.AsyncClient
    _base_url: str
    _app_id: str

    async def update_feedback(
        self,
        chat_id: UUID,
        data_id: str,
        feedback: Literal["good", "bad"] | None,
    ) -> None:
        """设置或清除上游指定助手回复记录的点赞或点踩反馈。

        上游语义（见 docs/FASTGPT_API.md「点赞与点踩」）：请求体含对应字段即写入评价，
        省略字段即清除评价；因此点赞仅传 userGoodFeedback，点踩仅传 userBadFeedback，
        取消评价时均不传。字段值须非空：FastGPT v4.17.4（updateUserFeedback.ts）按 JS
        真值统计好评与差评计数，空串不计入统计。dataId 对应本服务传入的轮次编号。
        仅当上游响应 JSON 的 code 为 200 时视为成功，否则抛出 FastGPTError。
        """
        payload: dict[str, object] = {
            "appId": self._app_id,
            "chatId": str(chat_id),
            "dataId": data_id,
        }
        if feedback == "good":
            payload["userGoodFeedback"] = "yes"
        elif feedback == "bad":
            payload["userBadFeedback"] = "yes"
        # INFO 仅记反馈元数据（上游载荷中的反馈取值为固定字面量 "yes"，不含用户文本）。
        logger.info(
            "FastGPT 反馈 chat_id=%s data_id=%s feedback=%s",
            chat_id,
            data_id,
            feedback,
        )
        try:
            response = await self._client.post(
                join_url(self._base_url, "core/chat/feedback/updateUserFeedback"),
                json=payload,
            )
        except httpx2.HTTPError as exc:
            logger.error("FastGPT 请求网络或超时异常 chat_id=%s：%s", chat_id, exc)
            raise FastGPTError("feedback") from None
        if response.status_code != 200:
            logger.error("FastGPT 反馈返回 %s", response.status_code)
            raise FastGPTError(
                "feedback",
                upstream_status=response.status_code,
                snippet=response.text,
            )
        _read_body(response, "feedback")
