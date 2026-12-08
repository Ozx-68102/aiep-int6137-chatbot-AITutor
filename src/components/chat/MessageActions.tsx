import {
  Check,
  CircleAlert,
  CircleStop,
  Copy,
  Pencil,
  RotateCcw,
  ThumbsDown,
  ThumbsUp,
} from 'lucide-react';
import {useEffect, useRef, useState} from 'react';
import type {FeedbackValue} from '../../api/feedback.ts';
import type {Message} from '../../type/chat.ts';
import {copyableText} from './message-body.ts';

/**
 * 消息气泡下方的操作与状态脚注栏：固定预留最小高度（min-h-8），避免悬停按钮显隐时引起垂直布局跳动。
 * 调用方将消息气泡与脚注包裹在同一 .group 容器内，悬停类操作按钮通过 group-hover 与 focus-within 平滑显现。
 *
 * 常驻内容：生成失败或已停止轮次（failed / aborted）的状态说明与重试按钮，始终保持可见且不可关闭，为用户提供恢复入口。
 * 悬停操作行：包含编辑（仅最后一轮用户提问可见）、复制、点赞与点踩（展示规则见 docs/MESSAGE_ACTIONS.md）。
 * 正在等待首字响应的加载气泡（ThinkingBubble）不挂载此脚注组件。
 *
 * 点赞与点踩状态持久化于后端 message 表并随会话消息列表加载，切换会话或刷新页面后状态保持不变；
 * 已提交点赞或点踩的回答常驻显示操作行，不随鼠标移出而隐藏。
 */
