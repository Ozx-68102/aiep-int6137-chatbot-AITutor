/**
 * 助手消息正文预处理模块：将完整回答拆分为三部分结构化数据：
 * 1. 供打字机渐进播放的文本（playText），其中内嵌图片地址与 ```echarts 代码块均已替换为短占位标记，图片说明文字保留在原位随正文渐进展示；
 * 2. 已完成安全校验与净化的内嵌图片列表（images），在文字播放结束后还原为图片节点；
 * 3. 已完成配置校验的 ECharts 图表列表（charts），在文字播放结束后挂载渲染（标记定义见 chart-marks.ts，配置校验见 chart-config.ts）。
 *
 * 上游按整块方式返回回答（见 docs/CHAT_STREAM_PROTOCOL.md），因此本模块直接对完整消息文本做一次性解析拆分。
 *
 * 图片与图表代码块基于 unified / remark 抽象语法树识别，避免将普通示例代码块中的 `![…](…)` 误判为真实图片；
 * 替换时按语法树节点的字符偏移量切片拼接原文，保持其余 Markdown 文本原样不变。
 */

import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import remarkParse from 'remark-parse';
import {unified} from 'unified';

import {parseChartConfig} from './chart-config.ts';
import {reportChartIssue} from './chart-debug.ts';
import type {MessageChart} from './chart-marks.ts';
import {chartMark} from './chart-marks.ts';
import type {MessageImage} from './image-marks.ts';
import {CAPTION_CLOSE, captionMark, imageMark, stripMarkCharacters} from './image-marks.ts';
import {readImageSource} from './image-source.ts';

/** mdast 语法树节点的最小字段子集声明。 */
type MdNode = {
  type: string;
  position?: {start?: {offset?: number}; end?: {offset?: number}};
  children?: MdNode[];
  alt?: string | null;
  url?: string;
  lang?: string | null;
  value?: string;
};

/** 消息正文拆分后的结构化结果。 */
export type MessageBody = {
  /** 供打字机渐进播放的文本（内嵌图片与图表代码块已替换为占位标记）。 */
  playText: string;
  /** 按占位标记序号排列的内嵌图片列表。 */
  images: MessageImage[];
  /** 按占位标记序号排列的 ECharts 图表列表。 */
  charts: MessageChart[];
  /** 消息是否包含内嵌图片或图表（均不包含时 playText 与原始文本完全一致）。 */
  hasImages: boolean;
};

const processor = unified().use(remarkParse).use(remarkGfm).use(remarkMath);

/**
 * 按文档出现顺序收集语法树中的所有 image 节点与语言标识为 echarts 的围栏代码块节点
 * （无语言标识的缩进代码块不会被识别为图表）。
 */
function collectImages(node: MdNode, found: MdNode[]): void {
  if (node.type === 'image' || (node.type === 'code' && node.lang === 'echarts')) {
    found.push(node);
  }
  if (node.children !== undefined) {
    for (const child of node.children) {
      collectImages(child, found);
    }
  }
}

/**
 * 拆分单条助手消息文本，提取内嵌图片与 ECharts 图表配置并生成带占位标记的播放文本。
 *
 * 图片节点按「图片标记 + 说明起始标记 + 说明文本 + 说明闭合标记」顺序输出，使说明文本随正文渐进展示，
 * 图片本体待播放结束后再渲染；若图片无说明文本则省略说明标记对，避免生成空说明节点。
 */
export function splitMessageBody(text: string): MessageBody {
  const tree = processor.parse(text) as unknown as MdNode;
  const found: MdNode[] = [];
  collectImages(tree, found);
  if (found.length === 0) {
    return {playText: text, images: [], charts: [], hasImages: false};
  }

  const images: MessageImage[] = [];
  const charts: MessageChart[] = [];
  let playText = '';
  let cursor = 0;
  for (const node of found) {
    const start = node.position?.start?.offset;
    const end = node.position?.end?.offset;
    if (start === undefined || end === undefined) {
      continue;
    }
    playText += text.slice(cursor, start);
    if (node.type === 'code') {
      // 将包含首尾围栏符的整个图表代码块替换为独立段落占位标记，排除在渐进播放文本之外。
      const index = charts.length;
      charts.push(readChart(node.value ?? '', start, end));
      playText += `\n\n${chartMark(index)}\n\n`;
      cursor = end;
      continue;
    }
    const index = images.length;
    const caption = (node.alt ?? '').trim();
    const source = readImageSource(node.url ?? '');
    images.push({caption, ...source});
    playText += imageMark(index);
    if (caption !== '') {
      playText += `${captionMark(index)}${caption}${CAPTION_CLOSE}`;
    }
    // 保留图片节点之后的原始换行符以维持段落边界，游标移至图片节点末尾继续切片。
    cursor = end;
  }
  playText += text.slice(cursor);
  return {playText, images, charts, hasImages: true};
}

