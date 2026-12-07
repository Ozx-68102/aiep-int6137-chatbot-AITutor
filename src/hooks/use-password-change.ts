import {useEffect, useRef, useState} from 'react';
import {connectionFailure, explain} from '../api/failure.ts';
import {ApiError} from '../api/http.ts';
import {changePassword} from '../api/profile.ts';
import {translations} from '../i18n/index.ts';
import type {Locale} from '../type/locale.ts';

/** 修改密码成功后在当前页面短暂展示成功提示、随后跳转至登录界面的延迟时间（毫秒）。 */
const FINISH_DELAY_MS = 600;

type PasswordChangeDeps = {
  locale: Locale;
  /**
   * 修改密码成功后的收尾回调：返回先前记录的聊天路径（/chat/:id 或根路径）并就地渲染登录界面，
   * 同时展示密码已修改的提示。该回调直接调用 enterLogin 而不经过 enterLoginGuarded 的前置拦截判断：
   * 服务端注销旧令牌时可能先到达推送失效帧、后返回 204 响应，若受 sessionInvalid 状态拦截会导致页面无法完成跳转。
   */
  onFinish: () => void;
  /**
   * 提交改密请求返回 401（登录会话已失效）时的回调：携带统一的会话过期文案直接退回登录页。
   * 无论是强制修改密码页还是自助修改密码页，均不经过 enterLoginGuarded 拦截。
   */
  onSessionExpired: (message: string) => void;
  onConnectionWarning: () => void;
};

/**
 * 修改密码页面的状态与提交控制：维护请求进行中（busy）、错误信息与修改成功状态，并提供提交与重置方法。
 * 表单视图由 ChangePasswordPage 渲染。
 */
export function usePasswordChange(deps: PasswordChangeDeps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 修改成功标记：密码已更新且页面正在展示成功提示并等待延迟跳转。在此期间提交按钮保持禁用与加载状态，
  // 防止用户重复提交请求而触发已注销会话的 401 错误。
  const [changed, setChanged] = useState(false);
  // 异步提交流程可能跨越多次渲染，通过 useEffect 将最新依赖回调同步至 ref（禁止在渲染期间写入 ref）。
  const depsRef = useRef(deps);
  useEffect(() => {
    depsRef.current = deps;
  });

  async function submit(oldPassword: string, newPassword: string, confirmPassword: string) {
    if (busy || changed) {
      return;
    }
    const current = depsRef.current;
    const text = translations[current.locale];
    setBusy(true);
    setError(null);
    try {
      await changePassword(oldPassword, newPassword, confirmPassword);
      // 修改密码成功：先在当前页面显示成功提示，延迟 FINISH_DELAY_MS 后调用 onFinish 清理登录态并跳转至登录界面。
      setChanged(true);
      window.setTimeout(() => {
        depsRef.current.onFinish();
      }, FINISH_DELAY_MS);
      return;
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        // 登录会话已失效：统一展示前端会话过期文案，不直接透传服务端 401 响应的 detail 字段。
        setError(text.sessionExpired);
        current.onSessionExpired(text.sessionExpired);
        return;
      }
      if (connectionFailure(error)) {
        current.onConnectionWarning();
        return;
      }
      setError(explain(error, current.locale, text.connectionError));
    } finally {
      setBusy(false);
    }
  }

  /** 退回登录界面时重置控制器状态，清除错误信息与成功标记。 */
  function reset() {
    setBusy(false);
    setError(null);
    setChanged(false);
  }

  return {busy, error, setError, changed, reset, submit};
}