export function MessageActions({
  message,
  failedText,
  stoppedText,
  retryLabel,
  entering = false,
  retryBusy = false,
  onRetry,
  onAnimationEnd,
  canEdit = false,
  editLabel,
  onEdit,
  copyLabel,
  copiedLabel,
  canFeedback = false,
  likeLabel,
  dislikeLabel,
  onFeedback,
}: {
  message: Message;
  /** 失败轮次的状态提示文案（对应 i18n replyInterrupted）。 */
  failedText: string;
  /** 已中止轮次的状态提示文案（对应 i18n replyStopped）。 */
  stoppedText: string;
  retryLabel: string;
  entering?: boolean;
  /** 当前会话存在进行中的轮次（pending）时禁用重试按钮，因服务端同一会话同一时刻仅允许执行一轮对话。 */
  retryBusy?: boolean;
  onRetry: (turnId: string) => void;
  onAnimationEnd?: () => void;
  /** 是否允许展示编辑按钮（仅限最后一轮用户提问，见 docs/MESSAGE_ACTIONS.md）。 */
  canEdit?: boolean;
  /** 编辑按钮悬停提示与无障碍标签文案（对应 i18n edit）。 */
  editLabel?: string;
  onEdit?: (() => void) | undefined;
  /** 复制按钮的文案（对应 i18n copy / copied）。 */
  copyLabel: string;
  copiedLabel: string;
  /** 当前状态是否允许点赞与点踩（流式输出期间传入 false）。 */
  canFeedback?: boolean;
  /** 点赞按钮文案（对应 i18n like）。 */
  likeLabel?: string;
  /** 点踩按钮文案（对应 i18n dislike）。 */
  dislikeLabel?: string;
  /** 提交点赞或点踩反馈的回调；乐观更新与失败回滚由上层会话状态管理。 */
  onFeedback?: (turnId: string, feedback: FeedbackValue) => Promise<void>;
}) {
  const failed = message.failed === true;
  const stopped = message.aborted === true;
  const feedback: FeedbackValue = message.feedback ?? null;
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<number | null>(null);
  // 同一时间仅允许一个反馈请求处于进行中，请求期间忽略重复点击，避免并发回滚互相覆盖。
  const votingRef = useRef(false);
  // 重试按钮的本地加载状态：点击后立即禁用并展示加载指示器，防止连续点击。
  // 正常重试流程会随即移除当前旧消息并卸载本组件；若上层引擎未接管请求，则通过下方定时器自动复位按钮状态。
  const [retryClicked, setRetryClicked] = useState(false);
  useEffect(() => {
    if (!retryClicked) {
      return;
    }
    const timer = window.setTimeout(() => {
      setRetryClicked(false);
    }, 2000);
    return () => {
      window.clearTimeout(timer);
    };
  }, [retryClicked]);
  useEffect(
    () => () => {
      if (copyTimer.current !== null) {
        window.clearTimeout(copyTimer.current);
      }
    },
    [],
  );
  // 复制能力判定：带文字的用户提问复制原始文本（纯附件无文字提问不显示复制按钮）；正常完成的助手回答复制过滤掉内嵌图片与
  // echarts 图表代码块后的 Markdown 可见文本（见 message-body.ts 的 copyableText，不序列化渲染后的 DOM）；
  // 失败或已停止的助手回答不展示悬停操作区（见 docs/MESSAGE_ACTIONS.md）。
  const canCopy = message.role === 'user' ? message.text !== '' : !failed && !stopped;
  // 点赞与点踩仅在正常完成的助手回答且 message.turnId 存在时展示：失败或已停止的回答不提供评价，
  // 从上游历史回填的早期消息若缺少本地 turnId，无法映射至上游 responseChatItemId，因此隐藏反馈按钮。
  const showFeedback =
    canFeedback &&
    onFeedback !== undefined &&
    message.role === 'assistant' &&
    !failed &&
    !stopped &&
    message.turnId !== undefined;
  async function copyMessage() {
    try {
      await navigator.clipboard.writeText(
        message.role === 'assistant' ? copyableText(message.text) : message.text,
      );
    } catch {
      // 剪贴板 API 不可用或无权限时静默返回（HTTPS 与 localhost 环境下可正常调用）。
      return;
    }
    setCopied(true);
    if (copyTimer.current !== null) {
      window.clearTimeout(copyTimer.current);
    }
    // 1.5 秒后自动复位复制状态与按钮图标。
    copyTimer.current = window.setTimeout(() => {
      setCopied(false);
    }, 1500);
  }
  async function vote(next: 'good' | 'bad') {
    if (onFeedback === undefined || message.turnId === undefined || votingRef.current) {
      return;
    }
    // 再次点击当前已选中的反馈项时传入 null 以取消评价（对应上游接口清除该条反馈的语义）。
    const request: FeedbackValue = feedback === next ? null : next;
    votingRef.current = true;
    try {
      await onFeedback(message.turnId, request);
    } finally {
      votingRef.current = false;
    }
  }
  const showHoverRow = (canEdit && onEdit !== undefined) || canCopy || showFeedback;
  const hasFeedback = showFeedback && feedback !== null;
  return (
    <div className="chat-footer mt-2 flex min-h-8 flex-col gap-1" onAnimationEnd={onAnimationEnd}>
      {failed || stopped ? (
        <div
          className={
            entering
              ? 'flex animate-in items-center gap-2 fade-in duration-200'
              : 'flex items-center gap-2'
          }
        >
          {failed ? (
            <CircleAlert className="size-4 shrink-0 text-amber-500" aria-hidden="true" />
          ) : (
            <CircleStop className="size-4 shrink-0" aria-hidden="true" />
          )}
          <span className="text-sm text-stone-500">{failed ? failedText : stoppedText}</span>
          <button
            type="button"
            className="btn btn-sm btn-outline btn-neutral"
            disabled={retryBusy || retryClicked}
            onClick={() => {
              setRetryClicked(true);
              onRetry(message.turnId ?? '');
            }}
          >
            {retryClicked ? (
              <span className="loading loading-spinner loading-xs" aria-hidden="true" />
            ) : (
              <RotateCcw className="size-4" aria-hidden="true" />
            )}
            {retryLabel}
          </button>
        </div>
      ) : null}
      {/* 悬停操作行：鼠标悬停于外层 .group（含气泡与脚注）或内部获焦时显现；已有评价的回答常驻显示。 */}
      {showHoverRow ? (
        <div
          className={
            hasFeedback
              ? 'flex items-center gap-1 transition-opacity duration-150'
              : 'flex items-center gap-1 opacity-0 transition-opacity duration-150 group-hover:opacity-100 focus-within:opacity-100'
          }
        >
          {canEdit && onEdit !== undefined ? (
            <div className="tooltip tooltip-bottom" data-tip={editLabel}>
              <button
                type="button"
                className="btn btn-ghost btn-square btn-xs"
                aria-label={editLabel}
                onClick={onEdit}
              >
                <Pencil className="size-3.5" aria-hidden="true" />
              </button>
            </div>
          ) : null}
          {canCopy ? (
            <div className="tooltip tooltip-bottom" data-tip={copied ? copiedLabel : copyLabel}>
              <button
                type="button"
                className="btn btn-ghost btn-square btn-xs"
                aria-label={copied ? copiedLabel : copyLabel}
                onClick={() => {
                  void copyMessage();
                }}
              >
                {copied ? (
                  <Check className="size-3.5" aria-hidden="true" />
                ) : (
                  <Copy className="size-3.5" aria-hidden="true" />
                )}
              </button>
            </div>
          ) : null}
          {showFeedback ? (
            <>
              <div className="tooltip tooltip-bottom" data-tip={likeLabel}>
                <button
                  type="button"
                  className={
                    feedback === 'good'
                      ? 'btn btn-neutral btn-square btn-xs'
                      : 'btn btn-ghost btn-square btn-xs'
                  }
                  aria-label={likeLabel}
                  aria-pressed={feedback === 'good'}
                  onClick={() => {
                    void vote('good');
                  }}
                >
                  <ThumbsUp className="size-3.5" aria-hidden="true" />
                </button>
              </div>
              <div className="tooltip tooltip-bottom" data-tip={dislikeLabel}>
                <button
                  type="button"
                  className={
                    feedback === 'bad'
                      ? 'btn btn-neutral btn-square btn-xs'
                      : 'btn btn-ghost btn-square btn-xs'
                  }
                  aria-label={dislikeLabel}
                  aria-pressed={feedback === 'bad'}
                  onClick={() => {
                    void vote('bad');
                  }}
                >
                  <ThumbsDown className="size-3.5" aria-hidden="true" />
                </button>
              </div>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
