import {translations, type Messages} from '../i18n/index.ts';
import {htmlLang, type Locale} from '../type/locale.ts';
import {ApiError, TransportError, UnexpectedResponseError} from './http.ts';

/**
 * HTTP 状态码到 errors 域词条键名的映射表，仅收录跨接口语义固定的状态码：
 * - 不含 401：登录接口密码错误返回的 401 不带 reason，而鉴权拦截返回的 401 携带
 *   expired 或 disabled 原因码，需在 mapError 中按 reason 字段分别处理。
 * - 不含状态码 0：状态码 0 对应网络传输失败（TransportError），其默认错误文案由各调用方
 *   按场景指定（如 connectionError 或 actionFailed），不在映射表中统一覆盖。
 *   HTTP 408 为服务端或网关返回的请求超时，映射至 requestTimeout。
 */
const statusCopy: Partial<Record<number, keyof Messages>> = {
  403: 'forbidden',
  404: 'notFound',
  408: 'requestTimeout',
  413: 'fileTooLarge',
  422: 'validationFailed',
  429: 'rateLimited',
  500: 'serverError',
  502: 'upstreamError',
  503: 'serviceUnavailable',
};

/** 按状态码与错误类型查找本地化错误文案；无匹配项时返回 null，由 explain 回退至 detail 或默认错误文案。 */
function mapError(error: ApiError, locale: Locale): string | null {
  if (error instanceof UnexpectedResponseError) {
    // 服务端已返回 HTTP 响应，但响应体无法解析或数据结构不匹配，提示「服务器响应格式异常，请稍后重试或刷新页面」，
    // 与网络连接失败区分开，避免误导用户排查网络连接。
    return translations[locale].responseUnexpected;
  }
  if (error.status === 401) {
    if (error.reason === 'expired') {
      return translations[locale].sessionExpired;
    }
    if (error.reason === 'disabled') {
      return translations[locale].accountDisabled;
    }
    // 未携带 reason 的 401（如登录凭证错误）：不做固定映射，回退至后端返回的 detail 文本。
    return null;
  }
  const key = statusCopy[error.status];
  return key === undefined ? null : translations[locale][key];
}

/**
 * 将捕获的异常转换为面向用户的错误提示文本。
 *
 * 文案选择优先级（词条定义见 src/i18n/errors.ts）：
 * - 简体中文界面：若后端返回了 detail 字段则优先原样显示，保持前后端提示文本一致；
 *   无 detail 时查找状态码映射表，仍无匹配时回退至调用方传入的默认错误文案。
 * - 英文与繁体中文界面：优先查找状态码映射表获取本地化文案；无匹配时回退至后端 detail，
 *   最后回退至调用方传入的默认错误文案。
 */
export function explain(error: unknown, locale: Locale, connection: string): string {
  if (locale === 'zh-CN' && error instanceof ApiError && error.detail) {
    return error.detail;
  }
  if (error instanceof ApiError) {
    const mapped = mapError(error, locale);
    if (mapped !== null) {
      return mapped;
    }
    if (error.detail) {
      return error.detail;
    }
  }
  return connection;
}

/**
 * 判断异常是否属于网络连接或后端服务不可达故障，调用方据此决定展示服务状态警示框还是操作级错误提示。
 *
 * 判定规则：
 * - TransportError（请求未送达、网络中断或请求超时）判定为连接失败。
 * - UnexpectedResponseError（收到 2xx 响应但 JSON 解析失败或数据结构不匹配，通常由前后端版本不一致引起）
 *   不属于连接失败，应展示响应格式异常提示。
 * - HTTP 5xx 且响应体不含有效 detail 字段（例如反向代理在后端进程不可达时返回的 502 HTML 错误页）
 *   判定为服务不可达，按连接失败展示警示框。
 */
export function connectionFailure(error: unknown): boolean {
  if (error instanceof TransportError) {
    return true;
  }
  if (error instanceof UnexpectedResponseError) {
    return false;
  }
  if (error instanceof ApiError) {
    return error.status >= 500 && error.detail === null;
  }
  // 非 ApiError 的未知运行时异常按连接失败回退处理。
  return true;
}

/**
 * 会话失效类 401 的统一提示文案：后端 401 响应中的 detail（如「未登录」）不直接展示给用户；
 * 登录凭证失效或被吊销时统一提示「会话已过期，请重新登录」，账号停用（reason 为 disabled）时
 * 提示「账号已被停用，请联系管理员」。修改密码页与各业务操作的 401 处理分支均使用此函数生成登录页提示。
 */
export function sessionExpiredText(error: unknown, locale: Locale): string {
  if (error instanceof ApiError && error.reason === 'disabled') {
    return translations[locale].accountDisabled;
  }
  return translations[locale].sessionExpired;
}

export function errorLang(message: string, locale: Locale): string {
  if (locale === 'zh-CN') {
    return htmlLang[locale];
  }
  return Object.values(translations[locale]).includes(message) ? htmlLang[locale] : 'zh-Hans';
}

/**
 * 登录请求的处理结果，用于控制登录表单提交按钮的可用状态：
 * - 'ok'：登录成功，进入应用主界面；
 * - 'failure'：服务端明确拒绝（凭证错误、人机验证未通过或触发限流等），锁定提交按钮直至用户修改输入；
 * - 'connection'：网络连接失败，与用户输入无关，保持提交按钮可点击以便直接重试。
 */
export type LoginOutcome = 'ok' | 'failure' | 'connection';
