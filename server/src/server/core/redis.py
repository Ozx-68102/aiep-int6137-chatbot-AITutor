"""进程级共用 Redis 异步客户端单例。

统一为失败计数限流（auth.ratelimit）与进行中回复缓存（chat.reply_store）提供连接池与超时配置，
遵循以下两项基础约束：
- 键名空间统一位于 h2botapp-chat: 前缀下：生产环境 Redis ACL 仅授权该前缀，
  访问其他前缀会触发权限错误，并在业务层异常降级逻辑下导致功能静默失效。
- 故障快速返回：失败计数限流与进行中回复缓存均属可选增强机制，连接或读写超时
  须立即返回以触发业务降级，避免阻塞主请求链路。

客户端基于 redis.asyncio 构建，所有 Redis 命令均为协程调用而不阻塞事件循环；
连接与读写超时均设为 2 秒，且禁用底层自动重试（Retry(NoBackoff(), 0)）。
异常类复用 redis.exceptions 模块（基类为 RedisError），上层捕获逻辑保持一致。
"""

import logging

from redis.asyncio import Redis
from redis.asyncio.retry import Retry  # 须导入异步版，同步版在连接失败时不做异步清理
from redis.backoff import NoBackoff

from server.core.config import load_settings

logger = logging.getLogger("server.core.redis")

_client: Redis | None = None


def get_redis() -> Redis:
    """获取进程级 Redis 客户端单例：首次调用时按配置初始化，后续复用同一实例。

    实例化过程采用惰性连接池策略（不立即建立网络连接），因此本函数可保持为
    同步函数并在任意上下文中调用；执行具体命令时须使用 await。
    """
    global _client
    if _client is not None:
        return _client

    settings = load_settings()
    client = Redis(
        host=settings.redis_host,
        port=settings.redis_port,
        username=settings.redis_user,
        password=settings.redis_password.get_secret_value(),
        decode_responses=True,
        # 配置短超时并禁用自动重试：当 Redis 不可达时快速抛出异常进入降级分支，
        # 避免可选增强操作拖慢请求响应；异步调用仅挂起当前协程而不阻塞事件循环。
        socket_connect_timeout=2.0,
        socket_timeout=2.0,
        retry=Retry(NoBackoff(), 0),
    )
    _client = client
    return client


async def close_redis() -> None:
    """在服务关停阶段释放已初始化的 Redis 客户端连接池；关闭异常仅记录错误日志。"""
    if _client is None:
        return
    try:
        await _client.aclose()
    except Exception:
        logger.exception("Redis 客户端关闭失败")
