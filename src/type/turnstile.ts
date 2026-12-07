/**
 * index.html 异步加载的 Cloudflare Turnstile 脚本注入至 window.turnstile 的最小类型声明，
 * 仅包含本项目实际调用的四个方法。脚本加载完成前 window.turnstile 为 undefined，
 * 脚本就绪等待与组件挂载逻辑见 use-turnstile.ts。
 */

export type TurnstileRenderOptions = {
  sitekey: string;
  /** 当前表单约定的业务动作标识（如 login），由后端结合 siteverify 响应进行校验。 */
  action?: string;
  /** 验证通过并获取一次性令牌时的回调。 */
  callback?: (token: string) => void;
  /** 已获取的令牌过期时的回调，调用方应清空当前令牌。 */
  'expired-callback'?: () => void;
  /** 组件加载或校验出错（如当前域名未加入站点白名单）时的回调。 */
  'error-callback'?: () => void;
  /** 交互式人机验证超时时的回调。 */
  'timeout-callback'?: () => void;
};

export type TurnstileApi = {
  render: (container: HTMLElement, options: TurnstileRenderOptions) => string;
  getResponse: (widgetId: string) => string | undefined;
  reset: (widgetId: string) => void;
  remove: (widgetId: string) => void;
};

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}
