"""新增对话附件元数据表 attachment 与定长二进制分块表 attachment_chunk。

attachment 表保存附件归属会话、绑定的轮次编号、排序位置、分类（image / document）、
显示文件名、MIME 类型、字节大小、上游对象键及延迟加载的图片缩略图；
attachment_chunk 表按定长分块存储完整文件字节流，并通过外键 ON DELETE CASCADE
随附件记录或所属会话自动级联清理，避免单行大块二进制占用过高进程内存。

Revision ID: 0004
Revises: 0003
Create Date: 2026-12-08
"""

from collections.abc import Sequence

from alembic import op

revision: str = "0004"
down_revision: str | None = "0003"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    # 使用 IF NOT EXISTS 保证幂等，兼容 create_all 初始化的新库与存量库迁移。
    op.execute(
        """
        CREATE TABLE IF NOT EXISTS attachment (
            id uuid PRIMARY KEY,
            session_id uuid NOT NULL REFERENCES session(id) ON DELETE CASCADE,
            turn_id uuid,
            position integer NOT NULL DEFAULT 0,
            kind varchar(16) NOT NULL,
            name varchar(255) NOT NULL,
            content_type varchar(128) NOT NULL,
            size_bytes bigint NOT NULL,
            upstream_key varchar(512) NOT NULL,
            thumbnail bytea,
            thumbnail_content_type varchar(64),
            created_at timestamp with time zone NOT NULL DEFAULT now(),
            CONSTRAINT attachment_kind_check CHECK (kind IN ('image', 'document'))
        )
        """
    )
    op.execute(
        """
        CREATE INDEX IF NOT EXISTS attachment_session_id_turn_id_idx
        ON attachment (session_id, turn_id, position)
        """
    )
    op.execute(
        """
        CREATE INDEX IF NOT EXISTS attachment_unclaimed_created_at_idx
        ON attachment (created_at)
        WHERE turn_id IS NULL
        """
    )
    op.execute(
        """
        CREATE TABLE IF NOT EXISTS attachment_chunk (
            attachment_id uuid NOT NULL REFERENCES attachment(id) ON DELETE CASCADE,
            seq integer NOT NULL,
            data bytea NOT NULL,
            PRIMARY KEY (attachment_id, seq)
        )
        """
    )


def downgrade() -> None:
    op.execute("DROP TABLE IF EXISTS attachment_chunk")
    op.execute("DROP TABLE IF EXISTS attachment")
