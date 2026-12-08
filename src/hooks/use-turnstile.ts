import {type RefObject, useEffect, useRef} from 'react';

/**
 * Cloudflare Turnstile 人机验证组件封装：点击「登录」按钮时才显式渲染组件，平时不展示。
 * 验证成功或失败后保留当前组件视图，待用户修改用户名或密码时再移除（hide）；
 * 由于验证令牌为一次性有效，下次点击登录时会销毁旧实例并重新渲染全新组件完成验证。
 * 学生端登录与控制台登录表单各自挂载独立实例，action 参数与服务端校验约定一致（server/src/server/auth/turnstile.py）。
 *
 * 挂载容器的 ref 由调用方创建并传入，不作为返回值暴露，避免返回值在渲染期间被读取时触发 React Compiler
 * 的渲染期读取 ref 检查。本 hook 不维护内部 React 状态，仅提供 start 与 hide 两个命令式方法，界面状态由表单自身维护。
 *
 * sitekey 属于随前端页面下发的公开配置，可直接定义为前端常量；服务端校验所用的 secret key 则仅存放于根目录 .env 中。
 */
export const TURNSTILE_SITEKEY = '0x4AAAAAAF3s6UAHLQBINHTO';

/** 点击登录后等待 Turnstile 脚本就绪的轮询间隔（毫秒）与最大轮询次数：页面加载时脚本已在异步加载，
 * 若等待超过上限（10 秒）仍未就绪，则按无法连接验证服务处理。 */
const scriptPollMs = 50;
const scriptPollLimit = 200;

export type TurnstileStartHandlers = {
  /** 验证通过并获取一次性令牌（有效期 300 秒），表单应立即携带该令牌提交登录请求。 */
  onToken: (token: string) => void;
  /** 验证未通过：reason 为 'verify' 表示验证挑战出错、超时或令牌过期，保留组件失败视图；
   * 为 'script' 表示等待验证脚本加载超时，组件未能渲染，按网络连接失败处理。 */
  onFailed: (reason: 'verify' | 'script') => void;
};

export type TurnstileController = {
  /** 点击登录时调用：移除旧组件实例，等待脚本就绪后渲染新组件并开始人机验证。 */
  start: (handlers: TurnstileStartHandlers) => void;
  /** 用户名或密码变更时调用：移除验证组件并取消未完成的脚本轮询定时器，重置为初始未渲染状态。 */
  hide: () => void;
};

export function useTurnstile(
  action: string,
  containerRef: RefObject<HTMLDivElement | null>,
): TurnstileController {
  const widgetIdRef = useRef<string | null>(null);
  const timerRef = useRef<number | undefined>(undefined);

  function stopTimer() {
    if (timerRef.current !== undefined) {
      window.clearInterval(timerRef.current);
      timerRef.current = undefined;
    }
  }

  function removeWidget() {
    stopTimer();
    const turnstile = window.turnstile;
    if (turnstile !== undefined && widgetIdRef.current !== null) {
      turnstile.remove(widgetIdRef.current);
    }
    widgetIdRef.current = null;
  }

  function start(handlers: TurnstileStartHandlers) {
    removeWidget();

    function tryRender(): boolean {
      const turnstile = window.turnstile;
      const container = containerRef.current;
      if (turnstile === undefined || container === null) {
        return false;
      }
      widgetIdRef.current = turnstile.render(container, {
        sitekey: TURNSTILE_SITEKEY,
        action,
        callback: (token) => {
          handlers.onToken(token);
        },
        // 令牌过期、验证出错与超时统一按验证未通过处理：保留组件当前状态并由表单锁定提交按钮，
        // 直至用户修改用户名或密码时再移除组件。retry 保持默认值 auto，瞬时故障由组件先行自动重试，耗尽后触发 error-callback。
        'expired-callback': () => {
          handlers.onFailed('verify');
        },
        'error-callback': () => {
          handlers.onFailed('verify');
        },
        'timeout-callback': () => {
          handlers.onFailed('verify');
        },
      });
      return true;
    }

    if (tryRender()) {
      return;
    }
    let polls = 0;
    timerRef.current = window.setInterval(() => {
      polls += 1;
      if (tryRender()) {
        stopTimer();
        return;
      }
      if (polls >= scriptPollLimit) {
        stopTimer();
        handlers.onFailed('script');
      }
    }, scriptPollMs);
  }

  // 组件卸载时清理定时器与验证组件实例：清理逻辑与 removeWidget 一致，此处直接内联编写，
  // 避免在 useEffect 中引用组件内部函数而被依赖项检查规则要求加入依赖数组，导致每次渲染都重新执行。
  useEffect(() => {
    return () => {
      if (timerRef.current !== undefined) {
        window.clearInterval(timerRef.current);
        timerRef.current = undefined;
      }
      const turnstile = window.turnstile;
      if (turnstile !== undefined && widgetIdRef.current !== null) {
        turnstile.remove(widgetIdRef.current);
      }
      widgetIdRef.current = null;
    };
  }, []);

  return {start, hide: removeWidget};
}
