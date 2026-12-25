// 配置面统一请求层：只有 fetch，不用 Tauri IPC；地址固定本机核心服务。
// 后端所有错误都折成 ApiError，页面只处理一种失败形状。
// 2026-12-23：撤掉演示样例兜底，后端连不上就如实报网络错误。

export const API_ENDPOINT = 'http://127.0.0.1:37811';

/** 打包后的窗口不是从后端同源加载的，相对 /api 会打到 tauri:// 上；统一拼绝对地址。 */
export function apiUrl(path: string): string {
  return `${API_ENDPOINT}${path}`;
}

const ENDPOINT = API_ENDPOINT;

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly payload: unknown;

  constructor(message: string, status: number, code: string, payload: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.payload = payload;
  }
}

type RequestOptions = { signal?: AbortSignal };

const NETWORK_ERROR_MESSAGE = '无法连接本机服务（请确认核心服务已启动）';

function errorOf(payload: unknown): { code: string; message: string } {
  if (!payload || typeof payload !== 'object') return { code: 'request-failed', message: '请求失败' };
  const error = (payload as { error?: unknown }).error;
  if (typeof error === 'string') return { code: 'request-failed', message: error };
  if (error && typeof error === 'object') {
    const code = String((error as { code?: unknown }).code || 'request-failed');
    const message = String((error as { message?: unknown }).message || code);
    return { code, message };
  }
  return { code: 'request-failed', message: '请求失败' };
}

async function request<T>(method: 'GET' | 'POST', path: string, body?: unknown, options: RequestOptions = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${ENDPOINT}${path}`, {
      method,
      headers: body === undefined ? { accept: 'application/json' } : {
        accept: 'application/json',
        'content-type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: options.signal,
    });
  } catch (cause) {
    // fetch 只在网络层失败时抛出，统一成中文提示，不让英文原文漏到界面上。
    throw new ApiError(NETWORK_ERROR_MESSAGE, 0, 'network-unavailable', cause);
  }

  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok || (payload && typeof payload === 'object' && (payload as { ok?: unknown }).ok === false)) {
    const detail = errorOf(payload);
    throw new ApiError(detail.message, response.status, detail.code, payload);
  }
  return payload as T;
}

export const api = {
  get: <T>(path: string, options?: RequestOptions) => request<T>('GET', path, undefined, options),
  post: <T>(path: string, body?: unknown, options?: RequestOptions) => request<T>('POST', path, body, options),
};
