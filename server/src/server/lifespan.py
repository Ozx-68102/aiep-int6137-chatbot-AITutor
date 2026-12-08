"""应用生命周期管理：初始化上游客户端、执行启动状态核对与后台周期清扫调度。"""

import asyncio
import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager, suppress

from fastapi import FastAPI
from redis.exceptions import RedisError

from server import attachments, upstream
from server.auth import SWEEP_INTERVAL_SECONDS, pushbus, sweep_expired_tokens
from server.chat import messages, reply_store
from server.chat.streaming import registry, stopping
from server.core.config import load_settings
from server.core.redis import close_redis
from server.upstream import open_fastgpt

logger = logging.getLogger("server.lifespan")


async def _periodic_sweep_loop() -> None:
    """后台定时清理循环：启动后立即执行一轮，随后按 SWEEP_INTERVAL_SECONDS 周期执行。

    统一编排两项互不耦合的过期数据清扫任务（单轮异常仅记录警告日志，不终止循环）：
    1. 清扫到期登录令牌，并向无有效令牌的账号广播过期事件（sweep_expired_tokens）；
    2. 清扫上传超时仍未绑定至轮次的残留附件（sweep_unclaimed_attachments）。
    """
    while True:
        try:
            await sweep_expired_tokens()
        except Exception as exc:
            logger.warning("清扫过期令牌失败：%s", exc, exc_info=True)
        try:
            removed_attachments = await asyncio.to_thread(
                attachments.sweep_unclaimed_attachments
            )
            if removed_attachments:
                logger.info(
                    "后台清扫：已删除 %d 条超时未绑定轮次的附件记录",
                    removed_attachments,
                )
        except Exception as exc:
            logger.warning("清扫未绑定附件记录失败：%s", exc, exc_info=True)
        await asyncio.sleep(SWEEP_INTERVAL_SECONDS)


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
    upstream.set_client(open_fastgpt(load_settings()))
    # 启动状态核对（数据库侧）：将 message 表中残留的 streaming 记录批量标记为 failed。
    # 基于单进程部署前提（详见 docs/CHAT_STREAM_PROTOCOL.md「单进程前提」一节），
    # 服务启动时不存在活跃的流式生成轮次，残留的 streaming 记录均为异常中断轮次。
    # 读取路径（chat.history.merge_current_turn）具备降级展示逻辑，
    # 此处在启动时统一清理数据库状态。
    stuck = await asyncio.to_thread(messages.fail_stuck_rounds)
    if stuck:
        logger.info("启动核对：已将 %d 条残留的 streaming 记录标记为 failed", stuck)
    # 启动状态核对（Redis 侧）：清理前次服务进程异常退出后残留的轮次状态、轮次编号、
    # 进行中回复缓存及停止标记。若等待键按 redis_key_ttl_seconds（600 秒）自然过期，
    # 在此期间 /partial 端点将持续返回 streaming 状态，导致前端长时间等待已终止的轮次。
    # 本服务固定以单 worker 模式运行（见 server/AGENTS.md「边界」一节与
    # docs/CHAT_STREAM_PROTOCOL.md「单进程前提」一节），启动时刻不存在活跃轮次，
    # 可安全清理该前缀下的残留轮次键。清理采用非阻塞的 SCAN 迭代；若 Redis 连接失败，
    # 仅记录警告日志而不阻断服务启动，残留键交由 TTL 自动过期。
    try:
        removed = await reply_store.clear_leftover_round_keys()
        logger.info("启动清理：已清除 Redis 中残留的 %d 个轮次键", removed)
    except RedisError:
        logger.warning(
            "启动清理：Redis 连接失败，残留轮次键将依赖 TTL 自动过期", exc_info=True
        )
    # 单会话并发互斥检查依赖 Redis 6.2 引入的 SET ... GET 原子参数：
    # 低版本 Redis 会返回语法错误，并被 claim_round 归入 Redis 异常降级放行分支，
    # 导致单会话并发互斥检查静默失效。此处在启动阶段执行兼容性探测并记录日志，
    # 不阻断服务启动。
    await reply_store.probe_set_get_support()
    # 启动后台周期清扫任务：启动后立即执行一次，随后按 SWEEP_INTERVAL_SECONDS 循环执行。
    # 基于单进程部署前提，无需引入跨进程分布式锁（详见 docs/CHAT_STREAM_PROTOCOL.md）。
    sweep = asyncio.create_task(_periodic_sweep_loop())
    try:
        yield
    finally:
        sweep.cancel()
        with suppress(asyncio.CancelledError):
            await sweep
        # 关闭进程内事件推送总线：向所有 /api/events 订阅队列投递关闭哨兵，
        # 使活跃的 SSE 长连接有序结束响应流。
        pushbus.shutdown()
        await upstream.shutdown()
        # 等待尚在执行的后台收尾任务（数据库持久化写入任务与上游停止请求任务）：
        # 上述任务执行期间仍可能访问 Redis，须在关闭 Redis 客户端前等待其完成；
        # 最多等待 5 秒，超时则记录警告日志并继续执行关停流程。
        try:
            await asyncio.wait_for(
                asyncio.gather(
                    *registry.settle_tasks,
                    *stopping.stop_tasks,
                    return_exceptions=True,
                ),
                timeout=5.0,
            )
        except TimeoutError:
            logger.warning(
                "服务关停：等待后台数据库写入与上游停止任务超时，继续执行关闭流程"
            )
        # 后台持久化写入与上游停止任务结束后，最后关闭 Redis 客户端连接。
        await close_redis()
