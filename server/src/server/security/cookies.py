"""登录 cookie 的常量与设置/清除辅助。"""

from fastapi import Response

COOKIE_NAME = "login"
COOKIE_MAX_AGE = 7 * 24 * 60 * 60
# 管理员控制台的独立登录 cookie（见 docs/ACCOUNT_MANAGEMENT.md「账号角色与端侧隔离」）。
# 聊天端与控制台凭证相互隔离：聊天端不接受 admin_login，控制台不接受 login。
ADMIN_COOKIE_NAME = "admin_login"


def set_cookie(response: Response, name: str, token: str) -> None:
    response.set_cookie(
        key=name,
        value=token,
        max_age=COOKIE_MAX_AGE,
        httponly=True,
        samesite="lax",
        path="/",
    )


def clear_cookie(response: Response, name: str) -> None:
    response.delete_cookie(
        key=name,
        path="/",
        httponly=True,
        samesite="lax",
    )
