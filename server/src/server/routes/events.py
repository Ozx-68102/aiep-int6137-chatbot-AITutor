"""会话状态推送路由：GET /api/events，通过 SSE 向客户端主动推送登录态变更与失效事件。

协议定义见 docs/ACCOUNT_MANAGEMENT.md「会话状态通道」一节：
使用 SSE 命名事件 state 下发当前登录状态；连接建立后立即下发一次初始状态帧，
以便断线重连的客户端即时同步最新状态。底层进程内事件总线位于 server/pushbus.py，
基于单 worker 部署前提运行。
"""

import asyncio
import json
import logging
from collections.abc import AsyncIterator
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Cookie
from fastapi.responses import StreamingResponse

from server import pushbus
from server.db import db_session
from server.security import COOKIE_NAME, account_from_cookie
from server.streaming.framing import SSE_HEADERS

logger = logging.getLogger("server.routes.events")

router = APIRouter()

# 空闲心跳间隔（与聊天流 streaming/sse.py 的 HEARTBEAT_SECONDS 保持相同周期）：
# 15 秒无业务事件时下发一帧 SSE 注释帧 ": ping"，防止反向代理因空闲超时关闭长连接。
# 常量在本模块内独立维护，避免与聊天流中继模块产生跨职责依赖。
_HEARTBEAT_SECONDS = 15.0

# 各失效原因对应的默认中文提示文本；前端可依据 reason 映射多语言文案，或展示 message。
_MESSAGES: dict[str, str] = {
    pushbus.REASON_EXPIRED: "会话已过期，请重新登录",
    pushbus.REASON_PASSWORD_CHANGED: "密码已修改，所有设备已退出登录，请重新登录",
    pushbus.REASON_ADMIN_RESET: "密码已被管理员重置，请重新登录",
}
_FALLBACK_MESSAGE = "登录状态已失效，请重新登录"


def _state_frame(payload: dict) -> str:
    """构造与前端约定的 SSE 状态事件帧：event: state 加紧凑格式 JSON 载荷。

    序列化格式与聊天流命名事件帧（streaming/framing.py）保持一致：
    使用紧凑分隔符且设置 ensure_ascii=False。
    """
    data = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    return f"event: state\ndata: {data}\n\n"


@router.get("/api/events")
async def account_events(
    login_cookie: Annotated[str | None, Cookie(alias=COOKIE_NAME)] = None,
) -> StreamingResponse:
    """账号登录态 SSE 长连接端点：向客户端实时推送当前账号的会话有效性与失效原因。

    鉴权逻辑与其他聊天端账号级接口一致（复用 account_from_cookie）：
    未携带 cookie 返回 401（无 reason）；携带了无效、已过期或已吊销的令牌返回
    401 加 reason=expired（见 errors.py）；账号角色非 chat 返回 403。

    前后端交互协议约定：

    - 建立连接：前端进入已登录状态后通过 ``new EventSource("/api/events")`` 建立连接，
      同源请求自动携带登录 cookie，无需额外设置请求头。
    - 初始状态帧：连接建立后的首帧固定为 ``event: state`` 与
      ``data: {"valid":true,"account":<用户名>}``，确认通道已就绪。
    - 登录态失效帧：当收到 ``event: state`` 与
      ``data: {"valid":false,"reason":...,"message":...}`` 时，前端切换至
      「会话过期时的原页保留状态」，处理逻辑与收到带 reason 的 HTTP 401 响应一致
      （保留会话、消息与草稿，禁用发送并展示常驻提示，见 docs/CHAT_PAGE_BEHAVIOR.md）。
      reason 取值包括 expired（令牌到期清扫）、password_changed（账号已修改密码）与
      admin_reset（管理员在控制台重置了密码）；遇到未知 reason 值时同样按会话失效处理，
      可使用帧内 message 字段或前端默认提示文案。
    - 连接收尾与重连：服务端下发 valid:false 帧后主动关闭当前 SSE 流。浏览器 EventSource
      随后触发自动重连，此时原登录 cookie 已失效，收到 HTTP 401 后按规范停止重试并关闭；
      前端无需手动循环重连，待用户重新登录成功后创建新的 EventSource 实例即可。
    - 网络闪断或服务重启恢复：EventSource 自动重连后首帧收到 ``{"valid":true,...}``，
      即可确认登录态仍然有效。
    - 空闲心跳：每 15 秒无事件时下发注释帧 ``: ping``，EventSource 自动忽略该行。
    """
    # 在线程池中执行同步数据库鉴权查询，避免阻塞异步事件循环。
    account_id, username = await asyncio.to_thread(_account_snapshot, login_cookie)
    # 订阅注册延迟至异步生成器内部执行，确保由生成器的 finally 块成对执行退订；
    # 若客户端在响应流开始消费前即断开连接，生成器不会启动，从而避免遗留未退订的队列。
    return StreamingResponse(
        _event_stream(account_id, username, login_cookie),
        media_type="text/event-stream",
        headers=SSE_HEADERS,
    )


