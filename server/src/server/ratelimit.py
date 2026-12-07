"""登录与修改密码的失败次数限流模块：基于 Redis 滑动窗口外固定周期计数锁定。

失败计数属于安全防护增强机制，复用 infra.redis_client 的共用异步客户端。
当 Redis 不可用时采取降级放行策略并记录警告日志（写入失败放行、读取失败按未锁定处理、
清除失败仅记录警告），避免因缓存组件故障阻断正常的登录与密码修改流程。
"""

import logging

# redis.asyncio 复用 redis.exceptions 中的同一套异常层次结构（基类仍为 RedisError）。
from redis.exceptions import RedisError

from server.infra.redis_client import get_redis

logger = logging.getLogger("server.ratelimit")

WINDOW_SECONDS = 15 * 60
MAX_FAILURES = 5


async def register_failure(scope: str, identifier: str) -> None:
    """记录一次认证失败；首次失败时初始化周期为 WINDOW_SECONDS 的计数键，后续不顺延。"""
    key = _key(scope, identifier)
    try:
        client = get_redis()
        # 使用带 EX 与 NX 参数的原子 SET 初始化计数键：若分步执行 INCR 与 EXPIRE，
        # 服务进程在两步之间异常退出会导致计数键缺少 TTL 而永久锁定。
        if await client.set(key, 1, ex=WINDOW_SECONDS, nx=True) is None:
            await client.incr(key)
    except RedisError:
        logger.warning(
            "写入 Redis 限流计数失败 key=%s，本次降级放行", key, exc_info=True
        )


async def is_locked(scope: str, identifier: str) -> bool:
    """判断当前窗口内的失败次数是否已达阈值 MAX_FAILURES；Redis 异常时按未锁定处理。"""
    key = _key(scope, identifier)
    try:
        count = await get_redis().get(key)
    except RedisError:
        logger.warning(
            "读取 Redis 限流计数失败 key=%s，降级按未锁定处理", key, exc_info=True
        )
        return False
    return count is not None and int(count) >= MAX_FAILURES


async def clear_failures(scope: str, identifier: str) -> None:
    """认证或修改密码成功后清除对应维度的失败计数键。"""
    key = _key(scope, identifier)
    try:
        await get_redis().delete(key)
    except RedisError:
        logger.warning("清除 Redis 限流计数失败 key=%s", key, exc_info=True)


def _key(scope: str, identifier: str) -> str:
    # 键名统一挂载在 h2botapp-chat: 前缀下：生产环境 Redis ACL 仅授权访问
    # h2botapp-chat:* 键空间，使用其他前缀会触发权限拒绝并导致限流降级失效。
    return f"h2botapp-chat:ratelimit:{scope}:{identifier}"
