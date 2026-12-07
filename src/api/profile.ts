import {cacheAvatarData} from '../session/profile-cache.ts';
import {isLocale, type Locale} from '../type/locale.ts';
import {isRecord, requestEmpty, requestJson, UnexpectedResponseError} from './http.ts';

/** 前端静态资源中的默认头像路径，在用户未设置自定义头像或未获取到头像地址时使用。 */
export const defaultAvatarUrl = '/avatar-default.svg';

export type Profile = {
  id: string;
  username: string;
  locale: Locale;
  /** 头像资源的 URL，更换头像后 URL 中的内容哈希会随之更新。 */
  avatarUrl: string;
  /**
   * 当前账号是否需要强制修改密码（使用初始密码或经管理员重置密码后为 true）。
   * 为 true 时须先完成密码修改方可访问聊天主界面（见 docs/LOGIN_SESSIONS_AND_RATE_LIMITING.md「必须改密标记」）。
   */
  mustChangePassword: boolean;
};

export async function readProfile(): Promise<Profile> {
  return parseProfile(await requestJson('/api/profile'));
}

export async function updateProfile(locale: Locale): Promise<Profile> {
  return parseProfile(
    await requestJson('/api/profile', {
      method: 'PATCH',
      body: JSON.stringify({locale}),
    }),
  );
}

export async function uploadAvatar(file: File): Promise<Profile> {
  const body = new FormData();
  body.append('file', file);
  return parseProfile(await requestJson('/api/avatar', {method: 'POST', body}));
}

export async function logout(): Promise<void> {
  await requestEmpty('/api/logout', {method: 'POST'});
}

/** 修改当前账号密码。修改成功后服务端会吊销该账号在所有设备上的登录会话，当前客户端随后返回登录页。 */
export async function changePassword(
  oldPassword: string,
  newPassword: string,
  confirmPassword: string,
): Promise<void> {
  await requestEmpty('/api/password', {
    method: 'POST',
    body: JSON.stringify({
      old_password: oldPassword,
      new_password: newPassword,
      new_password_confirm: confirmPassword,
    }),
  });
}

function parseProfile(value: unknown): Profile {
  if (
    !isRecord(value) ||
    typeof value.id !== 'string' ||
    typeof value.username !== 'string' ||
    typeof value.locale !== 'string' ||
    !isLocale(value.locale)
  ) {
    throw new UnexpectedResponseError();
  }
  // 后端 ProfileResponse 使用 snake_case 字段名 avatar_url。
  const avatarUrl =
    typeof value.avatar_url === 'string' && value.avatar_url !== ''
      ? value.avatar_url
      : defaultAvatarUrl;
  // 获取到自定义头像 URL 时异步将图片数据缓存至本地存储，供离线启动时直接展示；
  // 默认头像属于前端静态资源，无需重复缓存。cacheAvatarData 内部已捕获异常，不影响用户资料返回。
  if (avatarUrl !== defaultAvatarUrl) {
    void cacheAvatarData(avatarUrl);
  }
  return {
    id: value.id,
    username: value.username,
    locale: value.locale,
    avatarUrl,
    // 字段缺省时按 false 处理，仅在服务端明确返回 true 时进入强制修改密码流程。
    mustChangePassword: value.must_change_password === true,
  };
}
