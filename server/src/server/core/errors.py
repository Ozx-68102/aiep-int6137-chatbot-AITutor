"""全局异常处理器与跨模块共享的用户可见文案。"""

import logging

from fastapi import FastAPI, HTTPException, Request, Response, status
from fastapi.exception_handlers import http_exception_handler
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic_core import ErrorDetails

logger = logging.getLogger("server.core.errors")

LOGIN_REQUIRED = "未登录或会话已过期，请重新登录"
# 会话鉴权类 401 响应的 reason 取值定义（对应 docs/ACCOUNT_MANAGEMENT.md「会话状态通道」
# 的 HTTP 响应约定）：令牌无效、已过期或已吊销统一归为 expired；disabled（账号被停用）
# 待 account.disabled 列补充后启用（详见同文档「待补充的表结构与令牌吊销」一节）。
# 登录接口因密码错误返回的 401 不携带 reason 字段，前端按表单认证错误处理。
REASON_EXPIRED = "expired"
REASON_DISABLED = "disabled"
SERVER_ERROR = "服务器错误"
NO_LANGUAGE = "账号语言配置异常，请联系管理员"


class SessionUnauthorized(HTTPException):
    """会话鉴权类 401 异常：响应 JSON 在 detail 之外额外携带 reason 字段。

    新增字段保持向后兼容（仅读取 detail 的客户端不受影响）。reason 的可选值见
    REASON_* 常量说明；当前仅下发 expired。
    """

    def __init__(self, reason: str = REASON_EXPIRED) -> None:
        super().__init__(status.HTTP_401_UNAUTHORIZED, LOGIN_REQUIRED)
        self.reason = reason


async def validation_error_handler(
    _request: Request, exc: RequestValidationError
) -> Response:
    """将请求参数校验失败统一格式化为单条中文提示的 422 JSON 响应。

    前端错误解析器约定读取 {"detail": "<字符串>"} 结构；Pydantic 默认返回的
    422 错误正文为数组结构，需在此统一聚合为字符串。
    """
    return JSONResponse(
        status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
        content={"detail": _validation_message(exc)},
    )


async def unhandled_error_handler(request: Request, exc: Exception) -> Response:
    if isinstance(exc, HTTPException):
        return await http_exception_handler(request, exc)

    # 仅输出单行错误摘要，异常调用栈由 uvicorn 统一输出，避免重复打印导致日志体积膨胀。
    logger.error("请求失败 %s %s：%s", request.method, request.url.path, exc)
    return JSONResponse(
        status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
        content={"detail": SERVER_ERROR},
    )


async def session_unauthorized_handler(
    _request: Request, exc: SessionUnauthorized
) -> Response:
    """生成会话鉴权类 401 响应：{"detail": "<中文提示>", "reason": "<原因标识>"}。

    detail 字段保持为字符串，附加 reason 字段向后兼容。由于 SessionUnauthorized
    继承自 HTTPException，异常分发按 MRO 优先匹配本处理器。
    """
    return JSONResponse(
        status_code=status.HTTP_401_UNAUTHORIZED,
        content={"detail": exc.detail, "reason": exc.reason},
        headers={"Cache-Control": "no-store"},
    )


def _validation_message(exc: RequestValidationError) -> str:
    """将 Pydantic 校验错误列表拼接为单条中文提示，保留可读字段路径前缀。"""
    parts: list[str] = []
    for error in exc.errors():
        field = _field_name(error["loc"])
        text = _validation_text(error)
        parts.append(f"{field}：{text}" if field else text)
    return "；".join(parts) or "请求参数不合法"


def _field_name(loc: tuple[int | str, ...]) -> str:
    """提取去除顶层位置前缀（body、path 等）后的参数字段名。

    若剩余路径全为数字索引（如顶层 JSON 解析失败时的偏移位置），则不作为字段名展示。
    """
    names = [str(item) for item in loc]
    if names and names[0] in {"body", "path", "query", "cookie", "header"}:
        names = names[1:]
    if names and all(name.isdigit() for name in names):
        return ""
    return ".".join(names)


def _validation_text(error: ErrorDetails) -> str:
    # 自定义校验器抛出的 ValueError 已包含中文提示，剥离默认前缀后直接使用。
    message = error["msg"].removeprefix("Value error, ")
    kind = error.get("type")
    if kind == "missing":
        return "缺少必填字段"
    if kind == "json_invalid":
        return "请求体不是合法的 JSON"
    if kind in {"model_type", "model_attributes_type"}:
        return "请求体必须是 JSON 对象"
    if kind in {
        "uuid_parsing",
        "uuid_validation",
        "uuid_type",
        "string_type",
        "int_type",
        "bool_type",
    }:
        return "格式不正确"
    limits = error.get("ctx")
    if kind == "string_too_short" and isinstance(limits, dict):
        return f"长度不能少于 {limits.get('min_length', '?')} 个字符"
    if kind == "string_too_long" and isinstance(limits, dict):
        return f"长度不能超过 {limits.get('max_length', '?')} 个字符"
    return message


def install_handlers(app: FastAPI) -> None:
    """向 FastAPI 应用实例注册全局异常处理器。"""
    # Starlette 类型签名仅声明 HTTPException 与 WebSocketException 处理器类型，
    # 而 FastAPI 运行时支持注册任意异常子类处理器，此处对以下两处注册逐行豁免类型检查。
    app.add_exception_handler(
        RequestValidationError,
        validation_error_handler,  # pyright: ignore[reportArgumentType]
    )
    app.add_exception_handler(Exception, unhandled_error_handler)
    app.add_exception_handler(
        SessionUnauthorized,
        session_unauthorized_handler,  # pyright: ignore[reportArgumentType]
    )
