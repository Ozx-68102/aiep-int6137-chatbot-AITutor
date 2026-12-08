import {lazy, Suspense, useEffect, useRef, useState} from 'react';
import {useAuthFlow} from './hooks/use-auth-flow.ts';
import {useBootstrapSession} from './hooks/use-bootstrap-session.ts';
import {useDocumentMeta} from './hooks/use-document-meta.ts';
import {useMessageSubmit} from './hooks/use-message-submit.ts';
import {useMultiTabSync} from './hooks/use-multi-tab-sync.ts';
import {usePasswordChange} from './hooks/use-password-change.ts';
import {usePathRouting} from './hooks/use-path-routing.ts';
import {useProfileActions} from './hooks/use-profile-actions.ts';
import {useSessionActions} from './hooks/use-session-actions.ts';
import {serviceNoticeText, useServiceStatus} from './hooks/use-service-status.ts';
import {useSidebarState} from './hooks/use-sidebar-state.ts';
import {useTurnEngine} from './hooks/use-turn-engine.ts';
import {warningsFor} from './components/chat/warnings.ts';
import {LoginScreen} from './components/login/LoginScreen.tsx';
import {ChangePasswordPage} from './components/settings/ChangePasswordPage.tsx';
import {AppFrame} from './components/shell/AppFrame.tsx';
import {PageBoundary} from './components/shell/PageBoundary.tsx';
import {Toast, type ToastItem} from './components/toast/Toast.tsx';
import {translations} from './i18n/index.ts';
import {chatIdFromPath, SELF_CHANGE_PWD} from './session/paths.ts';
import {readCachedAvatarData, readCachedProfile} from './session/profile-cache.ts';
import type {CachedProfile} from './session/profile-cache.ts';
import {BrowserRouter, Route, Routes, useLocation, useNavigate} from 'react-router';
import type {Session} from './type/chat.ts';
import {htmlLang, localeFromSystem, type Locale} from './type/locale.ts';

/**
 * /admin 路由按需加载：AdminConsole 及其子组件通过动态 import 拆分为独立代码块，
 * 仅在访问管理员控制台时下载，普通聊天页面无需加载管理端代码。
 * React.lazy 要求模块包含 default 导出，此处将命名导出 AdminConsole 映射为 default。
 */
const AdminConsole = lazy(() =>
  import('./components/admin/AdminConsole.tsx').then((module) => ({
    default: module.AdminConsole,
  })),
);

// 动态代码块加载失败提示在单次页面生命周期内最多展示一次：版本发布切换期间，旧页面请求已被替换的旧哈希代码块
// 会导致多个动态 import 连续失败，使用模块级标志位防止重复弹出提示，刷新页面后自动重置并加载新版本资源。
let chunkFailureNoticed = false;

/**
 * 监听 Vite 动态代码块加载失败事件（vite:preloadError）并弹出 Toast 提示用户刷新页面。
 * 该组件挂载在 PageBoundary 外部：当 /admin 路由的懒加载代码块加载失败时，React.lazy 抛出的异常会触发
 * PageBoundary 渲染错误回退界面，将 Toast 置于错误边界外可确保提示正常显示。
 * 提示文案语言在触发时优先读取本地缓存资料，未命中时回退至系统语言（与 PageBoundary 一致）。
 */
function ChunkFailureToast() {
  const [toast, setToast] = useState<(ToastItem & {lang: string}) | null>(null);
  useEffect(() => {
    function onPreloadError() {
      if (chunkFailureNoticed) {
        return;
      }
      chunkFailureNoticed = true;
      const locale = readCachedProfile()?.locale ?? localeFromSystem();
      setToast({id: 1, text: translations[locale].newVersionRefresh, lang: htmlLang[locale]});
    }
    window.addEventListener('vite:preloadError', onPreloadError);
    return () => {
      window.removeEventListener('vite:preloadError', onPreloadError);
    };
  }, []);
  return (
    <Toast
      toast={toast}
      lang={toast?.lang ?? 'en'}
      onDismiss={() => {
        setToast(null);
      }}
    />
  );
}

