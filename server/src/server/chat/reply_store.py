"""Redis 进行中回复缓存、单会话并发互斥抢占与停止标记管理。"""

import json
import logging
from collections.abc import AsyncIterator, Sequence
from contextlib import asynccontextmanager
from dataclasses import dataclass
from uuid import UUID

from pydantic import ValidationError

# redis.asyncio 复用 redis.exceptions 中的异常类层次结构（基类为 RedisError）。
from redis.exceptions import RedisError, ResponseError

from server.attachments import AttachmentItem
from server.chat.status import ABORTED, COMPLETED, FAILED, STREAMING
from server.core.config import load_settings
from server.core.redis import get_redis

logger = logging.getLogger("server.chat.reply_store")

# 轮次状态常量统一定义在 chat/status.py 中。Redis 存储值存在一处历史兼容约定：
# 已完成状态在 Redis 中存储为 "finished"，以保证滚动更新期间新旧进程读写兼容；
# 字符串映射仅在本模块读写边界处执行（详见 chat/status.py 模块说明）。
_REDIS_FINISHED = "finished"

_STOP_TTL_SECONDS = 60


@dataclass(frozen=True)
class PartialReply:
    status: str | None
    text: str
    turn_id: str | None
    question: str | None
    attachments: tuple[AttachmentItem, ...] = ()


@asynccontextmanager
async def _tolerate(operation: str, chat_id: UUID) -> AsyncIterator[None]:
    """进行中回复缓存属于可选增强机制，Redis 写入失败时仅记录警告，不中断主对话流程。"""
    try:
        yield
    except RedisError:
        logger.warning("Redis 写入失败 %s %s", operation, chat_id, exc_info=True)


