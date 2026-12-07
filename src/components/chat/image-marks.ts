/**
 * 助手消息中内嵌 SVG 图片（`![说明](data:image/svg+xml;base64,…)`）的 Unicode 私用区占位标记及 HAST 语法树还原插件。
 *
 * 设计目的：内嵌图片地址包含数千字符的 Base64 数据，若直接对原始 Markdown 按字符切片渐进播放，会在界面上暴露未闭合的 Base64 字符串。
 * 因此在收到完整回答后，先将图片地址替换为短占位标记，使打字机仅渐进播放正文与图片说明文字；播放结束后再将标记还原为图片节点。
 *
 * 占位标记与序号均采用正常文本不会使用的 Unicode 私用区码位；当渐进切片停在标记中间时，残缺标记因缺少结尾符而被直接丢弃，不会误匹配其他图片。
 */

/** 占位标记起始字符：分别对应图片本体与图片说明文字。 */
const IMAGE_OPEN = '\uE000';
const CAPTION_OPEN = '\uE002';
/** 占位标记结束字符。 */
const MARK_END = '\uE001';
/** 图片说明文字的闭合字符。 */
export const CAPTION_CLOSE = '\uE003';
/** 序号编码起始码位（私用区，支持单条消息内最多 256 个标记）。 */
const ID_BASE = 0xe100;

/** 生成指定序号的图片占位标记字符串。 */
export function imageMark(id: number): string {
  return `${IMAGE_OPEN}${String.fromCharCode(ID_BASE + id)}${MARK_END}`;
}

/** 生成指定序号的图片说明起始标记字符串（闭合符为 CAPTION_CLOSE，说明文本不嵌套）。 */
export function captionMark(id: number): string {
  return `${CAPTION_OPEN}${String.fromCharCode(ID_BASE + id)}${MARK_END}`;
}

/** 剔除字符串中的全部私用区占位标记字符，供屏幕阅读器播报与错误边界纯文本降级使用。 */
export function stripMarkCharacters(text: string): string {
  // 同时剔除 chart-marks.ts 定义的图表占位起始字符 \ue004。
  return text.replace(/[\ue000-\ue004\ue100-\ue1ff]/g, '');
}

/**
 * 单张内嵌图片的渲染元数据：src 为校验并重新编码后的安全 data URL；
 * 未通过校验时 src 为空字符串，界面仅展示说明文字与不可用提示。
 */
export type MessageImage = {
  /** 图片说明文字（对应 Markdown 图片语法方括号内的 alt 文本），允许为空。 */
  caption: string;
  src: string;
  /** 从 SVG viewBox 或宽高属性提取的固有尺寸比例参数，用于自适应宽度下的高度占位。 */
  width: number;
  height: number;
};

/** 图片渲染所需的本地化界面文案。 */
export type ImageLabels = {
  /** 图片无说明文字时的默认替代文本。 */
  image: string;
  /** 图片未通过安全校验时的提示文本。 */
  unavailable: string;
};

/** 图片占位标记还原插件的参数。 */
export type ImageRenderOptions = {
  images: readonly MessageImage[];
  /** 是否渲染图片主体：文字尚未播放完毕时为 false（仅展示图片说明文字）。 */
  showImages: boolean;
  labels: ImageLabels;
};

type HastNode = {type: string; [key: string]: unknown};
type HastElement = HastNode & {
  type: 'element';
  tagName: string;
  properties: Record<string, unknown>;
  children: HastNode[];
};
type HastText = HastNode & {type: 'text'; value: string};

/** 文本按标记切分后的片段类型：普通文本、图片占位、说明起始或说明闭合。 */
type Segment =
  | {kind: 'text'; value: string}
  | {kind: 'image'; id: number}
  | {kind: 'caption-start'}
  | {kind: 'caption-end'};

function isElement(node: HastNode): node is HastElement {
  return node.type === 'element' && Array.isArray((node as HastElement).children);
}

function isText(node: HastNode): node is HastText {
  return node.type === 'text' && typeof node.value === 'string';
}

function textNode(value: string): HastText {
  return {type: 'text', value};
}

function element(
  tagName: string,
  properties: Record<string, unknown>,
  children: HastNode[],
): HastElement {
  return {type: 'element', tagName, properties, children};
}

/** 将序号编码字符还原为数组下标；非合法序号字符时返回 null。 */
function idOf(char: string | undefined): number | null {
  if (char === undefined) {
    return null;
  }
  const code = char.charCodeAt(0) - ID_BASE;
  return code >= 0 && code < 0x100 ? code : null;
}

/**
 * 将文本节点按私用区标记切分为结构化片段序列。
 *
 * 若遇到被渐进切片截断的未闭合标记，保留其前方的已完整文本并停止扫描后续半截标记，
 * 确保私用区控制字符不会被当作普通正文渲染。
 */
function splitMarks(value: string): Segment[] {
  const segments: Segment[] = [];
  let buffer = '';
  const flush = () => {
    if (buffer !== '') {
      segments.push({kind: 'text', value: buffer});
      buffer = '';
    }
  };
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (char === IMAGE_OPEN || char === CAPTION_OPEN) {
      const id = idOf(value[index + 1]);
      if (id === null || value[index + 2] !== MARK_END) {
        break;
      }
      flush();
      segments.push(char === IMAGE_OPEN ? {kind: 'image', id} : {kind: 'caption-start'});
      index += 2;
      continue;
    }
    if (char === CAPTION_CLOSE) {
      flush();
      segments.push({kind: 'caption-end'});
      continue;
    }
    buffer += char;
  }
  flush();
  return segments;
}

