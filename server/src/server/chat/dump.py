"""单轮对话状态诊断工具：并排读取指定会话在 Redis 的进行中回复缓存与数据库 message 表。

本工具为只读命令行脚本，不修改任何数据库或缓存状态，用于在轮次异常滞留、前端展示状态异常
或排查缓存与持久化记录一致性时查看两侧实时数据。

用法（在 server/ 目录下执行）：

    uv run python -m server.chat.dump <session_id> [turn_id]

- session_id：会话 UUID（对应对话请求中的 chat_id）。
- turn_id：可选的轮次 UUID；传入时在 message 表输出中以 >> 标记该轮次对应的记录行。

运行前需确保本地或目标 PostgreSQL 与 Redis 服务可访问。输出结果包含用户提问与助手回复的
首尾各 40 个字符预览，请勿粘贴至公开渠道。
"""

import asyncio
import sys
from uuid import UUID

from redis.exceptions import RedisError

from server.chat import messages as chat_messages
from server.chat.reply_store import read_partial

_PREVIEW_CHARS = 40
_USAGE = "用法：uv run python -m server.chat.dump <session_id> [turn_id]"


def main(argv: list[str]) -> int:
    if len(argv) not in (2, 3):
        print(_USAGE)
        return 2
    try:
        session_id = UUID(argv[1])
    except ValueError:
        print(f"session_id 不是合法的 UUID：{argv[1]}")
        return 2
    turn_id: UUID | None = None
    if len(argv) == 3:
        try:
            turn_id = UUID(argv[2])
        except ValueError:
            print(f"turn_id 不是合法的 UUID：{argv[2]}")
            return 2

    _dump_reply_store(session_id)
    _dump_messages(session_id, turn_id)
    return 0


def _dump_reply_store(session_id: UUID) -> None:
    """读取并输出指定会话在 Redis 中的进行中回复缓存。"""
    print(f"== Redis 进行中回复缓存（会话 {session_id}）==")
    try:
        # read_partial 为异步协程（基于 redis.asyncio），本脚本为同步 CLI 入口，
        # 通过 asyncio.run 创建临时事件循环执行单次读取即可。
        partial = asyncio.run(read_partial(session_id))
    except RedisError as error:
        print(f"读取 Redis 失败：{error}")
        print()
        return
    if partial.status is None:
        print("status: （无：Redis 中无该会话的进行中回复缓存）")
    else:
        print(f"status: {partial.status}")
    print(f"turn_id: {partial.turn_id or '-'}")
    print(f"提问长度: {len(partial.question or '')}")
    text = partial.text
    print(f"回答长度: {len(text)}")
    print(f"回答预览: {_preview(text)}")
    print()


def _dump_messages(session_id: UUID, turn_id: UUID | None) -> None:
    """读取并输出指定会话在数据库 message 表中的持久化记录。"""
    print(f"== 数据库 message 表（会话 {session_id}）==")
    rows = chat_messages.read_messages(session_id)
    if not rows:
        print("（无本地记录：会话不存在或尚未写入 message 表）")
        return
    if turn_id is not None:
        print(f"目标轮次：{turn_id}（匹配行以 >> 标出）")
    matched = 0
    for row in rows:
        is_target = turn_id is not None and row.turn_id == str(turn_id)
        if is_target:
            matched += 1
        print(
            f"{'>>' if is_target else '  '} "
            f"seq={row.seq} role={row.role} turn_id={row.turn_id} "
            f"status={row.status} chars={len(row.text)} "
            f"attachments={len(row.attachments)}"
        )
    if turn_id is not None and matched == 0:
        print(
            ">> 注意：message 表中未找到该轮次记录"
            "（可能初始写入失败，或已在重试时被删除）"
        )


def _preview(text: str) -> str:
    """截取文本首尾各 40 个字符作为单行预览；短文本原样返回。"""
    if text == "":
        return "（空）"
    if len(text) <= _PREVIEW_CHARS * 2:
        return text
    return f"{text[:_PREVIEW_CHARS]}…{text[-_PREVIEW_CHARS:]}"


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