# 使用 SET ... GET（Redis 6.2+ 支持）单步原子执行「读取旧状态并写入新状态」：
# - 不采用 Lua 脚本的原因：生产环境 Redis ACL 未授权 eval/evalsha 命令（实测返回
#   NoPermissionError），一旦脚本调用失败进入降级分支，单会话并发互斥检查将失效。
# - 不采用 SET NX 的原因：上一轮结束后状态键在 TTL 到期前仍保留在 Redis 中，
#   正常连续提问会导致 SET NX 持续失败；若回退至「先读后写」则重新引入并发竞态窗口。
# SET 命令位于生产环境 Redis ACL 的授权范围内。
async def claim_round(
    chat_id: UUID,
    turn_id: str,
    question: str,
    attachments: Sequence[AttachmentItem] = (),
) -> bool:
    """原子抢占当前会话的生成轮次：若无活跃生成轮次，则完成本轮状态与元数据登记。

    返回 True 表示抢占成功：状态键已置为 streaming，轮次元数据键（轮次编号与提问文本）
    已写入，且上一轮残留的进行中回复缓存已清理。返回 False 表示该会话已有活跃轮次，
    调用方应返回 HTTP 409（未抢占成功的请求同样将状态键写为 streaming 并顺延 TTL，
    无额外副作用）。

    自愈机制：若状态键为 streaming 但轮次元数据键缺失（如前次写入中途 Redis 瞬断），
    通过对轮次元数据键执行 SET ... NX 由服务端原子裁决：NX 成功方赢得本轮并补齐缓存后
    返回 True，失败方返回 False。

    Redis 不可用时降级放行并返回 True，保持与 round_in_flight 相同的可用性优先原则：
    进行中回复缓存不可用时不阻断基础对话功能，仅暂时失去单会话互斥保护。
    """
    ttl = load_settings().redis_key_ttl_seconds
    try:
        previous = await get_redis().set(
            _status_key(chat_id), STREAMING, ex=ttl, get=True
        )
    except RedisError:
        logger.warning(
            "Redis 原子抢占轮次失败 chat_id=%s，降级放行",
            chat_id,
            exc_info=True,
        )
        return True
    if previous == STREAMING:
        # 运行期残留状态自愈：状态键旧值为 streaming，但对应的轮次元数据键可能缺失。
        # 成因：上方状态键抢占与下方元数据键写入分两步执行，若两步之间 Redis 连接中断，
        # 或流式失败收尾阶段遭遇二次取消，可能遗留「状态键为 streaming、元数据键缺失」
        # 的状态，导致该会话在 TTL（默认 600 秒）到期前持续触发 409 冲突。
        # 此处对轮次元数据键补充执行一次带相同 TTL 的 SET ... NX 原子裁决：
        # - 若元数据键已存在（确有活跃轮次），NX 返回失败，本函数返回 False；
        # - 若元数据键缺失（确认为残留状态），NX 写入成功，当前请求接管本轮并在清理旧
        #   文本缓存后返回 True。
        # 不采用「先删状态键再重试抢占」的原因：高并发下两个请求可能先后删除对方刚写入的
        # 状态键，导致同一会话出现双重并发轮次；SET ... NX 保证仅单个请求可接管成功，
        # 且无需引入 ACL 范围外的命令（详见 docs/FINDINGS.md 相关实测记录）。
        try:
            won = await get_redis().set(
                _turn_key(chat_id),
                _turn_value(turn_id, question, attachments),
                ex=ttl,
                nx=True,
            )
        except RedisError:
            # 无法访问 Redis 核验是否为残留状态时，按会话仍在占用处理并拒绝本次请求，
            # 防止同一会话出现并发生成轮次。
            logger.warning(
                "Redis 核验轮次占用状态失败 chat_id=%s，按会话占用中处理",
                chat_id,
                exc_info=True,
            )
            return False
        if not won:
            # 轮次元数据键已存在：当前确有活跃轮次或已被另一并发请求接管，拒绝本次请求。
            return False
        # NX 写入成功，确认为残留状态：状态键与元数据键均已就绪，继续清理旧文本缓存；
        # 若清理失败仅记录警告，不中断本轮执行。
        try:
            await get_redis().delete(_text_key(chat_id))
        except RedisError:
            logger.warning(
                "Redis 清理残留回复缓存失败 chat_id=%s，本轮继续执行",
                chat_id,
                exc_info=True,
            )
        return True
    # 抢占通过后写入轮次元数据并清除旧文本缓存；若写入失败不回退状态键，本轮继续执行，
    # 仅断流恢复与进行中回复缓存降级（与 _tolerate 策略一致）。
    try:
        pipe = get_redis().pipeline(transaction=False)
        pipe.set(
            _turn_key(chat_id),
            _turn_value(turn_id, question, attachments),
            ex=ttl,
        )
        pipe.delete(_text_key(chat_id))
        await pipe.execute()
    except RedisError:
        logger.warning(
            "Redis 轮次登记写入失败 %s，这一轮照常进行",
            chat_id,
            exc_info=True,
        )
    return True


# 启动阶段兼容性探测键：置于 h2botapp-chat: 前缀下，探测后立即删除并附带 10 秒 TTL。
_PROBE_KEY = "h2botapp-chat:probe:set-get"


async def probe_set_get_support() -> None:
    """在服务启动阶段发送一次 SET ... GET 命令，探测 Redis 版本兼容性（lifespan 调用）。

    claim_round 依赖 Redis 6.2 起支持的 SET ... GET 原子操作。若部署的 Redis 版本过低，
    服务端将返回语法错误（ResponseError），并在运行期被 claim_round 的降级分支捕获放行，
    导致单会话并发互斥检查静默失效。因此启动时执行一次显式探测：
    - 执行成功：输出 info 日志，确认单会话并发互斥检查可用；
    - 捕获 ResponseError：输出 error 日志提示升级 Redis（版本低于 6.2）；
    - 其他连接类异常：输出 warning 日志，不阻断服务启动。

    不采用 INFO 命令检测版本的原因：生产环境 Redis ACL 未授权执行 INFO 命令
    （详见 docs/FINDINGS.md 相关记录）。
    """
    try:
        client = get_redis()
        await client.set(_PROBE_KEY, "1", ex=10, get=True)
        await client.delete(_PROBE_KEY)
    except ResponseError:
        logger.error(
            "Redis 版本低于 6.2，不支持 SET ... GET，"
            "单会话并发互斥检查将失效，请升级 Redis"
        )
    except RedisError:
        logger.warning("Redis 连接失败，无法探测 SET ... GET 支持情况", exc_info=True)
    else:
        logger.info("Redis SET ... GET 可用，单会话并发互斥检查就绪")


