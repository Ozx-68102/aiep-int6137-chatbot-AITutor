import {type ReactNode, useEffect, useRef, useState} from 'react';
import {createPortal} from 'react-dom';

const exitMs = 150;

type Phase = 'closed' | 'open' | 'closing';

// 当前已打开弹窗的面板栈：当多个弹窗叠加打开（如重新登录弹窗覆盖在个人资料弹窗之上）时，
// 仅栈顶弹窗响应 Esc 关闭与 Tab 焦点循环限制（focus trap），避免键盘事件冲突。
const openPanels: HTMLElement[] = [];

// 页面背景滚动锁定引用计数：仅当最后一个弹窗关闭时才恢复 body 的 overflow 样式。
// 移动端 Safari 下 overflow: hidden 解锁后可能不保留原滚动位置，此处采用该轻量方案而不改写 body 为 position: fixed。
let bodyScrollLocks = 0;
let bodyOverflowBeforeLock = '';

// 面板内可聚焦元素的选择器；处于 inert 子树内（如收起状态的语言菜单）或
// 不可见（如隐藏的 file input）的元素不参与 Tab 顺序与焦点循环限制。
const focusableSelector = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

function focusableIn(panel: HTMLElement): HTMLElement[] {
  return Array.from(panel.querySelectorAll<HTMLElement>(focusableSelector)).filter(
    (element) => element.closest('[inert]') === null && element.getClientRects().length > 0,
  );
}

/**
 * 通用模态弹窗容器：提供遮罩层淡入淡出与面板缩放过渡动画。
 *
 * 关闭时先播放退出过渡动画，待动画结束后再卸载 DOM 节点。
 * 各业务弹窗仅负责内部内容；Esc 键关闭、点击遮罩层关闭、Tab 焦点循环限制（focus trap）、
 * 背景滚动锁定以及关闭后将焦点归还触发元素均在此处统一管理。
 */
export function Modal({
  open,
  titleId,
  panelClass,
  onClose,
  children,
}: {
  open: boolean;
  titleId: string;
  panelClass: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const [phase, setPhase] = useState<Phase>(open ? 'open' : 'closed');
  const [wasOpen, setWasOpen] = useState(open);
  const panelRef = useRef<HTMLDivElement>(null);

  // 在渲染阶段根据 open 变化同步过渡阶段状态：打开时立即进入 open 挂载，关闭时先进入 closing 播放退出动画。
  if (open !== wasOpen) {
    setWasOpen(open);
    setPhase(open ? 'open' : 'closing');
  }

  useEffect(() => {
    if (phase !== 'closing') {
      return;
    }
    const timer = window.setTimeout(() => {
      setPhase('closed');
    }, exitMs);
    return () => window.clearTimeout(timer);
  }, [phase]);

  // 弹窗打开时入栈、移入焦点并锁定背景滚动；关闭或卸载时出栈、解除滚动锁定并归还焦点。
  useEffect(() => {
    if (!open) {
      return;
    }
    const panel = panelRef.current;
    // 记录打开前的焦点触发元素（仅当当前焦点位于面板外部时有效）。若面板内带有 autofocus 的控件
    // 已先行获取焦点（如重新登录弹窗的用户名输入框），则无外部触发元素可记录，关闭时跳过焦点归还；
    // 若触发元素在弹窗关闭前已随视图卸载（isConnected 为 false），同样跳过归还。
    const active = document.activeElement;
    const trigger =
      active instanceof HTMLElement && panel !== null && !panel.contains(active) ? active : null;
    if (panel !== null) {
      openPanels.push(panel);
      // 初始焦点优先移至带 autofocus 的元素，其次为首个可聚焦元素；面板内无交互元素时回退聚焦面板容器自身（tabIndex=-1）。
      const target =
        panel.querySelector<HTMLElement>('[autofocus]') ?? focusableIn(panel).at(0) ?? panel;
      target.focus();
    }
    if (bodyScrollLocks === 0) {
      bodyOverflowBeforeLock = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
    }
    bodyScrollLocks += 1;
    return () => {
      if (panel !== null) {
        const index = openPanels.indexOf(panel);
        if (index >= 0) {
          openPanels.splice(index, 1);
        }
      }
      bodyScrollLocks -= 1;
      if (bodyScrollLocks === 0) {
        document.body.style.overflow = bodyOverflowBeforeLock;
      }
      if (trigger !== null && trigger.isConnected) {
        trigger.focus();
      }
    };
  }, [open]);

  // Esc 关闭与 Tab 焦点循环限制（focus trap）：仅由栈顶弹窗处理。
  useEffect(() => {
    if (!open) {
      return;
    }
    function onKey(event: KeyboardEvent) {
      const panel = panelRef.current;
      if (panel === null || openPanels.at(-1) !== panel) {
        return;
      }
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
        return;
      }
      if (event.key !== 'Tab') {
        return;
      }
      const items = focusableIn(panel);
      if (items.length === 0) {
        event.preventDefault();
        panel.focus();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      if (first === undefined || last === undefined) {
        // 上方已校验 items 非空，此处做类型收窄检查。
        return;
      }
      const current = document.activeElement;
      if (current === null || !panel.contains(current)) {
        // 若当前焦点位于面板外部，按 Tab 时将其移回面板内首个可聚焦元素。
        event.preventDefault();
        first.focus();
        return;
      }
      if (event.shiftKey && current === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && current === last) {
        event.preventDefault();
        first.focus();
      }
    }
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [open, onClose]);

  if (phase === 'closed') {
    return null;
  }

  return createPortal(
    <div
      className={
        phase === 'closing'
          ? 'fixed inset-0 z-50 flex items-center justify-center bg-stone-900/40 p-4 animate-out fade-out duration-150'
          : 'fixed inset-0 z-50 flex items-center justify-center bg-stone-900/40 p-4 animate-in fade-in duration-150'
      }
      onClick={onClose}
    >
      <div
        ref={panelRef}
        className={
          phase === 'closing'
            ? `modal-box relative flex flex-col scale-100 border border-base-300 opacity-100 animate-out fade-out zoom-out-95 duration-150 ${panelClass}`
            : `modal-box relative flex flex-col scale-100 border border-base-300 opacity-100 animate-in fade-in zoom-in-95 duration-150 ${panelClass}`
        }
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onClick={(event) => event.stopPropagation()}
      >
        {children}
      </div>
    </div>,
    document.body,
  );
}
