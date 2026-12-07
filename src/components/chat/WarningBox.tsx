import {CircleAlert, TriangleAlert, X} from 'lucide-react';

export type WarningTone = 'error' | 'warning';

export type WarningAction = {
  label: string;
  onClick: () => void;
};

export type WarningItem = {
  id: string;
  tone: WarningTone;
  text: string;
  onDismiss?: () => void;
  /** 常驻警示横幅可选配的操作按钮（如会话过期后的「重新登录」），采用中性描边样式。 */
  action?: WarningAction;
};

/**
 * 底部输入区分隔线上方的会话级警示横幅：作为聊天滚动区与输入区之间的文档流内节点，
 * 展开时缩减滚动区高度而不遮挡消息内容，多条提示纵向排列。用于展示会话与全局级提示，
 * 包括服务连接异常、会话已有进行中的回答、停止生成请求失败、会话失效及其他操作错误；
 * 单轮对话的生成失败或已停止状态则在对应消息气泡下方的脚注中展示（见 docs/MESSAGE_ACTIONS.md）。
 *
 * 样式遵循 docs/UI_WARNINGS.md 规范，固定采用白底深色文字，仅通过左侧图标颜色区分严重程度。
 */
export function WarningBox({
  tone,
  text,
  dismissLabel,
  onDismiss,
  action,
}: {
  tone: WarningTone;
  text: string;
  dismissLabel: string;
  onDismiss?: (() => void) | undefined;
  action?: WarningAction | undefined;
}) {
  return (
    <div className="alert mb-3 bg-base-100" role={tone === 'error' ? 'alert' : 'status'}>
      {tone === 'error' ? (
        <CircleAlert className="size-5 shrink-0 text-error" aria-hidden="true" />
      ) : (
        <TriangleAlert className="size-5 shrink-0 text-warning" aria-hidden="true" />
      )}
      <span className="min-w-0 flex-1 wrap-break-word">{text}</span>
      {action === undefined ? null : (
        <button
          type="button"
          className="btn btn-sm btn-outline btn-neutral ml-auto shrink-0"
          onClick={action.onClick}
        >
          {action.label}
        </button>
      )}
      {onDismiss === undefined ? null : (
        <button
          type="button"
          className="btn btn-ghost btn-square btn-xs ml-auto shrink-0"
          aria-label={dismissLabel}
          title={dismissLabel}
          onClick={onDismiss}
        >
          <X aria-hidden="true" size={16} />
        </button>
      )}
    </div>
  );
}