async def discard_reply(chat_id: UUID) -> None:
    """在轮次未产出有效内容或重试回滚时，清除该会话已登记的状态、增量文本与轮次元数据键。"""
    async with _tolerate("discard_reply", chat_id):
        await get_redis().delete(
            _status_key(chat_id), _text_key(chat_id), _turn_key(chat_id)
        )


async def append_chunk(chat_id: UUID, text: str) -> None:
    if text == "":
        return

    async with _tolerate("append_chunk", chat_id):
        ttl = load_settings().redis_key_ttl_seconds
        pipe = get_redis().pipeline(transaction=False)
        pipe.set(_status_key(chat_id), STREAMING, ex=ttl)
        pipe.append(_text_key(chat_id), text)
        pipe.expire(_text_key(chat_id), ttl)
        await pipe.execute()


async def _mark(chat_id: UUID, value: str) -> None:
    """更新会话轮次状态键，并同步顺延增量文本键与轮次元数据键的过期时间。"""
    ttl = load_settings().redis_key_ttl_seconds
    pipe = get_redis().pipeline(transaction=False)
    pipe.set(_status_key(chat_id), value, ex=ttl)
    pipe.expire(_text_key(chat_id), ttl)
    pipe.expire(_turn_key(chat_id), ttl)
    await pipe.execute()


async def mark_finished(chat_id: UUID) -> None:
    async with _tolerate("mark_finished", chat_id):
        await _mark(chat_id, _REDIS_FINISHED)


async def mark_failed(chat_id: UUID) -> None:
    async with _tolerate("mark_failed", chat_id):
        await _mark(chat_id, FAILED)


async def mark_aborted(chat_id: UUID) -> None:
    """将轮次状态标记为已中止（aborted），保留已写入的流式增量文本缓存。"""
    async with _tolerate("mark_aborted", chat_id):
        await _mark(chat_id, ABORTED)


async def store_available() -> bool:
    try:
        return bool(await get_redis().ping())
    except RedisError:
        return False


async def read_partial(chat_id: UUID) -> PartialReply:
    """读取进行中回复缓存；Redis 异常时原样上抛，供客户端区分无轮次与存储故障。"""
    raw_status, raw_text, raw_turn = await get_redis().mget(
        _status_key(chat_id), _text_key(chat_id), _turn_key(chat_id)
    )
    status = _as_text(raw_status)
    if status == _REDIS_FINISHED:
        # 将 Redis 存储兼容值映射为进程内统一的状态常量 completed。
        status = COMPLETED
    text = _as_text(raw_text)
    turn_id, question, attachments = _turn_parts(raw_turn)
    if status is None:
        return PartialReply(
            status=None,
            text="",
            turn_id=turn_id,
            question=question,
            attachments=attachments,
        )

    if text is None:
        text = ""

    return PartialReply(
        status=status,
        text=text,
        turn_id=turn_id,
        question=question,
        attachments=attachments,
    )


async def round_in_flight(chat_id: UUID) -> bool:
    """查询指定会话是否存在 streaming 状态的轮次；Redis 异常时降级返回 False。"""
    try:
        return (await read_partial(chat_id)).status == STREAMING
    except RedisError:
        logger.warning(
            "读取 Redis 轮次状态失败 chat_id=%s，降级按空闲处理", chat_id, exc_info=True
        )
        return False


async def request_stop(chat_id: UUID, turn_id: str) -> None:
    """写入指定轮次的中止请求标记。

    按轮次编号记录停止信号：即便停止请求先于对话请求到达服务端，后续到达的同编号对话请求
    检测到该标记后也将直接按已中止处理，保证请求乱序到达时的行为一致性。
    """
    if turn_id == "":
        return

    async with _tolerate("request_stop", chat_id):
        await get_redis().set(_stop_key(chat_id), turn_id, ex=_STOP_TTL_SECONDS)


