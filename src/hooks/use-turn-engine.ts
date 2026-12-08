import {useEffect, useRef, useState} from 'react';
import {streamReply} from '../api/chat.ts';
import {connectionFailure, explain} from '../api/failure.ts';
import {ApiError} from '../api/http.ts';
import {probePartial} from '../api/partial.ts';
import type {PartialReply} from '../api/partial.ts';
import {abortReply} from '../api/session.ts';
import {translations} from '../i18n/index.ts';
import {networkOkEvent} from '../session/poll.ts';
import {createPollerRegistry} from '../session/poller-registry.ts';
import {
  applyStreamText as applyStreamTextToMessages,
  markTurnStatus as markTurnStatusInMessages,
  removeTurn as removeTurnFromMessages,
  removeTurnAnswer as removeTurnAnswerFromMessages,
  restoreTurn as restoreTurnInMessages,
  turnPayloadOf as turnPayloadOfInMessages,
} from '../session/turn-actions.ts';
import {saveUnsent} from '../session/unsent.ts';
import type {ChatAttachment, Message, Session} from '../type/chat.ts';
import type {Locale} from '../type/locale.ts';
import {useReplyRecovery} from './use-reply-recovery.ts';
import {useThreadLoader} from './use-thread-loader.ts';

export type TurnEngineDeps = {
  locale: Locale;
  auth: 'checking' | 'anonymous' | 'ready';
  activeId: string | null;
  composingNew: boolean;
  sessions: Session[];
  setSessions: (updater: (current: Session[]) => Session[]) => void;
  updateSession: (sessionId: string, change: (session: Session) => Session) => void;
  markEntering: (id: string) => void;
  setNotice: (notice: string | null) => void;
  setDraft: (draft: string) => void;
  /** 会话认证 401 错误的统一回调：将 ApiError 交由上层处理（携带 reason 时保留原页面并标记会话失效，否则退回整页登录界面）。 */
  onAuthError: (error: ApiError) => void;
  onConnectionWarning: () => void;
};

/**
 * 流式对话轮次引擎：负责发送提问、将流式增量文本更新至消息气泡、停止生成、重试与编辑重发、断流续传，
 * 以及维护进行中的会话状态（pending 集合、AbortController 映射表与停止操作映射表）。
 *
 * 配套模块职责：useThreadLoader 负责拉取会话历史消息，useReplyRecovery 负责流连接中断后的状态探测与恢复，
 * session/poller-registry.ts 管理部分回复轮询实例，session/turn-actions.ts 提供消息列表的纯函数变换。
 *
 * 流式响应是跨越多次渲染的异步过程，所有外部依赖均通过 useEffect 同步至 ref（禁止在渲染期间写入 ref），确保异步回调读取最新状态。
 */
