/**
 * ECharts 模块按需注册入口。
 *
 * 本模块仅由 EChartView.tsx 通过动态 import 按需加载，构建时拆分为独立分包，不计入首屏主包。
 * 仅注册 chart-config.ts 白名单允许的四种图表类型、配套坐标系组件与 SVG 渲染器（矢量缩放清晰且包体积较小）。
 */

import {BarChart, LineChart, PieChart, ScatterChart} from 'echarts/charts';
import {
  AriaComponent,
  GridComponent,
  LegendComponent,
  MarkLineComponent,
  TimelineComponent,
  TitleComponent,
  TooltipComponent,
} from 'echarts/components';
import {init, use as registerModules} from 'echarts/core';
import {SVGRenderer} from 'echarts/renderers';

// 将 ECharts 的 use 注册函数重命名为 registerModules，避免被 lint 规则误判为 React Hook。
registerModules([
  BarChart,
  LineChart,
  PieChart,
  ScatterChart,
  AriaComponent,
  GridComponent,
  LegendComponent,
  MarkLineComponent,
  TimelineComponent,
  TitleComponent,
  TooltipComponent,
  SVGRenderer,
]);

export {init};
