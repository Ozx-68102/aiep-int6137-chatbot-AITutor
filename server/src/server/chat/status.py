"""对话轮次状态常量与字面量类型定义（全局单一来源）。

数据库 message.status 列、Redis 状态缓存、日志摘要 turn_summary 的 outcome 与
done_status 字段，以及 SSE 流中 done 帧的 status 字段，统一引用本模块的四个状态值
（详见 docs/CHAT_STREAM_PROTOCOL.md「状态词表」一节）。

Redis 底层存储存在唯一一处兼容例外：已完成状态在 Redis 中沿用历史字符串 "finished"，
以保证滚动部署期间新旧进程交错读写时兼容；reply_store 在自身读写边界处完成存储值与
本模块 COMPLETED 常量的双向转换，"finished" 不向模块外泄漏。
"""

from typing import Literal

STREAMING: Literal["streaming"] = "streaming"
COMPLETED: Literal["completed"] = "completed"
FAILED: Literal["failed"] = "failed"
ABORTED: Literal["aborted"] = "aborted"

# 状态字面量类型别名：供函数签名与模型字段标注使用，避免退化为宽泛的 str 类型。
# DoneStatus 不包含 streaming，因为 done 事件帧仅在轮次进入终态时下发。
TurnStatus = Literal["streaming", "completed", "failed", "aborted"]
DoneStatus = Literal["completed", "failed", "aborted"]
DoneReason = Literal["stop", "upstream", "internal"]
