import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GET, PUT, POST } from '../app/api/v1/[...path]/route.ts';

test('Cloud Run proxy fails closed and preserves private response boundaries', async (t) => {
  const savedFetch = globalThis.fetch;
  const saved = Object.fromEntries(
    ['TBM_API_URL', 'TBM_PROXY_SECRET', 'NODE_ENV'].map((key) => [
      key,
      process.env[key],
    ]),
  );
  t.after(() => {
    globalThis.fetch = savedFetch;
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.NODE_ENV = 'production';
  let fetches = 0;
  globalThis.fetch = async () => {
    fetches++;
    throw new Error('Unexpected upstream');
  };
  for (const origin of [
    '',
    'broken origin',
    'http://api.example',
    'https://user:secret@api.example',
  ]) {
    process.env.TBM_API_URL = origin;
    const response = await GET(new Request('https://app.example/api/v1/me'));
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('cache-control'), 'no-store');
  }
  assert.equal(fetches, 0);

  process.env.TBM_API_URL = 'https://api.example';
  process.env.TBM_PROXY_SECRET = 'test-proxy-key';
  globalThis.fetch = async (url, init) => {
    fetches++;
    assert.equal(String(url), 'https://api.example/api/v1/auth/otp/verify');
    assert.equal(init.redirect, 'manual');
    assert.equal(init.headers.get('x-tbm-proxy-secret'), 'test-proxy-key');
    assert.equal(init.headers.get('authorization'), null);
    assert.equal(init.headers.get('x-forwarded-for'), null);
    assert.equal(init.headers.get('x-tbm-client-ip'), null, 'Node must not trust spoofed Cloudflare headers');
    assert.equal(init.headers.get('cookie'), '__Host-tbm_session=opaque-test');
    assert.equal(init.headers.get('origin'), 'https://app.example');
    assert.equal(init.headers.get('x-tbm-user-id'), 'alice-id');
    assert.equal(init.headers.get('x-tbm-vault-id'), 'alice-vault');
    return new Response('{"status":"active"}', {
      headers: {
        'content-type': 'application/json',
        'cache-control': 'public, max-age=600',
        'set-cookie':
          '__Host-tbm_session=new-test; HttpOnly; Secure; SameSite=Lax; Path=/',
        'x-internal-debug': 'must not pass',
      },
    });
  };
  const result = await POST(
    new Request('https://app.example/api/v1/auth/otp/verify', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'https://app.example',
        authorization: 'attacker',
        'x-tbm-proxy-secret': 'attacker',
        'x-forwarded-for': 'attacker',
        'cf-connecting-ip': '198.51.100.99',
        'x-tbm-client-ip': '198.51.100.99',
        cookie: '__Host-tbm_session=opaque-test',
        'x-tbm-user-id': 'alice-id',
        'x-tbm-vault-id': 'alice-vault',
      },
      body: '{"requestId":"test","code":"123456"}',
    }),
  );
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.equal(result.headers.get('x-internal-debug'), null);
  assert.match(
    result.headers.get('set-cookie'),
    /HttpOnly; Secure; SameSite=Lax/,
  );

  globalThis.fetch = async () => {
    fetches++;
    return Response.redirect('https://other.example', 307);
  };
  assert.equal(
    (await GET(new Request('https://app.example/api/v1/me'))).status,
    502,
  );
  const beforeOversize = fetches;
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(26 * 1024 * 1024));
      controller.enqueue(new Uint8Array(1));
      controller.close();
    },
  });
  const oversized = await PUT(
    new Request('https://app.example/api/v1/objects/test', {
      method: 'PUT',
      body: stream,
      duplex: 'half',
    }),
  );
  assert.equal(oversized.status, 413);
  assert.equal(fetches, beforeOversize);
});