def _account_snapshot(login_cookie: str | None) -> tuple[UUID, str]:
    """在线程池中校验登录 cookie 并提取账号主键与用户名。

    须在 db_session 关闭前提取标量属性返回，避免提交关闭后访问过期 ORM 实例报错。
    """
    with db_session() as session:
        account = account_from_cookie(session, login_cookie)
        return account.id, account.username


async def _event_stream(
    account_id: UUID, username: str, login_cookie: str | None
) -> AsyncIterator[str]:
    """SSE 事件流生成器：先发初始状态帧，再持续转发总线事件，收到哨兵或失效事件后退出。

    完成总线订阅后先二次复验登录令牌再发送首帧：复验通过则下发 valid:true 供重连客户端
    确认有效状态；复验未通过则直接下发 valid:false（reason=expired）并关闭流。
    """
    queue, unsubscribe = pushbus.subscribe(account_id)
    try:
        # 消除鉴权与订阅之间的竞态窗口：端点入口鉴权与此处注册订阅之间存在时间差，
        # 若该窗口期内恰好发生令牌吊销或过期清扫，事件推送将因队列尚未注册而丢失。
        # 采用「先注册订阅、再二次复验令牌」即可闭合该窗口：复验未通过则立即下发失效帧，
        # 复验通过则此后发生的任何吊销事件均已保证进入当前订阅队列。
        try:
            await asyncio.to_thread(_account_snapshot, login_cookie)
        except Exception:
            # 令牌已过期、已吊销或无效（抛出 401）：下发失效状态帧并结束流。
            yield _state_frame(
                {
                    "valid": False,
                    "reason": pushbus.REASON_EXPIRED,
                    "message": _MESSAGES[pushbus.REASON_EXPIRED],
                }
            )
            return
        yield _state_frame({"valid": True, "account": username})
        while True:
            try:
                item = await asyncio.wait_for(queue.get(), _HEARTBEAT_SECONDS)
            except TimeoutError:
                # 下发空闲心跳注释帧。wait_for 超时仅取消当前等待器而不消费队列元素，
                # 不会丢失已入队的事件帧（与 streaming/sse.py 机制相同）。
                yield ": ping\n\n"
                continue
            if item is None:
                # 收到推送总线关停哨兵（pushbus.shutdown）：正常退出循环结束流，
                # 由客户端 EventSource 后续执行自动重连。
                break
            reason = item.get("reason")
            if reason is None:
                # 防御性缺省处理：按协议约定发布点均带 reason，若缺失则回退为 expired。
                logger.warning("推送载荷缺 reason，按 expired 处理")
                reason = pushbus.REASON_EXPIRED
            message = _MESSAGES.get(reason, _FALLBACK_MESSAGE)
            yield _state_frame({"valid": False, "reason": reason, "message": message})
            # 登录态失效事件下发后立即结束当前 SSE 流，不再维持已失效会话的长连接。
            break
    finally:
        # 无论因客户端断开连接（CancelledError）、收到关停哨兵还是下发失效帧退出，
        # 均须在 finally 中执行退订以释放内存中的队列引用。
        unsubscribe()
