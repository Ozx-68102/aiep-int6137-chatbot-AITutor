import type {PartialReply} from '../api/partial.ts';
import type {ChatAttachment, Message} from '../type/chat.ts';
import type {Locale} from '../type/locale.ts';
import {visibleText} from './text.ts';

/**
 * 对话轮次消息列表的纯函数变换工具：输入原消息数组并返回更新后的新数组（或查询结果），
 * 不直接读写 React 组件状态；会话状态的更新由调用方（use-turn-engine、use-reply-recovery）通过 updateSession 完成。
 */

/** 将流式文本增量追加到目标消息末尾；追加后若仍无可见正文，waiting 保持为 true。 */
export function applyStreamText(messages: Message[], messageId: string, chunk: string): Message[] {
  return messages.map((message) => {
    if (message.id !== messageId) {
      return message;
    }
    const text = message.text + chunk;
    return {...message, text, waiting: visibleText(message.role, text) === ''};
  });
}

/**
 * 将服务端返回的增量回复快照写入目标助手消息气泡；若无内容变化则返回原数组引用，
 * 使调用方跳过不必要的状态更新。
 */
export function applyPartialText(
  messages: Message[],
  turnId: string,
  partial: PartialReply,
  locale: Locale,
  fallbackKey: string,
): Message[] {
  let index = messages.findIndex((message) => message.turnId === turnId);
  if (index === -1 && fallbackKey !== '') {
    // 未能按 turnId 匹配到消息时，使用 fallbackKey 按消息 ID 回退匹配仍处于 waiting 状态的气泡。
    index = messages.findIndex((message) => message.id === fallbackKey && message.waiting === true);
  }
  if (index === -1) {
    if (turnId === '') {
      // turnId 为空且备选键回退匹配亦未命中时，暂不追加新气泡，等待下一轮询周期。
      return messages;
    }
    // 本地消息列表中尚无该轮次记录时，追加一条助手回复消息（partial 接口返回 200 时固定处于 streaming 状态）。
    const message: Message = {
      id: turnId,
      role: 'assistant',
      text: partial.text,
      locale,
      turnId,
      waiting: true,
    };
    return [...messages, message];
  }
  const message = messages[index];
  if (message === undefined) {
    // index 来自 findIndex 且已排除 -1，此处仅用于满足 TypeScript 的下标访问空值类型收窄。
    return messages;
  }
  if (!partial.text.startsWith(message.text)) {
    return messages;
  }
  const waiting = visibleText(message.role, partial.text) === '';
  const next = [...messages];
  next[index] = {...message, text: partial.text, waiting};
  return next;
}

/** 移除指定轮次的助手回复消息，保留用户提问消息。 */
export function removeTurnAnswer(messages: Message[], turnId: string): Message[] {
  return messages.filter((message) => !(message.turnId === turnId && message.role === 'assistant'));
}

/** 移除指定轮次的用户提问与助手回复消息（用于请求未在服务端生效时的回滚）。 */
export function removeTurn(messages: Message[], turnId: string): Message[] {
  return messages.filter((message) => message.turnId !== turnId);
}

/**
 * 将指定轮次的助手回复标记为失败（failed）或已中止（aborted）：气泡下方的状态提示与重试按钮
 * 由消息对象的标志位驱动（见 docs/MESSAGE_ACTIONS.md），在实时流结束时立即写入本地状态。
 * 同时将 waiting 置为 false 以结束等待动画；即使回复正文为空也保留该消息节点以渲染状态脚注。
 */
export function markTurnStatus(
  messages: Message[],
  turnId: string,
  status: 'failed' | 'aborted',
): Message[] {
  const mark = status === 'failed' ? {failed: true} : {aborted: true};
  return messages.map((message) =>
    message.turnId === turnId && message.role === 'assistant'
      ? {...message, waiting: false, ...mark}
      : message,
  );
}

/**
 * 重发或编辑重发失败时，将指定轮次恢复为操作前的消息快照（含原提问文本、回复内容及状态标志）。
 * snapshot 为空时调用方直接跳过，本函数仅负责按原位置替换消息切片。
 */
export function restoreTurn(
  messages: Message[],
  turnId: string,
  indexStart: number,
  snapshot: Message[],
): Message[] {
  const existing = messages.findIndex((message) => message.turnId === turnId);
  const without = messages.filter((message) => message.turnId !== turnId);
  const at = Math.min(existing === -1 ? indexStart : existing, without.length);
  return [...without.slice(0, at), ...snapshot, ...without.slice(at)];
}

/**
 * 查找指定轮次对应的用户提问文本与附件列表。
 *
 * 优先按 turnId 匹配用户消息；页面刷新后从上游历史记录加载的用户消息可能不携带本地 turnId，
 * 此时回退为按消息顺序向前查找紧邻该轮助手回复的上一条用户消息。
 */
export function turnPayloadOf(
  messages: Message[],
  turnId: string,
): {text: string; attachments: ChatAttachment[]} | null {
  const own = messages.find((message) => message.role === 'user' && message.turnId === turnId);
  if (own !== undefined) {
    return {text: own.text, attachments: own.attachments ?? []};
  }
  const answer = messages.findIndex(
    (message) => message.role === 'assistant' && message.turnId === turnId,
  );
  for (let index = answer - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message !== undefined && message.role === 'user') {
      return {text: message.text, attachments: message.attachments ?? []};
    }
  }
  return null;
}

export function questionOfTurn(messages: Message[], turnId: string): string | null {
  return turnPayloadOf(messages, turnId)?.text ?? null;
}
