"""为 login_token.expires_at 列建立索引。

过期登录令牌清扫（DELETE ... WHERE expires_at <= now()）原先在每次携带 cookie
的请求路径上同步执行并触发全表扫描，现已移至后台定时任务（security/tokens.py 的
sweep_expired_tokens_loop）。定时清扫语句与令牌有效性校验中的
expires_at > now() 过滤条件均使用该索引（详见
docs/LOGIN_SESSIONS_AND_RATE_LIMITING.md「令牌表与定时清扫」一节）。

Revision ID: 0001
Revises:
Create Date: 2026-11-05
"""

from collections.abc import Sequence

from alembic import op

revision: str = "0001"
down_revision: str | None = None
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.execute(
        "CREATE INDEX IF NOT EXISTS ix_login_token_expires_at "
        "ON login_token (expires_at)"
    )


def downgrade() -> None:
    op.execute("DROP INDEX IF EXISTS ix_login_token_expires_at")
