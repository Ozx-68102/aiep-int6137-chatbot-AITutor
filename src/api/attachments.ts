import type {ChatAttachment} from '../type/chat.ts';
import {ApiError, isRecord, readFailure, TransportError, UnexpectedResponseError} from './http.ts';

/** 对话附件单文件最大支持 500 MB，单独设置 15 分钟上传超时，不沿用头像上传的 60 秒限制。 */
const attachmentUploadTimeoutMs = 15 * 60 * 1000;

/**
 * 将单个暂存文件作为原始二进制请求体流式上传至指定会话（携带同源 login cookie）。
 * 文件名通过查询参数传递，使服务端可在读取大体积请求体前先行完成登录鉴权与扩展名检查。
 */
export async function uploadAttachment(sessionId: string, file: File): Promise<ChatAttachment> {
  const path = `/api/sessions/${encodeURIComponent(sessionId)}/attachments?filename=${encodeURIComponent(file.name)}`;
  let response: Response;
  try {
    response = await fetch(path, {
      method: 'POST',
      credentials: 'include',
      headers: file.type !== '' ? {'Content-Type': file.type} : {},
      body: file,
      signal: AbortSignal.timeout(attachmentUploadTimeoutMs),
    });
  } catch {
    throw new TransportError();
  }

  if (!response.ok) {
    const failure = await readFailure(response);
    throw new ApiError(response.status, failure.detail, failure.reason, failure.code);
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new UnexpectedResponseError(response.status);
  }
  const parsed = parseAttachment(body);
  if (parsed === null) {
    throw new UnexpectedResponseError(response.status);
  }
  return parsed;
}

export function parseAttachment(value: unknown): ChatAttachment | null {
  if (
    !isRecord(value) ||
    typeof value.id !== 'string' ||
    typeof value.name !== 'string' ||
    (value.kind !== 'image' && value.kind !== 'document') ||
    typeof value.content_type !== 'string' ||
    typeof value.size_bytes !== 'number' ||
    (value.thumbnail_url !== undefined &&
      value.thumbnail_url !== null &&
      typeof value.thumbnail_url !== 'string') ||
    (value.preview_url !== undefined &&
      value.preview_url !== null &&
      typeof value.preview_url !== 'string')
  ) {
    return null;
  }
  return {
    id: value.id,
    name: value.name,
    kind: value.kind,
    contentType: value.content_type,
    sizeBytes: value.size_bytes,
    thumbnailUrl: typeof value.thumbnail_url === 'string' ? value.thumbnail_url : null,
    previewUrl: typeof value.preview_url === 'string' ? value.preview_url : null,
  };
}

export function parseAttachmentList(value: unknown): ChatAttachment[] | null {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    return null;
  }
  const result: ChatAttachment[] = [];
  for (const item of value) {
    const parsed = parseAttachment(item);
    if (parsed === null) {
      return null;
    }
    result.push(parsed);
  }
  return result;
}
