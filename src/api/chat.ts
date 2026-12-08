import {ApiError, isRecord, readFailure} from './http.ts';
import {probePartial} from './partial.ts';

/**
 * 流式响应的空闲超时时间（毫秒）：读取循环在此时长内未收到任何字节则主动中止连接。
 * 空闲判定位于 reader.read() 原始字节层，收到任意数据块（含服务端的 ": ping" 心跳注释帧）
 * 即视为连接存活并重置计时，无需等待解析出业务内容帧。超时中止后复用现有的中断恢复分支
 * （aborted 或 interrupted）。
 */
const streamIdleTimeoutMs = 60000;

export type ReplyOutcome =
  /** 收到 status 为 completed 的 done 事件帧，或在兼容旧版服务端时收到 [DONE]：本轮生成已完成。 */
  | 'completed'
  /**
   * 流传输异常中断（未收到 done 事件帧与 [DONE]），或 done 事件帧返回 failed。
   * 前端随后触发恢复流程探测服务端生成状态并与数据库记录同步，消息气泡的失败脚注和重试按钮由消息状态字段驱动。
   */
  | 'interrupted'
  /** 请求未在服务端生效，服务端不存在该轮次记录，可安全重发。 */
  | 'not-started'
  /** 用户主动停止生成，本轮请求已中止。 */
  | 'aborted'
  /** 当前会话已有正在生成的轮次，本次请求被拒绝（HTTP 409）。 */
  | 'busy';

export async function streamReply(
  chatId: string,
  message: string,
  turnId: string,
  onDelta: (text: string) => void,
  signal?: AbortSignal,
  retryOf?: string,
  onProgress?: (name: string, status: string) => void,
  attachmentIds?: readonly string[],
): Promise<ReplyOutcome> {
  const outcome = await deliverReply(
    chatId,
    message,
    turnId,
    onDelta,
    signal,
    retryOf,
    onProgress,
    attachmentIds,
  );
  if (outcome !== 'not-started') {
    return outcome;
  }
  // 服务端确认该轮次尚未启动，重发请求不会造成重复生成。
  return deliverReply(chatId, message, turnId, onDelta, signal, retryOf, onProgress, attachmentIds);
}

async function deliverReply(
  chatId: string,
  message: string,
  turnId: string,
  onDelta: (text: string) => void,
  signal?: AbortSignal,
  retryOf?: string,
  onProgress?: (name: string, status: string) => void,
  attachmentIds?: readonly string[],
): Promise<ReplyOutcome> {
  // 为空闲超时创建独立的 AbortController。此处不使用 AbortSignal.any 合并外部信号与超时信号，
  // 因为该 API 要求 Chrome 116+ / Safari 17.4+，超出 Vite 默认浏览器兼容基线，且打包器不提供
  // 浏览器原生 API 的 polyfill。将外部 abort 事件转发至内部控制器即可使两种来源均能中止请求与读取循环。
  const controller = new AbortController();
  const forwardAbort = () => {
    controller.abort();
  };
  if (signal !== undefined) {
    if (signal.aborted) {
      controller.abort();
    } else {
      signal.addEventListener('abort', forwardAbort);
    }
  }
  try {
    let response: Response;
    try {
      response = await fetch('/api/chat', {
        method: 'POST',
        credentials: 'include',
        headers: {'Content-Type': 'application/json'},
        // 请求体不携带 locale：后端 ChatRequest 不接收该字段，
        // 错误提示的多语言映射由前端按 HTTP 状态码处理（见 src/api/failure.ts）。
        body: JSON.stringify({
          message,
          chatId,
          turnId,
          retryOf,
          ...(attachmentIds !== undefined ? {attachmentIds} : {}),
        }),
        signal: controller.signal,
      });
    } catch {
      if (signal?.aborted) {
        return 'aborted';
      }
      return await outcomeAfterFailure(chatId);
    }

    if (response.status === 409) {
      // 当前会话已有正在生成的轮次，本次请求未执行，调用方会将提问内容恢复至输入框。
      return 'busy';
    }
    if (!response.ok) {
      // 会话失效返回的 401 响应携带 reason 字段，透传至 sendQuestion 的鉴权错误处理分支。
      const failure = await readFailure(response);
      throw new ApiError(response.status, failure.detail, failure.reason, failure.code);
    }

    let delivered = false;
    try {
      const result = await readStream(
        response,
        (text) => {
          delivered = true;
          onDelta(text);
        },
        onProgress,
        controller,
      );
      if (result.turnDone !== null) {
        // 收到 done 事件帧：由 SSE 流事件直接返回轮次终态，当前轮次以其为准。
        // done 事件帧反映流结束时刻的即时判定，服务端数据库记录为最终持久化状态；
        // 流失败后服务端可能与上游核对并将记录修正为 completed，前端不阻塞等待，刷新后以 /messages 返回的状态标志为准。
        return outcomeFromTurnDone(result.turnDone);
      }
      if (result.streamEnd) {
        // 未收到 done 事件帧但收到 [DONE]（兼容旧版服务端）：按生成完成处理。
        return 'completed';
      }
      // 流连接断开且未收到 done 事件帧与 [DONE]：判定为流传输中断，交由恢复流程探测服务端状态。
      return 'interrupted';
    } catch {
      if (signal?.aborted) {
        return 'aborted';
      }
      // 空闲超时或读取异常时复用现有分支：已收到部分增量内容时按流中断（interrupted）处理；
      // 未收到任何内容时探测服务端该轮次的实际状态。
      if (delivered) {
        return 'interrupted';
      }
      return await outcomeAfterFailure(chatId);
    }
  } finally {
    // 移除外部 AbortSignal 上的事件监听器，防止跨请求内存泄漏。
    if (signal !== undefined) {
      signal.removeEventListener('abort', forwardAbort);
    }
  }
}

