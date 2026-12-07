import {useEffect, useRef, useState} from 'react';
import {sessionExpiredText} from '../api/failure.ts';
import {ApiError} from '../api/http.ts';
import {readProfile} from '../api/profile.ts';
import {listSessions, sessionsFromList} from '../api/session.ts';
import {readStatus} from '../api/status.ts';
import {translations} from '../i18n/index.ts';
import {saveCachedProfile} from '../session/profile-cache.ts';
import {networkOkEvent} from '../session/poll.ts';
import type {Session} from '../type/chat.ts';
import type {Locale} from '../type/locale.ts';

const statusIntervalMs = 30000;
// 浏览器触发 online 事件后的连通性确认退避参数：初始间隔 1 秒，每次失败翻倍，上限 15 秒。
const confirmStartMs = 1000;
const confirmMaxMs = 15000;
// 常规轮询单次失败后的快速复查等待间隔（毫秒）：首次探测失败时不立即显示连接异常横幅，
// 延迟该间隔后复查一次，连续失败才标记为不可达；若复查成功则保持当前状态不变，避免短暂网络抖动引起误报。
const recheckDelayMs = 1500;

export type ServiceState = 'ok' | 'unreachable' | 'database' | 'store';

export function serviceNoticeText(
  state: ServiceState,
  copy: (typeof translations)[Locale],
): string | null {
  if (state === 'unreachable') {
    return copy.connectionRetry;
  }
  if (state === 'database') {
    return copy.serviceUnavailable;
  }
  if (state === 'store') {
    return copy.replyStoreUnavailable;
  }
  return null;
}

type ServiceStatusDeps = {
  locale: Locale;
  auth: 'checking' | 'anonymous' | 'ready';
  setSessions: (updater: (current: Session[]) => Session[]) => void;
  setUsername: (username: string) => void;
  setLocale: (locale: Locale) => void;
  setAvatarUrl: (url: string | null) => void;
  onClaimPath: (list: Session[]) => void;
  onEnterLogin: (detail: string | null) => void;
};

/**
 * 服务端健康状态监测：以 30 秒为周期轮询 /api/status，维护服务不可达（unreachable）、
 * 数据库不可用（database）与回复存储不可用（store）三种异常状态，并在服务端恢复可达时同步工作区数据（refreshWorkspace）。
 *
 * 常规轮询首次探测失败时延迟 1.5 秒执行一次快速复查，连续失败才标记为 unreachable，
 * 复查成功则保持当前状态不变，避免短暂网络抖动触发连接异常横幅。
 *
 * 同时监听浏览器网络状态事件：收到 offline 事件时立即显示连接异常横幅；收到 online 事件时
 * （浏览器触发 online 仅代表本地网络接口恢复，不代表服务端可达）主动请求 /api/status 验证连通性，
 * 失败时按 1s、2s、4s 至上限 15s 指数退避重试。确认连通后重置 30 秒常规轮询定时器，
 * 并派发 networkOkEvent 事件唤醒进行中的部分回复轮询（src/session/poll.ts）与会话重连同步（useTurnEngine 的 catchUp）。
 */
