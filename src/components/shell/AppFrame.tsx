import type {Dispatch, SetStateAction, SubmitEvent} from 'react';
import type {NavigateFunction} from 'react-router';
import {connectionFailure, explain, type LoginOutcome} from '../../api/failure.ts';
import {type FeedbackValue, sendFeedback} from '../../api/feedback.ts';
import {ApiError} from '../../api/http.ts';
import {defaultAvatarUrl} from '../../api/profile.ts';
import type {SessionInvalid} from '../../hooks/use-auth-flow.ts';
import type {usePasswordChange} from '../../hooks/use-password-change.ts';
import type {usePathRouting} from '../../hooks/use-path-routing.ts';
import type {useProfileActions} from '../../hooks/use-profile-actions.ts';
import type {useServiceStatus} from '../../hooks/use-service-status.ts';
import type {useSessionActions} from '../../hooks/use-session-actions.ts';
import type {useTurnEngine} from '../../hooks/use-turn-engine.ts';
import type {Messages} from '../../i18n/index.ts';
import {SELF_CHANGE_PWD} from '../../session/paths.ts';
import type {ChatAttachment, DraftAttachment, Session} from '../../type/chat.ts';
import {htmlLang, type Locale} from '../../type/locale.ts';
import {ChatMain} from '../chat/ChatMain.tsx';
import type {WarningItem} from '../chat/WarningBox.tsx';
import {ConfirmLogout} from '../settings/ConfirmLogout.tsx';
import {SettingsModal} from '../settings/SettingsModal.tsx';
import {Sidebar} from '../sidebar/Sidebar.tsx';
import {Toast, type ToastItem} from '../toast/Toast.tsx';
import {chatFrameClass} from './frame-class.ts';
import {ReloginModal} from './ReloginModal.tsx';

type AppFrameProps = {
  narrow: boolean;
  sidebarOpen: boolean;
  locale: Locale;
  text: Messages;
  sessions: Session[];
  activeId: string | null;
  active: Session | undefined;
  view: 'chat' | 'profile';
  username: string | null;
  avatarUrl: string | null;
  warnings: WarningItem[];
  enteringIds: Set<string>;
  setEnteringIds: Dispatch<SetStateAction<Set<string>>>;
  activePending: boolean;
  progressText: string | undefined;
  draft: string;
  draftFiles: readonly DraftAttachment[];
  uploading: boolean;
  inputLocked: boolean;
  sendLocked: boolean;
  confirmLogout: boolean;
  setConfirmLogout: Dispatch<SetStateAction<boolean>>;
  setView: Dispatch<SetStateAction<'chat' | 'profile'>>;
  setNotice: Dispatch<SetStateAction<string | null>>;
  loggingOut: boolean;
  toast: ToastItem | null;
  setToast: Dispatch<SetStateAction<ToastItem | null>>;
  sessionInvalid: SessionInvalid | null;
  reloginOpen: boolean;
  setReloginOpen: Dispatch<SetStateAction<boolean>>;
  setLoginDetail: Dispatch<SetStateAction<string | null>>;
  setLoginOffline: Dispatch<SetStateAction<boolean>>;
  loginError: string | null;
  loginSubmitting: boolean;
  setLocale: Dispatch<SetStateAction<Locale>>;
  addSession: () => void;
  closeSidebar: () => void;
  openSidebar: () => void;
  openSession: (id: string) => void;
  showToast: (message: string) => void;
  updateSession: (sessionId: string, change: (session: Session) => Session) => void;
  handleDraft: (value: string) => void;
  addDraftFiles: (files: readonly File[]) => void;
  removeDraftFile: (localId: string) => void;
  validateEditFiles: (files: readonly File[], existingCount: number) => DraftAttachment[];
  submitEditResend: (
    turnId: string,
    editedText: string,
    keptAttachments: readonly ChatAttachment[],
    newFiles: readonly DraftAttachment[],
  ) => Promise<boolean>;
  submitMessage: (event: SubmitEvent<HTMLFormElement>) => void;
  submitLogin: (
    usernameValue: string,
    passwordValue: string,
    turnstileToken: string,
  ) => Promise<LoginOutcome>;
  signOut: () => Promise<void>;
  handleAuthError: (error: ApiError) => void;
  navigate: NavigateFunction;
  engine: ReturnType<typeof useTurnEngine>;
  sessionActions: ReturnType<typeof useSessionActions>;
  profileApi: ReturnType<typeof useProfileActions>;
  password: ReturnType<typeof usePasswordChange>;
  routing: ReturnType<typeof usePathRouting>;
  service: ReturnType<typeof useServiceStatus>;
};