/**
 * 请求失败或流未产出内容就断开时，调用 partial 接口探测服务端是否仍在生成该轮回复：
 * - 返回 404（idle）：请求未生效或该轮次已结束。服务端按 turn_id 保证幂等（已结束的轮次返回空流），
 *   携带同一 turn_id 重发一次不会触发重复生成。
 * - 返回 200（streaming）或网络不可达（unreachable）：服务端仍在生成或状态未知，不重发请求以避免重复生成，
 *   交由恢复流程轮询并与数据库记录同步。
 * - 返回 401（unauthorized）：登录会话已失效，直接抛出异常交由上层鉴权错误处理流程接管。
 */
async function outcomeAfterFailure(chatId: string): Promise<ReplyOutcome> {
  const probe = await probePartial(chatId);
  if (probe.kind === 'unauthorized') {
    // HTTP 401 表示登录会话已失效，原样抛出 ApiError 至 use-turn-engine 的 sendQuestion catch 分支，
    // 由其保存未发送提问并调用 onAuthError；若归入 interrupted 会被误判为网络连接异常。
    throw probe.error;
  }
  return probe.kind === 'idle' ? 'not-started' : 'interrupted';
}

type StreamResult = {
  /** 是否收到 data: [DONE] 结束标记。 */
  streamEnd: boolean;
  /** event: done 事件帧携带的轮次终态；未收到时为 null。 */
  turnDone: TurnDone | null;
};

async function readStream(
  response: Response,
  onDelta: (text: string) => void,
  onProgress: ((name: string, status: string) => void) | undefined,
  controller: AbortController,
): Promise<StreamResult> {
  const body = response.body;
  if (!body) {
    return {streamEnd: false, turnDone: null};
  }

  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let streamEnd = false;
  let turnDone: TurnDone | null = null;
  // 空闲超时定时器：超时未收到任何字节时中止当前流，使读取循环抛出异常并进入
  // 调用方的中断恢复分支；定时器在 finally 块中清理。
  let idleTimer = window.setTimeout(() => {
    controller.abort();
  }, streamIdleTimeoutMs);
  try {
    for (;;) {
      const {done, value} = await reader.read();
      // 收到任意数据（内容分块、心跳注释帧或流结束信号）即表明连接存活，重置空闲超时定时器。
      window.clearTimeout(idleTimer);
      idleTimer = window.setTimeout(() => {
        controller.abort();
      }, streamIdleTimeoutMs);
      buffer += decoder.decode(value, {stream: !done});
      // SSE 事件分隔符同时兼容 \n\n 与 \r\n\r\n。
      const parts = buffer.split(/\r?\n\r?\n/);
      if (done) {
        buffer = '';
      } else {
        buffer = parts.pop() ?? '';
      }
      for (const part of parts) {
        for (const piece of piecesFromEvent(part)) {
          if (piece.kind === 'stream-end') {
            streamEnd = true;
          }
          if (piece.kind === 'done') {
            // done 事件帧仅传递轮次终态，不计入正文增量（delivered）；若出现多帧则以最后一帧为准。
            turnDone = piece.turn;
          }
          if (piece.kind === 'text') {
            onDelta(piece.text);
          }
          if (piece.kind === 'progress') {
            // 进度事件帧不计入正文增量（delivered），也不参与轮次终态判定。
            onProgress?.(piece.name, piece.status);
          }
        }
      }
      if (done) {
        return {streamEnd, turnDone};
      }
    }
  } finally {
    window.clearTimeout(idleTimer);
    reader.releaseLock();
  }
}

type StreamPiece =
  | {kind: 'text'; text: string}
  | {kind: 'progress'; name: string; status: string}
  /** data: [DONE] 流结束标记。 */
  | {kind: 'stream-end'}
  /** event: done 命名事件：由 SSE 流事件直接返回轮次终态。 */
  | {kind: 'done'; turn: TurnDone};

/**
 * event: done 事件帧的载荷数据，由 SSE 流事件直接返回轮次终态。
 * reason 取值固定为 stop（用户主动停止）、upstream（上游请求失败）或
 * internal（服务端内部异常）；正常完成时为 null。
 */
export type TurnDone = {
  turnId: string;
  status: 'completed' | 'aborted' | 'failed';
  reason: string | null;
  bytesSent: number;
};

