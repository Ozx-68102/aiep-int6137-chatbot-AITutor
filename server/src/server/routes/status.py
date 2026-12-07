import asyncio
import logging

from fastapi import APIRouter
from sqlalchemy import select
from sqlalchemy.exc import SQLAlchemyError

from server.db import db_session
from server.reply_store import store_available
from server.types import StatusResponse

router = APIRouter()
logger = logging.getLogger("server.routes.status")


@router.get("/api/status")
async def read_status() -> StatusResponse:
    """依赖组件健康状态探针端点：供前端展示服务可用性常驻提示，仅返回组件状态且无需登录鉴权。

    Redis 可用性通过异步客户端直接探测（store_available）；
    PostgreSQL 连通性探测仍为同步查询（psycopg），通过线程池执行以避免阻塞事件循环。
    """
    database_ok = await asyncio.to_thread(_database_available)
    reply_store_ok = await store_available()
    return StatusResponse(
        database="ok" if database_ok else "unavailable",
        reply_store="ok" if reply_store_ok else "unavailable",
    )


def _database_available() -> bool:
    try:
        with db_session() as session:
            session.execute(select(1))
        return True
    except SQLAlchemyError:
        logger.warning("数据库不可用", exc_info=True)
        return False
