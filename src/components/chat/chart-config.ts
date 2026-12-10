/**
 * 助手消息中 ```echarts 代码块配置的解析与安全校验。
 *
 * 代码块内容来自上游模型输出的 ECharts JSON 配置，按不可信输入执行严格校验：
 * 1. 必须为合法的 JSON 对象（天然排除可执行函数），并额外拦截支持字符串模板、内联 HTML 或外部资源引用的高风险字段；
 * 2. 限制原始文本长度、嵌套深度与对象/数组节点总数，防止超大配置阻塞主线程；
 * 3. series.type 仅放行已按需注册的图表类型白名单（散点图、柱状图、折线图、饼图）；
 * 4. 全部校验通过后才交付 ECharts 渲染；未通过时返回脱敏的失败原因（仅含规则说明与尺寸统计，不附带配置原文）。
 *
 * 代码块提取位于 message-body.ts，图表挂载渲染位于 EChartView.tsx，本模块专注于配置合法性与安全性校验。
 */

/** 单个图表配置代码块的最大字符数上限。 */
export const MAX_CHART_CHARS = 64 * 1024;

/** 配置对象的最大嵌套深度上限。 */
const MAX_DEPTH = 12;

/** 配置中对象与数组节点的总数上限。 */
const MAX_NODES = 20000;

/** 允许渲染的 series.type 白名单，覆盖常见教学数据图表类型。 */
const ALLOWED_SERIES_TYPES = new Set(['scatter', 'bar', 'line', 'pie']);

/**
 * 禁用的配置字段集合：此类字段在 ECharts 中可能被解析为内联样式/HTML、自定义渲染逻辑、函数回调或外部链接。
 * 只要命中任一禁用字段即整份拒绝渲染，避免静默裁剪字段导致渲染结果偏离原始数据语义。
 *
 * 注：`formatter` 按所在位置区分校验——SVG 渲染器下画布内的标签 `formatter`（如坐标轴、数据标签、`markLine` 标签）
 * 仅生成 SVG `<text>` 纯文本节点，允许使用字符串；唯独 `tooltip` 子树下的 `formatter` 与 `content` 在默认 HTML 渲染模式下
 * 会直接写入悬浮框 DOM 的 `innerHTML`，在下方 `scan` 中单独拦截。`valueFormatter` 在 ECharts 中仅接受函数，保留在全局禁用集合中。
 */
const FORBIDDEN_KEYS = new Set([
  'valueFormatter',
  'extraCssText',
  'renderItem',
  'rich',
  'link',
  'sublink',
  'backgroundImage',
  'graphic',
  'toolbox',
]);

/** `tooltip` 子树下额外禁用的字段集合，阻断 `TooltipHTMLContent` 的 `innerHTML` 注入路径。 */
const FORBIDDEN_TOOLTIP_KEYS = new Set(['formatter', 'content']);

/** 拦截以 `image://` 或 `path://` 开头的字符串值，禁止加载外部图片或解析自定义矢量路径。 */
const FORBIDDEN_STRING = /^(?:image|path):\/\//i;

type Json = null | boolean | number | string | Json[] | {[key: string]: Json};

/** 图表配置校验结果：通过时返回配置对象，未通过时返回失败原因说明。 */
export type ChartParseResult =
  | {ok: true; option: Record<string, unknown>}
  | {ok: false; reason: string};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 深度优先遍历配置树，检查禁用字段、外部资源协议、嵌套深度及节点总数；违规时返回原因说明，合规返回 null。 */
function scan(root: Json): string | null {
  let nodes = 0;
  const stack: Array<{value: Json; depth: number; inTooltip: boolean}> = [
    {value: root, depth: 0, inTooltip: false},
  ];
  while (stack.length > 0) {
    const item = stack.pop();
    if (item === undefined) {
      break;
    }
    const {value, depth, inTooltip} = item;
    if (typeof value === 'string') {
      if (FORBIDDEN_STRING.test(value)) {
        return '配置包含外部资源引用（image:// 或 path://）';
      }
      continue;
    }
    if (typeof value !== 'object' || value === null) {
      continue;
    }
    nodes += 1;
    if (nodes > MAX_NODES) {
      return `配置节点超过 ${MAX_NODES} 个`;
    }
    if (depth > MAX_DEPTH) {
      return `配置嵌套超过 ${MAX_DEPTH} 层`;
    }
    if (Array.isArray(value)) {
      for (const child of value) {
        stack.push({value: child, depth: depth + 1, inTooltip});
      }
      continue;
    }
    for (const [key, child] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(key)) {
        return `配置包含禁用字段：${key}`;
      }
      if (inTooltip && FORBIDDEN_TOOLTIP_KEYS.has(key)) {
        return `tooltip 配置包含禁用字段：${key}`;
      }
      if (key === 'formatter' && typeof child !== 'string') {
        return 'formatter 字段不是字符串';
      }
      stack.push({value: child, depth: depth + 1, inTooltip: inTooltip || key === 'tooltip'});
    }
  }
  return null;
}

/** 检查顶层配置、baseOption 及时间轴 options 中所有 series 的图表类型是否在白名单内。 */
function seriesTypeProblem(option: Record<string, unknown>): string | null {
  const groups: unknown[] = [option];
  if (isRecord(option.baseOption)) {
    groups.push(option.baseOption);
  }
  if (Array.isArray(option.options)) {
    groups.push(...option.options);
  }
  for (const group of groups) {
    if (!isRecord(group)) {
      continue;
    }
    const series = group.series;
    const list = Array.isArray(series) ? series : series === undefined ? [] : [series];
    for (const entry of list) {
      if (!isRecord(entry) || entry.type === undefined) {
        continue;
      }
      if (typeof entry.type !== 'string') {
        return 'series.type 字段不是字符串';
      }
      if (!ALLOWED_SERIES_TYPES.has(entry.type)) {
        return `不支持的图表类型：${entry.type.slice(0, 30)}`;
      }
    }
  }
  return null;
}

/** 解析并校验 ```echarts 代码块内的 JSON 配置文本。 */
export function parseChartConfig(source: string): ChartParseResult {
  const text = source.trim();
  if (text === '') {
    return {ok: false, reason: '图表配置代码块为空'};
  }
  if (text.length > MAX_CHART_CHARS) {
    return {ok: false, reason: `配置长度（${text.length} 字符）超出上限 ${MAX_CHART_CHARS}`};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // JSON.parse 原生异常消息可能包含配置原文片段（涉及用户输入内容），此处仅返回固定错误说明。
    return {ok: false, reason: '配置不是合法的 JSON'};
  }
  if (!isRecord(parsed)) {
    return {ok: false, reason: '配置根节点不是 JSON 对象'};
  }
  const problem = scan(parsed as Json) ?? seriesTypeProblem(parsed);
  if (problem !== null) {
    return {ok: false, reason: problem};
  }
  return {ok: true, option: parsed};
}
