from collections.abc import Iterator
from contextlib import contextmanager

from sqlalchemy import URL, Engine, create_engine
from sqlalchemy.orm import Session

from server.settings import load_settings
from server.types import Settings

_engine: Engine | None = None


def get_engine(settings: Settings | None = None) -> Engine:
    global _engine
    if _engine is not None:
        return _engine

    settings = load_settings() if settings is None else settings
    _engine = create_engine(
        URL.create(
            drivername="postgresql+psycopg",
            username=settings.database_user,
            password=settings.database_password.get_secret_value(),
            host=settings.database_host,
            port=settings.database_port,
            database=settings.database_name,
        ),
        connect_args={"connect_timeout": 5},
        # 启用借出前探活：当数据库重启导致池中已有连接失效时，在分配连接前
        # 自动检测并重建，避免业务请求因借出失效连接而报错。
        pool_pre_ping=True,
        # 显式指定连接池容量参数（常驻 5 条连接，峰值允许临时溢出扩展 10 条）。
        pool_size=5,
        max_overflow=10,
    )

    return _engine  # type: ignore


@contextmanager
def db_session(settings: Settings | None = None) -> Iterator[Session]:
    with Session(get_engine(settings)) as session:
        yield session
        session.commit()
