import assert from 'node:assert/strict';
import test from 'node:test';
import {
  APP_ENTRY_URL,
  MAX_REQUEST_BODY_BYTES,
  SECURE_WEB_PREFERENCES,
  buildApiUrl,
  decodeBodyBase64,
  isAllowedDownloadUrl,
  isTrustedSenderUrl,
  normalizeResponseHeaders,
  parseApiRelativePath,
  parseBuildOrigin,
  parseBundleAssetUrl,
  sanitizeDownloadName,
  validateBridgeRequest,
  validateRequestHeaders,
} from '../src/main/guards.mjs';

test('accepts and canonicalizes only bare HTTPS build origins', () => {
  assert.equal(parseBuildOrigin('https://api.example.com'), 'https://api.example.com');
  assert.equal(parseBuildOrigin('https://xn--9d0bp01a.example'), 'https://xn--9d0bp01a.example');

  for (const value of [
    'http://api.example.com',
    'https://api.example.com:8443',
    'https://user@api.example.com',
    'https://api.example.com/path',
    'https://api.example.com?next=https://evil.example',
    ' https://api.example.com',
    '//api.example.com',
  ]) {
    assert.throws(() => parseBuildOrigin(value), TypeError, value);
  }
});

test('keeps API paths under the versioned namespace', () => {
  assert.equal(parseApiRelativePath('/api/v1'), '/api/v1');
  assert.equal(
    parseApiRelativePath('/api/v1/records/550e8400-e29b-41d4-a716-446655440000?cursor=a_b-1'),
    '/api/v1/records/550e8400-e29b-41d4-a716-446655440000?cursor=a_b-1',
  );
  assert.equal(
    buildApiUrl('https://api.example.com', '/api/v1/records?cursor=next').href,
    'https://api.example.com/api/v1/records?cursor=next',
  );

  for (const value of [
    'https://evil.example/api/v1/records',
    '//evil.example/api/v1/records',
    '/api/v10/records',
    '/api/v1/../admin',
    '/api/v1/%2e%2e/admin',
    '/api/v1/%2F%2Fevil.example',
    '/api/v1//records',
    '/api/v1/records\\admin',
    '/api/v1/records#secret',
    '/api/v1/레코드',
  ]) {
    assert.throws(() => parseApiRelativePath(value), TypeError, value);
  }
});

test('allows account scope headers but keeps credentials and Origin in the main process', () => {
  assert.deepEqual(
    { ...validateRequestHeaders({
      'Content-Type': 'application/json; charset=utf-8',
      'X-Content-Sha256': 'a'.repeat(64),
      'If-Match': '"revision-7"',
      'X-TBM-User-ID': 'user-id',
      'X-TBM-Vault-ID': 'vault-id',
    }) },
    {
      'content-type': 'application/json; charset=utf-8',
      'x-content-sha256': 'a'.repeat(64),
      'if-match': '"revision-7"',
      'x-tbm-user-id': 'user-id',
      'x-tbm-vault-id': 'vault-id',
    },
  );

  for (const headers of [
    { Authorization: 'Bearer renderer-token' },
    { Cookie: 'session=renderer-token' },
    { Origin: 'https://evil.example' },
    { Host: 'evil.example' },
    { 'Content-Type': 'text/html' },
    { 'If-Match': 'ok\r\nX-Evil: true' },
    { 'If-Match': 'one', 'if-match': 'two' },
  ]) {
    assert.throws(() => validateRequestHeaders(headers), TypeError);
  }
});

test('validates the complete IPC request and canonical base64 body', () => {
  const bodyBase64 = Buffer.from('{"ciphertext":"AA=="}').toString('base64');
  const request = validateBridgeRequest({
    path: '/api/v1/records',
    method: 'POST',
    bodyBase64,
    headers: { 'content-type': 'application/json' },
  });
  assert.equal(request.method, 'POST');
  assert.equal(request.path, '/api/v1/records');
  assert.equal(request.body?.toString(), '{"ciphertext":"AA=="}');
  assert.ok(Object.isFrozen(request));

  assert.throws(
    () => validateBridgeRequest({ path: '/api/v1/records', method: 'PATCH' }),
    TypeError,
  );
  assert.throws(
    () =>
      validateBridgeRequest({
        path: '/api/v1/records',
        method: 'GET',
        bodyBase64: '',
      }),
    TypeError,
  );
  assert.throws(
    () =>
      validateBridgeRequest({
        path: '/api/v1/records',
        method: 'POST',
        bodyBase64,
      }),
    TypeError,
  );
  assert.throws(
    () => validateBridgeRequest({ path: '/api/v1/records', method: 'GET', url: 'https://evil.example' }),
    TypeError,
  );
  assert.throws(() => decodeBodyBase64('not-base64'), TypeError);
  assert.equal(MAX_REQUEST_BODY_BYTES, 24 * 1024 * 1024);
});

