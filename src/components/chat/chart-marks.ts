/**
 * ```echarts 图表代码块的 Unicode 私用区占位标记定义及 HAST 语法树还原插件。
 *
 * 处理流程与内嵌 SVG 图片一致（见 image-marks.ts）：message-body.ts 先将图表代码块替换为短占位标记，
 * 使打字机渐进播放仅推进正文而不逐字输出 JSON 配置；待文字播放完毕后，再将占位标记还原为图表节点。
 * 图表标记采用与图片标记不相交的私用区起始码位，两者互不干扰。
 *
 * 单个图表标记格式为 `\uE004` + 序号字符 + `\uE001`，独占一个段落。若渐进切片恰好停在标记中间，
 * 未闭合的残缺标记在语法树转换阶段直接剔除，避免私用区字符直接渲染到界面。
 */

/** 图表占位标记起始字符（Unicode 私用区，与 image-marks.ts 的 \uE000 至 \uE003 错开）。 */
const CHART_OPEN = '\uE004';
/** 占位标记结束字符，与图片标记共用同一码位。 */
const MARK_END = '\uE001';
/** 序号编码起始码位（私用区）。 */
const ID_BASE = 0xe100;

/** 生成指定序号的图表占位标记字符串。 */
export function chartMark(id: number): string {
  return `${CHART_OPEN}${String.fromCharCode(ID_BASE + id)}${MARK_END}`;
}

/** 单张图表的解析校验结果：通过时携带配置对象与无障碍描述，未通过时携带失败原因。 */
export type MessageChart =
  | {ok: true; key: string; option: Record<string, unknown>; label: string}
  | {ok: false; key: string; reason: string};

/** 图表渲染所需的本地化界面文案。 */
export type ChartLabels = {
  /** 配置未提供无障碍描述时的默认替代文本。 */
  chart: string;
  /** 图表配置未通过校验或渲染失败时的提示文本。 */
  unavailable: string;
};

/** 图表占位标记还原插件的参数。 */
export type ChartRenderOptions = {
  charts: readonly MessageChart[];
  /** 是否渲染图表：文字尚未播放完毕时为 false，隐藏占位段落。 */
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

/** 判断段落节点是否仅包含单个完整图表标记，命中时返回对应图表序号，否则返回 null。 */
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
 * 构造图表 HAST 节点：校验通过时生成带 data-chart-index 属性的 div 交由 MarkdownText 渲染；
 * 校验未通过时直接生成失败提示段落，不挂载图表组件。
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

/** 判断段落是否仅包含渐进切片截断产生的半截图表标记，命中时整段剔除以防显示私用区字符。 */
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
    // 文字尚未播放完毕或序号越界时移除该占位段落，避免留下空段落占用垂直间距。
    if (!options.showCharts || chart === undefined) {
      continue;
    }
    rebuilt.push(chartElement(chart, options));
  }
  parent.children = rebuilt;
}

/** rehype 插件：将消息中的图表占位段落转换为图表挂载容器或失败提示节点。 */
export function rehypeMessageCharts(options: ChartRenderOptions) {
  return (tree: unknown) => {
    const root = tree as {children?: HastNode[]};
    if (Array.isArray(root.children)) {
      transformChildren(root as {children: HastNode[]}, options);
    }
  };
}
