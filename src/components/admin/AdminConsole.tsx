import {CircleAlert, RotateCw} from 'lucide-react';
import {useEffect, useRef, useState} from 'react';
import {
  adminLogin,
  adminLogout,
  adminResetPassword,
  fetchAdminAccounts,
  type AdminAccount,
  type ResetPasswordResult,
} from '../../api/admin.ts';
import {
  connectionFailure,
  errorLang,
  explain,
  sessionExpiredText,
  type LoginOutcome,
} from '../../api/failure.ts';
import {ApiError} from '../../api/http.ts';
import {useDocumentMeta} from '../../hooks/use-document-meta.ts';
import {translations} from '../../i18n/index.ts';
import {readCachedProfile} from '../../session/profile-cache.ts';
import {htmlLang, localeFromSystem, type Locale} from '../../type/locale.ts';
import {AdminLoginForm} from './AdminLoginForm.tsx';
import {ChangeMyPasswordDialog} from './ChangeMyPasswordDialog.tsx';
import {ConfirmAdminLogout} from './ConfirmAdminLogout.tsx';
import {ConfirmResetPassword} from './ConfirmResetPassword.tsx';
import {NewPasswordPanel} from './NewPasswordPanel.tsx';

/**
 * 管理员控制台：路径为 /admin 时整页独立渲染，与聊天侧互不共享状态，
 * 不请求 /api/profile，不进入聊天视图，登录态由独立的 admin_login cookie 维护。
 *
 * 组件挂载时先请求一次账号列表：cookie 有效则直接渲染列表，返回 401 则显示登录表单。
 * 界面语言优先读取本地缓存记录，无缓存时跟随系统语言。
 */
