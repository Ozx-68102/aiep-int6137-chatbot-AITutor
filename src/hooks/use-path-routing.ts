import {useEffect, useRef} from 'react';
import {useLocation, useNavigate} from 'react-router';
import {readDraft} from '../session/drafts.ts';
import {chatIdFromPath, FORCE_CHANGE_PWD, SELF_CHANGE_PWD} from '../session/paths.ts';
import {rememberChatReturn} from '../session/password-return.ts';
import type {Session} from '../type/chat.ts';

/** 兼容保留的自助修改密码路径别名，路由规范化 useEffect 会将其替换为 /change-pwd。 */
const LEGACY_PASSWORD_PWD = '/password';

/**
 * 按当前 URL 路径恢复会话状态的三种触发模式：
 * - login：刚完成登录。若当前位于修改密码路径或 /login，统一重定向至根路径。
 * - restore：刷新页面或直接打开深链接以恢复既有登录态。若位于自助修改密码页则保留在原页面。
 * - recovery：服务端从连接异常恢复后同步工作区状态。仅在当前路径为会话路径（/chat/:id）时重新关联会话，
 *   其余路径（如修改密码页）保持不变。
 */
export type ClaimMode = 'login' | 'restore' | 'recovery';

type PathRoutingDeps = {
  auth: 'checking' | 'anonymous' | 'ready';
  sessions: Session[];
  activeId: string | null;
  showSession: (id: string) => void;
  showNewChat: () => void;
  setView: (view: 'chat' | 'profile') => void;
  setComposingNew: (value: boolean) => void;
  setActiveId: (id: string | null) => void;
  /** 根据匹配到的会话路径恢复对应会话的本地草稿（各会话草稿独立保存，刷新页面后仍可恢复）。 */
  setDraft: (value: string) => void;
};

/**
 * 前端 URL 路径路由管理：负责未知或旧路径重定向、基于路径变化的会话视图切换、
 * 登录或恢复后的路径状态匹配（claimPath），以及自助修改密码页的进入方式记录（passwordEntry）。
 *
 * 依赖项按值传入并在本 hook 自身的 useEffect 中同步至 depsRef：由于子 hook 的 useEffect 先于父组件执行，
 * 维护自身的 depsRef 可确保同一渲染周期内读取到本帧最新依赖。
 */
