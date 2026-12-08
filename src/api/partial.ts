import type {ChatAttachment} from '../type/chat.ts';
import {parseAttachmentList} from './attachments.ts';
import {ApiError, isRecord, requestJson, UnexpectedResponseError} from './http.ts';

/**
 * 正在生成轮次的增量回复快照（GET /api/sessions/{id}/partial）。
 *
 * 该接口仅在指定会话存在进行中的生成轮次时返回 200（status 固定为 streaming），
 * 其余情况（已完成、失败、已中止或无记录）均返回 404。轮次终态不再由此接口承载：
 * 流式连接的即时终态由 SSE done 事件帧返回，持久化终态保存在数据库消息记录中
 * （由 /messages 接口的 failed 与 aborted 字段返回）。
 */
export type PartialReply = {
  status: 'streaming';
  text: string;
  /** 当前生成轮次的唯一标识。 */
  turnId: string | null;
  /** 当前生成轮次的用户提问文本。 */
  question: string | null;
  /** 当前生成轮次关联的附件列表。 */
  attachments: ChatAttachment[];
};

/**
 * 探测会话生成状态（GET /api/sessions/{id}/partial）的四类结果：
 * - streaming（200）：服务端正在生成回复，附带已累积的文本快照；
 * - idle（404）：服务端确认当前无进行中的生成轮次，调用方可安全以数据库消息记录为准；
 * - unauthorized（401）：登录会话已失效，附带 ApiError 以便调用方读取 reason 并进入会话过期流程；
 * - unreachable：网络故障或非预期错误，当前无法获知服务端状态，调用方不应覆盖本地状态。
 */
export type PartialProbe =
  | {kind: 'streaming'; partial: PartialReply}
  | {kind: 'idle'}
  | {kind: 'unauthorized'; error: ApiError}
  | {kind: 'unreachable'; error: unknown};

export async function readPartial(sessionId: string): Promise<PartialReply> {
  const body = await requestJson(`/api/sessions/${sessionId}/partial`);
  if (!isPartialReply(body)) {
    throw new UnexpectedResponseError();
  }
  return {
    status: body.status,
    text: body.text,
    turnId: body.turn_id,
    question: body.question,
    attachments: parseAttachmentList(body.attachments) ?? [],
  };
}

/** 捕获异常并转换为可辨识联合类型的探测函数，供调用方按 kind 字段分支处理。 */
export async function probePartial(sessionId: string): Promise<PartialProbe> {
  try {
    return {kind: 'streaming', partial: await readPartial(sessionId)};
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      // 登录会话已失效，单独归类以便调用方触发会话过期处理。
      return {kind: 'unauthorized', error};
    }
    if (error instanceof ApiError && error.status === 404) {
      // 服务端返回 404，确认当前无进行中的生成轮次。
      return {kind: 'idle'};
    }
    return {kind: 'unreachable', error};
  }
}

function isPartialReply(value: unknown): value is {
  status: 'streaming';
  text: string;
  turn_id: string | null;
  question: string | null;
  attachments?: unknown[];
} {
  return (
    isRecord(value) &&
    value.status === 'streaming' &&
    typeof value.text === 'string' &&
    (value.turn_id === null || typeof value.turn_id === 'string') &&
    (value.question === null || typeof value.question === 'string') &&
    parseAttachmentList(value.attachments) !== null
  );
}
