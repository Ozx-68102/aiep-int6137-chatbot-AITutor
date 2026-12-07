"""密码哈希、校验与密码策略模块。

统一收口登录认证、自助修改密码及管理员重置密码所用的 Argon2 哈希参数与密码策略校验逻辑，
确保各端点的密码处理行为一致。

聊天端学生（chat）账号的最小密码长度为 6 位，与香港本地学生平台通行规范对齐
（如考评局 6 至 25 位、香港教育城不少于 6 个字符）；管理员（admin）账号保持至少 8 位。
鉴于 Argon2 哈希本身具备较高计算开销，学生账号的主要安全风险来自线下窥屏与口令共享，
因此策略不强制字符类别组合复杂度，通过弱口令拒绝列表拦截高频弱密码
（详见 docs/PARENT_PORTAL_PRIVACY.md）。
"""

import secrets
import string

from argon2 import PasswordHasher
from argon2.exceptions import InvalidHashError, VerificationError, VerifyMismatchError

# 控制台重置生成的随机密码仅供人工抄录输入，字符集仅包含大小写字母与数字以防辨识混淆。
_ALPHABET = string.ascii_letters + string.digits
# 密码最小长度按账号角色区分：chat（学生）至少 6 位，admin（管理员）至少 8 位。
MIN_LENGTH_CHAT = 6
MIN_LENGTH_ADMIN = 8
_MIN_LENGTH = MIN_LENGTH_ADMIN
_MAX_LENGTH = 128

# 高频弱口令拒绝列表：学生账号最小密码长度设为 6 位后，用于显式拦截常见弱口令。
# 比对时统一转换为小写（不区分大小写）。前端在
# src/components/settings/password-strength.ts 中维护相同列表，修改时须两边同步。
_WEAK_PASSWORDS = frozenset(
    {
        "123456",
        "1234567",
        "12345678",
        "123456789",
        "1234567890",
        "111111",
        "000000",
        "666666",
        "888888",
        "password",
        "passw0rd",
        "abc123",
        "a123456",
        "123abc",
        "qwerty",
        "qwertyuiop",
        "123123",
        "112233",
        "admin123",
        "iloveyou",
    }
)

_hasher = PasswordHasher()


def hash_password(password: str) -> str:
    return _hasher.hash(password)


def verify_password(stored_hash: str, password: str) -> bool:
    """校验明文密码是否与存储的 Argon2 哈希匹配；不匹配或哈希异常均返回 False。"""
    try:
        _hasher.verify(stored_hash, password)
    except (VerifyMismatchError, VerificationError, InvalidHashError):
        return False

    return True


def needs_rehash(stored_hash: str) -> bool:
    """检查存储哈希的参数是否滞后于当前配置；若滞后则在登录验证通过后重新计算哈希。"""
    try:
        return _hasher.check_needs_rehash(stored_hash)
    except InvalidHashError:
        # 存量哈希格式无效或无法解析时视为需要更新，以便在登录成功后重写为有效哈希。
        return True


def generate_password(length: int = 12) -> str:
    """生成指定长度的随机字母数字密码，供管理员控制台重置密码使用（豁免常规密码策略）。"""
    return "".join(secrets.choice(_ALPHABET) for _ in range(length))


def min_length_for_role(role: str) -> int:
    """返回指定账号角色对应的密码最小长度：chat（学生）为 6 位，其余角色为 8 位。"""
    if role == "chat":
        return MIN_LENGTH_CHAT
    return MIN_LENGTH_ADMIN


def check_password_policy(
    password: str, username: str, *, min_length: int | None = None
) -> str | None:
    """执行密码策略校验：校验通过返回 None，否则返回对应的中文错误提示。

    前端密码强度检测器使用相同规则提供即时提示，强制策略校验由本函数在服务端统一执行，
    返回的提示文本须与前端保持一致（职责划分见 docs/ACCOUNT_MANAGEMENT.md）。

    未显式传入 min_length 时默认按 8 位最小长度校验；修改密码端点按账号角色传入
    min_length_for_role(account.role)。
    """
    effective_min = _MIN_LENGTH if min_length is None else min_length
    # 密码须为连续无空格字符串：显式拒绝空格字符；
    # 制表符、换行符等控制字符由下方可打印 ASCII 字符范围校验拦截。
    if " " in password:
        return "密码不能包含空格"
    # 仅允许可打印 ASCII 字符（码位 32 至 126，空格已在上方拦截）。非 ASCII 字符通常由
    # 粘贴或输入法误触引入且在密码框中难以辨识；前端已做过滤，此处在服务端再次校验，
    # 防止绕过前端直接调用接口写入无法正常输入的字符。
    if any(ord(char) < 32 or ord(char) > 126 for char in password):
        return "密码只能包含英文字母、数字和常见英文符号"
    if len(password) < effective_min or len(password) > _MAX_LENGTH:
        return f"密码长度须为 {effective_min} 至 {_MAX_LENGTH} 个字符"
    if password.lower() in _WEAK_PASSWORDS:
        return "该密码过于常见，请重新设置"
    if username != "" and username.lower() in password.lower():
        return "密码不能包含用户名"
    return None
