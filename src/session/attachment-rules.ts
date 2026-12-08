import type {Messages} from '../i18n/index.ts';
import type {AttachmentKind, ChatAttachment, DraftAttachment} from '../type/chat.ts';

export type AttachmentDisplayItem = {
  key: string;
  name: string;
  kind: AttachmentKind;
  sizeBytes: number;
  thumbnailUrl: string | null;
  previewUrl: string | null;
  onRemove?: (() => void) | undefined;
};

/** 将已持久化附件转换为统一展示项。 */
export function displayFromSaved(
  item: ChatAttachment,
  onRemove?: () => void,
): AttachmentDisplayItem {
  return {
    key: `saved:${item.id}`,
    name: item.name,
    kind: item.kind,
    sizeBytes: item.sizeBytes,
    thumbnailUrl: item.thumbnailUrl,
    previewUrl: item.previewUrl,
    ...(onRemove !== undefined ? {onRemove} : {}),
  };
}

/** 将前端内存暂存附件转换为统一展示项。 */
export function displayFromDraft(
  item: DraftAttachment,
  onRemove?: () => void,
): AttachmentDisplayItem {
  return {
    key: `draft:${item.localId}`,
    name: item.name,
    kind: item.kind,
    sizeBytes: item.sizeBytes,
    thumbnailUrl: item.objectUrl,
    previewUrl: item.objectUrl,
    ...(onRemove !== undefined ? {onRemove} : {}),
  };
}

/** 单轮提问允许附加的最大文件数量（与上游 fileSelectConfig.maxFiles 一致）。 */
export const MAX_TURN_ATTACHMENTS = 3;

/** 单个文档或附件的最大体积（500 MB，与上游 maxSize 及 Nginx 600m 配置对齐）。 */
export const MAX_ATTACHMENT_BYTES = 500 * 1024 * 1024;

/** 单张位图的最大体积（80 MB，与后端 Pillow 解码安全上限一致）。 */
export const MAX_IMAGE_BYTES = 80 * 1024 * 1024;

const IMAGE_EXTENSION_LIST = [
  '.jpg',
  '.jpeg',
  '.png',
  '.gif',
  '.bmp',
  '.webp',
  '.heic',
  '.heif',
] as const;

const DOCUMENT_EXTENSION_LIST = [
  '.txt',
  '.docx',
  '.csv',
  '.xlsx',
  '.pdf',
  '.md',
  '.html',
  '.pptx',
  '.ofd',
  '.doc',
  '.wps',
  '.docm',
  '.ppt',
  '.pps',
  '.pot',
  '.pptm',
  '.ppsx',
  '.ppsm',
  '.xls',
  '.xlsm',
  '.xlsb',
  '.odt',
  '.ods',
  '.odp',
  '.rtf',
  '.epub',
] as const;

const IMAGE_EXTENSIONS = new Set<string>(IMAGE_EXTENSION_LIST);
const DOCUMENT_EXTENSIONS = new Set<string>(DOCUMENT_EXTENSION_LIST);

/** 文件选择器 accept 属性值：仅开放常规位图（含 HEIC）与上游支持的 26 种文档后缀，排除 .svg。 */
export const ATTACHMENT_ACCEPT = [...IMAGE_EXTENSION_LIST, ...DOCUMENT_EXTENSION_LIST].join(',');

const CLIPBOARD_MIME_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/bmp': '.bmp',
  'image/heic': '.heic',
  'image/heif': '.heif',
};

export function extensionOf(filename: string): string {
  const clean = filename.trim();
  const dot = clean.lastIndexOf('.');
  if (dot <= 0 || dot === clean.length - 1) {
    return '';
  }
  return clean.slice(dot).toLowerCase();
}

export function classifyAttachment(filename: string): AttachmentKind | null {
  const trimmed = filename.trim();
  if (trimmed === '' || trimmed.startsWith('~$')) {
    return null;
  }
  const ext = extensionOf(trimmed);
  if (IMAGE_EXTENSIONS.has(ext)) {
    return 'image';
  }
  if (DOCUMENT_EXTENSIONS.has(ext)) {
    return 'document';
  }
  return null;
}

