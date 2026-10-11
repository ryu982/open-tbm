import assert from 'node:assert/strict';
import http from 'node:http';
import { gunzipSync, brotliDecompressSync } from 'node:zlib';
// Run against a local Node production build: node tests/production-assets.mjs http://localhost:4183
const base = process.argv[2] || 'http://localhost:4183';
assert.ok(
  ['localhost', '127.0.0.1', '[::1]'].includes(new URL(base).hostname),
  'Use a local production build',
);
const request = (path, headers = {}) =>
  new Promise((resolve, reject) => {
    http
      .get(base + path, { headers }, (res) => {
        const buffers = [];
        res.on('data', (x) => buffers.push(x));
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(buffers),
          }),
        );
      })
      .on('error', reject);
  });
const html = await request('/');
assert.equal(html.status, 200);
const assets = [
  ...new Set(
    Array.from(
      html.body.toString().matchAll(/(?:src|href)="([^"]+\.(?:js|css))"/g),
      (m) => m[1],
    ),
  ),
];
assert.ok(assets.some((asset) => asset.endsWith('.js')));
assert.ok(assets.some((asset) => asset.endsWith('.css')));
assert.ok(!assets.some((x) => /\/(?:tbm-app|html2canvas|jspdf)[-.]/.test(x)));
const results = [];
for (const asset of assets) {
  const plain = await request(asset, { 'accept-encoding': 'identity' });
  assert.equal(plain.status, 200);
  assert.equal(plain.headers['content-encoding'], undefined);
  assert.match(plain.headers['cache-control'], /immutable/);
  const row = { asset, identity: plain.body.length };
  if (plain.body.length < 1024) {
    results.push(row);
    continue;
  }
  assert.match(plain.headers.vary, /Accept-Encoding/i);
  for (const encoding of ['gzip', 'br']) {
    const result = await request(asset, { 'accept-encoding': encoding });
    assert.equal(result.status, 200);
    assert.equal(result.headers['content-encoding'], encoding);
    assert.match(result.headers.vary, /Accept-Encoding/i);
    assert.match(result.headers['cache-control'], /immutable/);
    assert.deepEqual(
      encoding === 'gzip'
        ? gunzipSync(result.body)
        : brotliDecompressSync(result.body),
      plain.body,
    );
    row[encoding] = result.body.length;
  }
  const cached = await request(asset, {
    'accept-encoding': 'br',
    'if-none-match': plain.headers.etag,
  });
  assert.equal(cached.status, 304);
  assert.match(cached.headers.vary, /Accept-Encoding/i);
  results.push(row);
}
for (const path of [
  '/api/v1/me',
  '/api/v1/vault/access',
  '/api/v1/changes?cursor=0',
]) {
  const result = await request(path);
  assert.match(result.headers['cache-control'], /no-store/);
}
console.log(JSON.stringify(results, null, 2));
