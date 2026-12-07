from uuid import uuid4

from argon2 import PasswordHasher
from sqlalchemy import Engine, inspect, select, text
from sqlalchemy.orm import Session

from server.db import Account, Base, LanguageSetting, db_session, get_engine

_INITIAL_USERNAME = "test01"
_INITIAL_PASSWORD = "test01"
_INITIAL_LOCALE = "zh-CN"

# 控制台预设的 admin/admin 为系统初始引导账号，与聊天端初始账号 test01/test01
# 同样豁免常规密码长度策略（详见 docs/PARENT_PORTAL_PRIVACY.md）。
_CONSOLE_USERNAME = "admin"
_CONSOLE_PASSWORD = "admin"


def init_db() -> None:
    engine = get_engine()
    Base.metadata.create_all(engine)
    _ensure_pinned_column(engine)
    _ensure_pinned_at_column(engine)
    _ensure_login_token_expiry(engine)
    _ensure_avatar_column(engine)
    _ensure_role_column(engine)
    with db_session() as session:
        _ensure_initial_account(session)
        _ensure_console_admin(session)


def _ensure_avatar_column(engine: Engine) -> None:
    columns = {column["name"] for column in inspect(engine).get_columns("account")}
    if "avatar" in columns:
        return
    with engine.begin() as connection:
        connection.execute(text("ALTER TABLE account ADD COLUMN avatar bytea"))


def _ensure_role_column(engine: Engine) -> None:
    """为存量数据库的 account 表补充 role 列与取值检查约束。

    存量记录默认赋值为 chat。先执行带默认值的 ADD COLUMN，再单独添加 CHECK 约束，
    避免单条 ADD COLUMN ... CHECK 语句在 PostgreSQL 中触发全表扫描校验。
    """
    columns = {column["name"] for column in inspect(engine).get_columns("account")}
    if "role" in columns:
        return
    with engine.begin() as connection:
        connection.execute(
            text(
                "ALTER TABLE account ADD COLUMN role varchar(16) "
                "NOT NULL DEFAULT 'chat'"
            )
        )
        connection.execute(
            text(
                "ALTER TABLE account ADD CONSTRAINT account_role_check "
                "CHECK (role IN ('chat', 'admin'))"
            )
        )


def _ensure_pinned_column(engine: Engine) -> None:
    columns = {column["name"] for column in inspect(engine).get_columns("session")}
    if "pinned" in columns:
        return
    with engine.begin() as connection:
        connection.execute(
            text("ALTER TABLE session ADD COLUMN pinned boolean NOT NULL DEFAULT false")
        )


def _ensure_pinned_at_column(engine: Engine) -> None:
    columns = {column["name"] for column in inspect(engine).get_columns("session")}
    if "pinned_at" in columns:
        return
    with engine.begin() as connection:
        connection.execute(
            text("ALTER TABLE session ADD COLUMN pinned_at timestamp with time zone")
        )


def _ensure_login_token_expiry(engine: Engine) -> None:
    columns = {column["name"] for column in inspect(engine).get_columns("login_token")}
    if "expires_at" in columns:
        return
    with engine.begin() as connection:
        connection.execute(
            text(
                "ALTER TABLE login_token ADD COLUMN expires_at timestamp with time zone"
            )
        )
        connection.execute(
            text(
                "UPDATE login_token SET expires_at = created_at + interval '7 days' "
                "WHERE expires_at IS NULL"
            )
        )
        connection.execute(
            text("ALTER TABLE login_token ALTER COLUMN expires_at SET NOT NULL")
        )


def _ensure_initial_account(session: Session) -> None:
    """初始化聊天端预设测试账号（test01/test01）。

    该初始账号早期曾使用 admin 作为用户名；admin 现预留给管理员控制台使用，
    聊天端初始账号固定为 test01。本函数按用户名查询幂等判断：若已存在同名账号
    则直接返回，不会重复创建或覆盖已有密码哈希。
    """
    statement = select(Account).where(Account.username == _INITIAL_USERNAME)
    existing = session.scalar(statement)
    if existing is not None:
        return

    session.add(
        Account(
            id=uuid4(),
            username=_INITIAL_USERNAME,
            password_hash=PasswordHasher().hash(_INITIAL_PASSWORD),
            # 系统公开初始口令须在首次登录后修改。
            must_change_password=True,
            language_setting=LanguageSetting(locale=_INITIAL_LOCALE),
        ),
    )


def _ensure_console_admin(session: Session) -> None:
    """初始化管理员控制台预设账号（admin/admin）。

    先检查库中是否已存在 role 为 admin 的管理员账号，若存在则跳过；再检查用户名 admin
    是否已被存量聊天账号占用，若已占用同样保持现状而不覆盖其角色。仅当两者均不存在时
    新建默认管理员账号。
    """
    statement = select(Account).where(Account.role == "admin")
    if session.scalar(statement) is not None:
        return

    statement = select(Account).where(Account.username == _CONSOLE_USERNAME)
    if session.scalar(statement) is not None:
        return

    session.add(
        Account(
            id=uuid4(),
            username=_CONSOLE_USERNAME,
            password_hash=PasswordHasher().hash(_CONSOLE_PASSWORD),
            role="admin",
            # 预设的初始口令同样置位强制改密标记。管理员控制台接口不强制拦截该标记
            # （详见 routes/admin.py 说明），但仍在账号记录上保留初始状态标记。
            must_change_password=True,
            language_setting=LanguageSetting(locale=_INITIAL_LOCALE),
        ),
    )


if __name__ == "__main__":
    init_db()
