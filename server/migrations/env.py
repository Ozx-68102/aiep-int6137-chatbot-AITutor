"""Alembic 迁移运行环境：复用应用配置与 ORM 模型元数据。

数据库连接直接通过 server.db.session.get_engine() 获取（配置读取自仓库根目录
.env，详见 server/src/server/settings.py），不单独维护连接串或数据库凭据。
target_metadata 绑定 server.db.models.Base.metadata，表结构定义以 ORM 模型为准。
"""

from logging.config import fileConfig

from alembic import context
from sqlalchemy import Engine

from server.db import Base
from server.db.session import get_engine

config = context.config

if config.config_file_name is not None:
    fileConfig(config.config_file_name)

target_metadata = Base.metadata


def run_migrations_offline() -> None:
    """离线模式：仅渲染并输出迁移 SQL 脚本，不建立数据库连接。"""
    context.configure(
        url=get_engine().url,
        target_metadata=target_metadata,
        literal_binds=True,
        dialect_opts={"paramstyle": "named"},
    )

    with context.begin_transaction():
        context.run_migrations()


def run_migrations_online() -> None:
    """在线模式：复用应用数据库引擎建立连接并执行迁移事务。"""
    connectable: Engine = get_engine()

    with connectable.connect() as connection:
        context.configure(connection=connection, target_metadata=target_metadata)

        with context.begin_transaction():
            context.run_migrations()


if context.is_offline_mode():
    run_migrations_offline()
else:
    run_migrations_online()