export function useServiceStatus(deps: ServiceStatusDeps) {
  const {auth} = deps;
  const [serviceState, setServiceState] = useState<ServiceState>('ok');
  const serviceStateRef = useRef<ServiceState>('ok');
  // 异步轮询跨越多次渲染，通过 useEffect 将最新依赖同步至 ref（避免在渲染期间写入 ref）。
  const depsRef = useRef(deps);
  useEffect(() => {
    depsRef.current = deps;
  });

  function markService(state: ServiceState) {
    serviceStateRef.current = state;
    setServiceState(state);
  }

  function showConnectionWarning() {
    // 将连接失败统一归入服务不可达状态，使聊天区上方仅展示单一连接异常警示框。
    markService('unreachable');
  }

  /** 服务端恢复可达后，自动同步会话列表与用户资料。 */
  async function refreshWorkspace(): Promise<void> {
    const current = depsRef.current;
    try {
      const items = await listSessions();
      const next = sessionsFromList(items);
      // 合并更新会话列表而非直接整份替换：接口返回的新列表项均为未加载历史消息的会话元数据对象
      // （messages 为空数组、messagesKnown 为 false），若直接替换会丢失本地已加载的消息内容，
      // 且 useThreadLoader 中的 loadedThreads 集合已记录这些会话为已加载，不会再次自动拉取历史消息。
      // 因此使用服务端的最新标题与置顶等元数据，同时保留本地已有的 messages 与 messagesKnown；
      // 服务端已删除的会话则随新列表一并移除。
      current.setSessions((previous) =>
        next.map((fresh) => {
          const existing = previous.find((session) => session.id === fresh.id);
          return existing === undefined
            ? fresh
            : {...fresh, messages: existing.messages, messagesKnown: existing.messagesKnown};
        }),
      );
      // 根据当前 URL 路径重新关联激活会话，使离线期间停留在 /chat/:id 的页面恢复打开对应会话。
      current.onClaimPath(next);
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        // 登录会话已失效：使用统一的会话过期提示文案，不直接透传服务端 401 响应的 detail 字段。
        current.onEnterLogin(sessionExpiredText(error, current.locale));
      }
      return;
    }
    try {
      const profile = await readProfile();
      current.setUsername(profile.username);
      current.setLocale(profile.locale);
      current.setAvatarUrl(profile.avatarUrl);
      saveCachedProfile({username: profile.username, locale: profile.locale});
    } catch {
      return;
    }
  }

  useEffect(() => {
    if (auth !== 'ready') {
      return;
    }
    let stopped = false;
    // 常规 30 秒轮询定时器句柄（confirm 成功分支会先清除旧定时器再重新设置，确保同一时刻仅存在一个定时器）。
    let timer = 0;
    // online 连通性确认循环的退避定时器、进行中标记与请求代次序号。确认循环运行期间，
    // 常规轮询与页面可见性探测均暂停触发，确保同一时刻仅有一条探测流程请求 /api/status。
    // 请求代次序号用于作废过期的确认循环：每次触发 offline 或新一轮 online 时递增该序号，
    // 在途探测返回后若发现代次序号已变更便立即退出，不会继续注册退避定时器。
    let retryTimer = 0;
    // 快速复查延迟定时器句柄，在 useEffect 清理时一并清除。
    let recheckTimer = 0;
    let confirming = false;
    let confirmGeneration = 0;
    let backoffMs = confirmStartMs;

    /**
     * 请求一次 /api/status 并返回服务端是否可达：请求成功时根据响应设置服务状态档位，
     * 若此前处于 unreachable 状态则立即调用 refreshWorkspace 同步工作区；请求失败时不修改状态，由调用方决定是否显示横幅。
     */
    const probeOnce = async (): Promise<boolean> => {
      try {
        const status = await readStatus();
        if (stopped) {
          return true;
        }
        const wasDown = serviceStateRef.current === 'unreachable';
        if (status.reply_store === 'unavailable') {
          markService('store');
        } else if (status.database === 'unavailable') {
          markService('database');
        } else {
          markService('ok');
        }
        if (wasDown) {
          // 服务端从不可达恢复为可达，同步会话列表与用户资料。
          void refreshWorkspace();
        }
        return true;
      } catch {
        return false;
      }
    };

    /**
     * 执行一次连通性探测，若失败则立即标记为 unreachable（供 online 确认循环与页面可见性检查使用，不经过延迟复查）。
     */
    const probe = async (): Promise<boolean> => {
      const ok = await probeOnce();
      if (!ok && !stopped) {
        markService('unreachable');
      }
      return ok;
    };

    const check = async () => {
      if (document.visibilityState === 'hidden') {
        return;
      }
      await probe();
    };

    const tick = async () => {
      // 若 online 确认循环正在运行，本轮跳过常规探测，待确认成功后由 confirm 重置完整轮询周期。
      if (!confirming && document.visibilityState !== 'hidden') {
        const ok = await probeOnce();
        // 首次探测失败时先延迟执行快速复查，复查仍失败才标记为 unreachable，复查成功则保持原状态；
        // 若等待期间触发了 online 确认循环或本地断网（offline），则交由对应流程接管。
        if (!ok && !stopped && !confirming && navigator.onLine) {
          await new Promise<void>((resolve) => {
            recheckTimer = window.setTimeout(resolve, recheckDelayMs);
          });
          if (!stopped && !confirming) {
            const recheckOk = await probeOnce();
            if (!recheckOk && !stopped && !confirming) {
              markService('unreachable');
            }
          }
        }
      }
      if (!stopped) {
        // 先清除可能由 confirm 重置过的定时器再重新注册，确保任意时刻仅存在一个 30 秒常规轮询定时器。
        window.clearTimeout(timer);
        timer = window.setTimeout(tick, statusIntervalMs);
      }
    };

    /**
     * online 事件触发后的连通性确认循环：若探测成功，由 probe 更新服务状态并同步工作区，
     * 随后重置常规轮询定时器并广播 networkOkEvent；若探测失败，保持不可达提示并按指数退避策略继续重试。
     */
    const confirm = async (generation: number) => {
      if (stopped || generation !== confirmGeneration) {
        // 当前 useEffect 已清理，或该轮确认已被后续 offline / online 事件作废。
        return;
      }
      if (!navigator.onLine) {
        // 本地网络再次断开时停止重试，等待下一次 online 事件重新启动确认循环。
        confirming = false;
        return;
      }
      const ok = await probe();
      if (stopped || generation !== confirmGeneration) {
        return;
      }
      if (!ok) {
        retryTimer = window.setTimeout(() => {
          void confirm(generation);
        }, backoffMs);
        backoffMs = Math.min(backoffMs * 2, confirmMaxMs);
        return;
      }
      confirming = false;
      backoffMs = confirmStartMs;
      // 同步清除旧定时器并重新注册完整的 30 秒轮询周期，避免新旧定时器并存导致重复探测。
      window.clearTimeout(timer);
      timer = window.setTimeout(tick, statusIntervalMs);
      // 广播网络恢复事件，立即唤醒进行中的部分回复轮询（src/session/poll.ts）与会话重连同步（useTurnEngine）。
      window.dispatchEvent(new Event(networkOkEvent));
    };

    const onOffline = () => {
      // 本地网络断开时立即标记为 unreachable，无需等待下一轮常规轮询。
      markService('unreachable');
      // 递增请求代次序号以作废在途或等待中的确认循环，断网期间停止发送探测请求。
      confirmGeneration += 1;
      window.clearTimeout(retryTimer);
      confirming = false;
    };

    const onOnline = () => {
      // 浏览器触发 online 事件仅表示本地网络连接恢复，需主动请求接口确认服务端可达；
      // 若已有确认循环正在运行，则继续沿用当前循环，不重复启动。
      if (confirming) {
        return;
      }
      confirming = true;
      backoffMs = confirmStartMs;
      confirmGeneration += 1;
      void confirm(confirmGeneration);
    };

    const onVisibility = () => {
      // 页面恢复可见时执行一次状态探测；若确认循环正在运行则跳过，避免并发重复探测。
      if (document.visibilityState === 'visible' && !confirming) {
        void check();
      }
    };

    void tick();
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('offline', onOffline);
    window.addEventListener('online', onOnline);
    return () => {
      stopped = true;
      confirmGeneration += 1;
      window.clearTimeout(timer);
      window.clearTimeout(retryTimer);
      window.clearTimeout(recheckTimer);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('online', onOnline);
    };
  }, [auth]);

  return {serviceState, markService, showConnectionWarning};
}
