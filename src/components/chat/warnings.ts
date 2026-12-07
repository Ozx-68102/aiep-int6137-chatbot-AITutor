import type {SessionInvalid} from '../../hooks/use-auth-flow.ts';
import type {Messages} from '../../i18n/index.ts';
import type {WarningItem} from './WarningBox.tsx';

/**
 * 生成会话失效常驻警示横幅的提示文案：expired、password_changed 与 admin_reset 三种原因
 * 统一展示本地化的「会话已过期，请重新登录」文案（被管理员重置密码的账号重新登录后会进入强制修改密码拦截页，
 * 由该页顶部横幅提示初始或临时密码需先修改）。账号停用（disabled）为终态，展示独立的停用提示；
 * unknown 优先使用服务端推送的 message，缺失时回退为会话过期提示。
 */
export function sessionInvalidText(invalid: SessionInvalid, text: Messages): string {
  switch (invalid.reason) {
    case 'disabled':
      return text.accountDisabled;
    case 'unknown':
      return invalid.message ?? text.sessionExpired;
    case 'expired':
    case 'password_changed':
    case 'admin_reset':
    default:
      return text.sessionExpired;
  }
}

/**
 * 组装底部输入区分隔线上方的警示横幅列表（位于聊天滚动区与输入区之间的文档流内）：
 * 按优先级依次排列会话失效常驻提示、服务状态提示、全局操作错误提示及当前会话的可关闭提示。
 */
export function warningsFor({
  sessionInvalid,
  serviceNotice,
  notice,
  sessionWarning,
  activeId,
  text,
  onRelogin,
  onDismissSessionWarning,
}: {
  sessionInvalid: SessionInvalid | null;
  serviceNotice: string | null;
  notice: string | null;
  /** 绑定于特定会话的可关闭提示（来自 engine.sessionWarning），携带所属 sessionId。 */
  sessionWarning: {sessionId: string; text: string} | null;
  /** 当前激活会话的 id（active?.id），用于过滤仅属于当前会话的提示。 */
  activeId: string | undefined;
  text: Messages;
  onRelogin: () => void;
  onDismissSessionWarning: () => void;
}): WarningItem[] {
  const warnings: WarningItem[] = [];
  if (sessionInvalid !== null) {
    // 会话失效常驻提示（不可关闭）：disabled 为终态，使用 error 级别且不展示重新登录按钮；
    // 其余失效原因均使用 warning 级别并提供当前页「重新登录」操作按钮。
    // 样式遵循 docs/UI_WARNINGS.md，采用白底深色字，语义色仅体现在图标上。
    const terminal = sessionInvalid.reason === 'disabled';
    warnings.push({
      id: 'session-invalid',
      tone: terminal ? 'error' : 'warning',
      text: sessionInvalidText(sessionInvalid, text),
      ...(terminal
        ? {}
        : {
            action: {
              label: text.logInAgain,
              onClick: () => {
                onRelogin();
              },
            },
          }),
    });
  }
  if (serviceNotice !== null) {
    warnings.push({id: 'service', tone: 'warning', text: serviceNotice});
  }
  if (notice !== null) {
    warnings.push({id: 'notice', tone: 'error', text: notice});
  }
  if (sessionWarning !== null && sessionWarning.sessionId === activeId) {
    warnings.push({
      id: 'session',
      tone: 'warning',
      text: sessionWarning.text,
      onDismiss: () => {
        onDismissSessionWarning();
      },
    });
  }
  return warnings;
}
