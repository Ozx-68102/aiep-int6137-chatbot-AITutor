"""环境配置模型与进程级单例加载器：统一从仓库根目录 .env 读取运行参数。"""

import logging
from typing import Self

from pydantic import (
    Field,
    SecretStr,
    ValidationError,
    field_validator,
    model_validator,
)
from pydantic_settings import BaseSettings, SettingsConfigDict

from server.core.logging import configure_logging
from server.core.paths import repo_root

logger = logging.getLogger("server.core.config")

_FASTGPT_FIELDS = (
    ("FASTGPT_BASE_URL", "fastgpt_base_url"),
    ("FASTGPT_API_KEY", "fastgpt_api_key"),
    ("FASTGPT_APP_ID", "fastgpt_app_id"),
)


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=repo_root() / ".env",
        env_file_encoding="utf-8",
        extra="ignore",
        case_sensitive=False,
    )

    debug: int = 0
    fastgpt_base_url: str = ""
    fastgpt_api_key: SecretStr = SecretStr("")
    fastgpt_app_id: str = ""
    # 上游请求读取超时（秒）：约束等待首字节响应及流式相邻数据块的最大间隔。
    fastgpt_read_timeout_seconds: float = Field(default=30.0, gt=0)
    database_host: str = Field(min_length=1)
    database_port: int = Field(ge=1, le=65535)
    database_name: str = Field(min_length=1)
    database_user: str = Field(min_length=1)
    database_password: SecretStr = Field(min_length=1)
    redis_host: str = Field(min_length=1)
    redis_port: int = Field(ge=1, le=65535)
    redis_key_ttl_seconds: int = Field(ge=1)
    redis_user: str = Field(min_length=1)
    redis_password: SecretStr = Field(min_length=1)
    # Turnstile 人机验证配置（用于登录接口前置验证）。turnstile_secret 仅保存在服务端；
    # turnstile_hostnames 为允许的前端主机名列表（逗号分隔），开发环境填 localhost，
    # 生产环境填真实域名且不含 localhost 或 127.0.0.1。缺任一配置时登录接口采取默认拒绝
    # （fail-closed）策略，统一返回 HTTP 403（见 server/auth/turnstile.py）。
    turnstile_secret: SecretStr = SecretStr("")
    turnstile_hostnames: str = ""

    @field_validator("debug", mode="before")
    @classmethod
    def _debug_flag(cls, value: object) -> int:
        if isinstance(value, str):
            value = value.strip()
        if value == 1 or value == "1":
            return 1
        return 0

    @field_validator(
        "fastgpt_base_url",
        "fastgpt_app_id",
        "fastgpt_api_key",
        "fastgpt_read_timeout_seconds",
        "database_host",
        "database_name",
        "database_user",
        "database_password",
        "redis_host",
        "redis_user",
        "redis_password",
        "turnstile_hostnames",
        mode="before",
    )
    @classmethod
    def _strip_text(cls, value: object) -> object:
        return value.strip() if isinstance(value, str) else value

    @model_validator(mode="after")
    def _fastgpt_required_outside_debug(self) -> Self:
        if self.debug == 1:
            return self

        missing = empty_fastgpt_fields(self)
        if missing:
            names = "、".join(missing)
            raise ValueError(f"FastGPT 配置为空：{names}")
        return self


def empty_fastgpt_fields(settings: Settings) -> list[str]:
    missing: list[str] = []
    for env_name, attr in _FASTGPT_FIELDS:
        value = getattr(settings, attr)
        if isinstance(value, SecretStr):
            value = value.get_secret_value()
        if value == "":
            missing.append(env_name)
    return missing


def _validation_message(exc: ValidationError) -> str:
    parts: list[str] = []
    for error in exc.errors():
        loc = error["loc"]
        message = str(error["msg"]).removeprefix("Value error, ")
        if loc:
            parts.append(f"{str(loc[0]).upper()}: {message}")
        else:
            parts.append(message)

    return "；".join(parts)


_cached: Settings | None = None


def load_settings() -> Settings:
    global _cached
    if _cached is not None:
        return _cached

    configure_logging()
    try:
        # noinspection PyArgumentList
        settings = Settings()  # pyright: ignore[reportCallIssue]
    except ValidationError as exc:
        message = _validation_message(exc)
        logger.error("配置无效，进程无法启动：%s", message)
        raise RuntimeError(f"配置无效，进程无法启动：{message}") from None

    missing = empty_fastgpt_fields(settings)
    if settings.debug == 1 and missing:
        names = "、".join(missing)
        logger.warning(
            "调试模式已开启，以下 FastGPT 配置为空：%s。"
            "依赖上述配置的接口请求将会失败，服务继续运行。",
            names,
        )

    if settings.debug == 1:
        # 调试模式下将 server 日志级别下调至 DEBUG，输出完整请求体与上游原始流帧。
        logging.getLogger("server").setLevel(logging.DEBUG)

    _cached = settings
    return settings
