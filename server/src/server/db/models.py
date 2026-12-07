from datetime import datetime
from uuid import UUID, uuid4

from sqlalchemy import (
    Boolean,
    CheckConstraint,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    LargeBinary,
    String,
    Text,
    UniqueConstraint,
    Uuid,
    func,
    text,
)
from sqlalchemy.orm import (
    DeclarativeBase,
    Mapped,
    deferred,
    mapped_column,
    relationship,
)

_LOCALE_IN = "IN ('zh-CN', 'zh-TW', 'en')"
_ROLE_IN = "IN ('chat', 'admin')"


class Base(DeclarativeBase):
    pass


class Account(Base):
    __tablename__ = "account"
    __table_args__ = (CheckConstraint(f"role {_ROLE_IN}", name="account_role_check"),)

    id: Mapped[UUID] = mapped_column(Uuid, primary_key=True, default=uuid4)
    username: Mapped[str] = mapped_column(String(64), unique=True)
    password_hash: Mapped[str] = mapped_column(String(255))
    # 账号角色标识：chat 对应聊天端，admin 对应管理员控制台。
    # 默认值为 chat，确保存量数据库升级后既有账号保持聊天端访问权限。
    role: Mapped[str] = mapped_column(
        String(16), nullable=False, server_default=text("'chat'")
    )
    # 强制修改密码标记：系统初始账号（test01、控制台 admin）及经控制台重置密码的账号
    # 均置为 True；聊天端非白名单接口由中间件（见 middleware.py）统一拦截并返回 403，
    # 待用户完成自助改密后清除该标记。
    must_change_password: Mapped[bool] = mapped_column(
        Boolean, nullable=False, server_default=text("false")
    )
    # 用户自定义头像数据：存储归一化后的 256x256 PNG 字节流，为空时前端使用默认头像。
    # 启用 deferred 延迟加载以避免常规账号查询附带传输数十 KB 的二进制字段；
    # 仅在显式访问 account.avatar 时在当前数据库会话内按主键按需加载
    # （详见 routes/profile.py 的 read_avatar 与 _avatar_url）。
    avatar: Mapped[bytes | None] = deferred(mapped_column(LargeBinary))
    language_setting: Mapped["LanguageSetting | None"] = relationship(
        back_populates="account",
        uselist=False,
    )
    sessions: Mapped[list["ChatSession"]] = relationship(
        back_populates="account",
        order_by="ChatSession.created_at",
    )


class LanguageSetting(Base):
    __tablename__ = "language_setting"
    __table_args__ = (
        CheckConstraint(
            f"locale {_LOCALE_IN}",
            name="language_setting_locale_check",
        ),
    )

    account_id: Mapped[UUID] = mapped_column(ForeignKey("account.id"), primary_key=True)
    locale: Mapped[str] = mapped_column(String(5))
    account: Mapped[Account] = relationship(back_populates="language_setting")


class ChatSession(Base):
    __tablename__ = "session"
    __table_args__ = (
        CheckConstraint(
            f"title_locale IS NULL OR title_locale {_LOCALE_IN}",
            name="session_title_locale_check",
        ),
        Index("session_account_id_created_at_idx", "account_id", "created_at"),
    )

    id: Mapped[UUID] = mapped_column(Uuid, primary_key=True, default=uuid4)
    account_id: Mapped[UUID] = mapped_column(ForeignKey("account.id"))
    title: Mapped[str | None] = mapped_column(String(500))
    title_locale: Mapped[str | None] = mapped_column(String(5))
    pinned: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false")
    pinned_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        server_default=func.now(),
    )
    account: Mapped[Account] = relationship(back_populates="sessions")


class LoginToken(Base):
    __tablename__ = "login_token"
    # 后台定时清扫与请求令牌续期均按 expires_at 过滤（与迁移 0001 的索引同名）。
    # 声明在 ORM 元数据中，使 create_all 初始化的新库与执行迁移的库索引结构一致。
    __table_args__ = (Index("ix_login_token_expires_at", "expires_at"),)

    id: Mapped[UUID] = mapped_column(Uuid, primary_key=True, default=uuid4)
    account_id: Mapped[UUID] = mapped_column(ForeignKey("account.id"))
    token_hash: Mapped[str] = mapped_column(String(64), unique=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        server_default=func.now(),
    )
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    account: Mapped[Account] = relationship()


class ChatMessage(Base):
    """会话内的持久化消息记录。

    上游 FastGPT 的历史记录仅作为工作流上下文副产物维护；本表持久化用户侧可见的
    完整问答记录与轮次终态，作为前端历史加载的权威数据源。
    """

    __tablename__ = "message"
    __table_args__ = (
        Index("message_session_id_seq_idx", "session_id", "seq"),
        UniqueConstraint(
            "session_id",
            "turn_id",
            "role",
            name="message_session_turn_role_key",
        ),
    )

    id: Mapped[UUID] = mapped_column(Uuid, primary_key=True, default=uuid4)
    session_id: Mapped[UUID] = mapped_column(ForeignKey("session.id"))
    # 对话轮次编号，与传给上游 FastGPT 的回复记录标识（dataId）一致。
    turn_id: Mapped[UUID] = mapped_column(Uuid)
    role: Mapped[str] = mapped_column(String(16))
    text: Mapped[str] = mapped_column(Text)
    # 轮次生命周期状态：streaming（生成中）、completed、failed 或 aborted。
    status: Mapped[str] = mapped_column(String(16))
    # 助手回复的用户评价：good、bad 或空值（未评价、已取消评价或用户提问行）。
    feedback: Mapped[str | None] = mapped_column(String(8))
    # 会话内的递增序号，同一轮次的用户提问行与助手回复行依次分配独立序号。
    seq: Mapped[int] = mapped_column(Integer)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        server_default=func.now(),
    )