export function AdminConsole() {
  const [locale] = useState<Locale>(() => readCachedProfile()?.locale ?? localeFromSystem());
  const text = translations[locale];
  const [checking, setChecking] = useState(true);
  const [accounts, setAccounts] = useState<AdminAccount[] | null>(null);
  const [loginError, setLoginError] = useState<string | null>(null);
  const [loginBusy, setLoginBusy] = useState(false);
  const [confirmLogout, setConfirmLogout] = useState(false);
  const [logoutBusy, setLogoutBusy] = useState(false);
  const [logoutError, setLogoutError] = useState<string | null>(null);
  const [resetUsername, setResetUsername] = useState<string | null>(null);
  const [resetError, setResetError] = useState<string | null>(null);
  const [resetResult, setResetResult] = useState<ResetPasswordResult | null>(null);
  const [refreshBusy, setRefreshBusy] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  // 「修改我的密码」弹窗（自助修改入口，服务端不对控制台执行强制修改密码）。
  const [changePasswordOpen, setChangePasswordOpen] = useState(false);
  // 本次在页面内登录的管理员用户名，供修改密码弹窗校验密码是否包含用户名。
  // 若挂载时通过已有 cookie 恢复会话，列表接口不返回当前管理员身份，此时保持为 null。
  const [adminUsername, setAdminUsername] = useState<string | null>(null);
  // 登录表单上方的中性状态提示（修改密码成功后提示使用新密码重新登录）。
  const [loginNotice, setLoginNotice] = useState<string | null>(null);

  // 通过 useDocumentMeta 同步页面 lang 属性与标签页标题；
  // 控制台为独立页面，标题附带控制台名称。
  useDocumentMeta(locale, text.adminConsole);

  useEffect(() => {
    let cancelled = false;
    fetchAdminAccounts().then(
      (items) => {
        if (cancelled) {
          return;
        }
        setAccounts(items);
        setChecking(false);
      },
      (error: unknown) => {
        if (cancelled) {
          return;
        }
        setChecking(false);
        if (error instanceof ApiError && error.status === 401) {
          // 未登录时显示登录表单，不作为错误处理。
          return;
        }
        setLoginError(explain(error, locale, translations[locale].connectionError));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [locale]);

  /** 手动刷新：重新请求账号列表，失败时在表格上方显示错误提示。 */
  async function refreshAccounts() {
    if (refreshBusy) {
      return;
    }
    setRefreshBusy(true);
    setRefreshError(null);
    try {
      setAccounts(await fetchAdminAccounts());
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        // 会话失效：返回登录表单并显示本地化的会话过期提示。
        enterLoginForm(sessionExpiredText(error, locale));
        return;
      }
      setRefreshError(explain(error, locale, text.connectionError));
    } finally {
      setRefreshBusy(false);
    }
  }

  // 轮询回调需要读取最新的弹窗与手动刷新状态；React 禁止在渲染期间写入 ref，
  // 因此在 useEffect 中同步该引用（与 use-session-actions 的 depsRef 一致）。
  const pollSkipRef = useRef({dialogOpen: false, refreshBusy: false});
  useEffect(() => {
    pollSkipRef.current = {
      dialogOpen:
        confirmLogout || resetUsername !== null || resetResult !== null || changePasswordOpen,
      refreshBusy,
    };
  });

  // 自动轮询：已登录并展示账号列表时，每 30 秒静默拉取一次最新列表。
  // 遇到以下任一情况时跳过当次轮询，保持当前界面的本地交互状态：
  // - document.hidden 为真：标签页处于后台不可见状态，恢复可见后在后续周期继续；
  // - 任意弹窗打开（退出确认、重置密码确认、新密码展示、修改密码）：避免刷新干扰正在进行的操作；
  // - 手动刷新正在进行：避免并发请求互相覆盖结果。
  // 请求成功后静默更新列表数据，不弹出提示；请求失败（含 401）时静默忽略，
  // 留待下一轮询周期或管理员下一次显式操作时再处理会话状态。
  const accountsOpen = accounts !== null;
  useEffect(() => {
    if (!accountsOpen) {
      return;
    }
    let cancelled = false;
    const timer = window.setInterval(() => {
      if (document.hidden) {
        return;
      }
      const {dialogOpen, refreshBusy: manualBusy} = pollSkipRef.current;
      if (dialogOpen || manualBusy) {
        return;
      }
      fetchAdminAccounts().then(
        (items) => {
          if (!cancelled) {
            setAccounts(items);
          }
        },
        () => {
          // 静默轮询失败时不弹出错误提示。
        },
      );
    }, 30000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [accountsOpen]);

  async function submitLogin(
    username: string,
    password: string,
    turnstileToken: string,
  ): Promise<LoginOutcome> {
    if (loginBusy) {
      // 防御性返回：loginBusy 期间提交按钮已禁用，此处按失败状态处理以保持表单锁定。
      return 'failure';
    }
    setLoginBusy(true);
    setLoginError(null);
    setLoginNotice(null);
    try {
      const session = await adminLogin(username, password, turnstileToken);
      setAdminUsername(session.username);
      setAccounts(await fetchAdminAccounts());
      return 'ok';
    } catch (error) {
      // 401（密码错误）与 403（非管理员账号）均携带后端中文 detail：简中界面
      // 原样显示，英文与繁中界面优先按状态码映射本地化文案（规则见 src/api/failure.ts）。
      setLoginError(explain(error, locale, text.connectionError));
      return connectionFailure(error) ? 'connection' : 'failure';
    } finally {
      setLoginBusy(false);
    }
  }

  /** 退出登录后停留在控制台登录表单，不跳转至聊天页。 */
  async function signOut() {
    if (logoutBusy) {
      return;
    }
    setLogoutBusy(true);
    setLogoutError(null);
    try {
      await adminLogout();
      enterLoginForm(null);
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        // cookie 已失效，直接切回未登录表单状态。
        enterLoginForm(null);
        return;
      }
      setLogoutError(explain(error, locale, text.connectionError));
    } finally {
      setLogoutBusy(false);
    }
  }

  function enterLoginForm(detail: string | null) {
    setAccounts(null);
    setRefreshError(null);
    setConfirmLogout(false);
    setLogoutError(null);
    setResetUsername(null);
    setResetError(null);
    setResetResult(null);
    setChangePasswordOpen(false);
    setLoginNotice(null);
    setLoginError(detail);
  }

  /** 确认重置密码，返回 true 表示调用方可以关闭确认弹窗。 */
  async function confirmReset(): Promise<boolean> {
    if (resetUsername === null) {
      return false;
    }
    try {
      const result = await adminResetPassword(resetUsername);
      setResetUsername(null);
      setResetError(null);
      setResetResult(result);
      return true;
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        // 会话失效：关闭弹窗，返回登录表单并显示本地化的会话过期提示。
        enterLoginForm(sessionExpiredText(error, locale));
        return true;
      }
      // 404（账号不存在）等错误在当前弹窗内显示，保留背后的账号列表。
      setResetError(explain(error, locale, text.connectionError));
      return false;
    }
  }

  if (checking) {
    return <div className="h-full bg-base-200" />;
  }

  if (accounts === null) {
    return (
      <AdminLoginForm
        locale={locale}
        error={loginError}
        notice={loginNotice}
        busy={loginBusy}
        onSubmit={(username, password, turnstileToken) =>
          submitLogin(username, password, turnstileToken)
        }
      />
    );
  }

  return (
    <main className="mx-auto flex h-full w-full max-w-2xl flex-col gap-4 px-4 py-6">
      <header className="flex items-center justify-between gap-2">
        <h1 className="m-0 text-lg" lang={htmlLang[locale]}>
          {text.adminConsole}
        </h1>
        <div className="flex items-center gap-2">
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            aria-label={text.refreshAccounts}
            title={text.refreshAccounts}
            disabled={refreshBusy}
            aria-busy={refreshBusy}
            onClick={() => {
              void refreshAccounts();
            }}
          >
            {refreshBusy ? (
              <span className="loading loading-spinner loading-sm" aria-hidden="true" />
            ) : (
              <RotateCw aria-hidden="true" className="size-4" />
            )}
          </button>
          <button
            type="button"
            className="btn btn-outline"
            onClick={() => {
              setChangePasswordOpen(true);
            }}
          >
            <span lang={htmlLang[locale]}>{text.changeMyPassword}</span>
          </button>
          <button
            type="button"
            className="btn btn-outline"
            onClick={() => {
              setLogoutError(null);
              setConfirmLogout(true);
            }}
          >
            <span lang={htmlLang[locale]}>{text.logOut}</span>
          </button>
        </div>
      </header>
      {refreshError !== null ? (
        <p
          className="m-0 flex items-center gap-1.5"
          role="alert"
          lang={errorLang(refreshError, locale)}
        >
          <CircleAlert className="size-4 shrink-0 text-error" aria-hidden="true" />
          <span>{refreshError}</span>
        </p>
      ) : null}
      {/* 账号规模较小时直接全量渲染表格，暂不分页。 */}
      <div className="card overflow-x-auto border border-base-300 bg-base-100">
        <table className="table table-zebra">
          <thead>
            <tr lang={htmlLang[locale]}>
              <th>{text.username}</th>
              <th>{text.role}</th>
              <th>
                <span className="sr-only">{text.resetPassword}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {accounts.length === 0 ? (
              <tr>
                <td colSpan={3} className="py-8 text-center text-stone-500" lang={htmlLang[locale]}>
                  {text.noAccounts}
                </td>
              </tr>
            ) : null}
            {accounts.map((account) => (
              <tr key={account.username}>
                <td className="break-all">{account.username}</td>
                <td lang={htmlLang[locale]}>
                  {account.role === 'admin' ? text.roleAdmin : text.roleChat}
                </td>
                <td className="text-right">
                  <button
                    type="button"
                    className="btn btn-sm btn-outline"
                    onClick={() => {
                      setResetError(null);
                      setResetUsername(account.username);
                    }}
                  >
                    <span lang={htmlLang[locale]}>{text.resetPassword}</span>
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ConfirmResetPassword
        locale={locale}
        open={resetUsername !== null}
        username={resetUsername}
        error={resetError}
        onCancel={() => {
          setResetError(null);
          setResetUsername(null);
        }}
        onConfirm={confirmReset}
      />
      <NewPasswordPanel
        locale={locale}
        result={resetResult}
        onClose={() => {
          setResetResult(null);
        }}
      />
      <ChangeMyPasswordDialog
        locale={locale}
        open={changePasswordOpen}
        username={adminUsername}
        onClose={() => {
          setChangePasswordOpen(false);
        }}
        onSuccess={() => {
          // 修改密码成功后服务端会注销该账号的全部会话并清除 cookie，
          // 此处切回登录界面并提示使用新密码重新登录。
          enterLoginForm(null);
          setLoginNotice(text.passwordChanged);
        }}
        onReLogin={(detail) => {
          // 会话已失效：切回登录界面并显示会话过期提示。
          enterLoginForm(detail);
        }}
      />
      <ConfirmAdminLogout
        locale={locale}
        open={confirmLogout}
        error={logoutError}
        loggingOut={logoutBusy}
        onCancel={() => {
          setLogoutError(null);
          setConfirmLogout(false);
        }}
        onConfirm={() => {
          void signOut();
        }}
      />
    </main>
  );
}
