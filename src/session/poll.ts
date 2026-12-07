import {ApiError} from '../api/http.ts';
import {readPartial} from '../api/partial.ts';
import type {PartialReply} from '../api/partial.ts';

const intervalMs = 500;

/**
 * 服务端恢复连通后派发的全局 window 事件名：浏览器触发 online 事件后，
 * 由 use-service-status 主动请求 /api/status 确认成功后派发。进行中的轮询循环收到该事件后
 * 立即开启新一轮请求（见 onNetworkOk），use-turn-engine 的断线恢复同步（catchUp）亦监听此事件。
 */
export const networkOkEvent = 'h2bot:network-ok';

/**
 * 定期轮询指定会话是否仍有正在生成的回复，返回用于终止轮询的清理函数。
 *
 * 状态判定规则：
 * - HTTP 200：服务端仍在生成（status 固定为 streaming），触发 onPartial 回调并继续下一周期；
 * - HTTP 404（无进行中轮次或会话不存在）与 HTTP 401（登录会话失效）：停止轮询并触发 onEnd 回调；
 *   将 401 设为终止条件可避免失效后持续发请求并一直锁定输入框；
 * - 网络传输错误或其他状态码：无法确认服务端已停止生成，保持轮询等待下一周期。
 *
 * onEnd 回调接收触发终止的 ApiError（404 或 401），供调用方区分「轮次生成结束（与数据库记录同步）」
 * 与「登录会话失效（统一鉴权错误处理）」。
 *
 * 页面处于后台隐藏状态（document.hidden）时暂停发送请求；切回前台可见状态或收到服务端恢复连通事件
 * （networkOkEvent）时立即提前结束当前等待周期并发起探测。
 */
export function startPartialPolling(
  sessionId: string,
  onPartial: (partial: PartialReply) => void,
  onEnd?: (error?: ApiError) => void,
): () => void {
  let stopped = false;
  // 当前等待周期的唤醒函数：页面恢复可见或网络恢复连通时调用，提前结束定时器等待并立即发起请求。
  let wake: (() => void) | null = null;

  function onVisibilityChange() {
    if (!document.hidden) {
      wake?.();
    }
  }

  function onNetworkOk() {
    // 服务端已确认恢复连通（use-service-status 探测 /api/status 成功）：
    // 提前结束当前等待周期并立即发起新一轮探测。
    // 循环内同一时刻至多存在一个 waitTick 定时器；finish 函数具有幂等性（先清除定时器并将 wake 置为 null 再 resolve），
    // 多次调用 wake 仅会完成一次周期等待，且须等当次请求返回后才会启动下一周期的定时器。
    wake?.();
  }

  /** 等待单个轮询周期（默认 500 毫秒）；页面恢复可见或服务端恢复连通时提前结束等待。 */
  function waitTick(): Promise<void> {
    return new Promise((resolve) => {
      const timer = window.setTimeout(finish, intervalMs);
      wake = finish;
      function finish() {
        window.clearTimeout(timer);
        wake = null;
        resolve();
      }
    });
  }

  async function poll() {
    while (!stopped) {
      await waitTick();
      if (stopped) {
        return;
      }
      if (document.hidden) {
        // 页面处于后台隐藏状态，跳过本周期的网络请求。
        continue;
      }
      let partial: PartialReply;
      try {
        partial = await readPartial(sessionId);
      } catch (error) {
        if (stopped) {
          // 请求在途期间轮询已被 stop() 终止（例如用户退出登录），不再触发任何回调。
          return;
        }
        if (error instanceof ApiError && (error.status === 404 || error.status === 401)) {
          onEnd?.(error);
          return;
        }
        continue;
      }
      if (stopped) {
        // 请求返回时轮询已被终止，丢弃本次增量快照且不再触发回调。
        return;
      }
      // HTTP 200 表示服务端仍在生成，更新增量文本并进入下一轮询周期。
      onPartial(partial);
    }
  }

  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener(networkOkEvent, onNetworkOk);
  void poll();

  return () => {
    stopped = true;
    document.removeEventListener('visibilitychange', onVisibilityChange);
    window.removeEventListener(networkOkEvent, onNetworkOk);
    // 若当前正处于周期等待中，立即唤醒以使循环检测到 stopped 标志并退出。
    wake?.();
  };
}
