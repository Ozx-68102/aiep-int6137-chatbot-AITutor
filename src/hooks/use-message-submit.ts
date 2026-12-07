import {useState, type SubmitEvent} from 'react';
import type {NavigateFunction} from 'react-router';
import {connectionFailure, explain} from '../api/failure.ts';
import {ApiError} from '../api/http.ts';
import {createSession, emptySession} from '../api/session.ts';
import type {Messages} from '../i18n/index.ts';
import {clearDraft, readDraft, saveDraft} from '../session/drafts.ts';
import {titleFromQuestion} from '../session/title.ts';
import {clearUnsent, readUnsent, saveUnsent} from '../session/unsent.ts';
import type {Message, Session} from '../type/chat.ts';
import type {Locale} from '../type/locale.ts';
import type {SessionInvalid} from './use-auth-flow.ts';
import type {useServiceStatus} from './use-service-status.ts';
import type {useSessionActions} from './use-session-actions.ts';
import type {useTurnEngine} from './use-turn-engine.ts';

type MessageSubmitDeps = {
  locale: Locale;
  text: Messages;
  draft: string;
  activeId: string | null;
  active: Session | undefined;
  sessionInvalid: SessionInvalid | null;
  navigate: NavigateFunction;
  setDraft: (value: string) => void;
  setActiveId: (id: string | null) => void;
  setSessions: (updater: (current: Session[]) => Session[]) => void;
  setNotice: (notice: string | null) => void;
  setView: (view: 'chat' | 'profile') => void;
  setComposingNew: (value: boolean) => void;
  markEntering: (id: string) => void;
  updateSession: (sessionId: string, change: (session: Session) => Session) => void;
  handleAuthError: (error: ApiError) => void;
  engineRef: {current: ReturnType<typeof useTurnEngine> | null};
  sessionActionsRef: {current: ReturnType<typeof useSessionActions> | null};
  serviceRef: {current: ReturnType<typeof useServiceStatus> | null};
};

/**
 * 消息发送与草稿管理：包含表单提交及其前置校验（submitMessage）、首条消息创建会话并发送（sendFirstMessage），
 * 以及切换会话或新建对话时的草稿与未发送文本读写（handleDraft / showSession / showNewChat）。
 * 对话轮次引擎、会话操作与服务状态等后续初始化的 hook 均通过传入的 ref 读取，确保用户交互与异步回调访问最新引用。
 */
