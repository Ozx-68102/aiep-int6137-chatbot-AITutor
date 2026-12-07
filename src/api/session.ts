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
   * 这个账号是不是被标了「必须修改密码」（预设密码、被控制台重置过密码）。
   * 为真时前端先把用户按到修改密码界面，改完才放行
   *（docs/LOGIN_SESSIONS_AND_RATE_LIMITING.md「必须改密标记」）。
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
    // cf-turnstile-response 是 Cloudflare 的约定字段名：后端 LoginRequest 用 alias 接。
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
 * 让服务器停掉这一轮的上游任务。已经写出来的半截文字留在 Redis 里。
 * 带上这一轮的编号：即使这一轮还没开始，服务器也会记住这个编号，
 * 后到的对话请求看到编号对得上就不再开这一轮。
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
