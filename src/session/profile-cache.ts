import {isLocale, type Locale} from '../type/locale.ts';

/** 用户名与界面语言的本地存储键名，同时用于多标签页 storage 事件同步。 */
export const profileCacheKey = 'h2bot-profile';
// 自定义头像缓存使用独立键名：图片转换为 Data URL 后体积较大，与基础资料分键存储可避免超出
// localStorage 配额时影响用户名和语言偏好的写入。
export const avatarCacheKey = 'h2bot-avatar';
// 主动退出登录的跨标签页同步标记：执行登出的标签页写入当前时间戳，其他同源标签页监听到
// storage 事件后立即返回登录页。服务端会话过期或账号停用不写此标记，由 SSE 推送通道与 HTTP 401 响应处理。
export const logoutMarkerKey = 'h2bot-logout';

export type CachedProfile = {username: string; locale: Locale};

/**
 * 读取本地缓存的用户名与界面语言偏好，使后端服务不可达时前端仍能还原当前用户名与显示语言。
 */
export function readCachedProfile(): CachedProfile | null {
  try {
    const raw = window.localStorage.getItem(profileCacheKey);
    if (raw === null) {
      return null;
    }
    const parsed = JSON.parse(raw) as {username?: unknown; locale?: unknown};
    const username = typeof parsed.username === 'string' ? parsed.username : null;
    const locale = typeof parsed.locale === 'string' ? parsed.locale : null;
    if (username === null || username === '' || !isLocale(locale)) {
      return null;
    }
    return {username, locale};
  } catch {
    return null;
  }
}

export function saveCachedProfile(profile: CachedProfile): void {
  try {
    window.localStorage.setItem(profileCacheKey, JSON.stringify(profile));
  } catch {
    return;
  }
}

export function clearCachedProfile(): void {
  try {
    window.localStorage.removeItem(profileCacheKey);
    // 退出登录时同步清除本地缓存的资料与自定义头像数据。
    window.localStorage.removeItem(avatarCacheKey);
  } catch {
    return;
  }
}

type CachedAvatar = {url: string; dataUrl: string};

function readAvatarEntry(): CachedAvatar | null {
  try {
    const raw = window.localStorage.getItem(avatarCacheKey);
    if (raw === null) {
      return null;
    }
    const parsed = JSON.parse(raw) as {url?: unknown; dataUrl?: unknown};
    if (typeof parsed.url !== 'string' || typeof parsed.dataUrl !== 'string') {
      return null;
    }
    return {url: parsed.url, dataUrl: parsed.dataUrl};
  } catch {
    return null;
  }
}

/** 读取本地缓存的自定义头像 Data URL；未缓存时返回 null，供离线启动时初始化头像展示。 */
export function readCachedAvatarData(): string | null {
  const entry = readAvatarEntry();
  return entry !== null && entry.dataUrl !== '' ? entry.dataUrl : null;
}

/**
 * 请求自定义头像资源并编码为 Data URL 存入 localStorage，使页面离线启动时可直接展示头像而不回退为默认图标。
 *
 * 头像 URL 为同源相对路径，fetch 默认的 same-origin 凭证模式会自动携带 login cookie。
 * 若缓存中的 URL 与目标 URL 一致则跳过重复请求；响应体超过 5MB（与头像上传大小上限一致）时不予缓存，
 * 避免 Base64 编码膨胀后超出 localStorage 配额。网络离线、请求失败或配额不足（QuotaExceededError）时
 * 均静默忽略，离线启动时回退至默认头像。
 */
export async function cacheAvatarData(url: string): Promise<void> {
  try {
    if (readAvatarEntry()?.url === url) {
      return;
    }
    const response = await fetch(url);
    if (!response.ok) {
      return;
    }
    const blob = await response.blob();
    if (blob.size > 5 * 1024 * 1024) {
      return;
    }
    const dataUrl = await new Promise<string | null>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => {
        resolve(typeof reader.result === 'string' ? reader.result : null);
      };
      reader.onerror = () => {
        resolve(null);
      };
      reader.readAsDataURL(blob);
    });
    if (dataUrl === null) {
      return;
    }
    const entry: CachedAvatar = {url, dataUrl};
    window.localStorage.setItem(avatarCacheKey, JSON.stringify(entry));
  } catch {
    return;
  }
}

/**
 * 写入主动退出登录标记：存储值为当前时间戳，确保每次登出均能触发值变更事件。
 * 浏览器的 storage 事件仅向其他同源标签页派发，当前执行登出的标签页不会重复触发。
 */
export function writeLogoutMarker(): void {
  try {
    window.localStorage.setItem(logoutMarkerKey, String(Date.now()));
  } catch {
    return;
  }
}

/**
 * 登录成功后移除退出登录标记：跨标签页同步仅依赖写入时刻的 storage 事件，无需保留该登出标记键。
 * removeItem 会触发 newValue 为 null 的 storage 事件，监听方仅响应 newValue 非 null 的写入事件。
 */
export function clearLogoutMarker(): void {
  try {
    window.localStorage.removeItem(logoutMarkerKey);
  } catch {
    return;
  }
}
