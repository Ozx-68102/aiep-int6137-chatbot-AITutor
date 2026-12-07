import type {Dispatch, RefObject, SetStateAction} from 'react';
import {probePartial} from '../api/partial.ts';
import type {PartialReply} from '../api/partial.ts';
import {applyPartialText as applyPartialTextToMessages} from '../session/turn-actions.ts';
import type {Message} from '../type/chat.ts';
import type {TurnEngineDeps} from './use-turn-engine.ts';

/**
 * 流式响应中断后的恢复与续传协调：包含 recoverReply（流连接中断且未收到终态帧时探测服务端生成状态）、
 * resumePartial（会话消息中存在等待状态气泡时恢复轮询）以及 applyPartialText（将已生成的部分回复写入对应消息气泡，
 * 消息列表纯函数变换位于 session/turn-actions.ts）。
 * 登录代次序号、轮询注册入口与 refreshThread 均由调用方显式传入。
 */

export type ReplyRecoveryDeps = {
  depsRef: RefObject<TurnEngineDeps>;
  loginGeneration: RefObject<number>;
  setPendingIds: Dispatch<SetStateAction<Set<string>>>;
  /** 启动部分回复轮询的注册入口（见 session/poller-registry.ts）。 */
  startPolling: (sessionId: string, turnId: string, fallbackKey?: string) => void;
  refreshThread: (sessionId: string) => Promise<void>;
};

export function useReplyRecovery(deps: ReplyRecoveryDeps) {
  const {depsRef, loginGeneration, setPendingIds, startPolling, refreshThread} = deps;

  function applyPartialText(
    sessionId: string,
    turnId: string,
    partial: PartialReply,
    fallbackKey: string = '',
  ) {
    if (turnId === '' && fallbackKey === '') {
      return;
    }
    depsRef.current.updateSession(sessionId, (session) => {
      const messages = applyPartialTextToMessages(
        session.messages,
        turnId,
        partial,
        depsRef.current.locale,
        fallbackKey,
      );
      // 若消息数组引用未发生变化，直接返回原 session 对象以避免不必要的重渲染。
      if (messages === session.messages) {
        return session;
      }
      return {...session, messages};
    });
  }

  function resumePartial(sessionId: string, messages: Message[]) {
    const waiting = messages.find((message) => message.waiting === true);
    if (waiting === undefined) {
      return;
    }
    setPendingIds((current) => new Set(current).add(sessionId));
    const turnId = waiting.turnId ?? '';
    // 若等待状态的消息气泡未携带 turnId（如重新加载会话历史所得），则使用消息 id 作为备选定位键。
    startPolling(sessionId, turnId, turnId === '' ? waiting.id : '');
  }

  /**
   * 流式连接中断且未收到终态帧时，向服务端探测当前会话的部分回复状态：
   * - 服务端仍在生成本轮回复（HTTP 200）：将已生成的部分文本写入消息气泡，并启动后续轮询；
   * - 服务端已无本轮进行中的生成任务（HTTP 404，或 Redis 中正在追踪其他轮次）：重新拉取数据库中的完整会话消息，
   *   依据消息记录上的终态标记（failed / aborted）渲染气泡脚注；
   * - 无法连接服务端（网络异常）：保留当前界面已接收的文本，触发全局连接异常横幅；
   * - 登录会话已失效（HTTP 401）：交由统一的 onAuthError 处理，进入保留原页面的会话失效状态。
   */
  async function recoverReply(sessionId: string, turnId: string) {
    const generation = loginGeneration.current;
    const probe = await probePartial(sessionId);
    if (generation !== loginGeneration.current) {
      // 探测期间登录状态已变更（已退出或重新登录），放弃本次恢复操作，避免污染新会话。
      return;
    }
    if (probe.kind === 'unauthorized') {
      // 登录会话已失效：与 sendQuestion 中的 401 响应统一交由 onAuthError 处理。
      depsRef.current.onAuthError(probe.error);
      return;
    }
    if (probe.kind === 'unreachable') {
      depsRef.current.onConnectionWarning();
      return;
    }
    if (
      probe.kind === 'streaming' &&
      (probe.partial.turnId === null || probe.partial.turnId === turnId)
    ) {
      applyPartialText(sessionId, turnId, probe.partial);
      startPolling(sessionId, turnId);
      return;
    }
    // 服务端已结束本轮生成（idle 或正在追踪其他轮次），重新拉取会话历史以同步数据库中的最终消息状态。
    await refreshThread(sessionId);
  }

  return {applyPartialText, resumePartial, recoverReply};
}
