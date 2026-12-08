import {useEffect, useRef} from 'react';
import {useNavigate} from 'react-router';
import {connectionFailure, explain, sessionExpiredText} from '../api/failure.ts';
import {ApiError} from '../api/http.ts';
import {deleteSession, pinSession, renameSession} from '../api/session.ts';
import {translations} from '../i18n/index.ts';
import {clearDraft} from '../session/drafts.ts';
import type {Session} from '../type/chat.ts';
import type {Locale} from '../type/locale.ts';

type SessionActionsDeps = {
  locale: Locale;
  activeId: string | null;
  setSessions: (updater: (current: Session[]) => Session[]) => void;
  setNotice: (notice: string | null) => void;
  onShowToast: (message: string) => void;
  onEnterLogin: (detail: string | null) => void;
  onConnectionWarning: () => void;
  showNewChat: () => void;
  onStopPolling: (sessionId: string) => void;
  onClearPending: (sessionId: string) => void;
  onClearSessionFiles: (sessionId: string) => void;
};

/**
 * 会话列表管理操作：包含重命名会话、删除会话、置顶或取消置顶，以及首条提问自动生成标题的保存（saveTitle）。
 * titleSaves 记录各会话正在进行中的标题保存 Promise，后续重命名请求会等待前置请求完成后再发送，避免并发响应乱序覆盖。
 */
export function useSessionActions(deps: SessionActionsDeps) {
  const navigate = useNavigate();
  const titleSaves = useRef(new Map<string, Promise<void>>());
  // 异步请求可能跨越多次渲染，通过 useEffect 将最新依赖同步至 ref（避免在渲染期间写入 ref）。
  const depsRef = useRef(deps);
  useEffect(() => {
    depsRef.current = deps;
  });

  async function renameOpenSession(id: string, title: string): Promise<boolean> {
    const {locale, setSessions, setNotice, onShowToast, onEnterLogin, onConnectionWarning} =
      depsRef.current;
    const text = translations[locale];
    const trimmed = title.trim();
    if (trimmed === '') {
      return false;
    }
    const pendingTitle = titleSaves.current.get(id);
    if (pendingTitle) {
      await pendingTitle;
    }
    try {
      const item = await renameSession(id, trimmed);
      onShowToast(text.renameDone);
      setSessions((current) =>
        current.map((session) => {
          if (session.id !== id) {
            return session;
          }
          return {
            ...session,
            title: item.title,
          };
        }),
      );
      return true;
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        // 登录会话已失效：使用统一的会话过期提示文案，不直接透传服务端 401 响应的 detail 字段。
        onEnterLogin(sessionExpiredText(error, locale));
        return false;
      }
      if (connectionFailure(error)) {
        onConnectionWarning();
        return false;
      }
      setNotice(explain(error, locale, text.connectionError));
      return false;
    }
  }

  async function saveTitle(sessionId: string, title: string): Promise<boolean> {
    const {locale, setNotice, onEnterLogin, onConnectionWarning} = depsRef.current;
    try {
      await renameSession(sessionId, title);
      return true;
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        return false;
      }
      if (error instanceof ApiError && error.status === 401) {
        // 登录会话已失效：使用统一的会话过期提示文案，不直接透传服务端 401 响应的 detail 字段。
        onEnterLogin(sessionExpiredText(error, locale));
        return false;
      }
      if (connectionFailure(error)) {
        onConnectionWarning();
        return false;
      }
      setNotice(explain(error, locale, translations[locale].connectionError));
      return false;
    }
  }

  async function removeSession(id: string): Promise<boolean> {
    const {
      locale,
      activeId,
      setSessions,
      setNotice,
      onShowToast,
      onEnterLogin,
      onConnectionWarning,
      showNewChat,
      onStopPolling,
      onClearPending,
      onClearSessionFiles,
    } = depsRef.current;
    const wasCurrent = activeId === id;
    try {
      await deleteSession(id);
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        // 登录会话已失效：使用统一的会话过期提示文案，不直接透传服务端 401 响应的 detail 字段。
        onEnterLogin(sessionExpiredText(error, locale));
        return false;
      }
      if (connectionFailure(error)) {
        onConnectionWarning();
        return false;
      }
      setNotice(explain(error, locale, translations[locale].connectionError));
      return false;
    }
    setSessions((current) => current.filter((session) => session.id !== id));
    onShowToast(translations[locale].deleteDone);
    onStopPolling(id);
    onClearPending(id);
    // 删除会话后同步清除该会话在 sessionStorage 中保存的本地草稿与内存暂存附件。
    clearDraft(id);
    onClearSessionFiles(id);
    if (!wasCurrent) {
      return true;
    }
    showNewChat();
    void navigate('/', {replace: true});
    return true;
  }

  /**
   * 置顶与取消置顶采用乐观更新：点击后立即更新本地会话状态，后台异步发送请求，
   * 成功后以服务端返回的时间戳更新本地状态；失败时回滚本地状态并通过 toast 提示错误信息。
   */
  async function pinOpenSession(id: string, pinned: boolean) {
    const {locale, setSessions, onShowToast, onEnterLogin, onConnectionWarning} = depsRef.current;
    const text = translations[locale];
    // 先应用乐观更新：pinnedAt 暂用本地当前时间，待服务端响应后替换为服务端返回值。
    setSessions((current) =>
      current.map((session) =>
        session.id === id
          ? {...session, pinned, pinnedAt: pinned ? new Date().toISOString() : null}
          : session,
      ),
    );
    try {
      const item = await pinSession(id, pinned, pinned ? new Date().toISOString() : null);
      setSessions((current) =>
        current.map((session) =>
          session.id === id ? {...session, pinned: item.pinned, pinnedAt: item.pinned_at} : session,
        ),
      );
    } catch (error) {
      // 请求失败时回滚置顶状态（恢复为 !pinned）；原 pinnedAt 未保存快照而重置为 null，
      // 仅在回滚场景下影响该会话在已置顶分组内的排序顺序。
      setSessions((current) =>
        current.map((session) =>
          session.id === id ? {...session, pinned: !pinned, pinnedAt: null} : session,
        ),
      );
      if (error instanceof ApiError && error.status === 401) {
        // 登录会话已失效：使用统一的会话过期提示文案退回登录状态，不再额外弹出 toast。
        onEnterLogin(sessionExpiredText(error, locale));
        return;
      }
      if (connectionFailure(error)) {
        // 网络连接失败时触发全局服务不可达警示横幅，与其他会话操作保持一致。
        onConnectionWarning();
      }
      // 操作菜单在点击后即关闭，通过 toast 展示错误提示以免用户遗漏。
      onShowToast(explain(error, locale, text.connectionError));
    }
  }

  return {titleSaves, renameOpenSession, saveTitle, removeSession, pinOpenSession};
}
