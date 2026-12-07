/**
 * 内嵌图片地址的安全校验与净化处理：仅允许 `data:image/svg+xml;base64,…` 格式的内嵌 SVG，
 * 拒绝一切外部链接及其他格式的 data URL。
 *
 * 校验与净化按「解码、XML 解析、DOMPurify 净化、剔除外部引用、重新编码」五步顺序执行：
 * 1. Base64 解码后的字节流必须为合法的 UTF-8 文本且不超过体积上限；
 * 2. 文本必须能按严格 XML 解析出命名空间正确的 `<svg>` 根元素；
 * 3. 使用 DOMPurify 的 SVG 配置集剔除脚本标签、事件处理器及危险元素；
 * 4. 进一步移除 DOMPurify 默认保留的外部资源引用（见 stripExternalReferences）；
 * 5. 将净化后的 SVG DOM 重新序列化并编码为新的 Base64 data URL，确保交付浏览器渲染的是净化后的结果。
 */

import DOMPurify from 'dompurify';

import type {MessageImage} from './image-marks.ts';

/** 解码后 SVG 文本的最大字节数上限。 */
const MAX_SVG_BYTES = 200 * 1024;

/** 允许的最大宽高比（宽 / 高），超出该比例的异常尺寸回退按 4:3 占位。 */
const MAX_ASPECT = 8;

/** 标准 SVG XML 命名空间。 */
const SVG_NS = 'http://www.w3.org/2000/svg';

/** 允许的 SVG Base64 data URL 格式正则。 */
const SVG_DATA_URL = /^data:image\/svg\+xml;base64,([A-Za-z0-9+/=]+)$/;

/** 尺寸缺失或校验失败时的默认回退宽高比例（4:3）。 */
const FALLBACK_WIDTH = 4;
const FALLBACK_HEIGHT = 3;

/**
 * 在浏览器环境使用 atob 解码 Base64 字符串；格式非法或解码后体积超出上限时返回 null。
 */
function decodeBase64(value: string): Uint8Array | null {
  if (value.length > MAX_SVG_BYTES * 2) {
    return null;
  }
  let binary: string;
  try {
    binary = atob(value);
  } catch {
    return null;
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  if (bytes.byteLength > MAX_SVG_BYTES) {
    return null;
  }
  return bytes;
}

/** 按严格 UTF-8 规则解码字节流（开启 fatal 选项），遇到非法字节序列时返回 null。 */
function decodeUtf8(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder('utf-8', {fatal: true}).decode(bytes);
  } catch {
    return null;
  }
}

/** 将字符串解析为有限正数；无法解析或非正数时返回 null。 */
function positive(value: string | null): number | null {
  if (value === null || value.trim() === '') {
    return null;
  }
  const parsed = Number.parseFloat(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return null;
  }
  return parsed;
}

/**
 * 从净化后的 SVG 根元素提取显示宽高比：优先读取 viewBox 画布尺寸，其次读取 width/height 属性；
 * 均缺失或宽高比超出合理上限时回退为 4:3 默认比例。
 */
function readRatio(svg: Element): {width: number; height: number} {
  const viewBox = svg.getAttribute('viewBox');
  if (viewBox !== null) {
    const parts = viewBox.trim().split(/[\s,]+/);
    if (parts.length === 4) {
      const width = positive(parts[2] ?? null);
      const height = positive(parts[3] ?? null);
      if (width !== null && height !== null && width / height <= MAX_ASPECT) {
        return {width, height};
      }
    }
  }
  const width = positive(svg.getAttribute('width'));
  const height = positive(svg.getAttribute('height'));
  if (width !== null && height !== null && width / height <= MAX_ASPECT) {
    return {width, height};
  }
  return {width: FALLBACK_WIDTH, height: FALLBACK_HEIGHT};
}