/**
 * 将 done 事件帧状态映射为前端轮次结果：completed 对应生成完成，aborted 对应用户停止，
 * failed 映射为 interrupted 以触发恢复核对流程并保留重试入口，失败脚注与重试按钮由消息状态字段驱动。
 */
function outcomeFromTurnDone(turn: TurnDone): ReplyOutcome {
  if (turn.status === 'completed') {
    return 'completed';
  }
  if (turn.status === 'aborted') {
    return 'aborted';
  }
  return 'interrupted';
}

/**
 * 将单个 SSE 事件块解析为片段列表。首先扫描 `event:` 行提取事件名：
 * progress 事件将 data 解析为节点名称与执行状态；done 事件将 data 解析为轮次终态（TurnDone）；
 * 其他未知命名事件的载荷直接忽略；不含 `event:` 行时按默认数据帧解析 data。
 *
 * 按照 SSE 规范，同一事件内的多条 data 行先以 \n 拼接为完整载荷再解析；
 * 若整体解析失败则回退为逐行解析，丢弃格式损坏的行并继续处理其余有效行（如 [DONE]）。
 */
function piecesFromEvent(event: string): StreamPiece[] {
  const dataLines: string[] = [];
  let eventName = '';
  for (const rawLine of event.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith('event:')) {
      // 按 SSE 规范，后出现的 event: 行覆盖先前的事件名，取最后一条。
      eventName = line.slice('event:'.length).trim();
      continue;
    }
    if (!line.startsWith('data:')) {
      continue;
    }
    dataLines.push(line.slice('data:'.length).trim());
  }
  if (eventName !== '') {
    if (eventName === 'progress') {
      const piece = progressFromData(dataLines.join('\n'));
      return piece === null ? [] : [piece];
    }
    if (eventName === 'done') {
      const piece = turnDoneFromData(dataLines.join('\n'));
      return piece === null ? [] : [piece];
    }
    // 未知命名事件，忽略整帧数据。
    return [];
  }
  if (dataLines.length === 0) {
    return [];
  }
  if (dataLines.length === 1) {
    // 前置条件已确认 dataLines.length === 1，首元素必然存在。
    const piece = pieceFromData(dataLines[0]!);
    return piece === null ? [] : [piece];
  }
  const joined = pieceFromData(dataLines.join('\n'));
  if (joined !== null) {
    return [joined];
  }
  const pieces: StreamPiece[] = [];
  for (const data of dataLines) {
    const piece = pieceFromData(data);
    if (piece !== null) {
      pieces.push(piece);
    }
  }
  return pieces;
}

/**
 * 解析 progress 事件帧的 data 载荷：要求 JSON 对象中的 name 与 status 均为字符串，
 * 格式不符或 JSON 解析失败时忽略该帧。
 */
function progressFromData(data: string): StreamPiece | null {
  try {
    const payload: unknown = JSON.parse(data);
    if (
      isRecord(payload) &&
      typeof payload.name === 'string' &&
      typeof payload.status === 'string'
    ) {
      return {kind: 'progress', name: payload.name, status: payload.status};
    }
  } catch {
    // JSON 解析失败，忽略该帧。
  }
  return null;
}

/**
 * 解析 done 事件帧的 data 载荷：要求 turn_id 为字符串，status 为三种合法终态之一，
 * bytes_sent 为数值，reason 为字符串或 null（缺省视为 null）；任一字段不符合约束或解析失败时忽略该帧。
 */
function turnDoneFromData(data: string): StreamPiece | null {
  try {
    const payload: unknown = JSON.parse(data);
    if (!isRecord(payload)) {
      return null;
    }
    const turnId = payload.turn_id;
    const status = payload.status;
    const reason = payload.reason;
    const bytesSent = payload.bytes_sent;
    if (typeof turnId !== 'string' || typeof bytesSent !== 'number') {
      return null;
    }
    if (status !== 'completed' && status !== 'aborted' && status !== 'failed') {
      return null;
    }
    if (reason !== null && reason !== undefined && typeof reason !== 'string') {
      return null;
    }
    return {kind: 'done', turn: {turnId, status, reason: reason ?? null, bytesSent}};
  } catch {
    // JSON 解析失败，忽略该帧。
    return null;
  }
}

/** 解析默认数据帧：[DONE] 解析为流结束标记，JSON 解析为文本增量；解析失败时忽略该帧。 */
function pieceFromData(data: string): StreamPiece | null {
  if (data === '[DONE]') {
    return {kind: 'stream-end'};
  }
  try {
    const content = contentFromPayload(JSON.parse(data));
    if (content) {
      return {kind: 'text', text: content};
    }
  } catch {
    // JSON 解析失败，忽略该帧。
  }
  return null;
}

function contentFromPayload(payload: unknown): string | null {
  if (!isRecord(payload) || !Array.isArray(payload.choices) || payload.choices.length === 0) {
    return null;
  }
  const first: unknown = payload.choices[0];
  if (!isRecord(first) || !isRecord(first.delta)) {
    return null;
  }
  const content = first.delta.content;
  if (typeof content !== 'string' || content === '') {
    return null;
  }
  return content;
}