/**
 * 已登录状态下的聊天主视图框架：组合侧边栏、聊天主区域、个人资料弹窗、退出确认弹窗、
 * 会话过期重新登录弹窗及全局轻提示（Toast）。组件本身不持有内部状态，数据与回调均由上层 ChatApp 传入。
 */
export function AppFrame({
  narrow,
  sidebarOpen,
  locale,
  text,
  sessions,
  activeId,
  active,
  view,
  username,
  avatarUrl,
  warnings,
  enteringIds,
  setEnteringIds,
  activePending,
  progressText,
  draft,
  draftFiles,
  uploading,
  inputLocked,
  sendLocked,
  confirmLogout,
  setConfirmLogout,
  setView,
  setNotice,
  loggingOut,
  toast,
  setToast,
  sessionInvalid,
  reloginOpen,
  setReloginOpen,
  setLoginDetail,
  setLoginOffline,
  loginError,
  loginSubmitting,
  setLocale,
  addSession,
  closeSidebar,
  openSidebar,
  openSession,
  showToast,
  updateSession,
  handleDraft,
  addDraftFiles,
  removeDraftFile,
  validateEditFiles,
  submitEditResend,
  submitMessage,
  submitLogin,
  signOut,
  handleAuthError,
  navigate,
  engine,
  sessionActions,
  profileApi,
  password,
  routing,
  service,
}: AppFrameProps) {
  return (
    <div className={chatFrameClass(narrow, sidebarOpen)}>
      <Sidebar
        locale={locale}
        narrow={narrow}
        open={sidebarOpen}
        sessions={sessions}
        activeId={activeId}
        settingsOpen={view === 'profile'}
        username={username}
        avatarUrl={avatarUrl}
        onCreate={addSession}
        onClose={() => {
          closeSidebar();
        }}
        onOpenSession={openSession}
        onRename={(id, title) => sessionActions.renameOpenSession(id, title)}
        onDelete={(id) => sessionActions.removeSession(id)}
        onPin={(id, pinned) => {
          void sessionActions.pinOpenSession(id, pinned);
        }}
        onOpenSettings={() => {
          setConfirmLogout(false);
          profileApi.setProfileError(null);
          setView('profile');
        }}
      />
      <ChatMain
        key={active?.id ?? 'new'}
        locale={locale}
        sidebarOpen={sidebarOpen}
        onShowSidebar={() => {
          openSidebar();
        }}
        active={active}
        warnings={warnings}
        enteringIds={enteringIds}
        onAnimationEnd={(id) => {
          setEnteringIds((current) => {
            if (!current.has(id)) {
              return current;
            }
            const next = new Set(current);
            next.delete(id);
            return next;
          });
        }}
        pending={activePending}
        presentIds={engine.presentIds}
        onPresentEnd={engine.endPresent}
        progressText={progressText}
        draft={draft}
        draftFiles={draftFiles}
        uploading={uploading}
        inputLocked={inputLocked}
        sendLocked={sendLocked}
        onWaitHint={() => {
          showToast(text.waitForReply);
        }}
        onDraft={handleDraft}
        onAddFiles={addDraftFiles}
        onRemoveDraftFile={removeDraftFile}
        onValidateEditFiles={validateEditFiles}
        onSubmit={submitMessage}
        onStop={() => {
          if (active) {
            void engine.stopSending(active.id);
          }
        }}
        onRetry={(turnId) => {
          if (active) {
            void engine.retryTurn(active.id, turnId);
          }
        }}
        onEditResend={submitEditResend}
        onFeedback={async (turnId, feedback) => {
          if (!active) {
            return;
          }
          const sessionId = active.id;
          const previous =
            active.messages.find((item) => item.role === 'assistant' && item.turnId === turnId)
              ?.feedback ?? null;
          const applyFeedback = (value: FeedbackValue) => {
            updateSession(sessionId, (session) => ({
              ...session,
              messages: session.messages.map((item) =>
                item.role === 'assistant' && item.turnId === turnId
                  ? {...item, feedback: value}
                  : item,
              ),
            }));
          };
          applyFeedback(feedback);
          try {
            await sendFeedback(sessionId, turnId, feedback);
          } catch (error) {
            applyFeedback(previous);
            if (error instanceof ApiError && error.status === 401) {
              // 提交反馈返回 401 时，统一交由 handleAuthError 处理会话失效。
              handleAuthError(error);
              return;
            }
            if (connectionFailure(error)) {
              service.showConnectionWarning();
              return;
            }
            // 服务端拒绝（如 404 轮次不存在、502 上游调用失败）或其他异常：在输入区上方展示错误横幅
            // （简中优先展示后端 detail，英文与繁中优先按状态码映射本地化文案），并在上方已回滚乐观更新的反馈状态。
            setNotice(explain(error, locale, text.actionFailed));
          }
        }}
      />
      <SettingsModal
        locale={locale}
        open={view === 'profile'}
        username={username}
        avatarUrl={avatarUrl}
        avatarBusy={profileApi.savingAvatar}
        hasCustomAvatar={avatarUrl !== null && !avatarUrl.startsWith(defaultAvatarUrl)}
        error={confirmLogout ? null : profileApi.profileError}
        saving={profileApi.savingLocale}
        onLocale={(next) => {
          void profileApi.changeLocale(next);
        }}
        onAvatarPick={(file) => {
          void profileApi.pickAvatar(file);
        }}
        onChangePassword={() => {
          password.setError(null);
          // 跳转至独立修改密码路由 /change-pwd 并压入浏览器历史栈，支持后退返回；
          // 同时调用 markPasswordPushed 记录来源，以便修改密码成功后返回登录流程。
          routing.markPasswordPushed();
          void navigate(SELF_CHANGE_PWD);
        }}
        onLogout={() => setConfirmLogout(true)}
        onClose={() => {
          setConfirmLogout(false);
          profileApi.setProfileError(null);
          setView('chat');
        }}
      />
      <ConfirmLogout
        locale={locale}
        open={confirmLogout}
        error={profileApi.profileError}
        loggingOut={loggingOut}
        onCancel={() => {
          profileApi.setProfileError(null);
          setConfirmLogout(false);
        }}
        onConfirm={() => {
          void signOut();
        }}
      />
      {/* 会话过期后的当前页重新登录弹窗：复用 LoginScreen 表单并保留背后聊天视图的全部本地状态；
          登录失败时错误保留在弹窗内，成功后由 openAccount 刷新个人资料与会话列表。
          账号被停用（disabled）属于终态，不展示重新登录弹窗。 */}
      <ReloginModal
        open={sessionInvalid !== null && sessionInvalid.reason !== 'disabled' && reloginOpen}
        locale={locale}
        error={loginError}
        submitting={loginSubmitting}
        onLocale={setLocale}
        onSubmit={submitLogin}
        onClose={() => {
          setReloginOpen(false);
          setLoginDetail(null);
          setLoginOffline(false);
        }}
      />
      <Toast
        toast={toast}
        lang={htmlLang[locale]}
        onDismiss={() => {
          setToast(null);
        }}
      />
    </div>
  );
}