/** 构造图片 HAST 节点：文字未播放完毕时返回 null；通过校验时生成 img 节点，未通过时生成失败提示节点。 */
function imageElement(
  image: MessageImage | undefined,
  options: ImageRenderOptions,
): HastElement | null {
  if (!options.showImages || image === undefined) {
    return null;
  }
  if (image.src === '') {
    return element('span', {className: ['chat-image-failed']}, [
      textNode(options.labels.unavailable),
    ]);
  }
  return element(
    'img',
    {
      className: ['chat-image'],
      src: image.src,
      alt: image.caption === '' ? options.labels.image : image.caption,
      width: image.width,
      height: image.height,
      decoding: 'async',
    },
    [],
  );
}

function captionElement(children: HastNode[]): HastElement {
  return element('span', {className: ['chat-image-caption']}, children);
}

/** 判断节点是否为本插件生成的图片节点。 */
function isImageElement(node: HastNode): boolean {
  if (!isElement(node) || (node.tagName !== 'img' && node.tagName !== 'span')) {
    return false;
  }
  const className = node.properties.className;
  return Array.isArray(className) && className.some((name) => String(name) === 'chat-image');
}

function isCaptionElement(node: HastNode): boolean {
  if (!isElement(node) || node.tagName !== 'span') {
    return false;
  }
  const className = node.properties.className;
  return Array.isArray(className) && className.includes('chat-image-caption');
}

function isBlankNode(node: HastNode): boolean {
  return isText(node) && node.value.trim() === '';
}

/**
 * 当段落内仅包含单张图片及其说明文字时，将外层 `<p>` 提升为 `<figure>`（HTML 规范不允许 `<p>` 嵌套 `<figure>`），
 * 固定图片在上、`<figcaption>` 说明在下；若段落内同时混有其他正文文本，则保持行内结构不变。
 */
function promoteFigure(node: HastElement): HastElement {
  const meaningful = node.children.filter((child) => !isBlankNode(child));
  const image = meaningful.find((child) => isImageElement(child));
  const caption = meaningful.find((child) => isCaptionElement(child));
  if (
    image === undefined ||
    meaningful.length > 2 ||
    meaningful.some((child) => child !== image && child !== caption)
  ) {
    return node;
  }
  const children: HastNode[] = [image];
  if (caption !== undefined && isElement(caption)) {
    children.push(element('figcaption', {className: ['chat-image-caption']}, caption.children));
  }
  return element('figure', {className: ['chat-image-figure']}, children);
}

/** 将说明起始与说明闭合标记之间的子节点合并包裹为带说明样式的 span 节点。 */
function collectCaptions(nodes: HastNode[]): HastNode[] {
  const rebuilt: HastNode[] = [];
  let index = 0;
  while (index < nodes.length) {
    const child = nodes[index];
    if (child === undefined) {
      break;
    }
    if (child.type === 'caption-start') {
      const collected: HastNode[] = [];
      index += 1;
      while (index < nodes.length) {
        const inner = nodes[index];
        if (inner === undefined || inner.type === 'caption-end') {
          break;
        }
        collected.push(inner);
        index += 1;
      }
      if (index < nodes.length) {
        index += 1;
      }
      // 说明文字尚未进入当前切片范围时不生成空容器节点，避免提前占用行高。
      if (collected.length > 0) {
        rebuilt.push(captionElement(collected));
      }
      continue;
    }
    if (child.type === 'caption-end') {
      index += 1;
      continue;
    }
    rebuilt.push(child);
    index += 1;
  }
  return rebuilt;
}

/** 递归遍历 HAST 节点：切分标记、替换图片节点、归并说明文字并写回父节点的 children。 */
function transformChildren(parent: {children: HastNode[]}, options: ImageRenderOptions): void {
  const flat: HastNode[] = [];
  for (const child of parent.children) {
    if (isText(child)) {
      for (const segment of splitMarks(child.value)) {
        if (segment.kind === 'text') {
          flat.push(textNode(segment.value));
        } else if (segment.kind === 'image') {
          const rendered = imageElement(options.images[segment.id], options);
          if (rendered !== null) {
            flat.push(rendered);
          }
        } else if (segment.kind === 'caption-start') {
          flat.push({type: 'caption-start'});
        } else {
          flat.push({type: 'caption-end'});
        }
      }
      continue;
    }
    if (isElement(child)) {
      transformChildren(child, options);
    }
    flat.push(child);
  }

  parent.children = collectCaptions(flat)
    .map((child) => (isElement(child) && child.tagName === 'p' ? promoteFigure(child) : child))
    // 仅含图片标记而无说明文字的段落在文字播放期间子节点为空，需过滤剔除以避免在图片展示前产生多余的空行跳动。
    .filter((child) => !(isElement(child) && child.tagName === 'p' && child.children.length === 0));
}

/**
 * rehype 插件：将文本中的图片与说明占位标记还原为对应的 HAST 图片及说明节点。
 */
export function rehypeMessageImages(options: ImageRenderOptions) {
  return (tree: unknown) => {
    const root = tree as {children?: HastNode[]};
    if (Array.isArray(root.children)) {
      // 直接传入 root 节点引用，以便将转换后的子节点数组写回根节点的 children。
      transformChildren(root as {children: HastNode[]}, options);
    }
  };
}
