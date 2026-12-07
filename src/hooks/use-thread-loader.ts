import {useEffect, useRef, useState} from 'react';
import type {RefObject} from 'react';
import {connectionFailure, explain} from '../api/failure.ts';
import {ApiError} from '../api/http.ts';
import {translations} from '../i18n/index.ts';
import {loadThread} from '../session/thread.ts';
import type {Message} from '../type/chat.ts';
import type {TurnEngineDeps} from './use-turn-engine.ts';

/**
 * 会话历史消息加载管理：在切换至尚未加载历史记录的会话时拉取消息列表（通过 loadedThreads 与 threadFlight
 * 跟踪已加载与请求中的会话），并提供主动重新拉取会话消息及恢复进行中轮询的入口（refreshThread）。
 * 外部依赖在本 hook 内同步至 ref，登录代次序号（loginGeneration）与 useTurnEngine 共享同一 ref。
 */

export type ThreadLoaderDeps = {
  deps: TurnEngineDeps;
  loginGeneration: RefObject<number>;
};

export function useThreadLoader(params: ThreadLoaderDeps) {
  const {deps, loginGeneration} = params;
  const {auth, activeId, composingNew} = deps;
  const [historyLoadingId, setHistoryLoadingId] = useState<string | null>(null);
  const [threadRetry, setThreadRetry] = useState(0);
  const loadedThreads = useRef(new Set<string>());
  const threadFlight = useRef(new Set<string>());
  const depsRef = useRef(deps);
  const textRef = useRef(translations[deps.locale]);
  /**
   * 部分回复续传入口由晚于本 hook 初始化的 useReplyRecovery 提供，因此通过 ref 注入：
   * useTurnEngine 在 useEffect 中同步最新函数引用，供本 hook 在异步加载回调中调用。
   */
  const resumePartialRef = useRef<((sessionId: string, messages: Message[]) => void) | null>(null);
  // 异步消息加载跨越多次渲染，在 useEffect 中将最新依赖同步至 ref（禁止在渲染期间写入 ref）。
  useEffect(() => {
    depsRef.current = deps;
    textRef.current = translations[deps.locale];
  });

  useEffect(() => {
    if (auth !== 'ready' || composingNew || activeId === null) {
      return;
    }
    const sessionId = activeId;
    const flights = threadFlight.current;
    if (loadedThreads.current.has(sessionId) || flights.has(sessionId)) {
      return;
    }
    const existing = depsRef.current.sessions.find((session) => session.id === sessionId);
    if (existing && existing.messages.length > 0) {
      loadedThreads.current.add(sessionId);
      return;
    }
    let cancelled = false;
    flights.add(sessionId);
    setHistoryLoadingId(sessionId);
    void loadThread(sessionId)
      .then((thread) => {
        if (cancelled) {
          return;
        }
        loadedThreads.current.add(sessionId);
        depsRef.current.setSessions((current) =>
          current.map((session) => {
            if (session.id !== sessionId || session.messages.length > 0) {
              return session;
            }
            return {...session, messages: thread.messages, messagesKnown: true};
          }),
        );
        if (thread.partial.kind === 'streaming') {
          resumePartialRef.current?.(sessionId, thread.messages);
        }
      })
      .catch((error: unknown) => {
        if (cancelled) {
          return;
        }
        if (error instanceof ApiError && error.status === 401) {
          depsRef.current.onAuthError(error);
          return;
        }
        if (connectionFailure(error)) {
          depsRef.current.onConnectionWarning();
          return;
        }
        depsRef.current.setNotice(
          explain(error, depsRef.current.locale, textRef.current.connectionError),
        );
      })
      .finally(() => {
        if (cancelled) {
          return;
        }
        flights.delete(sessionId);
        setHistoryLoadingId((current) => (current === sessionId ? null : current));
      });
    return () => {
      cancelled = true;
      flights.delete(sessionId);
      setHistoryLoadingId((current) => (current === sessionId ? null : current));
    };
  }, [activeId, auth, composingNew, threadRetry]);

  /**
   * 重新拉取指定会话的服务端最新消息列表，并在检测到仍有生成中的部分回复时恢复轮询。
   * 供流中断恢复、轮询结束、停止生成收尾、409 繁忙回退及网络恢复重连等场景同步服务端消息状态。
   */
  async function refreshThread(sessionId: string) {
    const generation = loginGeneration.current;
    try {
      const thread = await loadThread(sessionId);
      if (generation !== loginGeneration.current) {
        // 登录代次已变更（已退出或重新登录），放弃写入以免旧会话消息覆盖当前会话。
        return;
      }
      depsRef.current.updateSession(sessionId, (session) => ({
        ...session,
        messages: thread.messages,
        messagesKnown: true,
      }));
      if (thread.partial.kind === 'streaming') {
        resumePartialRef.current?.(sessionId, thread.messages);
      }
    } catch (error) {
      if (generation !== loginGeneration.current) {
        // 登录代次已变更，忽略旧请求返回的错误，避免触发当前登录会话的认证错误处理。
        return;
      }
      // 收到 401 时交由统一的 onAuthError 处理；其他后台刷新异常静默忽略，不打断当前页面操作。
      if (error instanceof ApiError && error.status === 401) {
        depsRef.current.onAuthError(error);
      }
    }
  }

  function markThreadLoaded(sessionId: string) {
    loadedThreads.current.add(sessionId);
  }

  /** 判断指定会话是否既未完成过历史加载、当前也无正在进行中的加载请求。 */
  function shouldReloadThread(sessionId: string): boolean {
    return !loadedThreads.current.has(sessionId) && !threadFlight.current.has(sessionId);
  }

  function bumpThreadRetry() {
    setThreadRetry((current) => current + 1);
  }

  /**
   * 退出或重置登录状态时清理会话加载状态：重置加载中会话 ID，并清空已加载与请求中的会话集合。
   */
  function clearForLogin() {
    setHistoryLoadingId(null);
    loadedThreads.current.clear();
    threadFlight.current.clear();
  }

  return {
    historyLoadingId,
    resumePartialRef,
    refreshThread,
    markThreadLoaded,
    shouldReloadThread,
    bumpThreadRetry,
    clearForLogin,
  };
}
