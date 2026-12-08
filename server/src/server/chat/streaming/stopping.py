import asyncio
import logging
from uuid import UUID

from server import upstream

logger = logging.getLogger("server.chat.streaming.stopping")


stop_tasks: set[asyncio.Task[None]] = set()
# 按会话组织的待完成上游停止任务集合：启动新轮次前须等待上游终止执行并释放会话生成锁。
# 一方面，若停止标记延迟写入，新发起的轮次可能被前一次遗留的停止标记误中止；
# 另一方面，FastGPT v4.17.4 维护会话级生成锁，前一轮未收尾即发起新请求将触发
# chatIsGenerating 错误。
pending_stops: dict[UUID, set[asyncio.Task[None]]] = {}
STOP_WAIT_SECONDS = 7.0
# 发送停止请求后轮询上游会话生成锁状态的间隔与最大等待时长。
# 实测上游通常在收到停止请求后 0.2 至 0.7 秒内释放生成锁；5 秒轮询上限与停止请求
# 自身耗时之和位于外层 STOP_WAIT_SECONDS 超时范围之内。
UNLOCK_POLL_SECONDS = 0.2
UNLOCK_WAIT_SECONDS = 5.0


def ask_upstream_to_stop(session_id: UUID, wait: bool = False) -> None:
    """在后台异步向上游发送会话停止请求，不阻塞当前调用方。

    当 wait 为 True 时将该后台任务登记至会话的 pending_stops 集合，
    供后续新发起的轮次在请求上游前等待上游完成终止并释放会话生成锁。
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
    """等待指定会话挂起的上游停止任务执行完毕（含上游生成锁释放轮询）。

    FastGPT v2 通过运行态停止标记通知工作流在下一个节点边界终止执行：
    若不等待前序停止请求完成即启动新轮次，延迟送达的停止标记可能误中止新轮次，
    或因上游尚未释放会话生成锁而收到 chatIsGenerating 错误。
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
    # 上游停止接口写完标记即返回，工作流运行至下一节点边界终止并写完记录后才释放生成锁；
    # 此处持续轮询直至锁释放或超时，确保 wait_for_stop 返回时上游已可接收新请求。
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
