import asyncio
import logging
from uuid import UUID

from server import upstream

logger = logging.getLogger("server.streaming.stopping")


stop_tasks: set[asyncio.Task[None]] = set()
# 要等完成的叫停：开新一轮之前上游必须已经收手。一是停止标记晚到的话，
# 新开的那一轮会被自己人写的标记中止；二是 FastGPT v4.17.4 每场会话有
# 生成锁，上一轮没收尾就发新一轮，上游直接回 chatIsGenerating 错误。
pending_stops: dict[UUID, set[asyncio.Task[None]]] = {}
STOP_WAIT_SECONDS = 7.0
# 叫停以后轮询上游生成锁的间隔和上限。实测叫停后约 0.2 到 0.7 秒放开；
# 上限 5 秒和 v4.14.5 停止接口自己等工作流收尾的上限一致，加上叫停请求
# 本身仍在 STOP_WAIT_SECONDS 之内。
UNLOCK_POLL_SECONDS = 0.2
UNLOCK_WAIT_SECONDS = 5.0


def ask_upstream_to_stop(session_id: UUID, wait: bool = False) -> None:
    """给上游发停止请求，不等它返回。

    wait 为真时把它记在会话上：开新一轮之前要等它完成，
    也就是等上游放开这场会话的生成锁。
    """
    task = asyncio.create_task(_stop_upstream(session_id))
    stop_tasks.add(task)
    task.add_done_callback(stop_tasks.discard)
    if wait:
        pending_stops.setdefault(session_id, set()).add(task)
        task.add_done_callback(lambda done: _forget_pending_stop(session_id, done))


def _forget_pending_stop(session_id: UUID, task: asyncio.Task[None]) -> None:
    tasks = pending_stops.get(session_id)
    if tasks is None:
        return
    tasks.discard(task)
    if not tasks:
        del pending_stops[session_id]


async def wait_for_stop(session_id: UUID) -> None:
    """等叫停上游的那几下完成。

    停止是一个运行态标记：标记写进去，上游才会在下一个节点边界收手。
    标记晚到的话，新开的那一轮会被自己人写的停止标记中止；上游没放开
    生成锁就开新一轮，会被上游以 chatIsGenerating 拒掉。
    """
    tasks = pending_stops.get(session_id)
    if not tasks:
        return
    await asyncio.wait(list(tasks), timeout=STOP_WAIT_SECONDS)


async def _stop_upstream(session_id: UUID) -> None:
    fastgpt = upstream.optional_client()
    if fastgpt is None:
        logger.warning("上游客户端未初始化 session_id=%s，无法发送停止请求", session_id)
        return
    try:
        stopped = await fastgpt.stop_chat(session_id)
    except Exception as exc:
        logger.error("上游停止失败 %s：%s", session_id, exc, exc_info=True)
        return
    if not stopped:
        logger.info("上游停止请求未返回成功状态 session_id=%s", session_id)
        return
    # 停止接口写完标记就返回，上游要到下一个节点边界收手、写完这一轮
    # 的记录才放开生成锁。轮询到锁放开（或到上限）这个任务才算完成，
    # wait_for_stop 的等待才有意义。
    loop = asyncio.get_running_loop()
    started = loop.time()
    while await fastgpt.is_generating(session_id):
        if loop.time() - started >= UNLOCK_WAIT_SECONDS:
            logger.warning(
                "等待上游释放生成锁超时 session_id=%s（%.0f 秒）",
                session_id,
                UNLOCK_WAIT_SECONDS,
            )
            return
        await asyncio.sleep(UNLOCK_POLL_SECONDS)
    logger.info(
        "上游生成锁已释放 session_id=%s，等待耗时 %d ms",
        session_id,
        round((loop.time() - started) * 1000),
    )
