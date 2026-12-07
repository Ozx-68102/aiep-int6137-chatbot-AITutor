import {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {stripMarkCharacters} from './image-marks.ts';
import {MarkdownText} from './MarkdownText.tsx';
import {splitMessageBody} from './message-body.ts';

// 渐进播放定时器的步进间隔：取 60ms，按固定步长分块推进文本展示并限制重渲染频率
// （设计依据见 docs/CHAT_STREAM_PROTOCOL.md）。
const TICK_MS = 60;

// 模块级已播放消息 id 集合：确保每条消息在单次页面生命周期内最多播放一次；
// 切换会话导致 ChatMain 重新挂载后切回时不会重复播放。集合仅保存在内存中，页面刷新后恢复的历史消息直接完整展示。
const everStarted = new Set<string>();

function prefersReducedMotion(): boolean {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * 计算渐进播放的总步进次数：目标总时长按 clamp(文本长度 * 15ms, 1000ms, 3000ms) 计算
 * （短文本不少于 1 秒，长文本上限 3 秒以自适应加快推进速度），再除以 60ms 周期间隔并限制在 [17, 50] 区间内。
 * 每一步推进的字符数为 ceil(当前全文长度 / 总步进次数)，在每次定时回调中按最新文本长度动态计算，
 * 以便在上游分块追加文本时仍能在预期步数内完成展示。
 *
 * 总步进次数上限为 50，对应单条消息播放过程中 MarkdownText 重新解析的最大次数，将累计解析开销控制在轻量范围内。
 */
function tickCount(length: number): number {
  const durationMs = Math.min(3000, Math.max(1000, length * 15));
  return Math.min(50, Math.max(17, Math.round(durationMs / TICK_MS)));
}

/**
 * 打字机渐进播放组件：在上游完整返回当前轮次回答后，将新到达的回答按时间步进渐进渲染至界面
 * （协议背景见 docs/CHAT_STREAM_PROTOCOL.md）。
 *
 * 渐进播放仅作用于视觉层：会话状态中的 message.text 始终保存完整文本，复制操作与错误边界降级均直接读取全文。
 * 播放期间视觉渐进层标记为 aria-hidden，同时挂载一个 sr-only 完整纯文本节点供屏幕阅读器一次性读取；
 * 播放结束后移除双层包装，恢复为常规单棵 MarkdownText 节点。
 *
 * 内嵌图片与图表处理：内嵌 SVG 图片包含数千字符的 Base64 编码，```echarts 代码块包含完整 JSON 配置，
 * 均不适合按字符切片展示。组件先通过 message-body.ts（由 useMemo 缓存）将消息拆分为播放文本、图片列表与图表列表，
 * 将图片地址与图表代码块替换为短占位标记，仅对正文及图片说明文字执行渐进播放；待文字全部播放完毕后再渲染图片与图表。
 *
 * 当父组件撤销 present 标记（如用户点击停止、连接中断或轮次中止）时，由 props 直接派生退出播放态并立即展示全文；
 * 历史消息、刷新恢复或断线重连补回的消息不会进入 presentIds，挂载时即完整展示。
 */
export function TypewriterText({
  id,
  text,
  present,
  onEnd,
  onReveal,
  copyLabel,
  copiedLabel,
  imageLabel,
  imageUnavailableLabel,
  chartLabel,
  chartUnavailableLabel,
}: {
  /** 消息唯一标识，用于保证单条消息最多渐进播放一次。 */
  id: string;
  /** 消息完整文本；兼容流式分块追加场景，播放期间每次步进均按最新文本长度重新计算步长。 */
  text: string;
  /** 父组件传入的播放许可标记（对应轮次引擎的 presentIds）。 */
  present: boolean;
  /** 播放完成或中止时的幂等回调，通知父组件将当前消息 id 移出播放集合。 */
  onEnd: (id: string) => void;
  /** 每次步进更新引起内容高度变化后的回调，供处于底部的滚动容器同步跟随。 */
  onReveal: () => void;
  copyLabel: string;
  copiedLabel: string;
  /** 图片无说明文字时的无障碍替代文本（对应 i18n image）。 */
  imageLabel: string;
  /** 图片未通过安全校验时的提示文本（对应 i18n imageUnavailable）。 */
  imageUnavailableLabel: string;
  /** 图表配置未包含无障碍描述时的默认替代文本（对应 i18n chart）。 */
  chartLabel: string;
  /** 图表配置校验未通过或渲染异常时的提示文本（对应 i18n chartUnavailable）。 */
  chartUnavailableLabel: string;
}) {
  // 按 text 缓存消息拆分结果，将内嵌图片地址与图表配置排除在渐进切片范围之外；
  // 若流式分块导致 text 更新则同步重新拆分。
  const body = useMemo(() => splitMessageBody(text), [text]);

  // 仅在首次挂载时判定是否启动播放：需同时满足允许播放（present）、未曾播放过且系统未开启减弱动态效果。
  // 后续重渲染不再重新求值，滚动或切换标签页不会触发重播。
  // 若挂载后 present 与 running 未对齐，下方的清理 useEffect 会立即调用 onEnd 收敛为完整展示。
  const [running, setRunning] = useState(
    () => present && !everStarted.has(id) && !prefersReducedMotion(),
  );
  const [revealed, setRevealed] = useState(0);
  const revealedRef = useRef(0);
  const timerRef = useRef<number | null>(null);
  // 在 useEffect 中将最新状态同步至 ref，供定时器回调跨渲染周期读取（避免渲染期间写 ref）。
  // 播放总长度基于已剔除图片地址与图表 JSON 的 playText 计算。
  const textRef = useRef(body.playText);
  const onEndRef = useRef(onEnd);
  const onRevealRef = useRef(onReveal);
  useEffect(() => {
    textRef.current = body.playText;
    onEndRef.current = onEnd;
    onRevealRef.current = onReveal;
  });

  // 实际播放状态由本地 running 与父组件 present 共同决定：当父组件因停止或断流将 present 置为 false 时，
  // 当次渲染立即切换为完整展示，定时器随后在 useEffect 清理函数中销毁。
  const presenting = running && present;

  function stopTimer() {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }

  // 渐进播放定时器：字符切片推进与完成收尾均在 setInterval 回调内执行，不在 useEffect 主体内同步调用 setState。
  // React StrictMode 开发环境下重新执行挂载与清理时，进度保存在 revealed 状态与 ref 中，可从当前位置继续推进而不重置。
  useEffect(() => {
    if (!presenting) {
      return;
    }
    everStarted.add(id);
    timerRef.current = window.setInterval(() => {
      const full = textRef.current;
      const step = Math.max(1, Math.ceil(full.length / tickCount(full.length)));
      const next = Math.min(full.length, revealedRef.current + step);
      revealedRef.current = next;
      setRevealed(next);
      if (next >= full.length) {
        // 推进至当前全文末尾后停止定时器并通知父组件移出播放集合；此后若文本仍有追加则直接完整展示，不再二次启动播放。
        stopTimer();
        setRunning(false);
        onEndRef.current(id);
      }
    }, TICK_MS);
    return () => {
      stopTimer();
    };
  }, [presenting, id]);

  // 图片或图表渲染完成引起高度变化时同样通知滚动容器跟随；通过 ref 保持传给 MarkdownText 的回调引用稳定，
  // 避免 MarkdownText 内部的 useMemo 组件映射表因函数引用变化而重复构建。
  const onRevealLatest = useRef(onReveal);
  useEffect(() => {
    onRevealLatest.current = onReveal;
  });
  const handleImageLoad = useCallback(() => {
    onRevealLatest.current();
  }, []);

  // 每次步进更新高度后通知外层滚动容器保持底部跟随（此时外层消息列表引用未变，外层 useEffect 不会触发）。
  useEffect(() => {
    if (!presenting) {
      return;
    }
    onRevealRef.current();
  }, [revealed, presenting]);

  // 若父组件仍保留 present 标记但当前实例未处于播放态（如切换会话后重新挂载、开启减弱动态效果或刚结束播放），
  // 统一调用幂等的 onEnd 将该消息 id 移出轮次引擎的播放集合。
  useEffect(() => {
    if (present && !presenting) {
      onEndRef.current(id);
    }
  }, [present, presenting, id]);

  if (!presenting) {
    // 非渐进播放态（历史消息、刷新恢复、开启减弱动态效果或当前轮次已播放完毕）：完整渲染正文、内嵌图片与图表。
    return (
      <MarkdownText
        text={body.playText}
        copyLabel={copyLabel}
        copiedLabel={copiedLabel}
        images={body.images}
        showImages
        imageLabel={imageLabel}
        imageUnavailableLabel={imageUnavailableLabel}
        onImageLoad={handleImageLoad}
        charts={body.charts}
        showCharts
        chartLabel={chartLabel}
        chartUnavailableLabel={chartUnavailableLabel}
        onChartReady={handleImageLoad}
      />
    );
  }
  return (
    <>
      {/* 视觉渐进渲染层：对屏幕阅读器隐藏（aria-hidden），仅按 revealed 长度切片渲染正文与图片说明；
          内嵌图片与图表主体待文字播放结束（presenting 变为 false）后再展示。 */}
      <div aria-hidden="true">
        <MarkdownText
          text={body.playText.slice(0, revealed)}
          copyLabel={copyLabel}
          copiedLabel={copiedLabel}
          images={body.images}
          showImages={false}
          imageLabel={imageLabel}
          imageUnavailableLabel={imageUnavailableLabel}
          onImageLoad={handleImageLoad}
          charts={body.charts}
          showCharts={false}
          chartLabel={chartLabel}
          chartUnavailableLabel={chartUnavailableLabel}
          onChartReady={handleImageLoad}
        />
      </div>
      {/* 屏幕阅读器全文层：播放期间一次性提供剔除私有区占位标记后的正文与图片说明，避免逐字打断播报或读出 Base64 编码；
          播放结束后卸载该节点，恢复常规 DOM 结构。 */}
      <span className="sr-only">{stripMarkCharacters(body.playText)}</span>
    </>
  );
}
