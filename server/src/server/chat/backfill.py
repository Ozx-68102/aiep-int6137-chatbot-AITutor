"""存量会话历史数据回填工具：将上游 FastGPT 的历史记录批量同步至本地 message 表。

本地 message 表启用后，新产生的对话轮次在生成时直接持久化至数据库；建表前创建的
存量会话记录仍仅保存在上游 FastGPT 中。可执行以下命令完成一次性批量回填：

    uv run python -m server.chat.backfill

该脚本具备幂等性：本地表中已存在消息记录的会话将自动跳过，不会覆盖本地已有数据。
"""

import asyncio
from uuid import UUID

from sqlalchemy import select

from server.chat import messages as chat_messages
from server.core.config import load_settings
from server.db import ChatSession, db_session
from server.upstream import ChatRecord, FastGPT, FastGPTError, open_fastgpt

_PAGE_SIZE = 100


async def main() -> None:
    fastgpt = open_fastgpt(load_settings())
    if fastgpt is None:
        print("FastGPT 配置缺失，无法执行历史记录回填")
        return

    try:
        with db_session() as session:
            targets = [item.id for item in session.scalars(select(ChatSession)).all()]

        for session_id in targets:
            # read_messages 在数据库异常时原样上抛：回填脚本无法读取本地表时
            # 应立即终止报错，不可误判为空会话继续回填。
            existing = chat_messages.read_messages(session_id)
            if existing:
                print(f"{session_id}: 已存在 {len(existing)} 条本地记录，跳过")
                continue
            records = await _records(session_id, fastgpt)
            if records is None:
                # 具体错误已在 _records 内输出至标准输出。
                continue
            if not chat_messages.backfill(
                session_id, chat_messages.rounds_from_records(records)
            ):
                print(f"{session_id}: 写入数据库失败，未完成回填")
                continue
            print(f"{session_id}: 已回填 {len(records)} 条记录")
    finally:
        await fastgpt.aclose()


async def _records(session_id: UUID, fastgpt: FastGPT) -> list[ChatRecord] | None:
    records: list[ChatRecord] = []
    offset = 0
    while True:
        try:
            page = await fastgpt.records(session_id, offset, _PAGE_SIZE)
        except FastGPTError as exc:
            # 输出上游请求失败详情（异常实例包含失败步骤、HTTP 状态码与响应片段）。
            print(f"{session_id}: 获取上游历史记录失败：{exc}")
            return None
        records.extend(page.records)
        offset += _PAGE_SIZE
        if offset >= page.total:
            return records


if __name__ == "__main__":
    asyncio.run(main())
