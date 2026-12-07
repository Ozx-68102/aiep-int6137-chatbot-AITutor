import type {Locale} from '../type/locale.ts';

/**
 * 错误与降级提示词条：连接保底文案、服务状态降级，以及按 HTTP 状态码映射的
 * 错误文案。
 *
 * 裁决规则（维护者决定；映射逻辑在 src/api/failure.ts 的 explain）：
 * - 简中界面：后端返回的 detail 存在就优先原样显示——自家规矩「前端提示
 *   必须与后端逐字一致」；没有 detail 才用这里的文案。
 * - 英文/繁中界面：优先用这里的映射文案；映射不到再退回 detail（后端只写
 *   简体中文，有也比没有强），最后退回调用方给的连接保底文案。
 */
const zhCN = {
  connectionError: '无法连接到服务器',
  connectionRetry: '无法连接到服务器，请稍后重试',
  serviceUnavailable: '服务暂时不可用，请稍后重试',
  replyStoreUnavailable: '实时回复暂存服务不可用，刷新页面后可能无法恢复正在生成的回复',
  requestTimeout: '请求超时，请稍后重试',
  forbidden: '无权执行此操作',
  notFound: '请求的资源不存在',
  validationFailed: '提交的内容不符合要求，请检查后重试',
  rateLimited: '请求过于频繁，请稍后重试',
  serverError: '服务器发生错误，请稍后重试',
  upstreamError: '对话服务暂时异常，请稍后重试',
  responseUnexpected: '服务器响应格式异常，请稍后重试或刷新页面',
};

export type ErrorsCopy = typeof zhCN;

const zhTW: ErrorsCopy = {
  connectionError: '無法連接到伺服器',
  connectionRetry: '無法連接到伺服器，請稍後重試',
  serviceUnavailable: '服務暫時不可用，請稍後重試',
  replyStoreUnavailable: '即時回覆暫存服務不可用，重新整理頁面後可能無法恢復正在生成的回覆',
  requestTimeout: '請求逾時，請稍後重試',
  forbidden: '無權執行此操作',
  notFound: '請求的資源不存在',
  validationFailed: '提交的內容不符合要求，請檢查後重試',
  rateLimited: '請求過於頻繁，請稍後重試',
  serverError: '伺服器發生錯誤，請稍後重試',
  upstreamError: '對話服務暫時異常，請稍後重試',
  responseUnexpected: '伺服器回應格式異常，請稍後重試或重新整理頁面',
};

const en: ErrorsCopy = {
  connectionError: 'Unable to connect to the server',
  connectionRetry: 'Unable to connect to the server. Please try again later.',
  serviceUnavailable: 'The service is temporarily unavailable. Please try again later.',
  replyStoreUnavailable:
    'Reply recovery is temporarily unavailable. Reloading the page may interrupt in-progress replies.',
  requestTimeout: 'The request timed out. Please try again later.',
  forbidden: 'You do not have permission to perform this action.',
  notFound: 'The requested resource was not found.',
  validationFailed: 'Invalid input. Please check your entries and try again.',
  rateLimited: 'Too many requests. Please try again later.',
  serverError: 'An internal server error occurred. Please try again later.',
  upstreamError: 'The upstream service encountered an error. Please try again later.',
  responseUnexpected:
    'Unexpected response from the server. Please try again later or reload the page.',
};

export const errors: Record<Locale, ErrorsCopy> = {'zh-CN': zhCN, 'zh-TW': zhTW, en};