export function useTurnEngine(deps: TurnEngineDeps) {
  const [pendingIds, setPendingIds] = useState<Set<string>>(() => new Set());
  const [sessionWarning, setSessionWarning] = useState<{sessionId: string; text: string} | null>(
    null,
  );
  // 记录各会话当前运行的上游工作流节点名称，用于在等待状态气泡中展示进度；
  // 在收到首个正文增量或本轮对话结束时清除。
  const [progressBySession, setProgressBySession] = useState<Record<string, string>>({});
  // 启用打字机逐字渲染效果的消息 ID 集合：在本轮流式响应收到首个正文增量时加入集合（见 sendQuestion），
  // 播放组件渲染完毕后自行移出；若轮次因用户停止、流中断或请求失败结束，则由引擎主动移出集合，
  // 使消息组件立即展示完整文本。该集合仅控制视图展示，不写入 sessions 数据模型。
  const [presentIds, setPresentIds] = useState<Set<string>>(() => new Set());
  const sendingRef = useRef<Set<string>>(new Set());
  const aborters = useRef(new Map<string, {controller: AbortController; turnId: string}>());
  const stoppers = useRef(new Map<string, Promise<void>>());
  // 登录代次序号：每次调用 resetForLogin 时递增。异步流程发起前记录当前序号，
  // 在 await 恢复后写入任何状态前核对该序号是否一致；若已变化，说明期间发生过登出或重新登录，
  // 立即中止后续状态更新，防止旧登录会话的在途响应污染新会话（与 useServiceStatus 的探测代次序号相互独立）。
  const loginGeneration = useRef(0);
  const depsRef = useRef(deps);
  const textRef = useRef(translations[deps.locale]);
  // 保存最新的 pendingIds 集合供只注册一次的网络恢复与可见性监听器读取。
  const pendingIdsRef = useRef(pendingIds);
  // 保存 refreshThread 的最新引用供 catchUp 监听器调用，在 loader 初始化后的 useEffect 中赋值。
  const refreshThreadRef = useRef<((sessionId: string) => Promise<void>) | null>(null);
  useEffect(() => {
    depsRef.current = deps;
    textRef.current = translations[deps.locale];
    pendingIdsRef.current = pendingIds;
  });

  const loader = useThreadLoader({deps, loginGeneration});
  // 轮询器注册表仅在组件挂载时创建一次，其回调内部均通过 ref 读取最新状态（depsRef、loginGeneration、refreshThreadRef）。
  const [pollers] = useState(() =>
    createPollerRegistry({
      applyPartial: applyPartialForPoller,
      clearPending,
      onAuthError: (error) => depsRef.current.onAuthError(error),
      refreshThread,
    }),
  );
  const recovery = useReplyRecovery({
    depsRef,
    loginGeneration,
    setPendingIds,
    startPolling: pollers.startPolling,
    refreshThread,
  });

  useEffect(() => {
    const active = pollers;
    return () => {
      active.stopAll();
    };
    // pollers 在组件生命周期内引用恒定，放入依赖数组不会触发 useEffect 重复执行。
  }, [pollers]);

  // 当服务端恢复可达或页面重新变为可见时，逐一刷新仍处于等待回复状态的会话（refreshThread 内部包含轮询续传逻辑）。
  // 此处监听 useServiceStatus 在连通性探测通过后广播的 networkOkEvent（见 src/session/poll.ts），
  // 而不直接监听浏览器 online 事件（本地网络接口恢复时服务端未必可达），使会话状态同步与离线横幅清除在同一时刻执行。
  useEffect(() => {
    function catchUp() {
      for (const sessionId of pendingIdsRef.current) {
        if (sendingRef.current.has(sessionId)) {
          // 当前标签页正在维持该会话的流式请求，交由流读取流程自身处理收尾，不在此处覆盖消息列表。
          continue;
        }
        void refreshThread(sessionId);
      }
    }
    function onVisibilityChange() {
      if (!document.hidden) {
        catchUp();
      }
    }
    window.addEventListener(networkOkEvent, catchUp);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener(networkOkEvent, catchUp);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, []);

  // 在 useThreadLoader 与 useReplyRecovery 初始化之后，通过 useEffect 同步回调函数引用供异步流程调用。
  useEffect(() => {
    loader.resumePartialRef.current = recovery.resumePartial;
    refreshThreadRef.current = loader.refreshThread;
  });

  function addWaitingMessage(sessionId: string, messageId: string, turnId: string) {
    const message: Message = {
      id: messageId,
      role: 'assistant',
      text: '',
      locale: depsRef.current.locale,
      waiting: true,
      turnId,
    };
    depsRef.current.updateSession(sessionId, (session) => ({
      ...session,
      messages: [...session.messages, message],
    }));
    depsRef.current.markEntering(messageId);
  }

  function applyStreamText(sessionId: string, messageId: string, chunk: string) {
    depsRef.current.updateSession(sessionId, (session) => ({
      ...session,
      messages: applyStreamTextToMessages(session.messages, messageId, chunk),
    }));
  }

  /** 轮询器获取到已生成的部分回复文本时，转发至 recovery.applyPartialText 更新消息气泡。 */
  function applyPartialForPoller(
    sessionId: string,
    turnId: string,
    partial: PartialReply,
    fallbackKey: string,
  ) {
    recovery.applyPartialText(sessionId, turnId, partial, fallbackKey);
  }

  function removeTurnAnswer(sessionId: string, turnId: string) {
    depsRef.current.updateSession(sessionId, (session) => ({
      ...session,
      messages: removeTurnAnswerFromMessages(session.messages, turnId),
    }));
  }

  function removeTurn(sessionId: string, turnId: string, previousLastMessageAt?: string | null) {
    depsRef.current.updateSession(sessionId, (session) => ({
      ...session,
      ...(previousLastMessageAt !== undefined ? {lastMessageAt: previousLastMessageAt} : {}),
      messages: removeTurnFromMessages(session.messages, turnId),
    }));
  }

  function markTurnStatus(sessionId: string, turnId: string, status: 'failed' | 'aborted') {
    if (turnId === '') {
      // turnId 为空字符串时跳过会话状态更新。
      return;
    }
    depsRef.current.updateSession(sessionId, (session) => ({
      ...session,
      messages: markTurnStatusInMessages(session.messages, turnId, status),
    }));
  }

  /**
   * 重新发送指定轮次：使用原提问重新生成回答（重试），或使用修改后的提问文本重新发起对话
   * （编辑重发，见 docs/MESSAGE_ACTIONS.md）。
   *
   * 原提问气泡保留在原位置，移除该轮原有的助手回答及其状态脚注。新回答分配新的 turnId，
   * 服务端会同步清理上一轮在上游留下的对话记录，避免历史记录中出现重复问答。
   *
   * 传入 editedText 或 editedAttachments 时为编辑重发，就地更新用户提问气泡的文本与附件列表。
   * 在修改界面状态前先保存该轮消息快照：若请求未能启动（如 409 会话繁忙、请求未送达服务端或被服务端拒绝），
   * 则将整轮消息回滚至快照状态（繁忙场景还会将新文本回填至输入框）；若服务端已受理请求但流式传输中途断开，
   * 服务端已删除旧轮次，此时不执行回滚，转由断流恢复流程同步。
   */
  async function retryTurn(
    sessionId: string,
    turnId: string,
    editedText?: string,
    editedAttachments?: ChatAttachment[],
  ) {
    if (sendingRef.current.has(sessionId)) {
      return;
    }
    const target = depsRef.current.sessions.find((item) => item.id === sessionId);
    const messages = target?.messages ?? [];
    const existingPayload = turnPayloadOfInMessages(messages, turnId);
    const question = editedText ?? existingPayload?.text ?? null;
    const attachments = editedAttachments ?? existingPayload?.attachments ?? [];
    if (question === null || (question.trim() === '' && attachments.length === 0)) {
      depsRef.current.setNotice(textRef.current.actionFailed);
      return;
    }
    const previousLastMessageAt = target?.lastMessageAt ?? null;
    const indexStart = messages.findIndex((message) => message.turnId === turnId);
    const snapshot = messages.filter((message) => message.turnId === turnId);
    const now = new Date().toISOString();
    const editingTurn = editedText !== undefined || editedAttachments !== undefined;
    depsRef.current.updateSession(sessionId, (session) => ({
      ...session,
      lastMessageAt: now,
      messages: removeTurnAnswerFromMessages(
        !editingTurn
          ? session.messages
          : session.messages.map((message) => {
              if (message.role !== 'user' || message.turnId !== turnId) {
                return message;
              }
              const {attachments: _prevAttachments, ...rest} = message;
              return {
                ...rest,
                text: question,
                ...(attachments.length > 0 ? {attachments} : {}),
              };
            }),
        turnId,
      ),
    }));
    const newTurnId = crypto.randomUUID();
    sendingRef.current.add(sessionId);
    setPendingIds((current) => new Set(current).add(sessionId));
    depsRef.current.setNotice(null);
    clearSessionWarning(sessionId);
    await sendQuestion(sessionId, question, newTurnId, {
      retryOf: turnId,
      attachmentIds: attachments.map((item) => item.id),
      onRollback: () => {
        restoreTurn(sessionId, turnId, indexStart, snapshot, previousLastMessageAt);
      },
    });
  }

  function restoreTurn(
    sessionId: string,
    turnId: string,
    indexStart: number,
    snapshot: Message[],
    previousLastMessageAt: string | null,
  ) {
    if (snapshot.length === 0) {
      depsRef.current.updateSession(sessionId, (session) => ({
        ...session,
        lastMessageAt: previousLastMessageAt,
      }));
      return;
    }
    depsRef.current.updateSession(sessionId, (session) => ({
      ...session,
      lastMessageAt: previousLastMessageAt,
      messages: restoreTurnInMessages(session.messages, turnId, indexStart, snapshot),
    }));
  }

  /** 记录指定会话最新的上游工作流节点名称，用于在等待气泡中展示进度。 */
  function setSessionProgress(sessionId: string, name: string) {
    setProgressBySession((current) => ({...current, [sessionId]: name}));
  }

  /** 清除指定会话的工作流进度文本；若原本不存在则返回原对象引用以避免重渲染。 */
  function clearProgress(sessionId: string) {
    setProgressBySession((current) => {
      if (current[sessionId] === undefined) {
        return current;
      }
      const next = {...current};
      delete next[sessionId];
      return next;
    });
  }

  function markPresent(messageId: string) {
    setPresentIds((current) =>
      current.has(messageId) ? current : new Set(current).add(messageId),
    );
  }

  /** 打字机渲染完成或因停止、流中断、发送失败而取消时，将消息 ID 移出集合（幂等）。 */
  function endPresent(messageId: string) {
    setPresentIds((current) => {
      if (!current.has(messageId)) {
        return current;
      }
      const next = new Set(current);
      next.delete(messageId);
      return next;
    });
  }

  function clearPending(sessionId: string) {
    setPendingIds((current) => {
      const next = new Set(current);
      next.delete(sessionId);
      return next;
    });
  }

  /** 发起新一轮对话时清除当前会话此前残留的会话级警示横幅。 */
  function clearSessionWarning(sessionId: string) {
    setSessionWarning((current) => (current?.sessionId === sessionId ? null : current));
  }

  async function sendQuestion(
    sessionId: string,
    question: string,
    turnId: string,
    options?: {
      retryOf?: string | undefined;
      attachmentIds?: readonly string[] | undefined;
      onRollback?: (() => void) | undefined;
      previousLastMessageAt?: string | null | undefined;
    },
  ) {
    const retryOf = options?.retryOf;
    const attachmentIds = options?.attachmentIds;
    const onRollback = options?.onRollback;
    const previousLastMessageAt = options?.previousLastMessageAt;
    // 记录发起请求时的登录代次序号，后续每次写入状态前均核对该序号，若已登出或重新登录则中止更新。
    const generation = loginGeneration.current;
    const assistantId = crypto.randomUUID();
    const controller = new AbortController();
    aborters.current.set(sessionId, {controller, turnId});
    // 记录本轮是否已启用打字机渲染：收到首个正文增量时立即登记，不等待 done 帧；
    // 若等到 done 帧到达时全文已渲染过一帧，再登记会导致界面先闪现全文又退回逐字渲染。
    let presentMarked = false;
    try {
      addWaitingMessage(sessionId, assistantId, turnId);
      const outcome = await streamReply(
        sessionId,
        question,
        turnId,
        (chunk) => {
          if (generation !== loginGeneration.current) {
            // 登录代次已变更，当前流式数据不再属于活动登录会话，直接丢弃。
            return;
          }
          // 收到首个正文增量后清除工作流节点进度（幂等操作，后续增量不会触发额外重渲染）。
          clearProgress(sessionId);
          if (!presentMarked) {
            presentMarked = true;
            markPresent(assistantId);
          }
          applyStreamText(sessionId, assistantId, chunk);
        },
        controller.signal,
        retryOf,
        (name) => {
          if (generation !== loginGeneration.current) {
            return;
          }
          setSessionProgress(sessionId, name);
        },
        attachmentIds,
      );
      if (generation !== loginGeneration.current) {
        // 流式传输期间发生过登出或重新登录，相关状态表已由 resetForLogin 清空，直接退出以避免写入新会话。
        return;
      }
      // 流式请求结束（无论何种终态），清除工作流节点进度提示。
      clearProgress(sessionId);
      if (outcome === 'busy') {
        // 当前会话已有另一轮回复正在生成（409 冲突），移除本轮临时消息并将提问回填至输入框。
        endPresent(assistantId);
        removeTurn(sessionId, turnId, previousLastMessageAt);
        depsRef.current.setDraft(question);
        saveUnsent(question);
        setSessionWarning({sessionId, text: textRef.current.roundBusy});
        await refreshThread(sessionId);
        if (generation !== loginGeneration.current) {
          // 刷新会话期间登录代次已变更，跳过回滚操作以免将旧快照写入新会话。
          return;
        }
        // 重试或编辑重发因繁忙未能发起时恢复旧轮次快照；refreshThread 成功时通常已拉回服务端旧轮次，
        // 此处作为刷新请求失败时的回退处理（恢复操作本身幂等）。
        onRollback?.();
        return;
      }
      if (outcome === 'aborted') {
        // 已停止的轮次关闭打字机动画，立即显示目前已接收的全部文本。
        endPresent(assistantId);
        // 等待 stopSending 注册的收尾 Promise 完成，使前端消息终态标记与服务端探测结果保持一致。
        const stop = stoppers.current.get(sessionId);
        if (stop) {
          await stop;
          return;
        }
        // 若未找到对应的停止收尾任务，直接将本轮标记为 aborted。
        markTurnStatus(sessionId, turnId, 'aborted');
        return;
      }
      if (outcome === 'interrupted') {
        // 流连接中断后恢复的回复直接显示完整已接收文本，不使用打字机动画。
        endPresent(assistantId);
        await recovery.recoverReply(sessionId, turnId);
        return;
      }
      if (outcome === 'not-started') {
        // 请求未能送达或未在服务端生效：除展示连接异常提示外，还需确保用户可在该轮次上重新发起重试。
        endPresent(assistantId);
        if (onRollback !== undefined) {
          // 重试或编辑重发未生效：移除空助手气泡并回滚至旧轮次快照，恢复原有的状态脚注与重试入口。
          removeTurnAnswer(sessionId, turnId);
          onRollback();
        } else {
          // 首次发送未生效：保留携带 turnId 的空助手气泡并标记为 failed，以便气泡脚注渲染重试按钮。
          markTurnStatus(sessionId, turnId, 'failed');
        }
        depsRef.current.setNotice(textRef.current.connectionError);
      }
    } catch (error) {
      if (generation !== loginGeneration.current) {
        // 登录代次已变更，不暂存草稿、不显示错误提示，也不触发 401 处理，避免影响新登录会话。
        return;
      }
      endPresent(assistantId);
      if (error instanceof ApiError && error.status === 401) {
        // 发送请求返回 401：由于提交时已清空输入框草稿，此处暂存提问文本以便重新登录后恢复。
        removeTurnAnswer(sessionId, turnId);
        if (onRollback !== undefined) {
          onRollback();
        } else if (previousLastMessageAt !== undefined) {
          depsRef.current.updateSession(sessionId, (session) => ({
            ...session,
            lastMessageAt: previousLastMessageAt,
          }));
        }
        saveUnsent(question);
        depsRef.current.onAuthError(error);
        return;
      }
      if (onRollback !== undefined) {
        // 重试或编辑重发失败：移除本轮空助手气泡并回滚至旧轮次快照（若服务端实际已受理，下次刷新会话时将以服务端记录为准），
        // 从而保留旧轮次脚注中的重试按钮。
        removeTurnAnswer(sessionId, turnId);
        onRollback();
      } else {
        // 首次发送失败：保留携带 turnId 的空助手气泡并标记为 failed，使气泡脚注展示重试按钮。
        markTurnStatus(sessionId, turnId, 'failed');
      }
      if (connectionFailure(error)) {
        depsRef.current.onConnectionWarning();
        return;
      }
      // 服务端拒绝请求（携带 detail 的 ApiError）或其他异常统一通过顶部警示框提示，不在消息流内插入错误气泡。
      // 错误文案统一由 explain 生成：简体中文优先显示 detail，英文与繁体中文优先按状态码映射（见 src/api/failure.ts）。
      depsRef.current.setNotice(
        explain(error, depsRef.current.locale, textRef.current.connectionError),
      );
    } finally {
      // 仅在登录代次未变时清理本轮登记：若发生过重新登录，resetForLogin 已清空各状态表，
      // 同一会话可能已发起新一轮请求，此时不可误删新轮次的发送锁。
      if (generation === loginGeneration.current) {
        aborters.current.delete(sessionId);
        stoppers.current.delete(sessionId);
        sendingRef.current.delete(sessionId);
        clearProgress(sessionId);
        if (!pollers.hasLivePoller(sessionId)) {
          clearPending(sessionId);
        }
      }
    }
  }

  /** 重新拉取指定会话的历史消息（具体实现位于 useThreadLoader，此处为引擎内部提供统一转发入口）。 */
  async function refreshThread(sessionId: string) {
    await refreshThreadRef.current?.(sessionId);
  }

  /**
   * 用户点击停止生成后的收尾流程：
   * 先向服务端发送中止请求（服务端写入停止标记并取消上游生成任务），再探测该会话是否仍在生成回复：
   * - 若服务端仍在生成（HTTP 200），启动轮询继续跟踪并提示停止未生效；
   * - 若服务端已结束生成（HTTP 404），重新拉取数据库中的会话消息，按服务端记录的终态标记（aborted / completed / failed）渲染气泡脚注；
   * - 若登录会话已失效（HTTP 401），交由统一的 onAuthError 处理。
   */
  async function finishStop(sessionId: string, turnId: string, fallbackKey: string = '') {
    const generation = loginGeneration.current;
    try {
      await abortReply(sessionId, turnId);
    } catch {
      // 中止请求本身失败时忽略异常，继续执行后续状态探测与本地收尾。
    }
    if (generation !== loginGeneration.current) {
      // 登录代次已变更，中止后续停止收尾操作，避免将旧会话状态写入新会话或启动轮询。
      return;
    }

    const probe = await probePartial(sessionId);
    if (generation !== loginGeneration.current) {
      return;
    }
    if (probe.kind === 'unauthorized') {
      // 登录会话已失效：交由统一的 onAuthError 处理，不标记连接异常，也不在本地擅自将消息标为 aborted。
      depsRef.current.onAuthError(probe.error);
      return;
    }
    if (
      probe.kind === 'streaming' &&
      (probe.partial.turnId === null || probe.partial.turnId === turnId)
    ) {
      // 服务端生成任务仍在进行中，启动部分回复轮询并展示停止失败提示。
      pollers.startPolling(sessionId, turnId, fallbackKey);
      setSessionWarning({sessionId, text: textRef.current.replyStopFailed});
      return;
    }
    if (probe.kind === 'unreachable') {
      // 无法连接服务端确认最终状态：保留已接收的部分文本，在本地将本轮标记为 aborted，并触发连接异常横幅。
      markTurnStatus(sessionId, turnId, 'aborted');
      depsRef.current.onConnectionWarning();
      return;
    }
    // 服务端已结束本轮生成（HTTP 404 或正在追踪其他轮次）：重新拉取会话消息，以数据库记录的终态为准。
    await refreshThread(sessionId);
  }

  /** 当等待状态的助手气泡缺少 turnId 时，返回其消息 id 作为轮询的备选定位键；否则返回空字符串。 */
  function fallbackKeyOf(sessionId: string): string {
    const messages = depsRef.current.sessions.find((item) => item.id === sessionId)?.messages ?? [];
    const waiting = messages.find((message) => message.waiting === true);
    if (waiting === undefined || (waiting.turnId ?? '') !== '') {
      return '';
    }
    return waiting.id;
  }

  async function stopSending(sessionId: string) {
    const entry = aborters.current.get(sessionId);
    const turnId = entry?.turnId ?? '';
    const operation = finishStop(sessionId, turnId, fallbackKeyOf(sessionId));
    stoppers.current.set(sessionId, operation);
    // 先中止本地流式 HTTP 连接，服务端侧的中止请求与状态核对由 finishStop 执行。
    entry?.controller.abort();
    await operation;
  }

  /**
   * 退出登录或退回登录界面时重置引擎状态：递增登录代次序号（使所有挂起在 await 处的旧异步流程在恢复后自动中止），
   * 中止所有在途流式连接，清空发送锁、AbortController 映射表、停止任务表、等待状态、打字机状态、工作流进度、
   * 会话加载记录以及部分回复轮询器。
   */
  function resetForLogin() {
    loginGeneration.current += 1;
    for (const {controller} of aborters.current.values()) {
      controller.abort();
    }
    aborters.current.clear();
    stoppers.current.clear();
    sendingRef.current.clear();
    setPendingIds(new Set());
    setPresentIds(new Set());
    setProgressBySession({});
    loader.clearForLogin();
    pollers.stopAll();
    setSessionWarning(null);
  }

  return {
    pendingIds,
    setPendingIds,
    presentIds,
    endPresent,
    progressBySession,
    sessionWarning,
    setSessionWarning,
    historyLoadingId: loader.historyLoadingId,
    sendingRef,
    sendQuestion,
    stopSending,
    retryTurn,
    clearPending,
    clearSessionWarning,
    stopPolling: pollers.stopPolling,
    hasLivePoller: pollers.hasLivePoller,
    markThreadLoaded: loader.markThreadLoaded,
    shouldReloadThread: loader.shouldReloadThread,
    bumpThreadRetry: loader.bumpThreadRetry,
    resetForLogin,
  };
}
