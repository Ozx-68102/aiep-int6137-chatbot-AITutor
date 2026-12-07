import asyncio
import time
from typing import Literal

from server.turn_status import COMPLETED, TurnStatus


class Relay:
    def __init__(self) -> None:
        self.queue: asyncio.Queue[str | None] = asyncio.Queue()
        self.failed = False
        self.sent = False
        # 当前轮次已累计接收的流式回复正文，用于轮次结束时持久化写入数据库。
        self.text = ""
        # 轮次最终持久化状态（completed、aborted 或 failed）。
        self.status: TurnStatus = COMPLETED
        # 日志摘要计时基准：轮次开始时刻与收到首个内容块的单调时钟秒数。
        self.started_at = time.monotonic()
        self.first_content_at: float | None = None
        # 记录本轮是否向上游发过停止请求（用户主动触发停止，或流异常后服务端自动触发）。
        self.stop_sent = False
        # 归属账号主键（由对话路由鉴权后写入，供日志摘要行输出）。
        self.account_id: str | None = None
        # 本轮已向下游转发的工作流节点进度帧（flowNodeStatus）计数。
        self.progress = 0
        # 轮次编号，随 done 事件帧下发供前端按编号关联当前轮次。
        self.turn_id: str = ""
        # 随 done 事件帧下发的即时终态（数据库持久化状态为最终记录）；
        # 仅在轮次终态确定后赋值，sse_stream 仅在该字段非空时下发 done 帧。
        self.done_status: Literal["completed", "aborted", "failed"] | None = None
        # done 事件帧的终止原因：stop（用户主动中止）、upstream（上游返回失败）、
        # internal（本服务内部异常）；正常生成完成时为 None。
        self.done_reason: Literal["stop", "upstream", "internal"] | None = None

    def sent_bytes(self) -> int:
        """计算本轮已向前端下发的回复正文 UTF-8 字节数（不含工作流节点进度帧）。

        供 done 事件帧与日志摘要行的 bytes_sent 字段使用：len(self.text) 仅统计
        Unicode 字符数，对于多字节中文文本须编码为 UTF-8 后统计实际字节长度。
        """
        return len(self.text.encode("utf-8"))