export function useMessageSubmit(deps: MessageSubmitDeps) {
  const {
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
  } = deps;
  const [sendingNew, setSendingNew] = useState(false);

  /**
   * 处理输入框内容变更：更新组件状态，并按当前会话 ID 同步写入 sessionStorage 草稿
   * （键名为 h2bot-draft:{sessionId}，新建对话使用固定键）。每次输入直接同步写入而不做防抖，
   * 避免切换会话或组件卸载时出现未刷新的时序问题。轮次引擎在会话繁忙（busy）时回填文本也调用此函数。
   */
  function handleDraft(value: string) {
    setDraft(value);
    saveDraft(activeId, value);
  }

  function showSession(id: string) {
    setComposingNew(false);
    setActiveId(id);
    // 各会话草稿独立存储，切换会话时加载目标会话对应的本地草稿。
    setDraft(readDraft(id));
    setNotice(null);
    setView('chat');
  }

  function showNewChat() {
    setComposingNew(true);
    setActiveId(null);
    // 优先恢复被动下线或繁忙回退时暂存的未发送文本；若无暂存内容，则读取新建对话的本地草稿。
    const unsent = readUnsent();
    setDraft(unsent !== '' ? unsent : readDraft(null));
    setNotice(null);
    setView('chat');
  }

  async function sendFirstMessage(question: string) {
    setSendingNew(true);
    setNotice(null);
    let sessionId = '';
    try {
      const title = titleFromQuestion(question);
      const created = emptySession(await createSession(title));
      sessionId = created.id;
      void navigate(`/chat/${created.id}`, {replace: true});
      engineRef.current?.markThreadLoaded(sessionId);
      const turnId = crypto.randomUUID();
      const userMessage: Message = {
        id: crypto.randomUUID(),
        role: 'user',
        text: question,
        locale,
        turnId,
      };
      const now = new Date().toISOString();
      setComposingNew(false);
      setSessions((current) => [
        {
          ...created,
          title: created.title ?? title,
          lastMessageAt: now,
          messages: [userMessage],
          messagesKnown: true,
        },
        ...current,
      ]);
      setActiveId(created.id);
      clearUnsent();
      // 消息已加入会话记录，清除新建对话的本地草稿。
      clearDraft(null);
      setDraft('');
      markEntering(userMessage.id);
      engineRef.current?.sendingRef.current.add(sessionId);
      engineRef.current?.setPendingIds((current) => new Set(current).add(sessionId));
      engineRef.current?.clearSessionWarning(sessionId);
      await engineRef.current?.sendQuestion(sessionId, question, turnId);
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        // 创建会话时登录会话已失效：暂存当前提问文本，以便重新登录后恢复至输入框。
        saveUnsent(question);
        handleAuthError(error);
        return;
      }
      if (connectionFailure(error)) {
        serviceRef.current?.showConnectionWarning();
        return;
      }
      if (sessionId === '') {
        setNotice(explain(error, locale, text.connectionError));
      }
    } finally {
      setSendingNew(false);
      if (sessionId !== '') {
        engineRef.current?.sendingRef.current.delete(sessionId);
        // 与 useTurnEngine 的收尾逻辑一致：若断流恢复逻辑已接管并启动轮询，则保留 pending 状态，
        // 避免提前解锁输入框导致后续发送触发 409 冲突。
        if (!engineRef.current?.hasLivePoller(sessionId)) {
          engineRef.current?.setPendingIds((current) => {
            const next = new Set(current);
            next.delete(sessionId);
            return next;
          });
        }
      }
    }
  }

  function submitMessage(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const question = draft.trim();
    if (
      !question ||
      sendingNew ||
      sessionInvalid !== null ||
      (active && engineRef.current?.sendingRef.current.has(active.id))
    ) {
      return;
    }
    if (!active) {
      void sendFirstMessage(question);
      return;
    }
    const sessionId = active.id;
    const title = titleFromQuestion(question);
    const missingTitle = active.title === null;
    const turnId = crypto.randomUUID();
    const userMessage: Message = {
      id: crypto.randomUUID(),
      role: 'user',
      text: question,
      locale,
      turnId,
    };
    engineRef.current?.sendingRef.current.add(sessionId);
    engineRef.current?.setPendingIds((current) => new Set(current).add(sessionId));
    setNotice(null);
    engineRef.current?.clearSessionWarning(sessionId);
    const previousLastMessageAt = active.lastMessageAt;
    const now = new Date().toISOString();
    clearUnsent();
    // 消息已提交发送，清除当前会话的本地草稿。
    clearDraft(sessionId);
    setDraft('');
    updateSession(sessionId, (session) => ({
      ...session,
      title: session.title ?? title,
      lastMessageAt: now,
      messages: [...session.messages, userMessage],
    }));
    markEntering(userMessage.id);
    if (missingTitle) {
      // 通过 ref 获取最新的会话操作实例；titleSaves 为跨渲染复用的同一个 Map 引用。
      const actions = sessionActionsRef.current;
      if (actions !== null) {
        const saving = actions
          .saveTitle(sessionId, title)
          .then((saved) => {
            if (!saved) {
              updateSession(sessionId, (session) => ({...session, title: null}));
            }
          })
          .finally(() => {
            actions.titleSaves.current.delete(sessionId);
          });
        actions.titleSaves.current.set(sessionId, saving);
      }
    }
    void engineRef.current?.sendQuestion(sessionId, question, turnId, {previousLastMessageAt});
  }

  return {sendingNew, handleDraft, showSession, showNewChat, submitMessage};
}