/** 格式化文件字节数供文档胶囊展示（如 420 B、18.5 KB、2.4 MB）。 */
export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) {
    return `${Math.max(0, Math.round(bytes))} B`;
  }
  const kb = bytes / 1024;
  if (kb < 1024) {
    return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  }
  const mb = kb / 1024;
  return `${mb < 10 ? mb.toFixed(1) : mb.toFixed(1)} MB`;
}

/** 释放暂存附件持有的浏览器本地 blob 预览地址，防止内存泄漏。 */
export function revokeDraftAttachments(items: readonly DraftAttachment[]): void {
  for (const item of items) {
    if (item.objectUrl !== null) {
      URL.revokeObjectURL(item.objectUrl);
    }
  }
}

/**
 * 校验用户选择或粘贴的文件列表，为通过校验的文件生成内存暂存项（图片同步创建本地缩略预览 URL），
 * 并返回首条拦截原因供输入区上方警示框展示。
 */
export function validateSelectedFiles(
  files: readonly File[],
  existingCount: number,
  text: Messages,
): {accepted: DraftAttachment[]; error: string | null} {
  const accepted: DraftAttachment[] = [];
  let firstError: string | null = null;
  let total = existingCount;

  for (const file of files) {
    if (total >= MAX_TURN_ATTACHMENTS) {
      firstError ??= text.tooManyAttachments;
      break;
    }
    const kind = classifyAttachment(file.name);
    if (kind === null) {
      firstError ??= text.unsupportedAttachment;
      continue;
    }
    if (file.size === 0) {
      firstError ??= text.emptyAttachment;
      continue;
    }
    if (kind === 'image' && file.size > MAX_IMAGE_BYTES) {
      firstError ??= text.imageTooLarge;
      continue;
    }
    if (file.size > MAX_ATTACHMENT_BYTES) {
      firstError ??= text.fileTooLarge;
      continue;
    }
    accepted.push({
      localId: crypto.randomUUID(),
      file,
      name: file.name,
      kind,
      sizeBytes: file.size,
      objectUrl: kind === 'image' ? URL.createObjectURL(file) : null,
    });
    total += 1;
  }

  return {accepted, error: firstError};
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function screenshotFilename(ext: string, index: number): string {
  const now = new Date();
  const stamp = [
    now.getFullYear(),
    pad2(now.getMonth() + 1),
    pad2(now.getDate()),
    '-',
    pad2(now.getHours()),
    pad2(now.getMinutes()),
    pad2(now.getSeconds()),
  ].join('');
  const suffix = index > 0 ? `-${index + 1}` : '';
  return `screenshot-${stamp}${suffix}${ext}`;
}

/**
 * 从粘贴事件的数据源提取剪贴板截图或复制的本地文件。
 *
 * 区分富文本复制与纯截图：从网页或表格复制一段富文本时，剪贴板可能同时带有 text/plain、text/html
 * 及选区渲染出的 image/png；此类场景保留浏览器原生粘贴文字行为，不拦截为图片附件。
 */
export function filesFromClipboard(data: DataTransfer | null): File[] {
  if (data === null) {
    return [];
  }
  const types = Array.from(data.types);
  if (
    types.includes('text/html') &&
    types.includes('text/plain') &&
    data.getData('text/plain').trim() !== ''
  ) {
    return [];
  }

  const extracted: File[] = [];
  const items = Array.from(data.items);
  for (const item of items) {
    if (item.kind !== 'file') {
      continue;
    }
    const raw = item.getAsFile();
    if (raw === null) {
      continue;
    }
    const mime = (item.type || raw.type).toLowerCase();
    const mappedExt = CLIPBOARD_MIME_EXT[mime];
    const hasGenericImageName =
      raw.name.trim() === '' || /^image\.[a-z0-9]+$/i.test(raw.name.trim());
    if (mappedExt !== undefined && hasGenericImageName) {
      extracted.push(
        new File([raw], screenshotFilename(mappedExt, extracted.length), {
          type: raw.type || mime,
          lastModified: raw.lastModified,
        }),
      );
      continue;
    }
    extracted.push(raw);
  }
  return extracted;
}