export function usePathRouting(deps: PathRoutingDeps) {
  const location = useLocation();
  const navigate = useNavigate();
  // 记录自助修改密码页的进入方式：'push' 表示从设置面板点击进入（已压入浏览器历史记录，取消时执行后退）；
  // 'direct' 表示通过刷新或直接访问 URL 打开（无前置应用内历史记录，取消时就地替换路径）；
  // null 表示当前不在自助修改密码页。强制修改密码页（/force-change-pwd）不使用该记录，
  // 其完成改密与取消登录出口均由 useAuthFlow 处理。
  const passwordEntry = useRef<'push' | 'direct' | null>(null);
  // 记录上一次处理的 pathname，供路由监听 useEffect 判断是否刚从修改密码页离开。
  const prevPathRef = useRef('');
  const depsRef = useRef(deps);
  const locationRef = useRef(location);
  const navigateRef = useRef(navigate);
  useEffect(() => {
    depsRef.current = deps;
    locationRef.current = location;
    navigateRef.current = navigate;
  });

  // 路径规范化：仅保留 /、/login、两个修改密码路径及 /chat/:id；
  // 旧路径 /password 就地替换为 /change-pwd，缺少会话 ID 的 /chat 与其他未知路径统一重定向至根路径。
  useEffect(() => {
    const pathname = location.pathname;
    if (pathname === LEGACY_PASSWORD_PWD) {
      void navigate(SELF_CHANGE_PWD, {replace: true});
      return;
    }
    if (
      pathname === '/' ||
      pathname === '/login' ||
      pathname === SELF_CHANGE_PWD ||
      pathname === FORCE_CHANGE_PWD
    ) {
      return;
    }
    if (chatIdFromPath(pathname) === null) {
      void navigate('/', {replace: true});
    }
  }, [location.pathname, navigate]);

  // 监听路径变化以同步聊天视图状态：当浏览器前进、后退或程序导航在 / 与 /chat/:id 之间切换时，
  // 切换至对应的会话或新建对话视图。
  useEffect(() => {
    const pathname = location.pathname;
    const current = depsRef.current;
    if (current.auth !== 'ready') {
      prevPathRef.current = pathname;
      return;
    }
    if (pathname === SELF_CHANGE_PWD) {
      if (passwordEntry.current === null) {
        // 通过浏览器前进或后退回到自助修改密码页时，对应历史记录条目原本由应用压入，记为 'push'。
        passwordEntry.current = 'push';
      }
      prevPathRef.current = pathname;
      return;
    }
    if (pathname === FORCE_CHANGE_PWD) {
      // 处于强制修改密码页时不改动聊天视图状态（强制修改密码状态下不渲染聊天主界面）。
      prevPathRef.current = pathname;
      return;
    }
    passwordEntry.current = null;
    const leavingPassword =
      prevPathRef.current === SELF_CHANGE_PWD || prevPathRef.current === FORCE_CHANGE_PWD;
    prevPathRef.current = pathname;
    if (leavingPassword) {
      current.setView('chat');
    }
    if (pathname === '/login') {
      // 已登录状态下位于 /login 时，由 claimPath 负责重定向至根路径，此处不改动聊天状态。
      return;
    }
    const wanted = chatIdFromPath(pathname);
    if (wanted === null) {
      if (pathname === '/') {
        current.showNewChat();
      }
      return;
    }
    const found = current.sessions.find((session) => session.id === wanted);
    if (found === undefined) {
      // URL 中的会话 ID 在当前列表中不存在（已被删除或切换了登录账号），重置为新建对话并重定向至根路径。
      current.showNewChat();
      void navigate('/', {replace: true});
      return;
    }
    if (leavingPassword && wanted === current.activeId) {
      // 从修改密码页返回且当前激活会话未变时，仅切换视图，不调用 showSession 重置输入框中未发送的文本。
      return;
    }
    if (wanted !== current.activeId) {
      current.showSession(found.id);
    }
  }, [location.pathname, navigate]);

  /**
   * 登录成功、页面引导或网络恢复后，根据当前 URL 路径同步打开对应会话或回退至根路径：
   * - login 模式下，若当前路径为修改密码路径或 /login，统一重定向至根路径，避免登录后仍停留在改密页；
   * - restore 模式下（刷新页面或深链接恢复登录态），若位于自助修改密码页则保留在原页面以便继续输入；
   *   若位于强制修改密码路径则先回退至根路径，当账号的 mustChangePassword 为 true 时，
   *   useAuthFlow 的路由重定向逻辑会立即将路径固定回 /force-change-pwd（渲染分支仅依据状态标记，不会产生界面闪烁）。
   */
  function claimPath(list: Session[], mode: ClaimMode = 'login'): void {
    const {pathname} = locationRef.current;
    const current = depsRef.current;
    if (pathname === SELF_CHANGE_PWD) {
      if (mode === 'restore') {
        // 在自助修改密码页刷新恢复：保留在当前页面，因无应用内前置历史记录，进入方式记为 'direct'。
        passwordEntry.current = 'direct';
        return;
      }
      if (mode === 'recovery') {
        // 网络恢复时若用户正位于自助修改密码页，保留当前页面与原有的进入方式不变。
        return;
      }
    }
    if (mode === 'recovery') {
      // 网络恢复阶段仅处理 /chat/:id 会话路径，其余路径保持当前状态不变。
      if (chatIdFromPath(pathname) === null) {
        return;
      }
    } else if (
      pathname === LEGACY_PASSWORD_PWD ||
      pathname === SELF_CHANGE_PWD ||
      pathname === FORCE_CHANGE_PWD ||
      pathname === '/login'
    ) {
      // 已完成登录时不再停留在修改密码路径或 /login，重定向至根路径，随后由路由监听 useEffect 同步聊天视图。
      void navigateRef.current('/', {replace: true});
      return;
    }
    const wanted = chatIdFromPath(pathname);
    if (wanted === null) {
      if (mode === 'recovery') {
        return;
      }
      current.setComposingNew(true);
      current.setActiveId(null);
      current.setDraft(readDraft(null));
      return;
    }
    const found = list.find((session) => session.id === wanted);
    if (found === undefined) {
      void navigateRef.current('/', {replace: true});
      current.setComposingNew(true);
      current.setActiveId(null);
      current.setDraft(readDraft(null));
      return;
    }
    current.setComposingNew(false);
    current.setActiveId(found.id);
    current.setDraft(readDraft(found.id));
  }

  /**
   * 从设置面板进入自助修改密码页：标记为压入历史记录（取消时执行浏览器后退），
   * 并记录进入改密页前的聊天路径，以便修改密码成功后返回原路径重新登录（见 session/password-return.ts）。
   */
  function markPasswordPushed() {
    passwordEntry.current = 'push';
    rememberChatReturn(locationRef.current.pathname);
  }

  /** 判断自助修改密码页是否通过压入历史记录进入，用于决定取消操作执行浏览器后退还是就地替换路径。 */
  function isPasswordPushed(): boolean {
    return passwordEntry.current === 'push';
  }

  /** 退出登录或退回登录界面时清除自助修改密码页的进入方式记录（聊天返回路径在 enterLogin 中清除）。 */
  function resetPasswordEntry() {
    passwordEntry.current = null;
  }

  return {claimPath, markPasswordPushed, isPasswordPushed, resetPasswordEntry};
}
