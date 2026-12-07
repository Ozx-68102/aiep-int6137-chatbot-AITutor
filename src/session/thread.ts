import {readMessages} from '../api/messages.ts';
import {probePartial} from '../api/partial.ts';
import type {PartialProbe} from '../api/partial.ts';
import type {Message} from '../type/chat.ts';

export type Thread = {
  messages: Message[];
  /**
   * 当前会话的回复生成探测结果：调用方按 kind 区分无进行中轮次（idle，HTTP 404）、
   * 正在生成（streaming，HTTP 200）与网络不可达（unreachable）。
   * unauthorized（HTTP 401）不会保留在此字段中，由 loadThread 直接抛出给上层鉴权错误处理分支。
   */
  partial: PartialProbe;
};

/**
 * 并行加载指定会话的消息列表与当前进行中轮次的增量生成状态。
 *
 * 若存在正在生成的轮次，服务端已在 /messages 返回的消息列表末尾附带该轮用户提问、等待状态及已生成的增量文本，
 * 前端无需在客户端通过文本比对推断当前轮次归属。
 *
 * 生成失败或被用户中止的轮次由服务端在对应消息上标记 failed 或 aborted 字段，
 * 前端根据消息字段渲染气泡下方的状态脚注（见 docs/MESSAGE_ACTIONS.md）。
 */
export async function loadThread(sessionId: string): Promise<Thread> {
  const [messages, partial] = await Promise.all([readMessages(sessionId), probePartial(sessionId)]);
  if (partial.kind === 'unauthorized') {
    // 登录会话已失效（HTTP 401）：直接抛出 ApiError，由调用方（历史记录加载与 refreshThread）的
    // catch 分支统一转交 onAuthError 处理。若并发的 readMessages 先因 401 失败，Promise.all 亦会走同一异常分支。
    throw partial.error;
  }
  return {messages, partial};
}
