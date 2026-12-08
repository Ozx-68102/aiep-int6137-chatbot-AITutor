import asyncio
from collections.abc import AsyncIterator

from server.chat.streaming import framing
from server.chat.streaming.relay import Relay

HEARTBEAT_SECONDS = 15.0


async def sse_stream(relay: Relay) -> AsyncIterator[str]:
    """消费中继队列并向客户端输出 SSE 事件流；连续 15 秒无输出时插入空闲心跳帧。

    空闲心跳采用 SSE 注释帧（": ping"），仅解析 data 行的客户端自动忽略，用于保活。
    结束哨兵（None）与取消语义不变：wait_for 超时仅取消当次等待而不弹出队列元素，
    不会丢失已入队的事件帧。

    结束帧顺序：当 relay.done_status 已确定时，正常完成路径在 "data: [DONE]" 前先行输出
    event: done 帧；失败或中止路径无 [DONE] 帧，收到哨兵 None 时补发 done 帧后关闭流。

    done 事件帧代表流结束时刻的即时状态判定，数据库持久化记录为最终状态：
    后台收尾任务 _write_round_end 事后与上游历史核对时可能将 failed 修正为 completed，
    done 帧不等待该异步核对且下发后不作回改；客户端流式阶段的即时提示以 done 帧为准，
    页面刷新后加载的历史状态以数据库（/messages 接口返回字段）为准。
    """
    done_sent = False
    while True:
        try:
            item = await asyncio.wait_for(relay.queue.get(), HEARTBEAT_SECONDS)
        except TimeoutError:
            yield ": ping\n\n"
            continue
        if item is None:
            # 流式中继结束：失败或被中止路径不下发 [DONE]，在此处补发 done 事件帧。
            outcome = relay.done_status
            if not done_sent and outcome is not None:
                yield framing.done_chunk(
                    relay.turn_id, outcome, relay.done_reason, relay.sent_bytes()
                )
            break
        if item == framing.DONE_FRAME and not done_sent:
            outcome = relay.done_status
            if outcome is not None:
                yield framing.done_chunk(
                    relay.turn_id, outcome, relay.done_reason, relay.sent_bytes()
                )
                done_sent = True
        yield item


async def empty_sse(done: str | None = None) -> AsyncIterator[str]:
    """输出不含回复正文的短 SSE 流（不下发 [DONE] 帧）。

    轮次启动前已中止的路径传入 done 帧（status=aborted, reason=stop, bytes_sent=0），
    在流内显式通知终止状态，使前端无需根据连接关闭方式推断结果；
    幂等重复请求路径不传参数，直接返回空流供前端读取持久化状态。
    """
    if done is not None:
        yield done
