import asyncio
from uuid import UUID

running: dict[UUID, set[asyncio.Task[None]]] = {}
# 轮次结束后异步写入数据库的后台任务集合，独立持有引用以避免随流式任务取消而中断。
settle_tasks: set[asyncio.Task[None]] = set()


def forget(chat_id: UUID, task: asyncio.Task[None]) -> None:
    tasks = running.get(chat_id)
    if tasks is None:
        return
    tasks.discard(task)
    if not tasks:
        del running[chat_id]
