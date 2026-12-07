/**
 * 会话鉴权 401 响应的原因码（见 docs/ACCOUNT_MANAGEMENT.md「会话状态通道」）：
 * expired 表示令牌无效、已过期或已被吊销；disabled 表示账号已被停用。
 * 当前后端仅返回 expired，前端已预先接入完整枚举。
 */
export type AuthFailureReason = 'expired' | 'disabled';

/**
 * HTTP 403 强制修改密码拦截的业务错误码（接口约定见
 * docs/LOGIN_SESSIONS_AND_RATE_LIMITING.md「必须改密标记」）：带有强制改密标记的账号
 * 访问豁免列表以外的接口时，服务端返回 403 及响应体
 * {"detail":"请先修改密码，然后才能继续使用","code":"must_change_password"}。
 */
export const mustChangePasswordCode = 'must_change_password';

/**
 * 收到 must_change_password 403 响应时派发的全局自定义事件名：
 * use-auth-flow 监听该事件并切换至强制修改密码流程。事件采用同步派发，在异常向上抛出前执行监听器。
 */
export const mustChangePasswordEvent = 'h2bot:must-change-password';

export class ApiError extends Error {
  readonly status: number;
  readonly detail: string | null;
  /** HTTP 401 响应携带的会话失效原因码；其他状态码或未携带该字段时为 null。 */
  readonly reason: AuthFailureReason | null;
  /** 响应体中的业务错误码（如 403 响应的 must_change_password）；未携带时为 null。 */
  readonly code: string | null;

  constructor(
    status: number,
    detail: string | null,
    reason: AuthFailureReason | null = null,
    code: string | null = null,
  ) {
    super(detail ?? '');
    this.name = 'ApiError';
    this.status = status;
    this.detail = detail;
    this.reason = reason;
    this.code = code;
  }
}

/**
 * 网络传输层异常：请求未能送达服务端或未在超时时间内收到响应（如网络断开、跨域拦截、请求超时）。
 * 仅此类异常代表客户端与服务端之间无法建立通信；若服务端已返回 HTTP 状态码或响应体解析失败，
 * 则表明网络连接已连通，不使用此异常类型。
 */
export class TransportError extends ApiError {
  constructor() {
    super(0, null);
    this.name = 'TransportError';
  }
}

/**
 * 服务端已返回 2xx HTTP 响应，但响应体无法解析为合法 JSON 或数据结构不符合接口约定。
 * 实例保留真实的 HTTP 状态码，与状态码为 0 的 TransportError 区分。
 */
