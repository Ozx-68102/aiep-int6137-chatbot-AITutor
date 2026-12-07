import {CircleCheck} from 'lucide-react';
import {useEffect, useRef, useState} from 'react';
import {createPortal} from 'react-dom';

const exitMs = 150;
const showMs = 3000;

export type ToastItem = {id: number; text: string};

/**
 * 操作成功后的短暂顶部轻提示浮层：用于重命名、删除会话等操作完成后关闭原弹窗时的成功状态反馈；
 * 操作失败提示不在该浮层展示，统一展示在原弹窗或输入区上方的警示区域。
 *
 * 挂载与消失均带过渡动画，到达展示时长后先播放淡出动画再卸载节点。
 *
 * 状态完全受控于父组件传入的 toast（{id, text} 或 null）：每次触发新提示时递增 id，
 * 通过 key={toast.id} 重建内部节点以重播进入动画并重新开始 3 秒倒计时，确保连续触发相同文案的提示也能独立展示。
 * lang 属性由父组件根据当前界面语言传入。
 *
 * 样式遵循 docs/UI_WARNINGS.md 规范，不使用 alert-success 整块背景色，保持白底深色文字，仅左侧图标使用成功语义色。
 */
export function Toast({
  toast,
  lang,
  onDismiss,
}: {
  toast: ToastItem | null;
  lang: string;
  onDismiss: () => void;
}) {
  // 记录当前正处于淡出阶段的 toast id，closing 状态由 closingId === id 派生计算：
  // 新提示（不同 id）到达时自动处于非淡出状态，无需在 useEffect 中同步重置布尔状态，避免级联渲染。
  const [closingId, setClosingId] = useState<number | null>(null);
  const dismissRef = useRef(onDismiss);
  const id = toast === null ? null : toast.id;
  const closing = id !== null && closingId === id;

  useEffect(() => {
    dismissRef.current = onDismiss;
  });

  // 新提示出现（id 变化）时启动 3 秒定时器，到期后标记该 id 进入淡出阶段。
  useEffect(() => {
    if (id === null) {
      return;
    }
    const timer = window.setTimeout(() => {
      setClosingId(id);
    }, showMs);
    return () => window.clearTimeout(timer);
  }, [id]);

  // 淡出阶段：待退出过渡动画播放完毕后通知父组件清空 toast 并卸载节点。
  // 同一回调内的状态更新由 React 自动批处理合并为一次渲染，避免卸载前闪现进入动画样式。
  useEffect(() => {
    if (!closing) {
      return;
    }
    const timer = window.setTimeout(() => {
      setClosingId(null);
      dismissRef.current();
    }, exitMs);
    return () => window.clearTimeout(timer);
  }, [closing]);

  if (toast === null) {
    return null;
  }

  return createPortal(
    <div className="pointer-events-none fixed top-6 left-1/2 z-[100] -translate-x-1/2 px-4">
      <div
        key={toast.id}
        className={
          closing
            ? 'alert m-0 bg-base-100 text-center shadow-lg animate-out fade-out zoom-out-95 duration-150'
            : 'alert m-0 bg-base-100 text-center shadow-lg animate-in fade-in zoom-in-95 duration-150'
        }
        role="status"
        lang={lang}
      >
        <CircleCheck className="size-5 shrink-0 text-success" aria-hidden="true" />
        <span>{toast.text}</span>
      </div>
    </div>,
    document.body,
  );
}
