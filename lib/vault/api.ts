export type Account = {
  id: string;
  email: string;
  role: 'admin' | 'user';
  status: string;
  vaultId?: string;
  workplaceId?: string;
  workplaceName?: string;
};
export type AccountScope = Pick<Account, 'id' | 'vaultId'>;
export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public code?: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}
type DesktopReply = {
  status: number;
  headers: Record<string, string>;
  bodyBase64: string;
};
declare global {
  interface Window {
    tbmDesktop?: {
      request(input: {
        path: string;
        method: string;
        headers?: Record<string, string>;
        bodyBase64?: string;
      }): Promise<DesktopReply>;
    };
  }
}
export function toBase64(bytes: Uint8Array): string {
  let text = '';
  for (let i = 0; i < bytes.length; i += 16384)
    text += String.fromCharCode(...bytes.subarray(i, i + 16384));
  return btoa(text);
}
export function fromBase64(value: string): Uint8Array {
  if (value.length > 48 * 1024 * 1024)
    throw new Error('파일이 허용 크기를 초과합니다.');
  const raw = atob(value);
  return Uint8Array.from(raw, (char) => char.charCodeAt(0));
}
export async function apiResponse(
  path: string,
  init: RequestInit = {},
  scope?: AccountScope,
): Promise<Response> {
  if (
    !path.startsWith('/api/v1/') ||
    path.includes('..') ||
    path.includes('\\')
  )
    throw new Error('잘못된 API 경로입니다.');
  let response: Response;
  if (scope) {
    const headers = new Headers(init.headers);
    headers.set('x-tbm-user-id', scope.id);
    if (scope.vaultId) headers.set('x-tbm-vault-id', scope.vaultId);
    init = { ...init, headers };
  }
  if (typeof window !== 'undefined' && window.tbmDesktop) {
    const bytes =
      init.body == null
        ? undefined
        : new Uint8Array(await new Response(init.body).arrayBuffer());
    const reply = await window.tbmDesktop.request({
      path,
      method: init.method ?? 'GET',
      headers: Object.fromEntries(new Headers(init.headers)),
      ...(bytes ? { bodyBase64: toBase64(bytes) } : {}),
    });
    response = new Response(
      reply.status === 204
        ? null
        : (fromBase64(reply.bodyBase64).buffer as ArrayBuffer),
      { status: reply.status, headers: reply.headers },
    );
  } else {
    response = await fetch(path, {
      ...init,
      credentials: 'same-origin',
      cache: 'no-store',
      signal: init.signal ?? AbortSignal.timeout(60000),
    });
  }
  if (!response.ok) {
    const data = (await response.json().catch(() => null)) as {
      message?: unknown;
      error?: unknown;
      code?: unknown;
    } | null;
    const message =
      typeof data?.message === 'string'
        ? data.message
        : typeof data?.error === 'string'
          ? data.error
          : response.status === 401
            ? '로그인이 필요합니다.'
            : response.status === 409
              ? '다른 기기에서 변경된 기록입니다. 새로 불러온 뒤 다시 저장하세요.'
              : response.status === 503
                ? '인증·저장 서버 연결 설정이 필요합니다.'
                : '요청을 처리하지 못했습니다. 다시 시도해 주세요.';
    throw new ApiError(
      response.status,
      message,
      typeof data?.code === 'string' ? data.code : undefined,
    );
  }
  return response;
}
export async function api<T>(
  path: string,
  body?: unknown,
  method = body === undefined ? 'GET' : 'POST',
  scope?: AccountScope,
): Promise<T> {
  const response = await apiResponse(
    path,
    {
      method,
      ...(body === undefined
        ? {}
        : {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }),
    },
    scope,
  );
  return response.status === 204
    ? (undefined as T)
    : (response.json() as Promise<T>);
}
/** Only public encrypted server bundles use this transport; never device keys. */
export function bytesToJSON(value: unknown): unknown {
  if (value instanceof Uint8Array) return { $bytes: toBase64(value) };
  if (Array.isArray(value)) return value.map(bytesToJSON);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, bytesToJSON(v)]),
    );
  return value;
}
export function bytesFromJSON(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(bytesFromJSON);
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (Object.keys(record).length === 1 && typeof record.$bytes === 'string')
      return fromBase64(record.$bytes);
    return Object.fromEntries(
      Object.entries(record).map(([k, v]) => [k, bytesFromJSON(v)]),
    );
  }
  return value;
}
