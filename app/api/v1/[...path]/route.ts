export const dynamic = 'force-dynamic';
const MAX_BODY = 26 * 1024 * 1024;
async function proxy(request: Request): Promise<Response> {
  // Cloud SQL runs in the separate Node/Cloud Run service, never in the Worker.
  const origin = process.env.TBM_API_URL;
  if (!origin)
    return Response.json(
      { message: '인증·저장 서버 연결 설정이 필요합니다.' },
      { status: 503, headers: { 'cache-control': 'no-store' } },
    );
  let upstream: URL;
  try {
    upstream = new URL(origin);
  } catch {
    return Response.json(
      { message: '서버 연결 설정을 확인해 주세요.' },
      { status: 503, headers: { 'cache-control': 'no-store' } },
    );
  }
  const isLocal = ['localhost', '127.0.0.1'].includes(upstream.hostname);
  if (
    upstream.username ||
    upstream.password ||
    (upstream.protocol !== 'https:' &&
      !(
        process.env.NODE_ENV !== 'production' &&
        isLocal &&
        upstream.protocol === 'http:'
      ))
  ) {
    return Response.json(
      { message: '서버 연결 설정을 확인해 주세요.' },
      { status: 503, headers: { 'cache-control': 'no-store' } },
    );
  }
  const url = new URL(request.url);
  if (!url.pathname.startsWith('/api/v1/') || url.pathname.includes('..'))
    return new Response(null, { status: 400 });
  const target = new URL(url.pathname + url.search, upstream.origin);
  const headers = new Headers();
  for (const key of [
    'content-type',
    'cookie',
    'origin',
    'x-content-sha256',
    'if-match',
    'x-tbm-user-id',
    'x-tbm-vault-id',
  ]) {
    const value = request.headers.get(key);
    if (value) headers.set(key, value);
  }
  if (process.env.TBM_PROXY_SECRET) {
    headers.set('x-tbm-proxy-secret', process.env.TBM_PROXY_SECRET);
    // Only a real Worker request has platform-supplied cf metadata. In the
    // Node/Cloud Run build this header is caller-controlled, even behind a LB.
    const cf = (request as Request & { cf?: unknown }).cf;
    const clientIp = cf && typeof cf === 'object'
      ? request.headers.get('cf-connecting-ip')
      : null;
    if (clientIp && /^[0-9a-f:.]{3,45}$/i.test(clientIp))
      headers.set('x-tbm-client-ip', clientIp);
  }
  if (Number(request.headers.get('content-length')) > MAX_BODY)
    return new Response(null, { status: 413 });
  let body: ArrayBuffer | undefined;
  if (!['GET', 'HEAD'].includes(request.method)) {
    const reader = request.body?.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    if (reader) {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_BODY) {
          await reader.cancel();
          return new Response(null, { status: 413 });
        }
        chunks.push(value);
      }
      const bytes = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      body = bytes.buffer;
    }
  }
  try {
    const response = await fetch(target, {
      method: request.method,
      headers,
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(60000),
    });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      return Response.json(
        { message: '서버 연결 주소를 확인해 주세요.' },
        { status: 502, headers: { 'cache-control': 'no-store' } },
      );
    }
    const output = new Headers({
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    for (const key of ['content-type', 'retry-after', 'etag']) {
      const value = response.headers.get(key);
      if (value) output.set(key, value);
    }
    for (const cookie of response.headers.getSetCookie())
      output.append('set-cookie', cookie);
    return new Response(response.body, {
      status: response.status,
      headers: output,
    });
  } catch {
    return Response.json(
      {
        message:
          '서버에 연결하지 못했습니다. 기기에 저장된 암호화 자료는 유지됩니다.',
      },
      { status: 503, headers: { 'cache-control': 'no-store' } },
    );
  }
}
export { proxy as GET, proxy as POST, proxy as PUT, proxy as DELETE };
