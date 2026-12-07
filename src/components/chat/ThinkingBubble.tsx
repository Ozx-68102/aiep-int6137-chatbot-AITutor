import {bubbleClass} from './message-class.ts';

export function ThinkingBubble({
  entering,
  label,
  progress,
  onAnimationEnd,
}: {
  entering: boolean;
  label: string;
  /** 上游工作流当前执行的节点名称，仅作视觉展示，通过 aria-hidden 排除在屏幕阅读器播报之外。 */
  progress?: string | undefined;
  onAnimationEnd: () => void;
}) {
  const classes = bubbleClass('assistant', entering);
  return (
    <div className={classes.wrap}>
      <p
        className={classes.bubble}
        role="status"
        aria-label={label}
        onAnimationEnd={onAnimationEnd}
      >
        <span
          className="flex items-center gap-1 text-stone-400"
          aria-hidden="true"
          onAnimationEnd={(event) => event.stopPropagation()}
        >
          <span className="loading loading-dots" />
        </span>
        {progress ? (
          // 工作流节点进度仅作视觉展示：外层气泡带有 role="status"，属于 ARIA 实时区域（live region），
          // 此处设置 aria-hidden 以确保屏幕阅读器仅播报「正在思考」，避免随节点切换频繁打断播报。
          <span className="mt-1 block text-sm text-stone-400" aria-hidden="true">
            {progress}
          </span>
        ) : null}
      </p>
    </div>
  );
}