/**
 * 移除 SVG 节点树中残留的外部资源引用。
 *
 * DOMPurify 的 SVG 配置集默认允许 `<image href="…">` 与样式中的 `@import` / `url(…)`。
 * 虽然通过 `<img src="data:…">` 渲染 SVG 时现代浏览器已禁止加载外部子资源，此处仍显式移除所有非文档内锚点引用，
 * 仅保留指向当前 SVG 内部定义（以 `#` 开头，如渐变、裁剪路径）的局部引用。
 */
function stripExternalReferences(root: Element): void {
  const external = (value: string): boolean => {
    const trimmed = value.trim();
    if (trimmed === '' || trimmed.startsWith('#')) {
      return false;
    }
    // 除文档内 #id 锚点外，相对路径、绝对 URL 与嵌套 data URL 均视为外部资源予以移除。
    return true;
  };
  const walk = (element: Element): void => {
    for (const attribute of [...element.attributes]) {
      const value = attribute.value;
      const name = attribute.localName;
      if (name === 'href' || name === 'src') {
        if (external(value)) {
          element.removeAttributeNode(attribute);
        }
        continue;
      }
      // 拦截内联 style 属性中包含非局部锚点的 url(...) 引用。
      if (name === 'style' && /url\(\s*['"]?(?!#)/i.test(value)) {
        element.removeAttributeNode(attribute);
      }
    }
    if (element.localName === 'style' || element.localName === 'image') {
      const text = element.textContent ?? '';
      if (element.localName === 'image') {
        element.remove();
        return;
      }
      if (/@import|url\(\s*['"]?(?!#)/i.test(text)) {
        element.remove();
        return;
      }
    }
    for (const child of [...element.children]) {
      walk(child);
    }
  };
  walk(root);
}

/** 将净化后的 SVG 元素序列化并重新编码为 Base64 data URL。 */
function encodeSvg(svg: Element): string | null {
  const text = new XMLSerializer().serializeToString(svg);
  if (text === '') {
    return null;
  }
  const bytes = new TextEncoder().encode(text);
  if (bytes.byteLength > MAX_SVG_BYTES) {
    return null;
  }
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return `data:image/svg+xml;base64,${btoa(binary)}`;
}

/**
 * 解析并净化 SVG 文本为安全的 `<svg>` 元素；XML 解析失败、根元素非标准 `<svg>` 或净化后根节点丢失时返回 null。
 *
 * 先通过 DOMParser 按严格 XML 模式（image/svg+xml）校验结构合法性，避免依赖 HTML 容错解析。
 */
function parseAndSanitize(text: string): Element | null {
  const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
  if (doc.getElementsByTagName('parsererror').length > 0) {
    return null;
  }
  const root = doc.documentElement;
  if (root.namespaceURI !== SVG_NS || root.localName !== 'svg') {
    return null;
  }
  const cleaned = DOMPurify.sanitize(text, {
    USE_PROFILES: {svg: true, svgFilters: true},
    RETURN_DOM_FRAGMENT: true,
  });
  const element = cleaned.firstElementChild;
  if (element === null || element.namespaceURI !== SVG_NS || element.localName !== 'svg') {
    return null;
  }
  stripExternalReferences(element);
  return element;
}

/**
 * 校验并净化单条图片地址，返回可供 `<img src>` 安全使用的 data URL 及固有宽高比参数；
 * 未通过校验时返回空字符串 src，由调用方展示不可用提示。
 */
export function readImageSource(url: string): Omit<MessageImage, 'caption'> {
  const failed = {src: '', width: FALLBACK_WIDTH, height: FALLBACK_HEIGHT};
  const match = SVG_DATA_URL.exec(url);
  const encoded = match?.[1];
  if (encoded === undefined) {
    return failed;
  }
  const bytes = decodeBase64(encoded);
  if (bytes === null) {
    return failed;
  }
  const text = decodeUtf8(bytes);
  if (text === null) {
    return failed;
  }
  const svg = parseAndSanitize(text);
  if (svg === null) {
    return failed;
  }
  const src = encodeSvg(svg);
  if (src === null) {
    return failed;
  }
  return {src, ...readRatio(svg)};
}
