"""对话与会话领域数据模型：供会话查询、历史合并及 SSE 结束帧序列化使用。"""

from datetime import datetime
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, Field

from server.attachments import AttachmentItem
from server.chat.status import DoneReason, DoneStatus


class SessionItem(BaseModel):
    id: UUID
    title: str | None
    pinned: bool
    pinned_at: datetime | None
    created_at: datetime
    last_message_at: datetime | None


class HistoryMessageResponse(BaseModel):
    id: str
    role: Literal["user", "assistant"]
    text: str
    turn_id: str | None = None
    waiting: bool = False
    # 标识该轮次是否在流式生成中途异常失败，前端据此展示失败提示与重试操作。
    failed: bool = False
    # 标识该轮次是否由用户主动中止，前端据此展示已停止标记。
    aborted: bool = False
    # 助手回复的用户反馈状态：good、bad 或 null（未评价、已取消评价或用户提问行）。
    feedback: Literal["good", "bad"] | None = None
    # 用户提问行关联的已上传附件元数据列表（助手回复行固定为空列表）。
    attachments: list[AttachmentItem] = Field(default_factory=list)


class TurnDoneEvent(BaseModel):
    """SSE 流中轮次结束命名事件帧（event: done）的 JSON 数据载荷模型。

    通过 SSE 流显式传递轮次的结束状态（已完成、失败或中止），前端无需按断连方式推断。
    reason 取值固定：stop（用户中止）、upstream（上游异常）、internal（本服务异常）；
    正常生成完成时为 null。

    done 帧代表流关闭时的即时判定，数据库记录为最终状态：后台任务 _write_round_end
    事后与上游核对时可能将 failed 修正为 completed，done 帧不等待核对且不作回改。
    """

    turn_id: str
    status: DoneStatus
    reason: DoneReason | None = None
    bytes_sent: int
