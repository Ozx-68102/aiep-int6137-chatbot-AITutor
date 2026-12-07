import {chatIdFromPath} from './paths.ts';

/**
 * 修改密码流程前的来源会话路径记录（仅记录 /chat/:id），用于修改密码完成或取消受限登录时跳回原会话路径。
 * 写入时机包括两处：use-auth-flow 的路由重定向 useEffect 将地址跳转至强制修改密码页之前，
 * 以及用户从设置页进入自助修改密码页之前（use-path-routing 的 markPasswordPushed）。
 * 读取时机包括两处：密码修改完成（finishPasswordChange 导航回该路径并渲染登录页）
 * 与强制修改密码页点击放弃本次登录（cancelGatedLogin）。进入登录态重置流程（enterLogin）时重置为 null。
 *
 * 仅接受 /chat/:id 格式的路径：根路径 / 本身即为默认回退目标，修改密码相关路径不可写入，
 * 防止修改完成后再次跳回修改密码页造成循环重定向。传入非 /chat/:id 路径时保持原值不变，
 * 避免强制修改密码期间用户点击浏览器后退覆盖已记录的会话路径。状态保存在模块级变量中即可，无需跨页面刷新持久化。
 */
let chatReturn: string | null = null;

/** 记录来源会话路径：仅当 pathname 匹配 /chat/:id 时更新，其他路径忽略且不覆盖已有记录。 */
export function rememberChatReturn(pathname: string): void {
  const chatId = chatIdFromPath(pathname);
  if (chatId !== null) {
    chatReturn = `/chat/${chatId}`;
  }
}

/** 读取已记录的来源会话路径；未记录时返回 null，调用方回退至根路径 /。 */
export function readChatReturn(): string | null {
  return chatReturn;
}

/** 重置来源会话路径记录：在切回登录界面（enterLogin）时调用。 */
export function clearChatReturn(): void {
  chatReturn = null;
}