/**
 * 校验单个图表代码块的配置。使用代码块在原文中的起止偏移量构造稳定 key，
 * 供控制台诊断日志去重，避免重复渲染时重复打印同一条异常。
 */
function readChart(source: string, start: number, end: number): MessageChart {
  const key = `${start}:${end}`;
  const parsed = parseChartConfig(source);
  if (!parsed.ok) {
    reportChartIssue(`${key}:${source.length}`, parsed.reason);
    return {ok: false, key, reason: parsed.reason};
  }
  const aria = readAriaDescription(parsed.option);
  return {ok: true, key, option: parsed.option, label: aria};
}

/** 提取配置中的 aria.label.description 无障碍描述文本（截断至 300 字符），未提供时返回空字符串。 */
function readAriaDescription(option: Record<string, unknown>): string {
  const base = option.baseOption;
  const holder =
    typeof base === 'object' && base !== null ? (base as Record<string, unknown>) : option;
  const aria = holder.aria;
  if (typeof aria !== 'object' || aria === null) {
    return '';
  }
  const label = (aria as Record<string, unknown>).label;
  if (typeof label !== 'object' || label === null) {
    return '';
  }
  const description = (label as Record<string, unknown>).description;
  return typeof description === 'string' ? description.slice(0, 300) : '';
}

/**
 * 生成供消息复制按钮写入剪贴板的纯可见文本：整段移除内嵌图片语法（含 alt 说明）与
 * ```echarts 图表代码块（含内部 JSON 配置），避免复制出冗长的 Base64 编码或原始配置数据。
 * 后续若新增其他非正文富媒体语法块，需同步在此处纳入过滤范围。
 *
 * 复用与 splitMessageBody 相同的 Markdown 语法树识别逻辑，确保普通代码示例中的 `![…](…)` 不会被误删；
 * 复制路径不重复执行图表配置校验与控制台日志输出。剔除媒体节点后将连续三个及以上换行折叠为标准双换行并去除首尾空白。
 */
export function copyableText(text: string): string {
  const tree = processor.parse(text) as unknown as MdNode;
  const found: MdNode[] = [];
  collectImages(tree, found);
  if (found.length === 0) {
    return text;
  }
  let result = '';
  let cursor = 0;
  for (const node of found) {
    const start = node.position?.start?.offset;
    const end = node.position?.end?.offset;
    if (start === undefined || end === undefined) {
      continue;
    }
    result += text.slice(cursor, start);
    cursor = end;
  }
  result += text.slice(cursor);
  return result.replace(/\n{3,}/g, '\n\n').trim();
}

/** 纯文本降级结果的容量限制缓存：在错误边界捕获异常惰性调用后缓存结果，避免降级态重渲染时重复解析。 */
const degradedCache = new Map<string, string>();
const DEGRADED_CACHE_LIMIT = 50;

/**
 * 生成 BubbleBoundary 捕获渲染异常并执行纯文本降级时的回退文本：
 * 先将内嵌图片与图表代码块替换为占位标记，再剥离全部私用区标记字符，
 * 仅保留正文与图片说明文字，避免在纯文本降级视图中直接展示长串 Base64 编码或原始图表 JSON。
 */
export function degradedText(text: string): string {
  const cached = degradedCache.get(text);
  if (cached !== undefined) {
    return cached;
  }
  const result = stripMarkCharacters(splitMessageBody(text).playText);
  if (degradedCache.size >= DEGRADED_CACHE_LIMIT) {
    const oldest = degradedCache.keys().next();
    if (!oldest.done) {
      degradedCache.delete(oldest.value);
    }
  }
  degradedCache.set(text, result);
  return result;
}
