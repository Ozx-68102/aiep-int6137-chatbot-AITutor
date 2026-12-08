import {useEffect, useRef, useState} from 'react';
import {useLocation, useNavigate, type NavigateFunction} from 'react-router';
import {connectionFailure, explain, type LoginOutcome} from '../api/failure.ts';
import {ApiError, mustChangePasswordEvent} from '../api/http.ts';
import {logout, readProfile} from '../api/profile.ts';
import {login, sessionsFromList} from '../api/session.ts';
import type {LoginResult} from '../api/session.ts';
import type {Messages} from '../i18n/index.ts';
import {clearAllDrafts} from '../session/drafts.ts';
import {
  clearCachedProfile,
  clearLogoutMarker,
  saveCachedProfile,
  writeLogoutMarker,
} from '../session/profile-cache.ts';
import {FORCE_CHANGE_PWD} from '../session/paths.ts';
import {clearChatReturn, readChatReturn, rememberChatReturn} from '../session/password-return.ts';
import {openPushChannel} from '../session/push-channel.ts';
import {clearUnsent, readUnsent, saveUnsent} from '../session/unsent.ts';
import type {Session} from '../type/chat.ts';
import {isLocale, type Locale} from '../type/locale.ts';
import type {usePasswordChange} from './use-password-change.ts';
import type {usePathRouting} from './use-path-routing.ts';
import type {useProfileActions} from './use-profile-actions.ts';
import type {useServiceStatus} from './use-service-status.ts';
import type {useSessionActions} from './use-session-actions.ts';
import type {useTurnEngine} from './use-turn-engine.ts';

/**
 * 会话失效后保留当前页面状态的原因枚举：包含 401 响应的 reason 字段（expired / disabled）
 * 与推送通道的失效原因（password_changed / admin_reset）。未识别的推送原因统一归为
 * unknown，同样按会话失效处理，提示文案回退为服务端推送的 message 字段。
 */
export type SessionInvalidReason =
  | 'expired'
  | 'disabled'
  | 'password_changed'
  | 'admin_reset'
  | 'unknown';

/** 保留在当前页面的会话失效状态，包含失效原因及服务端推送的提示文案（仅在 reason 为 unknown 时使用）。 */
export type SessionInvalid = {reason: SessionInvalidReason; message: string | null};

/** 将推送帧中的 reason 字段映射为前端会话失效原因，未定义的值统一返回 unknown。 */
function toSessionInvalidReason(reason: string): SessionInvalidReason {
  if (
    reason === 'expired' ||
    reason === 'disabled' ||
    reason === 'password_changed' ||
    reason === 'admin_reset'
  ) {
    return reason;
  }
  return 'unknown';
}

type AuthFlowDeps = {
  locale: Locale;
  text: Messages;
  setLocale: (locale: Locale) => void;
  setUsername: (username: string | null) => void;
  setAvatarUrl: (url: string | null) => void;
  setSessions: (sessions: Session[]) => void;
  setActiveId: (id: string | null) => void;
  setDraft: (value: string) => void;
  setNotice: (notice: string | null) => void;
  setView: (view: 'chat' | 'profile') => void;
  setComposingNew: (value: boolean) => void;
  setConfirmLogout: (value: boolean) => void;
  navigateRef: {current: NavigateFunction};
  draftRef: {current: string};
  routingRef: {current: ReturnType<typeof usePathRouting> | null};
  serviceRef: {current: ReturnType<typeof useServiceStatus> | null};
  engineRef: {current: ReturnType<typeof useTurnEngine> | null};
  passwordRef: {current: ReturnType<typeof usePasswordChange> | null};
  profileApiRef: {current: ReturnType<typeof useProfileActions> | null};
  sessionActionsRef: {current: ReturnType<typeof useSessionActions> | null};
  clearFilesRef: {current: (() => void) | null};
};

/**
 * 登录与会话认证状态管理：维护 auth 三态、登录（submitLogin / openAccount）、退出（signOut）、
 * 强制修改密码页的取消登录（cancelGatedLogin）、401 认证错误统一处理
 * （handleAuthError / enterLoginGuarded / enterLogin）、保留原页面的会话失效状态、
 * 强制修改密码标记及其全局事件监听、路由重定向逻辑，以及会话状态推送通道的连接生命周期。
 *
 * 其余在后续初始化的 hook 实例均通过传入的 ref 访问，确保异步与事件回调读取到最新引用。
 */
