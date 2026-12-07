import {CircleAlert, TriangleAlert} from 'lucide-react';
import {useState} from 'react';
import {errorLang, explain, sessionExpiredText} from '../../api/failure.ts';
import {ApiError} from '../../api/http.ts';
import {changePassword} from '../../api/profile.ts';
import {format, translations} from '../../i18n/index.ts';
import {htmlLang, type Locale} from '../../type/locale.ts';
import {CloseButton} from '../close-button/CloseButton.tsx';
import {
  allowedChars,
  MAX_PASSWORD_LENGTH,
  passwordRejected,
} from '../settings/password-strength.ts';
import {PasswordStrength} from '../settings/PasswordStrength.tsx';
import {Modal} from '../shell/Modal.tsx';

/** 管理员账号密码最小长度，与后端 min_length_for_role('admin') 的密码策略限制保持一致。 */
const MIN_PASSWORD_LENGTH_ADMIN = 8;

/**
 * 控制台「修改我的密码」弹窗：管理员修改自身密码，与聊天侧共用后端 /api/password 接口，
 * 通过 src/api/profile.ts 中的 changePassword 提交请求。修改成功后服务端会注销该账号的全部会话，
 * 控制台当前登录态随之失效，界面切回登录表单以使用新密码重新登录。
 *
 * 该弹窗为自助修改入口，服务端不对控制台实施强制修改密码。输入字符过滤、客户端前置校验与
 * 密码强度评估均复用 settings/password-strength 模块，最小长度设为管理员要求的 8 位。
 * 弹窗顶部预先提示修改成功后所有已登录设备均会下线。
 */
export function ChangeMyPasswordDialog({
  locale,
  open,
  username,
  onClose,
  onSuccess,
  onReLogin,
}: {
  locale: Locale;
  open: boolean;
  /** 当前登录的管理员用户名（用于校验密码不得包含用户名）；无法获取时为 null。 */
  username: string | null;
  onClose: () => void;
  /** 修改密码成功：服务端已注销该账号全部会话，控制台切回登录界面并展示提示。 */
  onSuccess: () => void;
  /** 提交返回 401：当前会话已失效，切回登录界面并显示本地化的会话过期提示。 */
  onReLogin: (detail: string | null) => void;
}) {
  const text = translations[locale];
  const [oldPassword, setOldPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  // 客户端前置校验错误优先于先前残留的服务端错误，对应最近一次提交尝试的结果。
  const [gateError, setGateError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const blocked = busy || oldPassword === '' || newPassword === '' || confirmPassword === '';
  const shownError = gateError ?? error;
  // 客户端前置校验错误直接使用当前界面的 htmlLang[locale]；服务端与网络错误的 lang 属性
  // 由 errorLang 判定，命中本地化词条时标为 htmlLang[locale]，回退至后端简中 detail 时标为 zh-Hans。
  const shownErrorLang =
    shownError === gateError || shownError === null
      ? htmlLang[locale]
      : errorLang(shownError, locale);

  // 每次打开弹窗时清空上一次输入的密码与错误提示。在渲染阶段根据 open 变化直接同步状态
  // （与 Modal.tsx 一致），不通过 useEffect 重置，避免触发额外的级联渲染。
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setOldPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setGateError(null);
      setError(null);
      setBusy(false);
    }
  }

  async function submit() {
    if (blocked) {
      return;
    }
    // 客户端前置校验：复用与学生端修改密码页一致的长度与弱口令规则，最小长度取管理员的 8 位；
    // 本地可判定的不合规输入直接拦截，服务端仍会执行完整的密码策略校验。
    const rejected = passwordRejected(newPassword, MIN_PASSWORD_LENGTH_ADMIN);
    if (rejected === 'tooShort') {
      setGateError(
        format(text.passwordTooShort, {min: MIN_PASSWORD_LENGTH_ADMIN, max: MAX_PASSWORD_LENGTH}),
      );
      return;
    }
    if (rejected === 'tooCommon') {
      setGateError(text.passwordTooCommon);
      return;
    }
    setGateError(null);
    setBusy(true);
    setError(null);
    try {
      await changePassword(oldPassword, newPassword, confirmPassword);
      // 修改成功：服务端已注销该账号全部会话并清除 cookie，无需额外调用退出接口，直接切回控制台登录界面。
      onSuccess();
    } catch (submitError) {
      if (submitError instanceof ApiError && submitError.status === 401) {
        // 会话已失效：切回登录界面并显示本地化的会话过期提示。
        onReLogin(sessionExpiredText(submitError, locale));
        return;
      }
      // 旧密码错误、两次输入不一致、请求过于频繁（429）或网络连接失败均在弹窗内显示。
      setError(explain(submitError, locale, text.connectionError));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={open}
      titleId="admin-change-password-title"
      panelClass="w-full max-w-md p-8"
      onClose={onClose}
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          // blocked 为真时提交按钮已禁用，submit 内部会再次校验以防重复提交。
          void submit();
        }}
      >
        <CloseButton label={text.close} onClick={onClose} />
        <h2 id="admin-change-password-title" className="m-0 pr-10 text-xl" lang={htmlLang[locale]}>
          {text.changeMyPassword}
        </h2>
        {/* 预先提示：修改密码成功后将注销该账号的全部会话（包括当前控制台会话）。 */}
        <div className="alert bg-base-100" role="status">
          <TriangleAlert className="size-5 shrink-0 text-warning" aria-hidden="true" />
          <span className="min-w-0 flex-1 wrap-break-word" lang={htmlLang[locale]}>
            {text.changeMyPasswordWarning}
          </span>
        </div>
        <label className="fieldset">
          <span className="fieldset-label">{text.oldPassword}</span>
          <input
            className="input w-full"
            name="old-password"
            type="password"
            autoComplete="current-password"
            value={oldPassword}
            onChange={(event) => setOldPassword(allowedChars(event.target.value))}
          />
        </label>
        <fieldset className="fieldset gap-2">
          <label className="fieldset">
            <span className="fieldset-label">{text.newPassword}</span>
            <input
              className="input w-full"
              name="new-password"
              type="password"
              autoComplete="new-password"
              value={newPassword}
              onChange={(event) => setNewPassword(allowedChars(event.target.value))}
            />
          </label>
          <p className="m-0 text-xs text-stone-500" lang={htmlLang[locale]}>
            {text.passwordHintAdmin}
          </p>
          <PasswordStrength locale={locale} password={newPassword} username={username} />
        </fieldset>
        <label className="fieldset">
          <span className="fieldset-label">{text.confirmPassword}</span>
          <input
            className="input w-full"
            name="new-password-confirm"
            type="password"
            autoComplete="new-password"
            value={confirmPassword}
            onChange={(event) => setConfirmPassword(allowedChars(event.target.value))}
          />
        </label>
        {shownError ? (
          <p className="m-0 flex items-center gap-1.5" role="alert" lang={shownErrorLang}>
            <CircleAlert className="size-4 shrink-0 text-error" aria-hidden="true" />
            <span>{shownError}</span>
          </p>
        ) : null}
        <div className="flex justify-end gap-2">
          <button type="button" className="btn btn-outline" onClick={onClose}>
            {text.cancel}
          </button>
          <button type="submit" className="btn btn-primary" disabled={blocked} aria-busy={busy}>
            {busy ? (
              <span className="loading loading-spinner loading-sm" aria-hidden="true" />
            ) : (
              text.changePassword
            )}
          </button>
        </div>
      </form>
    </Modal>
  );
}
