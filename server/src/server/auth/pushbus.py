"""进程内事件推送总线：维护账号 ID 到 /api/events 订阅队列集合的映射。

单进程适用性：本服务规定以单 worker 模式运行（见 server/AGENTS.md「边界」一节），
轮次中止、启动状态核对与过期令牌清扫均基于单进程前提设计；事件发布方（三处令牌吊销
或清扫触发点）与订阅方（SSE 长连接）均位于同一进程内存空间。本实现不支持多进程部署：
在多 worker 模式下，进程内推送仅能送达当前进程的订阅连接，连接至其他 worker 进程的
客户端无法收到事件通知且不会报错。若需调整为多进程部署，须先参阅 server/AGENTS.md
「边界」一节，并将总线替换为跨进程消息通道（如 Redis Pub/Sub）。

线程安全模型：
- asyncio.Queue 非线程安全，put_nowait 必须在事件循环所属线程上调用；
- 部分事件发布点运行在工作线程池中：api/admin.py 的控制台重置密码为同步端点，
  api/auth.py 的改密事务与 auth/tokens.py 的清扫均通过 asyncio.to_thread 执行；
- 因此 publish() 提供线程安全入口：subscribe 时记录主事件循环引用（单 worker 下仅有一个
  事件循环），publish 通过 loop.call_soon_threadsafe 将入队操作调度回事件循环线程执行，
  支持在任意线程无阻塞调用。

设计边界：用户主动退出登录时不触发总线推送。发起退出的客户端可在本地直接更新状态，
同账号的其他标签页在下一次请求收到 HTTP 401 响应时感知会话失效
（详见 docs/ACCOUNT_MANAGEMENT.md「会话状态通道」一节）。
"""

import asyncio
import logging
from collections.abc import Callable
from contextlib import suppress
from uuid import UUID

logger = logging.getLogger("server.auth.pushbus")

# 状态事件帧中的 reason 取值，分别对应三类登录态失效触发原因。
# expired 与会话鉴权类 401 响应的 reason（core.errors.REASON_EXPIRED）保持同名，
# 均表示登录令牌已失效，便于前端统一处理。disabled（账号被停用）暂未启用，
# 待 account.disabled 列补充后接入（见 docs/ACCOUNT_MANAGEMENT.md
# 「待补充的表结构与令牌吊销」一节）。
REASON_EXPIRED = "expired"
REASON_PASSWORD_CHANGED = "password_changed"
REASON_ADMIN_RESET = "admin_reset"

# 单个订阅队列的容量上限。队列已满时丢弃新到达的状态帧并记录 debug 日志：
# 状态推送仅用于加速通知，即便丢帧，客户端在下一次常规请求收到 401 时仍可完成状态收敛。
_QUEUE_MAXSIZE = 32

# 服务关停哨兵值：shutdown() 向所有活跃队列投递该值，通知 SSE 生成器正常结束流。
_SHUTDOWN: None = None

# 账号 ID 到订阅队列元组的映射。字典值采用不可变元组，增删订阅时整体替换（写时复制）：
# 工作线程调用 publish 时仅执行一次字典读取，获取的元组不会被原地修改，遍历无需加锁。
# 该无锁设计的前提是 subscribe、unsubscribe 与 shutdown 仅在单线程事件循环中调用
# （分别由异步 SSE 生成器与 lifespan 触发），读改写操作不会并发交错。
_subscribers: dict[UUID, tuple[asyncio.Queue[dict[str, str] | None], ...]] = {}

# subscribe 时缓存的主事件循环引用，供 publish 跨线程调度入队回调。
_loop: asyncio.AbstractEventLoop | None = None


def subscribe(
    account_id: UUID,
) -> tuple[asyncio.Queue[dict[str, str] | None], Callable[[], None]]:
    """注册账号事件订阅，返回（消息队列，幂等退订函数）。必须在事件循环线程上调用。

    退订函数支持幂等重复调用；调用方须在 finally 块中执行退订以释放队列引用。
    """
    global _loop
    _loop = asyncio.get_running_loop()
    queue: asyncio.Queue[dict[str, str] | None] = asyncio.Queue(maxsize=_QUEUE_MAXSIZE)
    _subscribers[account_id] = (*_subscribers.get(account_id, ()), queue)

    def unsubscribe() -> None:
        remaining = tuple(
            item for item in _subscribers.get(account_id, ()) if item is not queue
        )
        if remaining:
            _subscribers[account_id] = remaining
        else:
            _subscribers.pop(account_id, None)

    return queue, unsubscribe


def publish(account_id: UUID, event: dict[str, str]) -> None:
    """向指定账号的全部活跃订阅队列广播事件载荷。支持任意线程无阻塞调用。

    event 为业务事件字典（如 {"reason": "..."}），外层 SSE 帧结构（valid、message）
    由 api/events.py 封装。不可传入 None 作为业务载荷（None 用作服务关停哨兵）。
    当前无活跃订阅连接时直接返回。
    """
    if not _subscribers.get(account_id):
        return
    loop = _loop
    if loop is None:  # 存在订阅连接时事件循环必已记录，此处做防御性判空
        return
    try:
        loop.call_soon_threadsafe(_deliver, account_id, event)
    except RuntimeError:
        # 事件循环已关闭（处于服务关停窗口）：丢弃本次事件，活跃连接将由关停哨兵收尾。
        logger.debug("推送总线已停止，丢弃 %s 的事件", account_id)


def _deliver(account_id: UUID, event: dict[str, str]) -> None:
    """在事件循环线程上执行队列投递（由 publish 通过 call_soon_threadsafe 调度）。"""
    for queue in _subscribers.get(account_id, ()):
        try:
            queue.put_nowait(event)
        except asyncio.QueueFull:
            # 消费端处理缓慢导致队列已满时，丢弃新帧并记 debug（见 _QUEUE_MAXSIZE）。
            logger.debug("%s 的订阅队列已满，丢弃一帧推送", account_id)


def shutdown() -> None:
    """关闭推送总线：向所有订阅队列投递关停哨兵并清空订阅表（lifespan 关停时调用）。

    SSE 生成器收到关停哨兵后正常结束响应流；若队列已满则先移除队首旧帧再写入哨兵，
    确保关停信号必定送达。
    """
    global _loop
    for queues in _subscribers.values():
        for queue in queues:
            _put_sentinel(queue)
    _subscribers.clear()
    _loop = None


def _put_sentinel(queue: asyncio.Queue[dict[str, str] | None]) -> None:
    """向队列写入关停哨兵；若队列已满则弹出队首最早的一帧以腾出空间。

    shutdown 与 _deliver 均在单线程事件循环中同步执行且中途无 await 切换，
    弹出单帧后不会在写入前再次被填满；下方两个 suppress 仅为防御性保护。
    """
    try:
        queue.put_nowait(_SHUTDOWN)
    except asyncio.QueueFull:
        with suppress(asyncio.QueueEmpty):
            queue.get_nowait()
        with suppress(asyncio.QueueFull):
            queue.put_nowait(_SHUTDOWN)