export function useAuthFlow(deps: AuthFlowDeps) {
  const {
    locale,
    text,
    setLocale,
    setUsername,
    setAvatarUrl,
    setSessions,
    setActiveId,
    setDraft,
    setNotice,
    setView,
    setComposingNew,
    setConfirmLogout,
    navigateRef,
    draftRef,
    routingRef,
    serviceRef,
    engineRef,
    passwordRef,
    profileApiRef,
    sessionActionsRef,
    clearFilesRef,
  } = deps;
  const location = useLocation();
  const navigate = useNavigate();
  const [auth, setAuth] = useState<'checking' | 'anonymous' | 'ready'>('checking');
  const [loginOffline, setLoginOffline] = useState(false);
  const [loginDetail, setLoginDetail] = useState<string | null>(null);
  const [loginNotice, setLoginNotice] = useState<string | null>(null);
  const [loginSubmitting, setLoginSubmitting] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  // 保留原页面的会话失效状态（见 docs/ACCOUNT_MANAGEMENT.md）：
  // auth 保持 ready，保留当前聊天页面内容，禁用输入区并在其上方显示常驻警示条。
  // expired 状态支持在弹窗（Modal 内的 LoginScreen）中就地重新登录；disabled 为终态，仅展示提示。
  // 触发来源包括带 reason 字段的 401 响应（handleAuthError）与推送通道的失效帧
  // （handlePushInvalid，额外包含 password_changed、admin_reset 与 unknown 三种原因）。
  const [sessionInvalid, setSessionInvalid] = useState<SessionInvalid | null>(null);
  const [reloginOpen, setReloginOpen] = useState(false);
  // 推送通道的连接代次序号：重新登录成功后递增，触发推送连接 useEffect 关闭旧连接并建立新连接
  // （登录会话已失效后旧连接不可复用）。
  const [pushEpoch, setPushEpoch] = useState(0);
  // 强制修改密码状态：使用初始密码或管理员重置密码的账号会被服务端标记为必须修改密码，
  // 用户完成密码修改前无法访问其他业务功能。此时服务端仅签发允许访问改密等豁免接口的受限会话，
  // 在强制修改密码页点击「取消」即放弃当前受限会话（cancelGatedLogin）。
  // 该标记来自登录响应、profile 响应，以及任意请求收到 403 时触发的全局 403 事件广播（http.ts）。
  // 详见 docs/LOGIN_SESSIONS_AND_RATE_LIMITING.md。
  const [mustChangePassword, setMustChangePassword] = useState(false);
  // 保存 mustChangePassword 的最新值供 enterLoginGuarded 与 handlePushInvalid 在异步回调中读取。
  const mustChangePasswordRef = useRef(mustChangePassword);
  // 保存 sessionInvalid 的最新值供 enterLoginGuarded 在异步回调中读取。
  const sessionInvalidRef = useRef(sessionInvalid);
  // 多标签页 storage 事件监听器仅注册一次，通过 ref 读取最新的 enterLoginGuarded，
  // 避免将其加入 useEffect 依赖数组。初始值设为 null 并在函数声明后的 useEffect 中赋值，
  // 避免在函数声明前引用而被 React Compiler 判定为初始化期间读取。
  const enterLoginGuardedRef = useRef<((detail: string | null) => void) | null>(null);
  // 推送通道的失效回调同样通过 ref 保存，使推送连接 useEffect 无需随回调重绑，
  // 并在函数声明后的 useEffect 中同步最新引用。
  const handlePushInvalidRef = useRef<((reason: string, message: string | null) => void) | null>(
    null,
  );

  const loginError = loginOffline ? text.connectionError : loginDetail;

  // 监听 http.ts 的全局 403 事件广播：任意请求收到 403 且响应体包含 must_change_password
  // 标记时，http.ts 会同步派发该事件，由此处统一切换至强制修改密码状态，各调用方无需重复处理。
  useEffect(() => {
    function onMustChangePassword() {
      setMustChangePassword(true);
    }
    window.addEventListener(mustChangePasswordEvent, onMustChangePassword);
    return () => {
      window.removeEventListener(mustChangePasswordEvent, onMustChangePassword);
    };
  }, []);

  // 会话状态推送通道 /api/events（见 docs/LOGIN_SESSIONS_AND_RATE_LIMITING.md）：
  // 在已登录状态下维持长连接，接收服务端主动推送的会话失效通知（令牌过期、密码已修改、
  // 管理员重置密码），无需等待下次业务请求返回 401。当 auth 离开 ready 状态时，
  // useEffect 清理函数关闭连接；重新登录成功后 pushEpoch 递增，触发 useEffect 重建新连接。
  // 每个标签页独立维护一条同源连接，自动携带 cookie。
  useEffect(() => {
    if (auth !== 'ready') {
      return;
    }
    const channel = openPushChannel((reason, message) => {
      handlePushInvalidRef.current?.(reason, message);
    });
    return () => {
      channel.close();
    };
  }, [auth, pushEpoch]);

  // 强制修改密码状态下的路由重定向逻辑：若用户手动输入其他路径或通过浏览器前进、后退离开，
  // 统一重定向回 /force-change-pwd，使地址栏路径与强制修改密码页的渲染状态保持一致。
  // 重定向前先记录当前聊天会话路径（仅记录 /chat/:id），以便修改密码成功后返回原路径重新登录。
  useEffect(() => {
    if (auth !== 'ready' || !mustChangePassword) {
      return;
    }
    if (location.pathname !== FORCE_CHANGE_PWD) {
      rememberChatReturn(location.pathname);
      void navigate(FORCE_CHANGE_PWD, {replace: true});
    }
  }, [auth, mustChangePassword, location.pathname, navigate]);

  useEffect(() => {
    sessionInvalidRef.current = sessionInvalid;
    mustChangePasswordRef.current = mustChangePassword;
  });

  function enterLogin(detail: string | null, landing: string | null = null) {
    // 被动退回登录页时暂存输入框中未发送的文本，待重新登录成功后恢复。
    // 主动退出登录时 signOut 会在随后清除该暂存内容。
    const typed = draftRef.current.trim();
    if (typed !== '') {
      saveUnsent(typed);
    }
    setAuth('anonymous');
    setSessions([]);
    setActiveId(null);
    setDraft('');
    setNotice(null);
    setUsername(null);
    clearCachedProfile();
    setView('chat');
    // detail 为 null 时（如主动退出登录），导航至规范登录路径 /login，避免旧会话 ID 残留在地址栏中；
    // 因 401 响应退回登录页时保持当前地址不变，就地渲染登录界面，重新登录后按路径恢复原会话。
    // landing 参数供修改密码流程使用：修改密码成功或放弃受限登录时导航至先前记录的聊天路径
    // （/chat/:id 或根路径）并就地渲染登录界面，重新登录后恢复对应会话（见 session/password-return.ts）。
    if (detail === null) {
      void navigateRef.current(landing ?? '/login', {replace: true});
    }
    routingRef.current?.resetPasswordEntry();
    clearChatReturn();
    setComposingNew(false);
    setConfirmLogout(false);
    setSessionInvalid(null);
    setReloginOpen(false);
    // 返回登录界面时重置强制修改密码状态，后续是否需要改密由下一次登录响应决定。
    setMustChangePassword(false);
    profileApiRef.current?.setProfileError(null);
    passwordRef.current?.reset();
    sessionActionsRef.current?.titleSaves.current.clear();
    engineRef.current?.resetForLogin();
    clearFilesRef.current?.();
    setLoginOffline(false);
    setLoginDetail(detail);
    setLoginSubmitting(false);
  }

  /**
   * 会话认证 401 错误的统一处理入口（供对话轮次引擎、部分回复轮询及应用层请求调用）：
   * 若错误携带 reason（expired 或 disabled），则进入保留原页面的会话失效状态，保留当前会话列表、
   * 消息记录、草稿与资料缓存，仅禁用输入区并显示常驻警示条；若未携带 reason，则回退至整页登录视图。
   * 仅在 auth 为 ready 时使用，checking 与 anonymous 阶段的 401 仍直接显示整页登录界面。
   */
  function handleAuthError(error: ApiError) {
    if (error.reason === 'expired' || error.reason === 'disabled') {
      setSessionInvalid({reason: error.reason, message: null});
      return;
    }
    enterLogin(text.sessionExpired);
  }

  /**
   * 处理推送通道收到的 valid: false 失效帧：与带 reason 的 401 响应保持一致，保留当前会话、
   * 消息与草稿，禁用输入区并显示常驻警示条；未识别的 reason 同样按失效处理，提示文案使用帧内的 message。
   * 若当前处于强制修改密码状态，由于聊天主界面未渲染，无法展示聊天区警示条，因此登录会话已失效时
   * 直接携带提示文案退回登录页，待重新登录后根据登录响应决定是否再次进入强制修改密码页。
   */
  function handlePushInvalid(reason: string, message: string | null) {
    // 若当前页面正在提交改密或已完成改密等待延迟跳转，不立即退回登录页，
    // 由 finishPasswordChange 完成状态清理与跳转，避免打断改密成功的反馈提示。
    // 此时仅记录 sessionInvalid（强制修改密码页不渲染聊天区警示条），随后在收尾时一并清除。
    const password = passwordRef.current;
    const changing = password !== null && (password.busy || password.changed);
    if (mustChangePasswordRef.current && !changing) {
      enterLogin(message ?? text.sessionExpired);
      return;
    }
    setSessionInvalid({reason: toSessionInvalidReason(reason), message});
  }

  /**
   * 侧边栏、设置、修改密码及服务状态恢复等请求的 401 处理入口：
   * 若当前已处于保留原页面的会话失效状态，则不再清空页面退回整页登录视图，以免丢失已保留的上下文。
   * 但若当前处于强制修改密码状态，由于聊天主界面与警示横幅均未渲染，此处不能提前返回，
   * 否则登录会话已失效后用户将停留在强制修改密码页无法操作，因此直接携带提示文案退回登录页。
   */
  function enterLoginGuarded(detail: string | null) {
    if (sessionInvalidRef.current !== null && !mustChangePasswordRef.current) {
      return;
    }
    enterLogin(detail);
  }

  // 在 enterLoginGuarded 声明之后通过 useEffect 同步 ref 引用，避免在函数声明前捕获进闭包
  // 而触发 React Compiler 的初始化期间读取报错。多标签页 storage 监听器仅读取该 ref。
  useEffect(() => {
    enterLoginGuardedRef.current = enterLoginGuarded;
  });

  // 在 handlePushInvalid 声明之后通过 useEffect 同步 ref 引用，原因同 enterLoginGuardedRef。
  useEffect(() => {
    handlePushInvalidRef.current = handlePushInvalid;
  });

  /**
   * 提交登录请求。返回值用于控制登录表单按钮状态：'ok' 表示登录成功并进入应用；
   * 'failure' 表示服务端拒绝（密码错误、人机验证未通过或触发限流等），表单锁定提交按钮直至用户修改输入；
   * 'connection' 表示无法连接服务端，与用户输入无关，提交按钮保持可用以便直接重试。
   */
  async function submitLogin(
    usernameValue: string,
    password: string,
    turnstileToken: string,
  ): Promise<LoginOutcome> {
    setLoginSubmitting(true);
    setLoginOffline(false);
    setLoginDetail(null);
    setLoginNotice(null);
    try {
      const result = await login(usernameValue, password, turnstileToken);
      await openAccount(result);
      return 'ok';
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        setLoginDetail(error.detail);
        return 'failure';
      }
      if (connectionFailure(error)) {
        // 连接失败提示通过 loginError 传入表单错误区域，同时保持提交按钮可点击以便用户重试。
        setLoginOffline(true);
        serviceRef.current?.showConnectionWarning();
        return 'connection';
      }
      setLoginDetail(explain(error, locale, text.connectionError));
      return 'failure';
    } finally {
      setLoginSubmitting(false);
    }
  }

  async function openAccount(result: LoginResult) {
    // 登录成功后清理登出标记键。
    clearLogoutMarker();
    if (isLocale(result.locale)) {
      setLocale(result.locale);
    }
    // 清理上一登录会话的在途请求、轮询与已加载会话记录。
    // 整页登录路径中 enterLogin 已执行过该幂等清理；在原页面弹窗重新登录时，activeId 与 auth
    // 均未改变，需配合 bumpThreadRetry 触发会话消息加载 useEffect 重新拉取当前会话历史。
    engineRef.current?.resetForLogin();
    engineRef.current?.bumpThreadRetry();
    setSessionInvalid(null);
    setReloginOpen(false);
    // 根据登录响应同步强制修改密码状态：为 true 时仅渲染强制修改密码页，为 false 时恢复正常视图。
    setMustChangePassword(result.must_change_password);
    // 递增连接代次序号以重建推送通道连接：在原页面重新登录时 auth 保持 ready 不变，
    // 依赖 pushEpoch 变化触发推送连接 useEffect 重新建连。
    setPushEpoch((current) => current + 1);
    let next = sessionsFromList(result.sessions);
    setSessions(next);
    routingRef.current?.claimPath(next);
    // 恢复被动下线时暂存的未发送文本并清除暂存记录；
    // 若无暂存文本，保留原页面输入框中的现有内容不变。
    const unsent = readUnsent();
    if (unsent !== '') {
      setDraft(unsent);
      clearUnsent();
    }
    setNotice(null);
    setView('chat');
    setAuth('ready');
    void readProfile()
      .then((profile) => {
        setUsername(profile.username);
        setLocale(profile.locale);
        setAvatarUrl(profile.avatarUrl);
        saveCachedProfile({username: profile.username, locale: profile.locale});
        // 拉取用户资料并同步最新的强制修改密码标记（修改密码成功时服务端已在同一事务内清除该标记）。
        setMustChangePassword(profile.mustChangePassword);
      })
      .catch((error: unknown) => {
        if (error instanceof ApiError && error.status === 401) {
          handleAuthError(error);
        }
      });
  }

  async function signOut() {
    if (loggingOut) {
      return;
    }
    setLoggingOut(true);
    profileApiRef.current?.setProfileError(null);
    try {
      await logout();
      enterLogin(null);
      // 主动退出登录时清除 enterLogin 暂存的未发送文本，避免带入下一次登录会话
      // （若退出请求返回 401，则在 catch 分支处理，保留暂存内容）。
      clearUnsent();
      // 主动退出时一并清空所有会话的本地草稿，避免在公共设备上残留输入内容（与 clearCachedProfile 策略一致）；
      // 被动下线时不清空草稿，以便重新登录后恢复。
      clearAllDrafts();
      // 写入登出标记键，通过 storage 事件通知其他同源标签页立即退回登录界面（当前标签页不会收到自身的 storage 事件）。
      writeLogoutMarker();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        enterLogin(null);
        return;
      }
      if (connectionFailure(error)) {
        serviceRef.current?.showConnectionWarning();
        return;
      }
      profileApiRef.current?.setProfileError(explain(error, locale, text.connectionError));
    } finally {
      setLoggingOut(false);
    }
  }

  /**
   * 修改密码成功后的收尾处理：导航至先前记录的聊天路径（/chat/:id 或根路径）并就地渲染登录界面，
   * 同时在登录界面展示密码已修改的提示信息。重新登录成功后，claimPath 会按当前路径自动恢复对应会话。
   */
  function finishPasswordChange() {
    setLoginNotice(text.passwordChanged);
    enterLogin(null, readChatReturn());
  }

  /**
   * 强制修改密码页点击「取消」时放弃本次受限登录：尝试调用服务端登出接口注销当前受限会话
   * （即使网络请求失败也继续清理本地状态，受限会话本身无法访问聊天接口且会自动过期），
   * 随后清除本地登录状态与草稿，并通知其他标签页退回登录界面。账号的强制改密标记仍保留，
   * 下次登录时将继续进入强制修改密码状态。
   */
  async function cancelGatedLogin() {
    if (loggingOut) {
      return;
    }
    setLoggingOut(true);
    try {
      try {
        await logout();
      } catch {
        // 即使登出请求发送失败，仍继续清理本地登录状态。
      }
      enterLogin(null, readChatReturn());
      clearUnsent();
      clearAllDrafts();
      writeLogoutMarker();
    } finally {
      setLoggingOut(false);
    }
  }

  return {
    auth,
    setAuth,
    loginOffline,
    setLoginOffline,
    setLoginDetail,
    loginNotice,
    setLoginNotice,
    loginSubmitting,
    loginError,
    sessionInvalid,
    reloginOpen,
    setReloginOpen,
    mustChangePassword,
    setMustChangePassword,
    loggingOut,
    enterLogin,
    enterLoginGuardedRef,
    enterLoginGuarded,
    handleAuthError,
    submitLogin,
    signOut,
    finishPasswordChange,
    cancelGatedLogin,
  };
}
