"""登录令牌：签发、校验续期、吊销与周期清扫。"""

import asyncio
import hashlib
import logging
import secrets
from datetime import UTC, datetime, timedelta
from uuid import UUID

from sqlalchemy import delete, exists, func, select, update
from sqlalchemy.orm import Session

from server import attachment as attachment_store
from server.db import Account, LoginToken, db_session
from server.pushbus import REASON_EXPIRED, publish
from server.security.cookies import COOKIE_MAX_AGE

logger = logging.getLogger("server.security.tokens")

SWEEP_INTERVAL_SECONDS = 600.0


def token_hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def login_deadline() -> datetime:
    return datetime.now(UTC) + timedelta(seconds=COOKIE_MAX_AGE)


def new_token(session: Session, account: Account) -> str:
    token = secrets.token_urlsafe(32)
    session.add(
        LoginToken(
            account=account,
            token_hash=token_hash(token),
            expires_at=login_deadline(),
        )
    )
    return token


def renew_login_token(
    session: Session, login_cookie: str | None
) -> tuple[UUID, bool] | None:
    """单条 SQL 原子完成登录令牌校验与续期，并返回账号主键及强制改密标记。

    通过 UPDATE ... WHERE expires_at > now() RETURNING 单次往返替代先查后写；
    WHERE 子句关联 account 表后，由 PostgreSQL 编译为带 FROM account 的 UPDATE，
    通过 RETURNING 直接带回 account.must_change_password 列，无需附加第二次查询。
    当令牌不存在或已过期时统一返回 None，由调用方负责构造 401 响应。
    synchronize_session=False 可跳过会话内对象状态同步及前置 SELECT 查询。
    """
    if login_cookie is None or login_cookie == "":
        return None
    row = session.execute(
        update(LoginToken)
        .where(
            LoginToken.token_hash == token_hash(login_cookie),
            LoginToken.expires_at > func.now(),
            LoginToken.account_id == Account.id,
        )
        .values(expires_at=login_deadline())
        .returning(LoginToken.account_id, Account.must_change_password)
        .execution_options(synchronize_session=False)
    ).first()
    if row is None:
        return None
    account_id, must_change_password = row
    return account_id, must_change_password


def renew_cookie_token(login_cookie: str) -> tuple[UUID, bool] | None:
    """供请求中间件调用的独立会话封装：开启数据库事务执行令牌校验与续期，返回账号主键及强制改密标记。"""
    with db_session() as session:
        return renew_login_token(session, login_cookie)


def revoke_login_token(session: Session, login_cookie: str | None) -> bool:
    """吊销单张未过期的登录令牌（用于主动退出登录），返回是否成功删除有效记录。

    令牌不存在或已过期时均返回 False（已过期记录交由后台定时任务统一清理）。
    """
    if login_cookie is None or login_cookie == "":
        return False
    token_id = session.scalar(
        delete(LoginToken)
        .where(
            LoginToken.token_hash == token_hash(login_cookie),
            LoginToken.expires_at > func.now(),
        )
        .returning(LoginToken.id)
        .execution_options(synchronize_session=False)
    )
    return token_id is not None


def _sweep_expired_tokens() -> set[UUID]:
    """批量删除已到期的登录令牌，并返回本次被清理令牌所属的去重账号主键集合。

    使用单条 DELETE ... RETURNING account_id（命中 ix_login_token_expires_at），
    以便后台循环在清理完成后向无其他有效令牌的账号推送登录态失效事件。
    设置 synchronize_session=False 的原因与 renew_login_token 相同；返回集合自动去重，
    同一账号在单轮清扫中有多张令牌同时到期时仅做一次后续检查。
    """
    with db_session() as session:
        rows = session.execute(
            delete(LoginToken)
            .where(
                LoginToken.expires_at <= datetime.now(UTC),
            )
            .returning(LoginToken.account_id)
            .execution_options(synchronize_session=False)
        )
        return {row[0] for row in rows}


def _account_has_live_token(account_id: UUID) -> bool:
    """通过 SELECT EXISTS 判断指定账号当前是否仍持有至少一张未过期的有效令牌。"""
    with db_session() as session:
        return bool(
            session.scalar(
                select(
                    exists(
                        select(LoginToken.id).where(
                            LoginToken.account_id == account_id,
                            LoginToken.expires_at > func.now(),
                        )
                    )
                )
            )
        )


async def sweep_expired_tokens_loop() -> None:
    """后台过期令牌清扫循环：启动后立即执行，随后按 SWEEP_INTERVAL_SECONDS 周期执行。

    将过期令牌清理从常规请求路径（避免每次请求触发全表扫描）移至独立后台任务；
    单轮清扫异常仅记录警告日志而不终止循环，待数据库恢复后由下一周期继续清理。
    每轮删除完成后逐一核验受影响账号：由于每台登录设备独立持有一张令牌，仅当该账号名下已无任何
    有效令牌时，才通过推送总线（server/pushbus.py）广播失效事件（reason=expired），
    避免因单台设备令牌自然过期而误通知其他仍在有效登录期内的设备。
    """
    while True:
        try:
            swept = await asyncio.to_thread(_sweep_expired_tokens)
            # 事件推送置于数据库删除事务成功提交之后（to_thread 返回即代表事务已提交），
            # 防止事务回滚时误发过期通知。
            for account_id in swept:
                # 仅当该账号已无任何未过期令牌时才推送过期事件，避免影响同账号其他设备。
                if await asyncio.to_thread(_account_has_live_token, account_id):
                    continue
                publish(account_id, {"reason": REASON_EXPIRED})
        except Exception as exc:
            logger.warning("清扫过期令牌失败：%s", exc, exc_info=True)
        try:
            removed_attachments = await asyncio.to_thread(
                attachment_store.sweep_unclaimed_attachments
            )
            if removed_attachments:
                logger.info(
                    "后台清扫：已删除 %d 条超时未绑定轮次的附件记录",
                    removed_attachments,
                )
        except Exception as exc:
            logger.warning("清扫未绑定附件记录失败：%s", exc, exc_info=True)
        await asyncio.sleep(SWEEP_INTERVAL_SECONDS)