test('maps only app://bundle assets and rejects traversal syntax', () => {
  assert.equal(parseBundleAssetUrl(APP_ENTRY_URL), 'index.html');
  assert.equal(parseBundleAssetUrl('app://bundle/assets/index-A1_b.js'), 'assets/index-A1_b.js');
  assert.equal(parseBundleAssetUrl('app://bundle/'), 'index.html');

  for (const value of [
    'file:///etc/passwd',
    'https://bundle/index.html',
    'app://evil/index.html',
    'app://bundle/../secret.txt',
    'app://bundle/%2e%2e/secret.txt',
    'app://bundle/assets%2Fsecret.js',
    'app://bundle/assets\\secret.js',
    'app://bundle/.hidden',
    'app://bundle/index.html?remote=1',
  ]) {
    assert.throws(() => parseBundleAssetUrl(value), TypeError, value);
  }
});

test('accepts IPC only from the exact packaged top-level URL', () => {
  assert.equal(isTrustedSenderUrl(APP_ENTRY_URL), true);
  assert.equal(isTrustedSenderUrl('app://bundle/index.html#frame'), false);
  assert.equal(isTrustedSenderUrl('app://bundle/other.html'), false);
  assert.equal(isTrustedSenderUrl('https://bundle/index.html'), false);
});

test('secure BrowserWindow preferences stay fail-closed', () => {
  assert.deepEqual(
    {
      nodeIntegration: SECURE_WEB_PREFERENCES.nodeIntegration,
      nodeIntegrationInWorker: SECURE_WEB_PREFERENCES.nodeIntegrationInWorker,
      nodeIntegrationInSubFrames: SECURE_WEB_PREFERENCES.nodeIntegrationInSubFrames,
      contextIsolation: SECURE_WEB_PREFERENCES.contextIsolation,
      sandbox: SECURE_WEB_PREFERENCES.sandbox,
      webviewTag: SECURE_WEB_PREFERENCES.webviewTag,
      webSecurity: SECURE_WEB_PREFERENCES.webSecurity,
      allowRunningInsecureContent: SECURE_WEB_PREFERENCES.allowRunningInsecureContent,
      experimentalFeatures: SECURE_WEB_PREFERENCES.experimentalFeatures,
    },
    {
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      contextIsolation: true,
      sandbox: true,
      webviewTag: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      experimentalFeatures: false,
    },
  );
  assert.ok(Object.isFrozen(SECURE_WEB_PREFERENCES));
});

test('never returns cookie or redirect headers to the renderer', () => {
  assert.deepEqual(
    { ...normalizeResponseHeaders({
      'content-type': ['application/json'],
      etag: ['"r7"'],
      'set-cookie': ['__Host-tbm_session=secret; HttpOnly; Secure'],
      cookie: ['renderer=must-not-see'],
      location: ['https://evil.example'],
    }) },
    { 'content-type': 'application/json', etag: '"r7"' },
  );
});

test('native download gate accepts only blob URLs from the packaged origin', () => {
  assert.equal(isAllowedDownloadUrl('blob:app://bundle/9f43d692-7cb0-4bbc-aebf-72a43dbca013'), true);
  assert.equal(isAllowedDownloadUrl('blob:https://evil.example/uuid'), false);
  assert.equal(isAllowedDownloadUrl('https://api.example.com/report.pdf'), false);
  assert.equal(sanitizeDownloadName('../../TBM:현장?.pdf'), 'TBM_현장_.pdf');
  assert.equal(sanitizeDownloadName('\u0000'), 'TBM-export.bin');
});
