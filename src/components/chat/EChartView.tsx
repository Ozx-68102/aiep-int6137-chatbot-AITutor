import {useEffect, useRef, useState} from 'react';
import {reportChartIssue} from './chart-debug.ts';

type EchartsModule = typeof import('./echarts-setup.ts');

// 模块级加载单例：ECharts 动态分包仅在首次渲染图表时按需加载一次；若加载失败则重置为 null，允许后续图表重试。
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
 * 单张 ECharts 图表渲染组件：接收已通过 chart-config.ts 校验的配置对象并挂载 SVG 图表。
 *
 * 若实例初始化或 setOption 抛出异常，组件就地降级为不可用提示文案，并通过 reportChartIssue
 * 向控制台输出诊断信息（调试级别开关见 chart-debug.ts），不影响整条消息其余内容的展示。
 */
export function EChartView({
  chartKey,
  option,
  label,
  unavailableLabel,
  onReady,
}: {
  /** 图表在所属消息内的唯一标识，用于控制台诊断日志去重。 */
  chartKey: string;
  option: Record<string, unknown>;
  /** 屏幕阅读器无障碍描述文本（配置中未提供时由调用方传入默认替代文本）。 */
  label: string;
  unavailableLabel: string;
  /** 图表完成初次渲染且尺寸确定后的回调，用于通知处于底部的滚动容器同步跟随。 */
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
          // 监听容器尺寸变化并自适应缩放图表。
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
