import {useEffect, useRef} from 'react';
import {connectionFailure, explain} from '../api/failure.ts';
import {ApiError, mustChangePasswordCode} from '../api/http.ts';
import {readProfile} from '../api/profile.ts';
import type {Profile} from '../api/profile.ts';
import {listSessions, sessionsFromList} from '../api/session.ts';
import {translations} from '../i18n/index.ts';
import {readDraft} from '../session/drafts.ts';
import {saveCachedProfile} from '../session/profile-cache.ts';
import type {Session} from '../type/chat.ts';
import {localeFromSystem, type Locale} from '../type/locale.ts';
import type {usePathRouting} from './use-path-routing.ts';
import type {useServiceStatus} from './use-service-status.ts';

type BootstrapSessionDeps = {
  setAuth: (auth: 'checking' | 'anonymous' | 'ready') => void;
  setMustChangePassword: (value: boolean) => void;
  setLoginOffline: (value: boolean) => void;
  setLoginDetail: (detail: string | null) => void;
  setSessions: (sessions: Session[]) => void;
  setUsername: (username: string) => void;
  setLocale: (locale: Locale) => void;
  setAvatarUrl: (url: string | null) => void;
  setComposingNew: (value: boolean) => void;
  setDraft: (value: string) => void;
  routingRef: {current: ReturnType<typeof usePathRouting> | null};
  serviceRef: {current: ReturnType<typeof useServiceStatus> | null};
};

/**
 * 应用启动引导：页面加载时拉取会话列表与用户资料。收到 401 时切换至登录界面；
 * 无法连接接口服务时按离线模式启动（保留登录态并显示连接异常横幅）；
 * 收到带 must_change_password 标记的 403 时进入强制修改密码状态；其他异常则退回登录界面并展示错误提示。
 */
export function useBootstrapSession(deps: BootstrapSessionDeps) {
  // 异步初始化流程可能跨越多次渲染，通过 useEffect 将最新依赖同步至 ref（避免在渲染期间写入 ref）。
  const depsRef = useRef(deps);
  useEffect(() => {
    depsRef.current = deps;
  });

  useEffect(() => {
    const {
      setAuth,
      setMustChangePassword,
      setLoginOffline,
      setLoginDetail,
      setSessions,
      setUsername,
      setLocale,
      setAvatarUrl,
      setComposingNew,
      setDraft,
      routingRef,
      serviceRef,
    } = depsRef.current;
    let cancelled = false;
    listSessions().then(
      async (items) => {
        if (cancelled) {
          return;
        }
        let profile: Profile | null = null;
        try {
          profile = await readProfile();
        } catch (error) {
          if (cancelled) {
            return;
          }
          if (error instanceof ApiError && error.status === 401) {
            setAuth('anonymous');
            return;
          }
        }
        if (cancelled) {
          return;
        }
        let next = sessionsFromList(items);
        if (cancelled) {
          return;
        }
        setSessions(next);
        // 传入 'restore' 模式表示页面刷新或深链接的登录态恢复：若当前位于自助改密页则保留在原页面；
        // 全新登录（openAccount）使用默认的 'login' 模式，遇到改密路径会统一重定向至根路径。
        routingRef.current?.claimPath(next, 'restore');
        if (profile) {
          setUsername(profile.username);
          setLocale(profile.locale);
          setAvatarUrl(profile.avatarUrl);
          saveCachedProfile({username: profile.username, locale: profile.locale});
          // 页面恢复时同步用户资料中的强制修改密码状态。
          setMustChangePassword(profile.mustChangePassword);
        }
        setAuth('ready');
      },
      (error: unknown) => {
        if (cancelled) {
          return;
        }
        if (error instanceof ApiError && error.status === 401) {
          setAuth('anonymous');
          return;
        }
        if (
          error instanceof ApiError &&
          error.status === 403 &&
          error.code === mustChangePasswordCode
        ) {
          // 带有强制修改密码标记的账号刷新页面时，会话列表接口会返回 403，但当前受限登录会话依然有效。
          // 此时直接进入强制修改密码状态而不退回登录界面；修改密码、退出登录与获取资料接口均在服务端豁免列表中，可正常调用。
          setMustChangePassword(true);
          setAuth('ready');
          return;
        }
        if (connectionFailure(error)) {
          // 无法连接接口服务时保留本地登录态（cookie 仍有效），打开新建对话视图并在上方显示连接异常横幅，
          // 用户名与界面语言回退使用本地缓存。
          setComposingNew(true);
          // 离线启动时同样从本地存储恢复新建对话的草稿内容。
          setDraft(readDraft(null));
          serviceRef.current?.markService('unreachable');
          setAuth('ready');
          return;
        }
        setLoginOffline(false);
        setLoginDetail(
          explain(error, localeFromSystem(), translations[localeFromSystem()].connectionError),
        );
        setAuth('anonymous');
      },
    );
    return () => {
      cancelled = true;
    };
  }, []);
}
