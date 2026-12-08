from datetime import datetime
from typing import Literal, Self
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from server.turn_status import DoneReason, DoneStatus


class LoginRequest(BaseModel):
    username: str = Field(min_length=1, max_length=64)
    # 限制密码字段最大长度，防止超长输入导致 Argon2 哈希计算开销过高。
    password: str = Field(min_length=1, max_length=128)
    # Turnstile 验证令牌：JSON 字段名为 Cloudflare 约定的 cf-turnstile-response。
    # 未传时默认为空串，由登录接口前置人机验证拦截并返回 403；最大长度与校验模块一致。
    turnstile_response: str = Field(
        default="", max_length=2048, alias="cf-turnstile-response"
    )


class PasswordChange(BaseModel):
    # 详细密码策略不在 Pydantic 模型层校验，由路由端点执行并返回单条中文提示
    # （详见 docs/ACCOUNT_MANAGEMENT.md）；此处仅保留最大长度上限以提前拒绝超长输入。
    old_password: str = Field(max_length=128)
    new_password: str = Field(max_length=128)
    new_password_confirm: str = Field(max_length=128)


class SessionItem(BaseModel):
    id: UUID
    title: str | None
    pinned: bool
    pinned_at: datetime | None
    created_at: datetime
    last_message_at: datetime | None


class SessionCreate(BaseModel):
    title: str | None = Field(default=None, min_length=1, max_length=500)


class SessionRename(BaseModel):
    title: str = Field(min_length=1, max_length=500)


class SessionPin(BaseModel):
    pinned: bool
    pinned_at: datetime | None = None

    @model_validator(mode="after")
    def _pin_time(self) -> Self:
        if not self.pinned:
            self.pinned_at = None
            return self
        if self.pinned_at is None:
            raise ValueError("置顶会话时必须提供 pinned_at")
        return self


class LoginResponse(BaseModel):
    locale: str
    sessions: list[SessionItem]
    # 标识账号是否处于强制改密状态（系统初始账号或经控制台重置密码后的账号），
    # 前端据此引导用户进入改密视图。命名遵循响应模型的 snake_case 约定（不设 alias）。
    must_change_password: bool


class AdminLoginResponse(BaseModel):
    """管理员控制台登录成功响应模型。"""

    username: str


class AdminAccountItem(BaseModel):
    """管理员控制台账号列表项模型。"""

    username: str
    role: str


class AdminAccountsResponse(BaseModel):
    accounts: list[AdminAccountItem]


class AdminPasswordResetRequest(BaseModel):
    username: str = Field(min_length=1, max_length=64)


class AdminPasswordResetResponse(BaseModel):
    """管理员重置密码响应模型：新生成的随机临时密码仅在本次响应中返回一次。"""

    username: str
    password: str


class ProfileResponse(BaseModel):
    id: UUID
    username: str
    locale: Literal["zh-CN", "zh-TW", "en"]
    # 用户头像资源路径：未上传自定义头像时返回前端默认静态资源（/avatar-default.svg），
    # 自定义头像返回附带内容哈希参数的路径，头像更新后 URL 随之变化以刷新客户端缓存。
    avatar_url: str
    # 语义同 LoginResponse.must_change_password；由 routes/profile.py 构造响应时
    # 直接传入账号实体的真实状态，声明为必填字段。
    must_change_password: bool


class ProfileUpdate(BaseModel):
    locale: Literal["zh-CN", "zh-TW", "en"]


class AttachmentItem(BaseModel):
    """会话消息及上传接口返回的附件轻量元数据模型（不含上游对象键与二进制内容）。"""

    id: UUID
    name: str
    kind: Literal["image", "document"]
    content_type: str
    size_bytes: int
    thumbnail_url: str | None = None
    preview_url: str | None = None


class PartialReplyResponse(BaseModel):
    """进行中回复查询端点（/partial）的响应模型。

    仅当会话存在 streaming 状态的活跃轮次时返回（HTTP 200，status 固定为 streaming）；
    其余状态（已完成、失败、已中止或无缓存键）统一返回 404（见 routes/sessions.py 的
    read_session_partial）。终态不再通过本接口返回：流式期间的即时终态由 done 帧传递，
    持久化终态保存在数据库 message.status 列中。
    """

    status: Literal["streaming"]
    text: str
    turn_id: str | None = None
    question: str | None = None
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


class StatusResponse(BaseModel):
    database: Literal["ok", "unavailable"]
    reply_store: Literal["ok", "unavailable"]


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


class HistoryResponse(BaseModel):
    total: int
    messages: list[HistoryMessageResponse]


class ChatRequest(BaseModel):
    # 历史遗留的 locale 字段已移除（服务端无需读取，多语言错误文案由前端按状态码映射）；
    # Pydantic v2 默认 extra="ignore"，兼容携带额外字段的旧请求体而不触发 422 错误。
    model_config = ConfigDict(populate_by_name=True)

    message: str = Field(default="", max_length=8000)
    chat_id: UUID = Field(alias="chatId")
    turn_id: UUID = Field(alias="turnId")
    # 被重试的前序轮次编号：非空时表示在发起新生成前先清理该前序轮次的历史记录。
    retry_of: UUID | None = Field(default=None, alias="retryOf")
    # 本轮提问附带的已上传附件 ID 列表（单轮最多 3 个，按展示与发送顺序排列）。
    attachment_ids: list[UUID] = Field(
        default_factory=list,
        max_length=3,
        alias="attachmentIds",
    )

    @model_validator(mode="after")
    def _validate_message_or_attachments(self) -> Self:
        if self.message.strip() == "" and not self.attachment_ids:
            raise ValueError("提问文字与附件不能同时为空")
        if len(set(self.attachment_ids)) != len(self.attachment_ids):
            raise ValueError("附件列表中不能包含重复项")
        return self


class AbortRequest(BaseModel):
    model_config = ConfigDict(populate_by_name=True)

    turn_id: UUID | None = Field(default=None, alias="turnId")

    @field_validator("turn_id", mode="before")
    @classmethod
    def _empty_turn_id(cls, value: object) -> object:
        # 客户端未持有轮次编号时可能传入空字符串，此处统一归一化为 None。
        if isinstance(value, str) and value.strip() == "":
            return None
        return value


class FeedbackUpdate(BaseModel):
    """消息反馈（点赞与点踩）更新请求模型（详见 docs/MESSAGE_ACTIONS.md）。

    turn_id 为本服务分配的轮次编号（对应上游助手回复记录的 dataId）；
    feedback 取值：good 表示点赞，bad 表示点踩，null 表示取消已有反馈。
    客户端传入空字符串 turnId 时归一化为 None（由路由端点返回 404）。
    """

    model_config = ConfigDict(populate_by_name=True)

    turn_id: UUID | None = Field(default=None, alias="turnId")
    feedback: Literal["good", "bad"] | None = None

    @field_validator("turn_id", mode="before")
    @classmethod
    def _empty_turn_id(cls, value: object) -> object:
        # 客户端未持有轮次编号时可能传入空字符串，此处统一归一化为 None。
        if isinstance(value, str) and value.strip() == "":
            return None
        return value
