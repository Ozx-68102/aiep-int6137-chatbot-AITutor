"""给 message 加 feedback 列。

助手回答的点赞/点踩（good / bad）在送达上游后同步记进本地 message 表，
读取会话消息时直接从本地表带回，刷新页面和切换会话不丢失评价状态。
存量行与提问行保持空值。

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
    # IF NOT EXISTS：create_all 引导出来的新数据库已经有这一列，两条路谁先跑
    # 都不冲突（规矩见 server/AGENTS.md 的「迁移」一节）。
    op.execute("ALTER TABLE message ADD COLUMN IF NOT EXISTS feedback varchar(8)")


def downgrade() -> None:
    op.execute("ALTER TABLE message DROP COLUMN IF EXISTS feedback")
