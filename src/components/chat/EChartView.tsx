import {useEffect, useRef, useState} from 'react';
import {reportChartIssue} from './chart-debug.ts';

type EchartsModule = typeof import('./echarts-setup.ts');

// 模块级单例：echarts 的 chunk 最多加载一次，第一张图表渲染时才触发。加载失败把单例
// 放回 null，下一张图表再试。
let echartsPromise: Promise<EchartsModule> | null = null;

function loadEcharts(): Promise<EchartsModule> {
  if (echartsPromise === null) {
    echartsPromise = import('./echarts-setup.ts').catch((error: unknown) => {
      echartsPromise = null;
      throw error;
    });
  }
  return echartsPromise;
}

/**
 * 一张 ECharts 图表。配置已经在 chart-config.ts 里校验过，这里只负责画。
 *
 * 初始化或 setOption 抛错时不让整条回答崩溃：显示一行提示，原因走 reportChartIssue
 * 输出到控制台（debug 开关见 chart-debug.ts）。
 */
export function EChartView({
  chartKey,
  option,
  label,
  unavailableLabel,
  onReady,
}: {
  /** 这张图在消息里的唯一标识，用来给控制台输出去重。 */
  chartKey: string;
  option: Record<string, unknown>;
  /** 读屏描述，可能为空（此时由调用方给的替代文字顶上）。 */
  label: string;
  unavailableLabel: string;
  /** 图画出来、高度确定之后：滚动容器贴底时靠它继续跟随。 */
  onReady?: () => void;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [failed, setFailed] = useState(false);
  const onReadyRef = useRef(onReady);
  useEffect(() => {
    onReadyRef.current = onReady;
  });

  useEffect(() => {
    const host = hostRef.current;
    if (host === null) {
      return;
    }
    let disposed = false;
    let dispose: (() => void) | null = null;
    loadEcharts().then(
      (echarts) => {
        if (disposed) {
          return;
        }
        try {
          const chart = echarts.init(host, undefined, {renderer: 'svg'});
          // 窗口或气泡宽度变了跟着缩放。
          const observer = new ResizeObserver(() => {
            chart.resize();
          });
          observer.observe(host);
          dispose = () => {
            observer.disconnect();
            chart.dispose();
          };
          chart.setOption(option);
          onReadyRef.current?.();
        } catch (error) {
          reportChartIssue(chartKey, 'ECharts 实例初始化或配置应用异常', error);
          setFailed(true);
        }
      },
      (error: unknown) => {
        reportChartIssue(chartKey, 'ECharts 模块加载失败', error);
        setFailed(true);
      },
    );
    return () => {
      disposed = true;
      dispose?.();
    };
  }, [chartKey, option]);

  if (failed) {
    return <p className="chat-chart-failed">{unavailableLabel}</p>;
  }
  return <div ref={hostRef} className="chat-chart" role="img" aria-label={label} />;
}
