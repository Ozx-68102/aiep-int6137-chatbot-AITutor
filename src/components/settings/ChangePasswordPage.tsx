import {CircleAlert, CircleCheck, Eye, EyeOff, TriangleAlert} from 'lucide-react';
import {useState} from 'react';
import {errorLang} from '../../api/failure.ts';
import {format, translations} from '../../i18n/index.ts';
import {htmlLang, type Locale} from '../../type/locale.ts';
import {PasswordStrength} from './PasswordStrength.tsx';
import {allowedChars, MAX_PASSWORD_LENGTH, passwordRejected} from './password-strength.ts';

/** 聊天侧（学生）账号密码最小长度，与后端 min_length_for_role('chat') 的密码策略限制保持一致。 */
const MIN_PASSWORD_LENGTH = 6;

/**
 * 修改密码独立页面：采用整页视图，避免弹窗模式下误触遮罩层导致已输入的密码丢失
 * （密码输入框内容不写入本地缓存，关闭后无法恢复），仅通过页面内的取消按钮显式离开。
 *
 * 组件随路由切换卸载与重新挂载，三个密码输入框在进入页面时自动保持初始空值，无需手动重置。
 *
 * 三个密码框右侧均配有明文切换按钮，点击切换明文显示与掩码隐藏，兼容键盘操作与触屏点击。
 *
 * 组件支持两种路由模式：
 * 1. 强制修改密码拦截页（/force-change-pwd）：标题为「设置新密码」，顶部展示说明横幅提示初始或临时密码需先修改，
 *    退出按钮文案为「放弃本次登录」，点击后注销当前受限会话并返回登录页（use-auth-flow 的 cancelGatedLogin）。
 * 2. 自助修改密码页（/change-pwd，从个人资料进入）：标题为「修改密码」，退出按钮为「取消」并返回上一视图。
 * 两种模式共用同一表单主体，仅标题、顶部横幅与退出按钮文案不同。
 *
 * 提交状态反馈：点击提交后禁用按钮并显示加载指示器直至请求结束；修改成功后先在页内展示
 * 「密码已修改」提示（success 状态），期间保持按钮禁用以防重复提交，随后由上层应用跳转至登录页；
 * 修改失败则在页内直接展示错误原因。
 */
