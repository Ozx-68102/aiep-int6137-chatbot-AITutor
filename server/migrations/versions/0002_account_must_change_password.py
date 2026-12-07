"""为 account 表新增 must_change_password 列。

系统初始账号（test01、控制台 admin）以及管理员在控制台执行「重置密码」后生成的
临时密码均需在首次登录后修改：聊天端请求由中间件（middleware.py 的
RefreshLoginCookie）校验该标记并拦截未改密账号，用户成功修改密码后清除该标记。
存量账号记录统一默认设为 false，保留原有可正常登录状态。

Revision ID: 0002
Revises: 0001
Create Date: 2026-11-06
"""

from collections.abc import Sequence

from alembic import op

revision: str = "0002"
down_revision: str | None = "0001"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    # 使用 IF NOT EXISTS 保证幂等：由 create_all 初始化的新库已包含该列，
    # 与 Alembic 迁移按任意顺序执行均不会冲突（详见 server/AGENTS.md「迁移」一节）。
    op.execute(
        "ALTER TABLE account ADD COLUMN IF NOT EXISTS must_change_password "
        "boolean NOT NULL DEFAULT false"
    )


def downgrade() -> None:
    op.execute("ALTER TABLE account DROP COLUMN IF EXISTS must_change_password")