/**
 * 顶层客户端路由：/admin 独立渲染管理员控制台；其余路径均交由 ChatApp 处理，
 * 由其识别 /、/chat/:id、/change-pwd、/force-change-pwd 与 /login（旧路径 /password、不带 ID 的 /chat
 * 及其他未知路径均自动重定向至对应规范路径或根路径）。访问 /admin 时不挂载 ChatApp，因此不会执行聊天侧的
 * 会话与用户资料初始化请求。懒加载代码块下载期间渲染与控制台鉴权检查阶段一致的背景占位容器。
 */
export default function App() {
  return (
    <>
      <PageBoundary>
        <BrowserRouter>
          <Routes>
            <Route
              path="/admin"
              element={
                <Suspense fallback={<div className="h-full bg-base-200" />}>
                  <AdminConsole />
                </Suspense>
              }
            />
            <Route path="/*" element={<ChatApp />} />
          </Routes>
        </BrowserRouter>
      </PageBoundary>
      <ChunkFailureToast />
    </>
  );
}

function ChatApp() {
  const location = useLocation();
  const navigate = useNavigate();
  const [cachedProfile] = useState<CachedProfile | null>(() => readCachedProfile());
  const [locale, setLocale] = useState<Locale>(() => cachedProfile?.locale ?? localeFromSystem());
  const [sessions, setSessions] = useState<Session[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [username, setUsername] = useState<string | null>(() => cachedProfile?.username ?? null);
  // 初始化时优先读取本地缓存的头像 Data URL，避免离线启动或首屏加载期间闪现默认头像。
  const [avatarUrl, setAvatarUrl] = useState<string | null>(() => readCachedAvatarData());
  const [view, setView] = useState<'chat' | 'profile'>('chat');
  const [composingNew, setComposingNew] = useState(false);
  const [confirmLogout, setConfirmLogout] = useState(false);
  const [enteringIds, setEnteringIds] = useState<Set<string>>(() => new Set());
  const [toast, setToast] = useState<ToastItem | null>(null);
  const draftRef = useRef(draft);
  // 异步回调与 useEffect 内部统一通过 ref 读取 navigate，避免将其纳入 useEffect 的依赖数组。
  const navigateRef = useRef(navigate);
  // 各自定义 hook 之间存在交叉调用，提前声明保存各 hook 返回对象的 ref，初始值为 null，
  // 在下方无依赖的 useEffect 中同步写入最新引用，使异步回调与前置 hook 的 effect 始终读取最新方法。
  const routingRef = useRef<ReturnType<typeof usePathRouting> | null>(null);
  const serviceRef = useRef<ReturnType<typeof useServiceStatus> | null>(null);
  const engineRef = useRef<ReturnType<typeof useTurnEngine> | null>(null);
  const passwordRef = useRef<ReturnType<typeof usePasswordChange> | null>(null);
  const profileApiRef = useRef<ReturnType<typeof useProfileActions> | null>(null);
  const sessionActionsRef = useRef<ReturnType<typeof useSessionActions> | null>(null);
  const clearFilesRef = useRef<(() => void) | null>(null);
  const toastCount = useRef(0);
  const text = translations[locale];
  const active = sessions.find((session) => session.id === activeId);
  const {narrow, sidebarOpen, openSidebar, closeSidebar} = useSidebarState();
  const authFlow = useAuthFlow({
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
  });
  const {
    auth,
    loginNotice,
    loginSubmitting,
    loginError,
    sessionInvalid,
    reloginOpen,
    mustChangePassword,
    loggingOut,
    setAuth,
    setLoginOffline,
    setLoginDetail,
    setReloginOpen,
    setMustChangePassword,
    enterLogin,
    enterLoginGuardedRef,
    enterLoginGuarded,
    handleAuthError,
    submitLogin,
    signOut,
    finishPasswordChange,
    cancelGatedLogin,
  } = authFlow;
  useMultiTabSync({enterLoginGuardedRef, setLocale, setUsername, setAvatarUrl});
  const {
    sendingNew,
    uploading,
    draftFiles,
    addDraftFiles,
    removeDraftFile,
    clearSessionFiles,
    clearAllFiles,
    validateEditFiles,
    submitEditResend,
    handleDraft,
    showSession,
    showNewChat,
    submitMessage,
  } = useMessageSubmit({
    locale,
    text,
    draft,
    activeId,
    active,
    sessionInvalid,
    navigate,
    setDraft,
    setActiveId,
    setSessions,
    setNotice,
    setView,
    setComposingNew,
    markEntering,
    updateSession,
    handleAuthError,
    engineRef,
    sessionActionsRef,
    serviceRef,
  });
  const routing = usePathRouting({
    auth,
    sessions,
    activeId,
    showSession,
    showNewChat,
    setView,
    setComposingNew,
    setActiveId,
    setDraft,
  });
  const service = useServiceStatus({
    locale,
    auth,
    setSessions,
    setUsername,
    setLocale,
    setAvatarUrl,
    onClaimPath: (list) => routingRef.current?.claimPath(list, 'recovery'),
    onEnterLogin: enterLoginGuarded,
  });
  const engine = useTurnEngine({
    locale,
    auth,
    activeId,
    composingNew,
    sessions,
    setSessions,
    updateSession,
    markEntering,
    setNotice,
    setDraft: handleDraft,
    onAuthError: handleAuthError,
    onConnectionWarning: service.showConnectionWarning,
  });
  const password = usePasswordChange({
    locale,
    // 密码修改成功后的收尾回调：导航回已记录的来源会话路径并渲染登录页，
    // 同时展示「密码已修改，请用新密码重新登录」提示（见 finishPasswordChange）。
    onFinish: finishPasswordChange,
    // 提交修改密码时收到 HTTP 401（登录会话已失效）：切回登录页并展示统一的会话过期提示文案。
    onSessionExpired: (message) => {
      enterLogin(null);
      setLoginDetail(message);
    },
    onConnectionWarning: service.showConnectionWarning,
  });
  const profileApi = useProfileActions({
    locale,
    setLocale,
    setUsername,
    setAvatarUrl,
    onEnterLogin: enterLoginGuarded,
    onConnectionWarning: service.showConnectionWarning,
  });
  const sessionActions = useSessionActions({
    locale,
    activeId,
    setSessions,
    setNotice,
    onShowToast: showToast,
    onEnterLogin: enterLoginGuarded,
    onConnectionWarning: service.showConnectionWarning,
    showNewChat,
    onStopPolling: engine.stopPolling,
    onClearPending: engine.clearPending,
    onClearSessionFiles: (id) => {
      clearSessionFiles(id);
    },
  });

  useEffect(() => {
    draftRef.current = draft;
    navigateRef.current = navigate;
    routingRef.current = routing;
    serviceRef.current = service;
    engineRef.current = engine;
    passwordRef.current = password;
    profileApiRef.current = profileApi;
    sessionActionsRef.current = sessionActions;
    clearFilesRef.current = clearAllFiles;
  });

  useBootstrapSession({
    setAuth,
    setMustChangePassword,
    setLoginOffline,
    setLoginDetail,
    setSessions,
    setUsername,
    setLocale,
    setAvatarUrl,
    setComposingNew,
    setDraft,
    routingRef,
    serviceRef,
  });

  const serviceNotice = serviceNoticeText(service.serviceState, text);
  const activePending = active ? engine.pendingIds.has(active.id) : false;
  // 当前活跃会话最新的工作流节点进度名称（无进度时为 undefined），展示在等待回复气泡中。
  const progressText = active ? engine.progressBySession[active.id] : undefined;
  const historyLocked = engine.historyLoadingId === active?.id && active.messages.length === 0;
  // 输入锁定与发送锁定分离：流式生成回复期间允许用户在输入框中提前编辑追问内容，
  // 但发送操作仍需等待当前轮次结束（sendLocked 为 true 时禁用发送按钮并展示等待提示）；
  // 新对话首条消息创建会话期间（sendingNew）以及当前会话处于登录过期状态时仍锁定输入框。
  const inputLocked = sendingNew || uploading || sessionInvalid !== null;
  const sendLocked = inputLocked || activePending || historyLocked;
  // 会话级提示统一收敛至输入区分隔线上方的流内警示框区域（位于消息滚动区与输入区之间）。
  const warnings = warningsFor({
    sessionInvalid,
    serviceNotice,
    notice,
    sessionWarning: engine.sessionWarning,
    activeId: active?.id,
    text,
    onRelogin: () => {
      setReloginOpen(true);
    },
    onDismissSessionWarning: () => {
      engine.setSessionWarning(null);
    },
  });

  // 同步更新 html lang 属性与浏览器标签页标题：存在带标题的活跃会话时显示「{会话标题} - H^2 Bot」，
  // 新对话、无标题会话或未登录状态下显示「H^2 Bot」；切换会话、重命名、列表刷新及登录状态变化均自动联动。
  useDocumentMeta(locale, active?.title ?? null);

  /** 展示操作成功后的轻量 Toast 提示（例如弹窗关闭后的重命名或删除确认提示）。 */
  function showToast(message: string) {
    toastCount.current += 1;
    // 每次调用递增 id，供 Toast 组件识别新提示并重置进场动画与 3 秒自动关闭定时器。
    setToast({id: toastCount.current, text: message});
  }

  function updateSession(sessionId: string, change: (session: Session) => Session) {
    setSessions((current) =>
      current.map((session) => (session.id === sessionId ? change(session) : session)),
    );
  }

  function markEntering(id: string) {
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduceMotion) {
      return;
    }
    setEnteringIds((current) => new Set(current).add(id));
    // 定时清理回退：常规情况下由气泡节点的 onAnimationEnd 移除 ID；若气泡在进场动画结束前已被卸载
    // （如重试移除旧回复或发送失败整轮回滚），onAnimationEnd 不会触发。进场动画最长 300ms，500ms 后做一次幂等清理。
    window.setTimeout(() => {
      setEnteringIds((current) => {
        if (!current.has(id)) {
          return current;
        }
        const next = new Set(current);
        next.delete(id);
        return next;
      });
    }, 500);
  }

  function openSession(id: string) {
    if (id === activeId && !composingNew) {
      setView('chat');
      if (engine.shouldReloadThread(id)) {
        engine.bumpThreadRetry();
      }
      return;
    }
    showSession(id);
    void navigate(`/chat/${id}`);
  }

  function addSession() {
    if (composingNew) {
      setView('chat');
      return;
    }
    showNewChat();
    void navigate('/');
  }

  if (auth === 'checking') {
    return <div className="h-full bg-stone-100" />;
  }

  if (auth === 'anonymous') {
    return (
      <LoginScreen
        locale={locale}
        error={loginError}
        notice={loginNotice}
        submitting={loginSubmitting}
        onLocale={setLocale}
        onSubmit={(usernameValue, password, turnstileToken) =>
          submitLogin(usernameValue, password, turnstileToken)
        }
      />
    );
  }

  // 强制修改密码流程拦截：mustChangePassword 为 true 时仅渲染强制修改密码页（路由重定向逻辑将地址固定在
  // /force-change-pwd），不渲染聊天主界面。此时服务端仅签发仅限访问豁免接口的受限会话；
  // 点击「放弃本次登录」会调用 cancelGatedLogin 注销该受限会话并返回已记录的来源路径展示登录页，
  // 账号的强制改密标记保持不变，下次登录仍需先修改密码。密码修改成功后服务端会吊销该账号的所有会话，
  // 页面短暂展示修改成功提示（password.changed）后返回来源路径渲染登录页，待用户使用新密码重新登录后解除拦截。
  if (mustChangePassword) {
    return (
      <ChangePasswordPage
        locale={locale}
        username={username}
        error={password.error}
        busy={password.busy}
        success={password.changed}
        forced
        onSubmit={password.submit}
        onCancel={() => void cancelGatedLogin()}
      />
    );
  }

  // 自助修改密码采用独立路由页面（/change-pwd），避免弹窗误触遮罩导致已输入内容丢失，并原生支持页面刷新与浏览器后退。
  // 修改成功后在当前页展示成功提示，随后与强制修改密码流程共用 finishPasswordChange 收尾，
  // 导航回进入修改密码前记录的来源会话路径并渲染登录页。
  if (location.pathname === SELF_CHANGE_PWD) {
    return (
      <ChangePasswordPage
        locale={locale}
        username={username}
        error={password.error}
        busy={password.busy}
        success={password.changed}
        onSubmit={password.submit}
        onCancel={() => {
          password.setError(null);
          if (routing.isPasswordPushed()) {
            // 从应用内入口跳转进入时已压入浏览器历史记录，取消时执行后退并由路由同步 useEffect 还原对应视图。
            void navigate(-1);
            return;
          }
          // 通过刷新或直接访问 /change-pwd 打开时无前置应用内历史记录，使用 replace 方式导航回当前会话或根路径。
          setView('chat');
          void navigate(activeId === null ? '/' : `/chat/${activeId}`, {
            replace: true,
          });
        }}
      />
    );
  }

  // 已登录状态下当前路径仍为 /login、不带 ID 的 /chat 或其他待重定向的未知路径时，
  // 路由规范化 useEffect 即将执行跳转，此处先渲染背景占位容器以避免闪现一帧聊天主界面。
  if (location.pathname !== '/' && chatIdFromPath(location.pathname) === null) {
    return <div className="h-full bg-stone-100" />;
  }

  return (
    <AppFrame
      narrow={narrow}
      sidebarOpen={sidebarOpen}
      locale={locale}
      text={text}
      sessions={sessions}
      activeId={activeId}
      active={active}
      view={view}
      username={username}
      avatarUrl={avatarUrl}
      warnings={warnings}
      enteringIds={enteringIds}
      setEnteringIds={setEnteringIds}
      activePending={activePending}
      progressText={progressText}
      draft={draft}
      draftFiles={draftFiles}
      uploading={uploading}
      inputLocked={inputLocked}
      sendLocked={sendLocked}
      confirmLogout={confirmLogout}
      setConfirmLogout={setConfirmLogout}
      setView={setView}
      setNotice={setNotice}
      loggingOut={loggingOut}
      toast={toast}
      setToast={setToast}
      sessionInvalid={sessionInvalid}
      reloginOpen={reloginOpen}
      setReloginOpen={setReloginOpen}
      setLoginDetail={setLoginDetail}
      setLoginOffline={setLoginOffline}
      loginError={loginError}
      loginSubmitting={loginSubmitting}
      setLocale={setLocale}
      addSession={addSession}
      closeSidebar={closeSidebar}
      openSidebar={openSidebar}
      openSession={openSession}
      showToast={showToast}
      updateSession={updateSession}
      handleDraft={handleDraft}
      addDraftFiles={addDraftFiles}
      removeDraftFile={removeDraftFile}
      validateEditFiles={validateEditFiles}
      submitEditResend={submitEditResend}
      submitMessage={submitMessage}
      submitLogin={submitLogin}
      signOut={signOut}
      handleAuthError={handleAuthError}
      navigate={navigate}
      engine={engine}
      sessionActions={sessionActions}
      profileApi={profileApi}
      password={password}
      routing={routing}
      service={service}
    />
  );
}
