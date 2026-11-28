/**
 * ```echarts 围栏的占位标记，以及把标记变回图表的那一步语法树改写。
 *
 * 做法和内嵌 SVG 图片一致（见 image-marks.ts）：上游整块返回回答，message-body.ts
 * 先把围栏整段换成占位标记，打字机只播放正常文字，围栏里的 JSON 不会被逐字打出来；
 * 文字播完以后标记才变成图表。SVG 那套标记和改写一行没动，这里是另一套，用不同的
 * 私用区字符，两边互不干扰。
 *
 * 标记是 `\uE004` + 一个编号字符 + `\uE001`，独占一个段落。被截在半路（编号或结尾
 * 没到）就当它不存在，宁可少显示，也不让标记字符露出来。
 */

/** 图表标记的开头（私用区，不与 image-marks.ts 的 \uE000-\uE003 重合）。 */
const CHART_OPEN = '\uE004';
/** 标记的结尾，和图片标记共用同一个结尾字符。 */
const MARK_END = '\uE001';
/** 编号字符的起点，和图片标记同一段私用区。 */
const ID_BASE = 0xe100;

/** 图表占位标记。 */
export function chartMark(id: number): string {
  return `${CHART_OPEN}${String.fromCharCode(ID_BASE + id)}${MARK_END}`;
}

/** 校验过的一张图表：通过时有配置，没通过时有原因。 */
export type MessageChart =
  | {ok: true; key: string; option: Record<string, unknown>; label: string}
  | {ok: false; key: string; reason: string};

/** 渲染时要用的界面文案。 */
export type ChartLabels = {
  /** 没有读屏描述时用的替代文字。 */
  chart: string;
  /** 校验或渲染没通过时的提示。 */
  unavailable: string;
};

/** 改写时的参数。 */
export type ChartRenderOptions = {
  charts: readonly MessageChart[];
  /** 文字播完了没有：没播完什么都不显示，图表不提前出现。 */
  showCharts: boolean;
  labels: ChartLabels;
};

type HastNode = {type: string; [key: string]: unknown};
type HastElement = HastNode & {
  type: 'element';
  tagName: string;
  properties: Record<string, unknown>;
  children: HastNode[];
};

function isElement(node: HastNode): node is HastElement {
  return node.type === 'element' && Array.isArray((node as HastElement).children);
}

/** 这个段落是不是只装着一个图表标记；是的话返回编号。 */
function chartIdOf(node: HastElement): number | null {
  if (node.tagName !== 'p' || node.children.length !== 1) {
    return null;
  }
  const only = node.children[0];
  if (only === undefined || only.type !== 'text' || typeof only.value !== 'string') {
    return null;
  }
  const value = only.value.trim();
  if (value.length !== 3 || value[0] !== CHART_OPEN || value[2] !== MARK_END) {
    return null;
  }
  const id = value.charCodeAt(1) - ID_BASE;
  return id >= 0 && id < 0x100 ? id : null;
}

/**
 * 图表占位元素：带 data-chart-index 的 div，由 MarkdownText 的 div 组件按编号接手渲染；
 * 校验没通过的在这里直接给一行提示，不进组件。
 */
function chartElement(chart: MessageChart, options: ChartRenderOptions): HastElement {
  if (!chart.ok) {
    return {
      type: 'element',
      tagName: 'p',
      properties: {className: ['chat-chart-failed'], 'data-chart-key': chart.key},
      children: [{type: 'text', value: options.labels.unavailable}],
    };
  }
  return {
    type: 'element',
    tagName: 'div',
    properties: {
      'data-chart-index': options.charts.indexOf(chart),
    },
    children: [],
  };
}

/** 打字机停在标记中间时段落里只剩半截标记：整段不要，私用区字符不露到屏幕上。 */
function isHalfMark(node: HastElement): boolean {
  if (node.tagName !== 'p' || node.children.length !== 1) {
    return false;
  }
  const only = node.children[0];
  if (only === undefined || only.type !== 'text' || typeof only.value !== 'string') {
    return false;
  }
  const value = only.value.trim();
  return value.length > 0 && value.length < 3 && value[0] === CHART_OPEN;
}

function transformChildren(parent: {children: HastNode[]}, options: ChartRenderOptions): void {
  const rebuilt: HastNode[] = [];
  for (const child of parent.children) {
    if (!isElement(child)) {
      rebuilt.push(child);
      continue;
    }
    if (isHalfMark(child)) {
      continue;
    }
    const id = chartIdOf(child);
    if (id === null) {
      transformChildren(child, options);
      rebuilt.push(child);
      continue;
    }
    const chart = options.charts[id];
    // 文字还没播完，或者编号对不上：整段不要，免得留一个空段落占行距。
    if (!options.showCharts || chart === undefined) {
      continue;
    }
    rebuilt.push(chartElement(chart, options));
  }
  parent.children = rebuilt;
}

/** rehype 插件：把图表占位段落变成图表（或一行失败提示）。 */
export function rehypeMessageCharts(options: ChartRenderOptions) {
  return (tree: unknown) => {
    const root = tree as {children?: HastNode[]};
    if (Array.isArray(root.children)) {
      transformChildren(root as {children: HastNode[]}, options);
    }
  };
}
