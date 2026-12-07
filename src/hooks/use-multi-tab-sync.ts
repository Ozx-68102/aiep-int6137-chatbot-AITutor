import {useEffect, useRef} from 'react';
import {clearAllDrafts} from '../session/drafts.ts';
import {
  avatarCacheKey,
  logoutMarkerKey,
  profileCacheKey,
  readCachedAvatarData,
  readCachedProfile,
} from '../session/profile-cache.ts';
import type {Locale} from '../type/locale.ts';

type MultiTabSyncDeps = {
  /** 登出广播回调通过 ref 传入，使 storage 事件监听器仅需注册一次，无需将其作为 useEffect 依赖项。 */
  enterLoginGuardedRef: {current: ((detail: string | null) => void) | null};
  setLocale: (locale: Locale) => void;
  setUsername: (username: string) => void;
  setAvatarUrl: (url: string | null) => void;
};

/**
 * 多标签页状态同步：监听 localStorage 的 storage 事件，将其他同源标签页的资料修改、头像更新与主动登出实时同步至当前页面。
 */
export function useMultiTabSync(deps: MultiTabSyncDeps) {
  // 通过 useEffect 将最新依赖同步至 ref，避免在渲染期间写入 ref。
  const depsRef = useRef(deps);
  useEffect(() => {
    depsRef.current = deps;
  });

  // 监听跨标签页 storage 事件：其他标签页修改界面语言、用户名、头像或主动登出时，
  // 浏览器会向除写入方以外的同源标签页派发 storage 事件，当前页面据此立即同步状态，无需轮询。
  // 服务端主动注销会话（令牌过期、账号停用）不会写入 localStorage，由推送通道或请求的 401 响应处理（handleAuthError）。
  useEffect(() => {
    const {enterLoginGuardedRef, setLocale, setUsername, setAvatarUrl} = depsRef.current;
    function onStorage(event: StorageEvent) {
      if (event.key === logoutMarkerKey) {
        // newValue 为 null 表示其他标签页在登录成功后清理登出标记键（openAccount），无需处理。
        if (event.newValue !== null) {
          // 其他标签页已主动登出：由于 login cookie 在浏览器同源标签页间共享，当前页面的登录会话也已失效，
          // 立即调用 enterLoginGuarded 处理（若当前已处于保留原页面的会话失效状态，则维持现状不清空页面）。
          // 草稿保存在各标签页独立的 sessionStorage 中，需由各标签页在收到登出广播时自行清空，避免残留输入内容。
          clearAllDrafts();
          enterLoginGuardedRef.current?.(null);
        }
        return;
      }
      if (event.key === profileCacheKey || event.key === avatarCacheKey) {
        if (event.newValue === null) {
          // 清除资料缓存仅发生在登出或被动下线流程中：主动登出已由上方的 logoutMarkerKey 分支处理，
          // 服务端侧会话失效则由推送通道或 401 响应处理，此处不重复触发跳转。
          return;
        }
        const cached = readCachedProfile();
        if (cached !== null) {
          // 其他标签页更新了界面语言或用户名，立即同步至当前页面状态。
          setLocale(cached.locale);
          setUsername(cached.username);
        }
        if (event.key === avatarCacheKey) {
          const avatar = readCachedAvatarData();
          if (avatar !== null) {
            setAvatarUrl(avatar);
          }
        }
      }
    }
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener('storage', onStorage);
    };
  }, []);
}
