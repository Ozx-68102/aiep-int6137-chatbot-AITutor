import type {Session} from '../type/chat.ts';
import {isRecord, requestEmpty, requestJson, UnexpectedResponseError} from './http.ts';

export type SessionItem = {
  id: string;
  title: string | null;
  pinned: boolean;
  pinned_at: string | null;
  created_at: string;
  last_message_at: string | null;
};

export type LoginResult = {
  locale: string;
  sessions: SessionItem[];
  /**
   * 当前账号是否需要强制修改密码（使用初始密码或经管理员重置密码后为 true）。
   * 为 true 时前端进入强制修改密码页，完成修改并重新登录后方可进入主界面
   *（见 docs/LOGIN_SESSIONS_AND_RATE_LIMITING.md「必须改密标记」）。
   */
  must_change_password: boolean;
};

export async function login(
  username: string,
  password: string,
  turnstileToken: string,
): Promise<LoginResult> {
  const body = await requestJson('/api/login', {
    method: 'POST',
    // cf-turnstile-response 为 Cloudflare Turnstile 约定的字段名，后端 LoginRequest 通过字段别名接收。
    body: JSON.stringify({username, password, 'cf-turnstile-response': turnstileToken}),
  });
  if (!isLoginResult(body)) {
    throw new UnexpectedResponseError();
  }
  return body;
}

export async function listSessions(): Promise<SessionItem[]> {
  const body = await requestJson('/api/sessions');
  if (!isSessionList(body)) {
    throw new UnexpectedResponseError();
  }
  return body;
}

export async function renameSession(sessionId: string, title: string): Promise<SessionItem> {
  const body = await requestJson(`/api/sessions/${sessionId}`, {
    method: 'PATCH',
    body: JSON.stringify({title}),
  });
  if (!isSessionItem(body)) {
    throw new UnexpectedResponseError();
  }
  return body;
}

export async function pinSession(
  sessionId: string,
  pinned: boolean,
  pinnedAt: string | null,
): Promise<SessionItem> {
  const body = await requestJson(`/api/sessions/${sessionId}/pin`, {
    method: 'PATCH',
    body: JSON.stringify({pinned, pinned_at: pinnedAt}),
  });
  if (!isSessionItem(body)) {
    throw new UnexpectedResponseError();
  }
  return body;
}

export async function deleteSession(sessionId: string): Promise<void> {
  await requestEmpty(`/api/sessions/${sessionId}`, {method: 'DELETE'});
}

/**
 * 请求服务端中止当前会话正在生成的上游回复任务，已生成的增量文本保留在服务端暂存与消息记录中。
 * 携带 turnId 时，即使对应的对话请求尚未到达服务端，服务端也会预先记录该轮次为已中止，
 * 避免稍后到达的对话请求继续启动生成。
 */
export async function abortReply(sessionId: string, turnId: string): Promise<void> {
  await requestEmpty(`/api/sessions/${sessionId}/abort`, {
    method: 'POST',
    body: turnId === '' ? undefined : JSON.stringify({turnId}),
  });
}

export async function createSession(title: string | null = null): Promise<SessionItem> {
  const body = await requestJson('/api/sessions', {
    method: 'POST',
    body: JSON.stringify({title}),
  });
  if (!isSessionItem(body)) {
    throw new UnexpectedResponseError();
  }
  return body;
}

export function sessionsFromList(items: SessionItem[]): Session[] {
  return items.map((item) => sessionFromItem(item, false)).reverse();
}

export function emptySession(item: SessionItem): Session {
  return sessionFromItem(item, true);
}

function sessionFromItem(item: SessionItem, messagesKnown: boolean): Session {
  return {
    id: item.id,
    title: item.title,
    pinned: item.pinned,
    pinnedAt: item.pinned_at,
    createdAt: item.created_at,
    lastMessageAt: item.last_message_at,
    messages: [],
    messagesKnown,
  };
}

function isLoginResult(value: unknown): value is LoginResult {
  return (
    isRecord(value) &&
    typeof value.locale === 'string' &&
    isSessionList(value.sessions) &&
    typeof value.must_change_password === 'boolean'
  );
}

function isSessionList(value: unknown): value is SessionItem[] {
  return Array.isArray(value) && value.every(isSessionItem);
}

function isSessionItem(value: unknown): value is SessionItem {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    (value.title === null || typeof value.title === 'string') &&
    typeof value.pinned === 'boolean' &&
    (value.pinned_at === null || typeof value.pinned_at === 'string') &&
    typeof value.created_at === 'string' &&
    (value.last_message_at === null || typeof value.last_message_at === 'string')
  );
}
