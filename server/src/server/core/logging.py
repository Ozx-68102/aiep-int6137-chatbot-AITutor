"""日志初始化、5 MB 文件轮转归档及对话轮次编号上下文绑定。"""

import contextvars
import logging
import traceback
from datetime import datetime
from pathlib import Path

from uvicorn.logging import DefaultFormatter

from server.core.paths import repo_root

_FORMAT = "%(asctime)s %(levelname)s %(name)s [turn %(turn_id)s] %(message)s"
_STREAM_FORMAT = "%(levelprefix)s %(message)s"
_LOG_PATH = repo_root() / "logs" / "server.log"
_MAX_BYTES = 5 * 1024 * 1024
# 日志归档文件堆积告警阈值：文件数量或总字节数任一超标时记录警告日志。
# 日志归档采用只增不删策略，此处仅输出运维告警，不自动删除历史归档文件。
_ARCHIVE_WARN_COUNT = 20
_ARCHIVE_WARN_BYTES = 500 * 1024 * 1024
_FILE_HANDLER: logging.FileHandler | None = None

# 当前请求上下文关联的对话轮次编号，在对话与停止端点入口处写入。
# asyncio 创建后台任务时会自动复制上下文，使收尾任务的日志自动携带同一 turn_id；
# 非轮次请求上下文默认输出 "-"。
_TURN_ID: contextvars.ContextVar[str] = contextvars.ContextVar("turn_id", default="")


def set_turn_context(turn_id: str) -> None:
    """在当前异步上下文中绑定对话轮次编号，供后续日志记录使用。"""
    _TURN_ID.set(turn_id)


class _TurnFilter(logging.Filter):
    """将当前上下文中的轮次编号注入 LogRecord，供日志格式串 %(turn_id)s 渲染。"""

    def filter(self, record: logging.LogRecord) -> bool:
        record.turn_id = _TURN_ID.get() or "-"
        return True


class _SizeLogFile(logging.FileHandler):
    def __init__(self, path: Path, max_bytes: int) -> None:
        self._max_bytes = max_bytes
        super().__init__(path, encoding="utf-8")

    def emit(self, record: logging.LogRecord) -> None:
        try:
            if self._should_rotate(record):
                self._rotate()
            super().emit(record)
        except Exception as error:
            if logging.raiseExceptions:
                traceback.print_exception(error)

    def _should_rotate(self, record: logging.LogRecord) -> bool:
        stream = self.stream
        if stream is None:
            stream = self._open()
            self.stream = stream
        message = f"{self.format(record)}\n".encode()
        stream.seek(0, 2)
        return stream.tell() + len(message) >= self._max_bytes

    def _rotate(self) -> None:
        if self.stream is not None:
            self.stream.close()
            self.stream = None

        source = Path(self.baseFilename)
        if source.exists():
            source.rename(_archive_path(source))
        self.stream = self._open()
        _warn_if_archives_pile_up(source.parent)


def configure_logging() -> None:
    logging.getLogger("server").setLevel(logging.INFO)
    # 放宽根日志器级别至 INFO，确保 httpx2 等第三方库的运行日志一并写入日志文件。
    root = logging.getLogger()
    if root.level > logging.INFO:
        root.setLevel(logging.INFO)

    handler = _file_handler()
    _attach(logging.getLogger(), handler)
    _attach(logging.getLogger("uvicorn"), handler)
    _attach(logging.getLogger("uvicorn.access"), handler)
    # 控制台输出复用 uvicorn 的格式化器，保持终端日志排版与配色一致。
    _attach(logging.getLogger(), _stream_handler())
    logging.getLogger("server.core.logging").info("日志写入 %s", _LOG_PATH)


def _file_handler() -> logging.FileHandler:
    global _FILE_HANDLER
    if _FILE_HANDLER is not None:
        return _FILE_HANDLER

    _LOG_PATH.parent.mkdir(parents=True, exist_ok=True)
    handler = _SizeLogFile(_LOG_PATH, _MAX_BYTES)
    handler.setFormatter(logging.Formatter(_FORMAT))
    handler.addFilter(_TurnFilter())
    _FILE_HANDLER = handler
    return handler


def _stream_handler() -> logging.StreamHandler:
    handler = logging.StreamHandler()
    handler.setFormatter(DefaultFormatter(fmt=_STREAM_FORMAT))
    handler.addFilter(_TurnFilter())
    return handler


def _attach(logger: logging.Logger, handler: logging.Handler) -> None:
    if handler in logger.handlers:
        return
    logger.addHandler(handler)


def _warn_if_archives_pile_up(log_dir: Path) -> None:
    """在每次日志轮转完成后统计历史归档数量与总大小，超过阈值时输出告警日志。

    仅在触发文件轮转时执行，调用频率低，目录扫描与 stat 开销可忽略。
    """
    # 历史归档文件命名格式为 server-<时间戳>.log（见 _archive_path），
    # 当前活跃日志文件 server.log 不会被匹配计入。
    archives = list(log_dir.glob("server-*.log"))
    total_bytes = sum(item.stat().st_size for item in archives)
    if len(archives) > _ARCHIVE_WARN_COUNT or total_bytes > _ARCHIVE_WARN_BYTES:
        logging.getLogger("server.core.logging").warning(
            "日志归档已堆积：%d 个、共 %.1f MB；无自动清理策略，请人工处理",
            len(archives),
            total_bytes / (1024 * 1024),
        )


def _archive_path(source: Path) -> Path:
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S-%f")
    candidate = source.with_name(f"server-{stamp}.log")
    index = 2
    while candidate.exists():
        candidate = source.with_name(f"server-{stamp}-{index}.log")
        index += 1
    return candidate
