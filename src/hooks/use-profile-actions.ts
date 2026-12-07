import {useEffect, useRef, useState} from 'react';
import {connectionFailure, explain, sessionExpiredText} from '../api/failure.ts';
import {ApiError} from '../api/http.ts';
import {updateProfile, uploadAvatar} from '../api/profile.ts';
import {translations} from '../i18n/index.ts';
import {saveCachedProfile} from '../session/profile-cache.ts';
import type {Locale} from '../type/locale.ts';

type ProfileActionsDeps = {
  locale: Locale;
  setLocale: (locale: Locale) => void;
  setUsername: (username: string) => void;
  setAvatarUrl: (url: string | null) => void;
  onEnterLogin: (detail: string | null) => void;
  onConnectionWarning: () => void;
};

/**
 * 用户资料修改操作：包含切换界面语言、上传自定义头像及其各自的加载状态。
 * 错误提示共用 profileError 状态，供设置面板与退出确认弹窗统一展示。
 */
export function useProfileActions(deps: ProfileActionsDeps) {
  const [savingLocale, setSavingLocale] = useState(false);
  const [savingAvatar, setSavingAvatar] = useState(false);
  const [profileError, setProfileError] = useState<string | null>(null);
  // 异步请求可能跨越多次渲染，通过 useEffect 将最新依赖同步至 ref（避免在渲染期间写入 ref）。
  const depsRef = useRef(deps);
  useEffect(() => {
    depsRef.current = deps;
  });

  async function changeLocale(next: Locale) {
    const current = depsRef.current;
    if (next === current.locale || savingLocale) {
      return;
    }
    setSavingLocale(true);
    setProfileError(null);
    try {
      const profile = await updateProfile(next);
      current.setUsername(profile.username);
      current.setLocale(profile.locale);
      current.setAvatarUrl(profile.avatarUrl);
      saveCachedProfile({username: profile.username, locale: profile.locale});
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        // 登录会话已失效：使用统一的会话过期提示文案，不直接透传服务端 401 响应的 detail 字段。
        current.onEnterLogin(sessionExpiredText(error, current.locale));
        return;
      }
      if (connectionFailure(error)) {
        current.onConnectionWarning();
        return;
      }
      const locale = current.locale;
      setProfileError(explain(error, locale, translations[locale].connectionError));
    } finally {
      setSavingLocale(false);
    }
  }

  async function pickAvatar(file: File) {
    if (savingAvatar) {
      return;
    }
    const current = depsRef.current;
    setSavingAvatar(true);
    setProfileError(null);
    try {
      const profile = await uploadAvatar(file);
      current.setAvatarUrl(profile.avatarUrl);
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        // 登录会话已失效：使用统一的会话过期提示文案，不直接透传服务端 401 响应的 detail 字段。
        current.onEnterLogin(sessionExpiredText(error, current.locale));
        return;
      }
      if (connectionFailure(error)) {
        current.onConnectionWarning();
        return;
      }
      const locale = current.locale;
      setProfileError(explain(error, locale, translations[locale].connectionError));
    } finally {
      setSavingAvatar(false);
    }
  }

  return {profileError, setProfileError, savingLocale, savingAvatar, changeLocale, pickAvatar};
}
