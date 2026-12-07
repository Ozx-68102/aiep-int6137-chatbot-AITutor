import type {ApiError} from '../api/http.ts';
import type {PartialReply} from '../api/partial.ts';
import {startPartialPolling} from './poll.ts';

/**
 * 会话增量轮询注册表：维护会话 ID 到停止函数的映射，统一管理各会话生成状态轮询的启动、停止与存活查询。
 * 底层单会话轮询循环由 poll.ts 实现；本注册表实例在 use-turn-engine 挂载时创建并在重渲染间保持稳定引用。
 */

export type PollerHandlers = {
  /** 收到 HTTP 200（服务端仍在生成）时，将增量文本快照合并至本地会话消息。 */
  applyPartial: (
    sessionId: string,
    turnId: string,
    partial: PartialReply,
    fallbackKey: string,
  ) => void;
  /** 轮询终止后将会话移出生成中集合，解除发送锁定。 */
  clearPending: (sessionId: string) => void;
  /** 轮询收到 HTTP 401（会话失效）时的统一鉴权错误处理回调。 */
  onAuthError: (error: ApiError) => void;
  /** 轮询收到 HTTP 404（服务端已结束生成）时，重新拉取会话消息列表以同步最终持久化状态。 */
  refreshThread: (sessionId: string) => Promise<void>;
};

export type PollerRegistry = {
  startPolling: (sessionId: string, turnId: string, fallbackKey?: string) => void;
  stopPolling: (sessionId: string) => void;
  /** 查询指定会话当前是否存在运行中的轮询任务。 */
  hasLivePoller: (sessionId: string) => boolean;
  /** 停止并移除所有运行中的轮询任务，用于退出登录清理与组件卸载。 */
  stopAll: () => void;
};

export function createPollerRegistry(handlers: PollerHandlers): PollerRegistry {
  const pollers = new Map<string, () => void>();

  function stopPolling(sessionId: string) {
    const stop = pollers.get(sessionId);
    if (stop === undefined) {
      return;
    }
    stop();
    pollers.delete(sessionId);
  }

  function startPolling(sessionId: string, turnId: string, fallbackKey: string = '') {
    stopPolling(sessionId);
    const stop = startPartialPolling(
      sessionId,
      (partial) => {
        // HTTP 200 表示服务端仍在生成，将返回的增量文本同步至气泡。
        handlers.applyPartial(sessionId, turnId, partial, fallbackKey);
      },
      (error?: ApiError) => {
        // 收到 HTTP 404（生成已结束或会话不存在）或 HTTP 401（登录会话失效）：停止轮询并解除发送锁定。
        // 401 交由上层鉴权错误处理回调接管；404 则拉取数据库消息记录以同步最终消息内容与状态标志（failed / aborted）。
        stopPolling(sessionId);
        handlers.clearPending(sessionId);
        if (error !== undefined && error.status === 401) {
          handlers.onAuthError(error);
          return;
        }
        void handlers.refreshThread(sessionId);
      },
    );
    pollers.set(sessionId, stop);
  }

  function hasLivePoller(sessionId: string): boolean {
    return pollers.has(sessionId);
  }

  function stopAll() {
    for (const stop of pollers.values()) {
      stop();
    }
    pollers.clear();
  }

  return {startPolling, stopPolling, hasLivePoller, stopAll};
}
