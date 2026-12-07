import {isRecord, requestEmpty, requestJson, UnexpectedResponseError} from './http.ts';

/** 账号角色：chat 表示学生，admin 表示管理员。 */
export type AdminRole = 'chat' | 'admin';

export type AdminAccount = {
  username: string;
  role: AdminRole;
};

export type AdminSession = {
  username: string;
};

/** 重置密码结果：服务端仅在本次响应中返回明文临时密码，后续无法再次查询。 */
export type ResetPasswordResult = {
  username: string;
  password: string;
};

export async function adminLogin(
  username: string,
  password: string,
  turnstileToken: string,
): Promise<AdminSession> {
  const value = await requestJson('/api/admin/login', {
    method: 'POST',
    // cf-turnstile-response 为 Cloudflare Turnstile 约定的字段名，后端 LoginRequest 通过字段别名接收。
    body: JSON.stringify({username, password, 'cf-turnstile-response': turnstileToken}),
  });
  if (!isRecord(value) || typeof value.username !== 'string') {
    throw new UnexpectedResponseError();
  }
  return {username: value.username};
}

export async function fetchAdminAccounts(): Promise<AdminAccount[]> {
  const value = await requestJson('/api/admin/accounts');
  if (!isRecord(value) || !Array.isArray(value.accounts)) {
    throw new UnexpectedResponseError();
  }
  const accounts: AdminAccount[] = [];
  for (const item of value.accounts) {
    if (
      !isRecord(item) ||
      typeof item.username !== 'string' ||
      (item.role !== 'chat' && item.role !== 'admin')
    ) {
      throw new UnexpectedResponseError();
    }
    accounts.push({username: item.username, role: item.role});
  }
  return accounts;
}

/** 重置指定账号的密码，并吊销该账号在所有设备上的登录会话。 */
export async function adminResetPassword(username: string): Promise<ResetPasswordResult> {
  const value = await requestJson('/api/admin/accounts/reset-password', {
    method: 'POST',
    body: JSON.stringify({username}),
  });
  if (
    !isRecord(value) ||
    typeof value.username !== 'string' ||
    typeof value.password !== 'string'
  ) {
    throw new UnexpectedResponseError();
  }
  return {username: value.username, password: value.password};
}

export async function adminLogout(): Promise<void> {
  await requestEmpty('/api/admin/logout', {method: 'POST'});
}
