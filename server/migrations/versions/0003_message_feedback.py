"""为 message 表新增 feedback 列。

用户对助手回复提交的点赞或点踩评价（good / bad）在同步至上游 FastGPT 后写入
本地 message 表；读取会话历史时直接从本地表返回该字段，确保刷新页面或切换会话后
保留评价状态。存量消息记录与用户提问行保持为空值。

Revision ID: 0003
Revises: 0002
Create Date: 2026-12-08
"""

from collections.abc import Sequence

from alembic import op

revision: str = "0003"
down_revision: str | None = "0002"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    # 使用 IF NOT EXISTS 保证幂等：由 create_all 初始化的新库已包含该列，
    # 与 Alembic 迁移按任意顺序执行均不会冲突（详见 server/AGENTS.md「迁移」一节）。
    op.execute("ALTER TABLE message ADD COLUMN IF NOT EXISTS feedback varchar(8)")


def downgrade() -> None:
    op.execute("ALTER TABLE message DROP COLUMN IF EXISTS feedback")