export class UnexpectedResponseError extends ApiError {
  // 默认状态码为 200：调用方在校验 JSON 数据结构时请求已成功返回；JSON 解析失败时传入实际响应状态码。
  constructor(status: number = 200) {
    super(status, null);
    this.name = 'UnexpectedResponseError';
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

const connectionAttempts = 4;
const connectionRetryDelayMs = 300;
/** 常规请求的超时时间（毫秒）。 */
const requestTimeoutMs = 15000;
/** 文件上传请求（FormData，如上传头像）的超时时间（毫秒）。 */
const uploadTimeoutMs = 60000;

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

/**
 * 传输层自动重试包装器：options.retry 为 true 时最多尝试 connectionAttempts 次，默认仅执行一次。
 * 请求是否具备幂等性由调用方判断并决定是否开启重试。
 */
export async function withConnectionRetry<T>(
  run: () => Promise<T>,
  options?: {retry?: boolean},
): Promise<T> {
  const attempts = options?.retry === true ? connectionAttempts : 1;
  let attempt = 0;
  for (;;) {
    try {
      return await run();
    } catch (error) {
      const connectionish = shouldRetry(error);
      attempt += 1;
      // 仅对传输层异常（TransportError）进行重试；非传输层异常或达到最大尝试次数时直接抛出原异常。
      if (!connectionish || attempt >= attempts) {
        throw error;
      }
      await wait(connectionRetryDelayMs);
    }
  }
}

/**
 * 判断异常是否允许自动重试：仅对请求未送达或响应超时的 TransportError 重试。
 *
 * 已收到 HTTP 响应的错误（含 502、503、504 等服务端或网关错误）不自动重试，避免在服务故障期间
 * 放大请求流量并延迟错误提示；响应格式异常（UnexpectedResponseError）及其他未知异常同样不重试。
 */
function shouldRetry(error: unknown): boolean {
  return error instanceof TransportError;
}

/**
 * 默认仅对幂等的 GET 请求启用自动重试；POST、PATCH、DELETE 等写请求默认不重试，
 * 防止网络中断时重复执行产生副作用。调用方确认接口幂等时可显式传入 retry: true。
 */
function autoRetry(init?: {method?: string; retry?: boolean}): boolean {
  return init?.retry ?? (init?.method ?? 'GET') === 'GET';
}

export async function requestEmpty(
  path: string,
  init?: {method?: string; body?: string | FormData | undefined; retry?: boolean},
): Promise<void> {
  await withConnectionRetry(
    async () => {
      const response = await request(path, init);
      if (response.status === 204) {
        return;
      }
      if (!response.ok) {
        const failure = await readFailure(response);
        // 保留服务端返回的真实 HTTP 状态码（即使响应体未解析出 detail 字段）。
        throw new ApiError(response.status, failure.detail, failure.reason, failure.code);
      }
    },
    {retry: autoRetry(init)},
  );
}

export async function requestJson(
  path: string,
  init?: {method?: string; body?: string | FormData | undefined; retry?: boolean},
): Promise<unknown> {
  return withConnectionRetry(
    async () => {
      const response = await request(path, init);
      if (!response.ok) {
        const failure = await readFailure(response);
        // 保留服务端返回的真实 HTTP 状态码（即使响应体未解析出 detail 字段）。
        throw new ApiError(response.status, failure.detail, failure.reason, failure.code);
      }

      try {
        return await response.json();
      } catch {
        // HTTP 状态码为 2xx 但响应体不是合法 JSON，抛出响应格式异常。
        throw new UnexpectedResponseError(response.status);
      }
    },
    {retry: autoRetry(init)},
  );
}

async function request(
  path: string,
  init?: {method?: string; body?: string | FormData | undefined; retry?: boolean},
): Promise<Response> {
  try {
    return await fetch(path, {
      method: init?.method ?? 'GET',
      credentials: 'include',
      // 请求体为 FormData 时由浏览器自动生成带 boundary 的 multipart/form-data 请求头，
      // 此处传空对象即可（开启 exactOptionalPropertyTypes 时 headers 属性不能显式赋为 undefined）。
      headers:
        init?.body === undefined || init.body instanceof FormData
          ? {}
          : {'Content-Type': 'application/json'},
      // 无请求体时传 null（fetch 对 null 与 undefined 均不发送请求体）。
      body: init?.body ?? null,
      // 超时自动中止请求，抛出的异常在 catch 块中统一封装为 TransportError。
      signal: AbortSignal.timeout(
        init?.body instanceof FormData ? uploadTimeoutMs : requestTimeoutMs,
      ),
    });
  } catch {
    // fetch 抛出异常（网络中断、请求未能发出或超时中止），统一封装为 TransportError。
    throw new TransportError();
  }
}

/**
 * 非 2xx 响应体解析出的错误信息：包含错误描述 detail、401 失效原因码 reason
 * 以及业务错误码 code（如 403 的 must_change_password）。
 */
export type ApiFailure = {
  detail: string | null;
  reason: AuthFailureReason | null;
  code: string | null;
};

export async function readFailure(response: Response): Promise<ApiFailure> {
  try {
    const body: unknown = await response.json();
    if (!isRecord(body) || typeof body.detail !== 'string') {
      return {detail: null, reason: null, code: null};
    }
    const code = typeof body.code === 'string' ? body.code : null;
    if (response.status === 403 && code === mustChangePasswordCode) {
      // 全局统一拦截：任意接口收到 must_change_password 的 403 响应时派发事件，
      // 由鉴权状态管理模块统一切换至强制修改密码页，无需各调用方单独处理。
      window.dispatchEvent(new Event(mustChangePasswordEvent));
    }
    return {detail: body.detail, reason: readReason(response.status, body), code};
  } catch {
    return {detail: null, reason: null, code: null};
  }
}

/** 仅在 HTTP 401 时提取 reason 字段，且只接受 expired 与 disabled 两个合法枚举值。 */
function readReason(status: number, body: Record<string, unknown>): AuthFailureReason | null {
  if (status !== 401) {
    return null;
  }
  return body.reason === 'expired' || body.reason === 'disabled' ? body.reason : null;
}
