import {matchPath} from 'react-router';

/**
 * 修改密码相关路由路径常量与 /chat/:id 路径解析工具：
 * 强制修改密码与自助修改密码使用两条独立路由路径，供 App 渲染分支、
 * use-auth-flow 路由重定向逻辑以及 use-path-routing 路径同步统一引用。
 */

/** 强制修改密码页路径：当账号带有强制修改密码标记时，路由重定向逻辑将地址固定在此路径。 */
export const FORCE_CHANGE_PWD = '/force-change-pwd';

/** 自助修改密码页路径：用户在系统设置中主动进入修改密码时使用。 */
export const SELF_CHANGE_PWD = '/change-pwd';

/** 提取 /chat/:id 路径中的会话 ID；不匹配该模式的其他路径（含不带 ID 的 /chat）返回 null。 */
export function chatIdFromPath(pathname: string): string | null {
  const matched = matchPath('/chat/:id', pathname);
  return matched?.params.id ?? null;
}
