/**
 * 助手回答里 ```echarts 围栏的校验。
 *
 * 围栏里是一份 ECharts 配置（JSON）。它来自上游的模型输出，按不可信内容处理：
 *
 * 1. 必须是合法 JSON：JSON 里写不了函数，但 ECharts 有几个字段接受字符串模板或
 *    HTML（formatter、extraCssText、rich 里的 html 之类），所以下面还有一份拒绝名单；
 * 2. 大小、嵌套深度、节点总数都有上限，免得一份超大配置把页面卡住；
 * 3. 图表类型只认白名单里的几种，别的类型（地图、自定义绘制等）不加载也不画；
 * 4. 通过后才把配置交给 echarts。校验失败返回原因（只写原因和大小，不带配置原文）。
 *
 * 围栏识别在 message-body.ts，渲染在 EChartView.tsx，这里只管「这份配置能不能用」。
 */

/** 围栏内文本长度上限。现在的样本约 2.4KB。 */
export const MAX_CHART_CHARS = 64 * 1024;

/** 嵌套深度上限。 */
const MAX_DEPTH = 12;

/** 对象和数组节点总数上限。 */
const MAX_NODES = 20000;

/** 允许的 series.type。散点、柱、折线覆盖「把数量画出来」这类教学图。 */
const ALLOWED_SERIES_TYPES = new Set(['scatter', 'bar', 'line', 'pie']);

/**
 * 拒绝的键：这些字段在 ECharts 里会被当模板、HTML 或代码处理，或者能引用外部资源。
 * 命中任意一个整份配置都不用，而不是悄悄删掉后继续画：删掉会让图和上游的本意不一样。
 */
const FORBIDDEN_KEYS = new Set([
  'formatter',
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

/** symbol 用 `image://…` 或 `path://…` 会去加载外部图片或解析路径，一律不要。 */
const FORBIDDEN_STRING = /^(?:image|path):\/\//i;

type Json = null | boolean | number | string | Json[] | {[key: string]: Json};

/** 校验结果：通过给出配置对象，没通过给出原因。 */
export type ChartParseResult =
  | {ok: true; option: Record<string, unknown>}
  | {ok: false; reason: string};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 一路走下去检查拒绝名单、深度和节点数；发现问题返回原因，没问题返回 null。 */
function scan(root: Json): string | null {
  let nodes = 0;
  const stack: Array<{value: Json; depth: number}> = [{value: root, depth: 0}];
  while (stack.length > 0) {
    const item = stack.pop();
    if (item === undefined) {
      break;
    }
    const {value, depth} = item;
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
        stack.push({value: child, depth: depth + 1});
      }
      continue;
    }
    for (const [key, child] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(key)) {
        return `配置包含禁用字段：${key}`;
      }
      stack.push({value: child, depth: depth + 1});
    }
  }
  return null;
}

/** 收集 baseOption 和每一步 options 里的 series，检查图表类型。 */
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

/** 解析并校验围栏里的文本。 */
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
    // 引擎的报错会带出出错位置附近的配置原文（可能是学生的题目），原因里不放。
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
