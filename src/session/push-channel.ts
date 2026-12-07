import {ApiError, isRecord} from '../api/http.ts';
import {readProfile} from '../api/profile.ts';

/**
 * 会话状态 SSE 推送通道（/api/events）：当账号登录会话失效时，服务端主动向该账号打开的所有页面推送通知，
 * 无需等待下一次业务请求收到 HTTP 401。接口协议见 docs/LOGIN_SESSIONS_AND_RATE_LIMITING.md「推送通道」：
 * - 登录成功后每个标签页各自建立一条 new EventSource('/api/events') 连接，同源请求自动携带 login cookie；
 * - 监听命名事件 'state'：连接建立（含断线重连成功）后首帧返回 {"valid":true,"account":用户名}；
 * - 登录会话失效时服务端推送 {"valid":false,"reason":"expired|password_changed|admin_reset","message":文案}
 *   并主动关闭流；遇到未识别的 reason 值亦统一按会话失效处理；
 * - 服务端每 15 秒发送一帧 ": ping" 注释心跳，EventSource 原生忽略注释帧；
 * - 当连接进入 CLOSED 终态时，先请求一次 /api/profile 区分「登录会话确实已失效（返回 401，停止重连）」与
 *   「服务端临时不可达或网关返回 502（按指数退避重建 EventSource 连接）」。
 */

/** 断线重连的指数退避参数：初始间隔 1 秒，每次翻倍，上限 30 秒。 */
const reconnectStartMs = 1000;
const reconnectMaxMs = 30000;

export type PushChannel = {
  /** 关闭当前推送连接：在退出登录、切回登录页或组件卸载时调用。 */
  close(): void;
};

/**
 * 建立会话状态推送连接。收到失效事件帧或探测确认 401 时调用 onInvalid，传入原因码与服务端提示文案
 * （reason 可能不在已知枚举内，调用方统一按会话失效处理；message 可能为 null）。
 */
export function openPushChannel(
  onInvalid: (reason: string, message: string | null) => void,
): PushChannel {
  let stopped = false;
  // 连接代次序号（generation）：关闭通道时递增，在途的会话探测请求或排队的重连定时器回调执行时
  // 若检测到代次序号已变更则立即退出，防止通道关闭后再次建立新连接。
  let generation = 0;
  let source: EventSource | null = null;
  let timer = 0;
  let attempt = 0;

  function stop(): void {
    stopped = true;
    generation += 1;
    window.clearTimeout(timer);
    if (source !== null) {
      source.close();
      source = null;
    }
  }

  function later(gen: number, run: () => void, delayMs: number): void {
    if (stopped || gen !== generation) {
      return;
    }
    timer = window.setTimeout(() => {
      if (stopped || gen !== generation) {
        return;
      }
      run();
    }, delayMs);
  }

  /**
   * 请求 /api/profile 探测当前登录会话是否仍然有效：收到 HTTP 401 表示会话确已失效；
   * 网络异常、HTTP 5xx 或响应格式异常均视为暂时无法确认，按指数退避排入下次重连。
   */
  async function sessionAlive(gen: number): Promise<boolean> {
    try {
      await readProfile();
      return !stopped && gen === generation;
    } catch (error) {
      if (stopped || gen !== generation) {
        return false;
      }
      if (error instanceof ApiError && error.status === 401) {
        // 服务端返回 401 确认登录会话已失效，按失效流程关闭通道并通知上层，不再重连。
        stop();
        onInvalid('expired', null);
        return false;
      }
      const delay = Math.min(reconnectStartMs * 2 ** attempt, reconnectMaxMs);
      attempt += 1;
      later(gen, () => void recover(gen), delay);
      return false;
    }
  }

  async function recover(gen: number): Promise<void> {
    if (stopped || gen !== generation) {
      return;
    }
    if (await sessionAlive(gen)) {
      attempt = 0;
      connect(gen);
      return;
    }
    // 未能确认会话存活：已排入下一次退避重连，或已确认 401 失效并终止通道。
  }

  function connect(gen: number): void {
    if (stopped || gen !== generation) {
      return;
    }
    const next = new EventSource('/api/events');
    source = next;
    next.addEventListener('state', (event) => {
      const data = (event as MessageEvent).data;
      let payload: unknown;
      try {
        payload = typeof data === 'string' ? JSON.parse(data) : null;
      } catch {
        // 忽略格式损坏的 JSON 帧，继续处理后续事件。
        return;
      }
      if (!isRecord(payload) || payload.valid !== false) {
        // {"valid":true} 状态确认帧或非预期结构无需触发失效回调。
        return;
      }
      const reason = typeof payload.reason === 'string' ? payload.reason : '';
      const message = typeof payload.message === 'string' ? payload.message : null;
      onInvalid(reason, message);
    });
    next.onerror = () => {
      if (stopped || gen !== generation) {
        return;
      }
      if (next.readyState !== EventSource.CLOSED) {
        // CONNECTING 状态表示浏览器正在自动重连（如短暂断网或服务重启），交由浏览器原生机制处理。
        return;
      }
      // CLOSED 状态表示 EventSource 已终止自动重连。浏览器不暴露关闭时的 HTTP 状态码，
      // 网关返回 502 等临时故障与会话失效后重连收到 401 响应均表现为 CLOSED，因此需通过 recover 探测确认。
      next.close();
      if (source === next) {
        source = null;
      }
      void recover(gen);
    };
  }

  connect(generation);

  return {
    close: () => {
      stop();
    },
  };
}
