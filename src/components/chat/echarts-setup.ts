/**
 * ECharts 的按需注册。
 *
 * 这个文件只被 EChartView.tsx 用动态 import 加载，echarts 因此成为独立的 chunk，
 * 不进首屏：没有图表的回答永远不会下载它。只注册 chart-config.ts 白名单里的图表类型
 * 和用到的组件，用 SVG 渲染器（矢量、缩放不糊，体积也比 canvas 小）。
 */

import {BarChart, LineChart, PieChart, ScatterChart} from 'echarts/charts';
import {
  AriaComponent,
  GridComponent,
  LegendComponent,
  TimelineComponent,
  TitleComponent,
  TooltipComponent,
} from 'echarts/components';
import {init, use as registerModules} from 'echarts/core';
import {SVGRenderer} from 'echarts/renderers';

// 别名：这是 ECharts 的注册函数，和 React 的 use 钩子无关，免得被钩子规则误判。
registerModules([
  BarChart,
  LineChart,
  PieChart,
  ScatterChart,
  AriaComponent,
  GridComponent,
  LegendComponent,
  TimelineComponent,
  TitleComponent,
  TooltipComponent,
  SVGRenderer,
]);

export {init};
