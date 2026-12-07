import {CircleAlert} from 'lucide-react';
import {useEffect, useRef, useState} from 'react';
import {errorLang, type LoginOutcome} from '../../api/failure.ts';
import logoUrl from '../../assets/H-Squared_Bot_Vector.svg';
import {useTurnstile} from '../../hooks/use-turnstile.ts';
import {translations} from '../../i18n/index.ts';
import {htmlLang, type Locale} from '../../type/locale.ts';
import {LanguageMenu} from '../language/LanguageMenu.tsx';

export function LoginScreen({
  locale,
  error,
  notice,
  submitting,
  embedded = false,
  headingId,
  onLocale,
  onSubmit,
}: {
  locale: Locale;
  error: string | null;
  /** 中性状态提示（例如修改密码后的重新登录提示），采用 text-info 样式展示，不作为错误处理。 */
  notice?: string | null;
  submitting: boolean;
  /** 嵌入弹窗内的重新登录模式：省去整页布局容器与卡片外框，仅渲染表单内容。 */
  embedded?: boolean;
  /** 嵌入弹窗时绑定在标题上的 id，供外层 Modal 的 aria-labelledby 关联引用。 */
  headingId?: string;
  onLocale: (locale: Locale) => void;
  /** 人机验证通过后携带一次性令牌调用。返回值决定提交按钮后续状态：
   * 'failure' 锁定按钮直至修改用户名或密码；'connection' 保持可点击以便直接重试；
   * 'ok' 表示登录成功并即将切换视图。 */
  onSubmit: (username: string, password: string, turnstileToken: string) => Promise<LoginOutcome>;
}) {
  const text = translations[locale];
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  // 点击登录后的加载状态：覆盖等待验证脚本、执行人机验证与发送登录请求三个阶段，
  // 期间禁用提交按钮并显示加载指示器，直至进入成功或失败终态。
  const [working, setWorking] = useState(false);
  // 失败锁定状态：服务端拒绝登录或人机验证未通过时禁用提交按钮，直至用户修改输入。
  const [locked, setLocked] = useState(false);
  // 等待验证脚本加载超时（无法连接 Cloudflare）时显示本地连接错误提示，不锁定按钮。
  const [scriptGone, setScriptGone] = useState(false);
  // Turnstile 验证组件：点击登录后再挂载渲染，验证结果保留至用户修改用户名或密码时移除。
  // 容器 ref 在组件内创建并传入 hook，避免作为 hook 返回值在渲染期间被读取。
  const turnstileRef = useRef<HTMLDivElement | null>(null);
  const turnstile = useTurnstile('login', turnstileRef);
  // 登录请求在人机验证通过的异步回调中触发，触发时刻晚于点击时刻；通过 ref 读取最新输入值。
  // React 禁止在渲染期间写入 ref（react/refs），因此在 useEffect 中同步最新值。
  const usernameRef = useRef(username);
  const passwordRef = useRef(password);
  useEffect(() => {
    usernameRef.current = username;
    passwordRef.current = password;
  });
  const blocked = submitting || working || locked || username.trim() === '' || password === '';
  // 本地连接错误提示优先于父级传入的错误，对应最近一次点击的结果。
  // 错误行的 lang 属性由 errorLang 判定：命中本地化词条时标为 htmlLang[locale]，
  // 回退至后端返回的简体中文 detail 时标为 zh-Hans。
  const shownError = scriptGone ? text.connectionError : error;

  // 修改用户名或密码时重置失败状态：解除按钮锁定、清除本地连接错误提示并卸载验证组件；
  // 若当前正处于验证或请求进行中（working），则不中断流程。
  function dismissFailure() {
    if (working) {
      return;
    }
    setLocked(false);
    setScriptGone(false);
    turnstile.hide();
  }

  // 点击登录：立即进入加载状态，依次等待验证脚本就绪、渲染验证组件、验证通过后携带令牌提交。
  // 各阶段均有明确的结束条件（脚本加载超时上限、验证组件结果回调、请求 15 秒超时），加载状态不会无限挂起。
  function startLogin() {
    setWorking(true);
    setScriptGone(false);
    turnstile.start({
      onToken: (token) => {
        void (async () => {
          const outcome = await onSubmit(usernameRef.current.trim(), passwordRef.current, token);
          setWorking(false);
          if (outcome === 'failure') {
            setLocked(true);
          }
        })();
      },
      onFailed: (reason) => {
        setWorking(false);
        if (reason === 'script') {
          // 无法加载 Cloudflare 验证脚本：与输入内容无关，不锁定按钮，可直接再次点击重试。
          setScriptGone(true);
          return;
        }
        setLocked(true);
      },
    });
  }

  return (
    <main
      className={embedded ? 'contents' : 'flex h-full items-center justify-center bg-base-200 px-4'}
    >
      <form
        className={
          embedded ? 'card w-full' : 'card w-full max-w-sm border border-base-300 bg-base-100'
        }
        onSubmit={(event) => {
          event.preventDefault();
          // blocked 为真时提交按钮已禁用，此处再次拦截以防止双击或回车重复触发。
          if (blocked) {
            return;
          }
          startLogin();
        }}
      >
        <div className="card-body gap-4">
          <div className="flex items-center gap-2">
            <img src={logoUrl} alt="" className="h-12 w-auto" />
            <p lang="en" className="min-w-0 text-xs leading-tight text-stone-600">
              Help × Higher Understanding
            </p>
            <LanguageMenu locale={locale} onChange={onLocale} />
          </div>
          <h1 id={headingId} className="card-title" lang={htmlLang[locale]}>
            {text.logIn}
          </h1>
          <label className="fieldset">
            <span className="fieldset-label">{text.username}</span>
            <input
              className="input w-full"
              name="username"
              autoComplete="username"
              autoFocus
              value={username}
              onChange={(event) => {
                setUsername(event.target.value);
                dismissFailure();
              }}
            />
          </label>
          <label className="fieldset">
            <span className="fieldset-label">{text.password}</span>
            <input
              className="input w-full"
              name="password"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(event) => {
                setPassword(event.target.value);
                dismissFailure();
              }}
            />
          </label>
          {/* 忘记密码提示：系统不设自助找回通道，引导用户联系管理员重置。 */}
          <p className="m-0 text-xs text-stone-500" lang={htmlLang[locale]}>
            {text.forgotPasswordHint}
          </p>
          {/* Turnstile 人机验证容器：点击登录后挂载，保留至用户修改输入内容时移除。 */}
          <div ref={turnstileRef} className="flex justify-center" />
          {shownError ? (
            <p
              className="m-0 flex items-center gap-1.5"
              role="alert"
              lang={errorLang(shownError, locale)}
            >
              <CircleAlert className="size-4 shrink-0 text-error" aria-hidden="true" />
              <span>{shownError}</span>
            </p>
          ) : null}
          {notice ? (
            <p className="m-0 text-info" lang={htmlLang[locale]}>
              {notice}
            </p>
          ) : null}
          <button
            type="submit"
            className="btn btn-primary btn-block"
            disabled={blocked}
            aria-busy={working || submitting}
          >
            {working || submitting ? (
              <span className="loading loading-spinner loading-sm" aria-hidden="true" />
            ) : (
              text.logIn
            )}
          </button>
        </div>
      </form>
    </main>
  );
}