export function ChangePasswordPage({
  locale,
  username,
  error,
  busy,
  success = false,
  onSubmit,
  onCancel,
  forced = false,
}: {
  locale: Locale;
  username: string | null;
  error: string | null;
  busy: boolean;
  /** 修改密码请求已成功：顶部展示成功提示并保持按钮加载状态，等待上层应用跳转至登录页。 */
  success?: boolean | undefined;
  onSubmit: (oldPassword: string, newPassword: string, confirmPassword: string) => Promise<void>;
  onCancel?: (() => void) | undefined;
  /** 强制修改密码模式：顶部展示说明横幅，退出按钮改为「放弃本次登录」，点击后由 onCancel 注销当前受限会话。 */
  forced?: boolean | undefined;
}) {
  const text = translations[locale];
  const [oldPassword, setOldPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  // 三个密码框各自的明文显示开关状态。
  const [oldShown, setOldShown] = useState(false);
  const [newShown, setNewShown] = useState(false);
  const [confirmShown, setConfirmShown] = useState(false);
  const [gateError, setGateError] = useState<string | null>(null);
  const working = busy || success;
  const blocked = working || oldPassword === '' || newPassword === '' || confirmPassword === '';
  // 客户端前置校验错误优先于先前残留的服务端错误，对应最近一次提交尝试的结果。
  const shownError = gateError ?? error;
  // 客户端前置校验错误直接使用当前界面的 htmlLang[locale]；服务端与网络错误的 lang 属性
  // 由 errorLang 判定，命中本地化词条时标为 htmlLang[locale]，回退至后端简中 detail 时标为 zh-Hans。
  const shownErrorLang =
    shownError === gateError || shownError === null
      ? htmlLang[locale]
      : errorLang(shownError, locale);

  // 密码框右侧的明文显示切换按钮，显式指定 type="button" 以防触发表单提交。
  function revealToggle(shown: boolean, toggle: () => void) {
    return (
      <button
        type="button"
        onClick={toggle}
        aria-label={shown ? text.hidePassword : text.showPassword}
        aria-pressed={shown}
        className="absolute inset-y-0 right-0 grid place-items-center px-3 text-stone-500 hover:text-stone-800"
      >
        {shown ? (
          <EyeOff className="size-4" aria-hidden="true" />
        ) : (
          <Eye className="size-4" aria-hidden="true" />
        )}
      </button>
    );
  }

  return (
    <main className="flex h-full items-center justify-center bg-base-200 px-4">
      <form
        className="card w-full max-w-sm border border-base-300 bg-base-100"
        onSubmit={(event) => {
          event.preventDefault();
          // blocked 为真时提交按钮已禁用，此处再次拦截以防重复提交。
          if (blocked) {
            return;
          }
          // 客户端前置校验：在本地拦截不符合长度或命中弱口令的输入，不发起网络请求，提示文案按当前语言本地化。
          const rejected = passwordRejected(newPassword, MIN_PASSWORD_LENGTH);
          if (rejected === 'tooShort') {
            setGateError(
              format(text.passwordTooShort, {min: MIN_PASSWORD_LENGTH, max: MAX_PASSWORD_LENGTH}),
            );
            return;
          }
          if (rejected === 'tooCommon') {
            setGateError(text.passwordTooCommon);
            return;
          }
          setGateError(null);
          void onSubmit(oldPassword, newPassword, confirmPassword);
        }}
      >
        <div className="card-body gap-4">
          <h1 className="card-title" lang={htmlLang[locale]}>
            {forced ? text.setNewPassword : text.changePassword}
          </h1>
          {success ? (
            // 修改密码成功：在跳转至登录页前先展示成功状态提示。遵循 docs/UI_WARNINGS.md 采用白底深色字，
            // 仅图标使用成功语义色；设置 role="status" 以便屏幕阅读器播报结果。
            <div className="alert bg-base-100" role="status">
              <CircleCheck className="size-5 shrink-0 text-success" aria-hidden="true" />
              <span className="min-w-0 flex-1 wrap-break-word" lang={htmlLang[locale]}>
                {text.passwordChanged}
              </span>
            </div>
          ) : forced ? (
            // 强制修改密码模式的顶部说明横幅：提示用户当前使用的是初始或临时密码，需先完成修改。
            // 样式遵循 docs/UI_WARNINGS.md，采用白底深色字配警告色图标。
            <div className="alert bg-base-100" role="status">
              <TriangleAlert className="size-5 shrink-0 text-warning" aria-hidden="true" />
              <span className="min-w-0 flex-1 wrap-break-word" lang={htmlLang[locale]}>
                {text.mustChangePasswordNotice}
              </span>
            </div>
          ) : null}
          <label className="fieldset">
            <span className="fieldset-label">{text.oldPassword}</span>
            <span className="relative block">
              <input
                className="input w-full pr-11"
                name="old-password"
                type={oldShown ? 'text' : 'password'}
                autoComplete="current-password"
                value={oldPassword}
                onChange={(event) => setOldPassword(allowedChars(event.target.value))}
              />
              {revealToggle(oldShown, () => setOldShown((value) => !value))}
            </span>
          </label>
          <fieldset className="fieldset gap-2">
            <label className="fieldset">
              <span className="fieldset-label">{text.newPassword}</span>
              <span className="relative block">
                <input
                  className="input w-full pr-11"
                  name="new-password"
                  type={newShown ? 'text' : 'password'}
                  autoComplete="new-password"
                  value={newPassword}
                  onChange={(event) => setNewPassword(allowedChars(event.target.value))}
                />
                {revealToggle(newShown, () => setNewShown((value) => !value))}
              </span>
            </label>
            <p className="m-0 text-xs text-stone-500" lang={htmlLang[locale]}>
              {text.passwordHint}
            </p>
            <PasswordStrength locale={locale} password={newPassword} username={username} />
          </fieldset>
          <label className="fieldset">
            <span className="fieldset-label">{text.confirmPassword}</span>
            <span className="relative block">
              <input
                className="input w-full pr-11"
                name="new-password-confirm"
                type={confirmShown ? 'text' : 'password'}
                autoComplete="new-password"
                value={confirmPassword}
                onChange={(event) => setConfirmPassword(allowedChars(event.target.value))}
              />
              {revealToggle(confirmShown, () => setConfirmShown((value) => !value))}
            </span>
          </label>
          {shownError ? (
            <p className="m-0 flex items-center gap-1.5" role="alert" lang={shownErrorLang}>
              <CircleAlert className="size-4 shrink-0 text-error" aria-hidden="true" />
              <span>{shownError}</span>
            </p>
          ) : null}
          <div className="card-actions justify-end">
            {/* 退出按钮在两种模式下显示不同文案：普通模式为「取消」并返回上一页；
                强制模式为「放弃本次登录」，注销受限会话并返回登录页（cancelGatedLogin）。
                请求进行中或修改成功等待跳转期间禁用该按钮，避免中断流程。 */}
            {onCancel === undefined ? null : (
              <button
                type="button"
                className="btn btn-outline"
                onClick={onCancel}
                disabled={working}
              >
                {forced ? text.abandonLogin : text.cancel}
              </button>
            )}
            {/* 提交按钮：提交期间禁用并显示加载指示器，提供即时交互反馈并防止重复点击。 */}
            <button
              type="submit"
              className="btn btn-primary"
              disabled={blocked}
              aria-busy={working}
            >
              {working ? (
                <span className="loading loading-spinner loading-sm" aria-hidden="true" />
              ) : forced ? (
                text.setNewPassword
              ) : (
                text.changePassword
              )}
            </button>
          </div>
        </div>
      </form>
    </main>
  );
}
