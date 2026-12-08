import {useEffect, useRef, useState, type SubmitEvent} from 'react';
import type {NavigateFunction} from 'react-router';
import {uploadAttachment} from '../api/attachments.ts';
import {connectionFailure, explain} from '../api/failure.ts';
import {ApiError} from '../api/http.ts';
import {createSession, emptySession} from '../api/session.ts';
import type {Messages} from '../i18n/index.ts';
import {revokeDraftAttachments, validateSelectedFiles} from '../session/attachment-rules.ts';
import {clearDraft, readDraft, saveDraft} from '../session/drafts.ts';
import {titleFromQuestion} from '../session/title.ts';
import {clearUnsent, readUnsent, saveUnsent} from '../session/unsent.ts';
import type {ChatAttachment, DraftAttachment, Message, Session} from '../type/chat.ts';
import type {Locale} from '../type/locale.ts';
import type {SessionInvalid} from './use-auth-flow.ts';
import type {useServiceStatus} from './use-service-status.ts';
import type {useSessionActions} from './use-session-actions.ts';
import type {useTurnEngine} from './use-turn-engine.ts';

const NEW_CHAT_KEY = '__new__';

function draftSessionKey(sessionId: string | null): string {
  return sessionId ?? NEW_CHAT_KEY;
}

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
 * 消息发送、按会话隔离的内存暂存附件与草稿管理：
 * - 待发附件仅保存在当前会话（或新建对话 __new__）的前端内存字典中，切换会话互不串用，页面刷新自然清空；
 * - 点击发送时才触发建会话（若是新对话）→ 上传暂存附件 → 提交 /api/chat 的完整链路；
 * - 同时提供编辑最后一轮消息时的文件校验与新附件上传重发入口（submitEditResend）。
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
  const [draftFilesByKey, setDraftFilesByKey] = useState<Record<string, DraftAttachment[]>>({});
  const [uploadingKeys, setUploadingKeys] = useState<Set<string>>(() => new Set());
  // 缓存同一会话内已上传成功的暂存项（localId -> {sessionId, attachment}），
  // 若多文件上传中后一个文件失败，用户移除失败项后重发无需重复上传已成功的大文件。
  const uploadedCacheRef = useRef(
    new Map<string, {sessionId: string; attachment: ChatAttachment}>(),
  );
  const latestFilesRef = useRef(draftFilesByKey);
  useEffect(() => {
    latestFilesRef.current = draftFilesByKey;
  });
  useEffect(
    () => () => {
      for (const items of Object.values(latestFilesRef.current)) {
        revokeDraftAttachments(items);
      }
    },
    [],
  );

  const currentKey = draftSessionKey(activeId);
  const draftFiles = draftFilesByKey[currentKey] ?? [];
  const uploading = uploadingKeys.has(currentKey);

  function addDraftFiles(files: readonly File[]) {
    if (files.length === 0) {
      return;
    }
    const key = draftSessionKey(activeId);
    const existing = draftFilesByKey[key] ?? [];
    const {accepted, error} = validateSelectedFiles(files, existing.length, text);
    if (accepted.length > 0) {
      setDraftFilesByKey((current) => ({
        ...current,
        [key]: [...(current[key] ?? []), ...accepted],
      }));
    }
    if (error !== null) {
      setNotice(error);
    } else if (accepted.length > 0) {
      setNotice(null);
    }
  }

  function removeDraftFile(localId: string) {
    const key = draftSessionKey(activeId);
    uploadedCacheRef.current.delete(localId);
    setDraftFilesByKey((current) => {
      const list = current[key];
      if (list === undefined) {
        return current;
      }
      const removed = list.filter((item) => item.localId === localId);
      revokeDraftAttachments(removed);
      const remaining = list.filter((item) => item.localId !== localId);
      const next = {...current};
      if (remaining.length === 0) {
        delete next[key];
      } else {
        next[key] = remaining;
      }
      return next;
    });
  }

  function clearSessionFiles(sessionId: string | null) {
    const key = draftSessionKey(sessionId);
    setDraftFilesByKey((current) => {
      const list = current[key];
      if (list === undefined) {
        return current;
      }
      for (const item of list) {
        uploadedCacheRef.current.delete(item.localId);
      }
      revokeDraftAttachments(list);
      const next = {...current};
      delete next[key];
      return next;
    });
  }

  function clearAllFiles() {
    uploadedCacheRef.current.clear();
    setDraftFilesByKey((current) => {
      for (const list of Object.values(current)) {
        revokeDraftAttachments(list);
      }
      return {};
    });
  }

  /** 校验编辑框内新增或粘贴的文件列表，不通过时通过顶部警示框提示原因。 */
  function validateEditFiles(files: readonly File[], existingCount: number): DraftAttachment[] {
    const {accepted, error} = validateSelectedFiles(files, existingCount, text);
    if (error !== null) {
      setNotice(error);
    } else if (accepted.length > 0) {
      setNotice(null);
    }
    return accepted;
  }

  async function uploadStagedList(
    sessionId: string,
    staged: readonly DraftAttachment[],
  ): Promise<ChatAttachment[]> {
    const uploaded: ChatAttachment[] = [];
    for (const item of staged) {
      const cached = uploadedCacheRef.current.get(item.localId);
      if (cached !== undefined && cached.sessionId === sessionId) {
        uploaded.push(cached.attachment);
        continue;
      }
      const saved = await uploadAttachment(sessionId, item.file);
      uploadedCacheRef.current.set(item.localId, {sessionId, attachment: saved});
      uploaded.push(saved);
    }
    return uploaded;
  }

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

  function defaultTitleFor(question: string, names: readonly {name: string}[]): string {
    if (question !== '') {
      return titleFromQuestion(question);
    }
    const firstFile = names[0]?.name ?? '';
    return titleFromQuestion(firstFile !== '' ? firstFile : text.newChat);
  }

  async function sendFirstMessage(question: string, staged: readonly DraftAttachment[]) {
    setSendingNew(true);
    setNotice(null);
    let sessionId = '';
    let dispatched = false;
    try {
      const title = defaultTitleFor(question, staged);
      const created = emptySession(await createSession(title));
      sessionId = created.id;
      void navigate(`/chat/${created.id}`, {replace: true});
      engineRef.current?.markThreadLoaded(sessionId);

      // 会话创建成功后先将空会话挂载为当前活跃会话，并将新建对话的草稿与暂存附件迁移至该会话键下：
      // 若紧接着的附件上传失败，用户已输入的文字和已选文件将完整保留在新会话输入框中，移除问题文件即可继续发送。
      setComposingNew(false);
      setSessions((current) => [
        {
          ...created,
          title: created.title ?? title,
          messages: [],
          messagesKnown: true,
        },
        ...current,
      ]);
      setActiveId(sessionId);
      if (question !== '') {
        saveDraft(sessionId, question);
      }
      clearDraft(null);
      if (staged.length > 0) {
        setDraftFilesByKey((current) => {
          const list = current[NEW_CHAT_KEY];
          if (list === undefined) {
            return current;
          }
          const next = {...current, [sessionId]: list};
          delete next[NEW_CHAT_KEY];
          return next;
        });
      }

      const uploaded = staged.length > 0 ? await uploadStagedList(sessionId, staged) : [];

      const turnId = crypto.randomUUID();
      const userMessage: Message = {
        id: crypto.randomUUID(),
        role: 'user',
        text: question,
        locale,
        turnId,
        ...(uploaded.length > 0 ? {attachments: uploaded} : {}),
      };
      const now = new Date().toISOString();
      updateSession(sessionId, (session) => ({
        ...session,
        lastMessageAt: now,
        messages: [userMessage],
      }));
      clearUnsent();
      clearDraft(sessionId);
      clearSessionFiles(sessionId);
      setDraft('');
      markEntering(userMessage.id);
      dispatched = true;
      engineRef.current?.sendingRef.current.add(sessionId);
      engineRef.current?.setPendingIds((current) => new Set(current).add(sessionId));
      engineRef.current?.clearSessionWarning(sessionId);
      await engineRef.current?.sendQuestion(
        sessionId,
        question,
        turnId,
        uploaded.length > 0 ? {attachmentIds: uploaded.map((item) => item.id)} : undefined,
      );
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        if (question !== '') {
          saveUnsent(question);
        }
        handleAuthError(error);
        return;
      }
      if (connectionFailure(error)) {
        serviceRef.current?.showConnectionWarning();
        return;
      }
      if (!dispatched) {
        setNotice(explain(error, locale, text.connectionError));
      }
    } finally {
      setSendingNew(false);
      if (dispatched && sessionId !== '') {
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

  async function sendExistingMessage(
    targetSession: Session,
    question: string,
    staged: readonly DraftAttachment[],
  ) {
    const sessionId = targetSession.id;
    setNotice(null);
    let uploaded: ChatAttachment[] = [];
    if (staged.length > 0) {
      setUploadingKeys((current) => new Set(current).add(sessionId));
      try {
        uploaded = await uploadStagedList(sessionId, staged);
      } catch (error) {
        if (error instanceof ApiError && error.status === 401) {
          if (question !== '') {
            saveUnsent(question);
          }
          handleAuthError(error);
          return;
        }
        if (connectionFailure(error)) {
          serviceRef.current?.showConnectionWarning();
          return;
        }
        setNotice(explain(error, locale, text.connectionError));
        return;
      } finally {
        setUploadingKeys((current) => {
          if (!current.has(sessionId)) {
            return current;
          }
          const next = new Set(current);
          next.delete(sessionId);
          return next;
        });
      }
    }

    const title = defaultTitleFor(question, uploaded);
    const missingTitle = targetSession.title === null;
    const turnId = crypto.randomUUID();
    const userMessage: Message = {
      id: crypto.randomUUID(),
      role: 'user',
      text: question,
      locale,
      turnId,
      ...(uploaded.length > 0 ? {attachments: uploaded} : {}),
    };
    engineRef.current?.sendingRef.current.add(sessionId);
    engineRef.current?.setPendingIds((current) => new Set(current).add(sessionId));
    engineRef.current?.clearSessionWarning(sessionId);
    const previousLastMessageAt = targetSession.lastMessageAt;
    const now = new Date().toISOString();
    clearUnsent();
    clearDraft(sessionId);
    clearSessionFiles(sessionId);
    setDraft('');
    updateSession(sessionId, (session) => ({
      ...session,
      title: session.title ?? title,
      lastMessageAt: now,
      messages: [...session.messages, userMessage],
    }));
    markEntering(userMessage.id);
    if (missingTitle) {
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
    void engineRef.current?.sendQuestion(sessionId, question, turnId, {
      previousLastMessageAt,
      ...(uploaded.length > 0 ? {attachmentIds: uploaded.map((item) => item.id)} : {}),
    });
  }

  /**
   * 编辑最后一轮提问并重发：先上传编辑框内新增的本地文件，成功后连同保留的原附件交由 retryTurn 重发。
   * 返回 true 表示已成功受理并可关闭编辑框；上传失败时展示错误提示并返回 false，保留编辑框供用户修改。
   */
  async function submitEditResend(
    turnId: string,
    editedText: string,
    keptAttachments: readonly ChatAttachment[],
    newFiles: readonly DraftAttachment[],
  ): Promise<boolean> {
    if (
      !active ||
      sessionInvalid !== null ||
      engineRef.current?.sendingRef.current.has(active.id)
    ) {
      return false;
    }
    const question = editedText.trim();
    if (question === '' && keptAttachments.length === 0 && newFiles.length === 0) {
      return false;
    }
    const sessionId = active.id;
    setNotice(null);
    let uploadedNew: ChatAttachment[] = [];
    if (newFiles.length > 0) {
      try {
        uploadedNew = await uploadStagedList(sessionId, newFiles);
      } catch (error) {
        if (error instanceof ApiError && error.status === 401) {
          handleAuthError(error);
          return false;
        }
        if (connectionFailure(error)) {
          serviceRef.current?.showConnectionWarning();
          return false;
        }
        setNotice(explain(error, locale, text.connectionError));
        return false;
      }
    }
    for (const item of newFiles) {
      uploadedCacheRef.current.delete(item.localId);
    }
    revokeDraftAttachments(newFiles);
    const merged = [...keptAttachments, ...uploadedNew];
    void engineRef.current?.retryTurn(sessionId, turnId, question, merged);
    return true;
  }

  function submitMessage(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const question = draft.trim();
    const key = draftSessionKey(activeId);
    const staged = draftFilesByKey[key] ?? [];
    if (
      (question === '' && staged.length === 0) ||
      sendingNew ||
      uploadingKeys.has(key) ||
      sessionInvalid !== null ||
      (active && engineRef.current?.sendingRef.current.has(active.id))
    ) {
      return;
    }
    if (!active) {
      void sendFirstMessage(question, staged);
      return;
    }
    void sendExistingMessage(active, question, staged);
  }

  return {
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
  };
}
