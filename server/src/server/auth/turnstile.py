"""Cloudflare Turnstile 人机验证模块：供聊天端与控制台登录接口前置校验。

前端登录表单将 Turnstile 组件生成的一次性验证令牌置于请求体的 cf-turnstile-response
字段提交；本模块向 Cloudflare siteverify 接口发起校验，仅当同时满足以下三项条件时放行：
success 为 True、action 与当前登录接口约定值一致、hostname 位于 TURNSTILE_HOSTNAMES
白名单内。若任一条件不满足、服务端配置缺失或 siteverify 请求异常，均采取默认拒绝
（fail-closed）策略，统一返回 HTTP 403。

服务端密钥（.env 中的 TURNSTILE_SECRET）仅保留在后端，前端仅持有公开的 sitekey。
人机验证置于限流锁定查询与密码校验之前：未通过的请求不访问数据库、不执行 Argon2 计算，
亦不计入登录失败限流计数。
"""

import ipaddress
import logging

import httpx2
from fastapi import HTTPException, Request, status

from server.core.config import load_settings

logger = logging.getLogger("server.auth.turnstile")

# 与前端 Turnstile 组件约定的 action 标识（对应 src/hooks/use-turnstile.ts 调用处）。
ACTION_LOGIN = "login"
ACTION_ADMIN_LOGIN = "admin_login"

_SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify"
_DETAIL = "人机验证未通过，请完成验证后重试"
# 验证令牌最大长度上限（与 LoginRequest 模型的字段长度上限保持一致）。
_MAX_TOKEN_LENGTH = 2048


def _forbidden() -> HTTPException:
    return HTTPException(status.HTTP_403_FORBIDDEN, _DETAIL)


def _client_ip(request: Request) -> str:
    """提取用于提交至 siteverify 的客户端公网 IP（remoteip 为可选参数）。

    本地开发环境下请求经由 Vite 代理转发，提取到的客户端地址为本地回环地址；
    非全局公网 IP 对 siteverify 无参考价值，此时返回空字符串以省略该字段。
    """
    client = request.client
    if client is None:
        return ""
    try:
        ip = ipaddress.ip_address(client.host)
    except ValueError:
        return ""
    return client.host if ip.is_global else ""


def _expected_hostnames() -> set[str]:
    settings = load_settings()
    return {
        item.strip() for item in settings.turnstile_hostnames.split(",") if item.strip()
    }


async def ensure_human(token: str, action: str, request: Request) -> None:
    """执行 Turnstile 服务端验证；校验未通过时抛出 HTTP 403，通过则正常返回。"""
    settings = load_settings()
    secret = settings.turnstile_secret.get_secret_value()
    hostnames = _expected_hostnames()
    if not token or len(token) > _MAX_TOKEN_LENGTH or not secret or not hostnames:
        raise _forbidden()

    data: dict[str, str] = {"secret": secret, "response": token}
    client_ip = _client_ip(request)
    if client_ip:
        data["remoteip"] = client_ip

    try:
        async with httpx2.AsyncClient(timeout=httpx2.Timeout(10.0)) as http:
            response = await http.post(_SITEVERIFY_URL, data=data)
        response.raise_for_status()
        result = response.json()
    except (httpx2.HTTPError, ValueError):
        # siteverify 请求失败或响应非合法 JSON 时记警告日志，并按默认拒绝策略返回 403。
        logger.warning("siteverify 调用失败 action=%s", action)
        raise _forbidden() from None

    if not isinstance(result, dict):
        raise _forbidden()

    if (
        result.get("success") is not True
        or result.get("action") != action
        or result.get("hostname") not in hostnames
    ):
        # error-codes 不含用户敏感信息，可记入日志排障；令牌原文与密钥绝不记录。
        logger.info(
            "人机验证未通过 action=%s error-codes=%s",
            action,
            result.get("error-codes"),
        )
        raise _forbidden()
