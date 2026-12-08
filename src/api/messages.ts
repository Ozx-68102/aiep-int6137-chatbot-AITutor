import type {ChatAttachment, FeedbackValue, Message} from '../type/chat.ts';
import {parseAttachmentList} from './attachments.ts';
import {isRecord, requestJson, UnexpectedResponseError} from './http.ts';

export type HistoryMessage = {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  turn_id: string | null;
  waiting: boolean;
  failed?: boolean;
  aborted?: boolean;
  feedback?: FeedbackValue;
  attachments?: unknown[];
};

/** 获取指定会话的完整消息列表；若存在正在生成的轮次，服务端已将其追加在历史消息末尾。 */
export async function readMessages(sessionId: string): Promise<Message[]> {
  const body = await requestJson(`/api/sessions/${sessionId}/messages`);
  if (!isHistoryPage(body)) {
    throw new UnexpectedResponseError();
  }
  return body.messages.map((message) => {
    const attachments: ChatAttachment[] = parseAttachmentList(message.attachments) ?? [];
    return {
      id: message.id,
      role: message.role,
      text: message.text,
      turnId: message.turn_id ?? undefined,
      waiting: message.waiting,
      failed: message.failed === true,
      aborted: message.aborted === true,
      feedback: message.feedback ?? null,
      ...(attachments.length > 0 ? {attachments} : {}),
    };
  });
}

function isHistoryPage(value: unknown): value is {messages: HistoryMessage[]} {
  return isRecord(value) && Array.isArray(value.messages) && value.messages.every(isHistoryMessage);
}

function isHistoryMessage(value: unknown): value is HistoryMessage {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    (value.role === 'user' || value.role === 'assistant') &&
    typeof value.text === 'string' &&
    (value.turn_id === null || typeof value.turn_id === 'string') &&
    typeof value.waiting === 'boolean' &&
    (value.failed === undefined || typeof value.failed === 'boolean') &&
    (value.aborted === undefined || typeof value.aborted === 'boolean') &&
    (value.feedback === undefined ||
      value.feedback === null ||
      value.feedback === 'good' ||
      value.feedback === 'bad') &&
    parseAttachmentList(value.attachments) !== null
  );
}