async def stop_requested(chat_id: UUID, turn_id: str) -> bool:
    """检查指定轮次是否已收到中止请求标记；Redis 异常时降级返回 False。"""
    if turn_id == "":
        return False

    try:
        value = await get_redis().get(_stop_key(chat_id))
    except RedisError:
        logger.warning(
            "读取 Redis 停止标记失败 chat_id=%s，降级按未停止处理",
            chat_id,
            exc_info=True,
        )
        return False

    return value == turn_id


async def current_turn_id(chat_id: UUID) -> str:
    """读取指定会话当前登记的轮次编号；未登记或 Redis 异常时返回空字符串。"""
    try:
        return (await read_partial(chat_id)).turn_id or ""
    except RedisError:
        logger.warning(
            "读取 Redis 轮次编号失败 chat_id=%s，按无活跃轮次处理",
            chat_id,
            exc_info=True,
        )
        return ""


# 会话轮次相关缓存键的全部后缀：状态、流式增量文本、轮次元数据与停止标记。
# 与下方键名构造函数保持一致；限流计数键（h2botapp-chat:ratelimit:*）不匹配这些后缀，
# 不会被启动清理任务误删。
_ROUND_KEY_SUFFIXES = (":status", ":text", ":turn", ":stop")


async def clear_leftover_round_keys() -> int:
    """清理 h2botapp-chat: 前缀下前次进程运行残留的会话轮次缓存键，返回删除的键数量。

    仅供应用启动阶段（lifespan）调用：基于单进程部署前提，服务刚启动时不存在活跃轮次，
    匹配后缀的轮次键均为前次运行残留（详见 lifespan.py 调用处说明及
    docs/CHAT_STREAM_PROTOCOL.md「单进程前提」一节）。
    使用非阻塞的 SCAN 分批迭代删除；Redis 异常则原样上抛，由调用方捕获并记录警告。
    """
    client = get_redis()
    removed = 0
    for suffix in _ROUND_KEY_SUFFIXES:
        batch: list[str] = []
        async for key in client.scan_iter(match=f"h2botapp-chat:*{suffix}", count=100):
            batch.append(key)
            if len(batch) >= 100:
                removed += await client.delete(*batch)
                batch.clear()
        if batch:
            removed += await client.delete(*batch)
    return removed


def _turn_value(
    turn_id: str,
    question: str,
    attachments: Sequence[AttachmentItem] = (),
) -> str:
    payload: dict[str, object] = {"id": turn_id, "question": question}
    if attachments:
        payload["attachments"] = [item.model_dump(mode="json") for item in attachments]
    return json.dumps(payload, ensure_ascii=False)


def _turn_parts(
    raw: object,
) -> tuple[str | None, str | None, tuple[AttachmentItem, ...]]:
    text = _as_text(raw)
    if text is None:
        return None, None, ()
    try:
        payload = json.loads(text)
    except json.JSONDecodeError:
        return None, None, ()
    if not isinstance(payload, dict):
        return None, None, ()
    turn_id = payload.get("id")
    question = payload.get("question")
    raw_attachments = payload.get("attachments")
    parsed_attachments: list[AttachmentItem] = []
    if isinstance(raw_attachments, list):
        for entry in raw_attachments:
            try:
                parsed_attachments.append(AttachmentItem.model_validate(entry))
            except ValidationError:
                continue
    return (
        turn_id if isinstance(turn_id, str) else None,
        question if isinstance(question, str) else None,
        tuple(parsed_attachments),
    )


def _as_text(value: object) -> str | None:
    if isinstance(value, str):
        return value

    if isinstance(value, bytes):
        return value.decode()

    return None


def _status_key(chat_id: UUID) -> str:
    return f"h2botapp-chat:{chat_id}:status"


def _text_key(chat_id: UUID) -> str:
    return f"h2botapp-chat:{chat_id}:text"


def _turn_key(chat_id: UUID) -> str:
    return f"h2botapp-chat:{chat_id}:turn"


def _stop_key(chat_id: UUID) -> str:
    return f"h2botapp-chat:{chat_id}:stop"
