export const APP_SCHEME = 'app';
export const APP_HOST = 'bundle';
export const APP_ENTRY_URL = `${APP_SCHEME}://${APP_HOST}/index.html`;
export const IPC_CHANNEL = 'tbm-desktop:request';
export const DESKTOP_PARTITION = 'persist:tbm-secure-v1';
export const MAX_REQUEST_BODY_BYTES = 24 * 1024 * 1024;
export const MAX_RESPONSE_BODY_BYTES = 32 * 1024 * 1024;
export const MAX_CONCURRENT_REQUESTS = 8;
export const REQUEST_TIMEOUT_MS = 60_000;

export const SECURE_WEB_PREFERENCES = Object.freeze({
  nodeIntegration: false,
  nodeIntegrationInWorker: false,
  nodeIntegrationInSubFrames: false,
  contextIsolation: true,
  sandbox: true,
  webviewTag: false,
  webSecurity: true,
  allowRunningInsecureContent: false,
  experimentalFeatures: false,
  safeDialogs: true,
  navigateOnDragDrop: false,
  spellcheck: false,
});

const ALLOWED_METHODS = new Set(['GET', 'POST', 'PUT', 'DELETE']);
const ALLOWED_REQUEST_HEADERS = new Set([
  'content-type',
  'x-content-sha256',
  'if-match',
  'x-tbm-user-id',
  'x-tbm-vault-id',
]);
const ALLOWED_RESPONSE_HEADERS = new Set([
  'cache-control',
  'content-type',
  'etag',
  'retry-after',
  'x-content-sha256',
]);
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;
const SAFE_API_SEGMENT = /^[A-Za-z0-9._~-]+$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function fail(message) {
  throw new TypeError(message);
}

/**
 * Accept only a bare HTTPS origin. The returned value is safe to embed in the
 * signed main-process bundle and cannot carry a path, credentials, or fragment.
 *
 * @param {unknown} value
 * @param {string} [label]
 */
export function parseBuildOrigin(value, label = 'origin') {
  if (typeof value !== 'string' || value.length > 2048 || value !== value.trim()) {
    fail(`${label} must be a non-empty HTTPS origin.`);
  }

  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    fail(`${label} must be a valid HTTPS origin.`);
  }

  if (
    parsed.protocol !== 'https:' ||
    parsed.username ||
    parsed.password ||
    parsed.port ||
    parsed.pathname !== '/' ||
    parsed.search ||
    parsed.hash
  ) {
    fail(`${label} must be a bare HTTPS origin using the default port.`);
  }

  return parsed.origin;
}

/**
 * Validate a renderer-supplied relative API path before it is joined to the
 * immutable API origin. Path segments are intentionally ASCII and unescaped;
 * opaque values belong in the query string or request body.
 *
 * @param {unknown} value
 */
export function parseApiRelativePath(value) {
  if (
    typeof value !== 'string' ||
    value.length < 7 ||
    value.length > 4096 ||
    value !== value.trim() ||
    CONTROL_CHARACTER.test(value) ||
    value.includes('\\') ||
    value.includes('#')
  ) {
    fail('API path is invalid.');
  }

  const question = value.indexOf('?');
  const pathname = question === -1 ? value : value.slice(0, question);
  const query = question === -1 ? '' : value.slice(question + 1);

  if (
    (pathname !== '/api/v1' &&
      pathname !== '/api/v1/' &&
      !pathname.startsWith('/api/v1/')) ||
    pathname.includes('//')
  ) {
    fail('API path must stay below /api/v1.');
  }

  const segments = pathname.split('/').slice(3);
  for (const segment of segments) {
    if (!segment) {
      if (pathname !== '/api/v1/') fail('API path contains an empty segment.');
      continue;
    }
    if (segment === '.' || segment === '..' || !SAFE_API_SEGMENT.test(segment)) {
      fail('API path contains a forbidden segment.');
    }
  }

  if (query) {
    const params = new URLSearchParams(query);
    let count = 0;
    for (const [key, item] of params) {
      count += 1;
      if (
        count > 32 ||
        key.length < 1 ||
        key.length > 64 ||
        item.length > 2048 ||
        CONTROL_CHARACTER.test(key) ||
        CONTROL_CHARACTER.test(item)
      ) {
        fail('API query is invalid.');
      }
    }
  }

  return value;
}

/** @param {string} apiOrigin @param {unknown} relativePath */
export function buildApiUrl(apiOrigin, relativePath) {
  const origin = parseBuildOrigin(apiOrigin, 'API origin');
  const safePath = parseApiRelativePath(relativePath);
  const target = new URL(safePath, `${origin}/`);
  if (target.origin !== origin) fail('API target escaped its configured origin.');
  return target;
}

/** @param {unknown} value */
function isPlainRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** @param {unknown} value */
export function validateRequestHeaders(value) {
  if (value === undefined) return Object.freeze({});
  if (!isPlainRecord(value)) fail('Request headers must be a plain record.');

  /** @type {Record<string, string>} */
  const result = Object.create(null);
  for (const [rawName, rawValue] of Object.entries(value)) {
    const name = rawName.toLowerCase();
    if (
      rawName !== rawName.trim() ||
      !ALLOWED_REQUEST_HEADERS.has(name) ||
      Object.hasOwn(result, name)
    ) {
      fail(`Request header is not allowed: ${rawName}`);
    }
    if (
      typeof rawValue !== 'string' ||
      rawValue.length < 1 ||
      rawValue.length > 256 ||
      rawValue !== rawValue.trim() ||
      CONTROL_CHARACTER.test(rawValue)
    ) {
      fail(`Request header value is invalid: ${rawName}`);
    }
    result[name] = rawValue;
  }

  const contentType = result['content-type']?.toLowerCase();
  if (
    contentType &&
    contentType !== 'application/json' &&
    contentType !== 'application/json; charset=utf-8' &&
    contentType !== 'application/octet-stream'
  ) {
    fail('Only JSON and binary request bodies are allowed.');
  }

  return Object.freeze(result);
}

/** @param {unknown} value */
export function decodeBodyBase64(value) {
  if (value === undefined) return undefined;
  if (
    typeof value !== 'string' ||
    value.length > Math.ceil(MAX_REQUEST_BODY_BYTES / 3) * 4 ||
    value.length % 4 !== 0 ||
    !BASE64.test(value)
  ) {
    fail('Request body must use canonical base64.');
  }
  const body = Buffer.from(value, 'base64');
  if (body.length > MAX_REQUEST_BODY_BYTES || body.toString('base64') !== value) {
    fail('Request body must use canonical base64 within the size limit.');
  }
  return body;
}

/** @param {unknown} value */
export function validateBridgeRequest(value) {
  if (!isPlainRecord(value)) fail('Desktop request must be a plain record.');
  const allowedKeys = new Set(['path', 'method', 'bodyBase64', 'headers']);
  for (const key of Object.keys(value)) {
    if (!allowedKeys.has(key)) fail(`Desktop request field is not allowed: ${key}`);
  }

  if (typeof value.method !== 'string' || !ALLOWED_METHODS.has(value.method)) {
    fail('Desktop request method is not allowed.');
  }
  const pathValue = parseApiRelativePath(value.path);
  const headers = validateRequestHeaders(value.headers);
  const body = decodeBodyBase64(value.bodyBase64);
  if (value.method === 'GET' && body !== undefined) {
    fail('GET requests cannot carry a body.');
  }
  if (body !== undefined && body.length > 0 && !headers['content-type']) {
    fail('A non-empty request body requires content-type.');
  }

  return Object.freeze({
    method: value.method,
    path: pathValue,
    headers,
    body,
  });
}

/**
 * Return a key into the renderer manifest. This never returns a filesystem
 * path and accepts no escaped separators or dot segments.
 *
 * @param {unknown} value
 */
export function parseBundleAssetUrl(value) {
  if (typeof value !== 'string' || value.length > 4096) fail('Bundle URL is invalid.');
  const rawPrefix = `${APP_SCHEME}://${APP_HOST}/`;
  if (!value.startsWith(rawPrefix)) fail('Bundle URL is outside the packaged application.');
  const rawPath = value.slice(rawPrefix.length).split(/[?#]/, 1)[0];
  for (const rawSegment of rawPath.split('/')) {
    let decodedSegment;
    try {
      decodedSegment = decodeURIComponent(rawSegment);
    } catch {
      fail('Bundle URL encoding is invalid.');
    }
    if (decodedSegment === '.' || decodedSegment === '..') {
      fail('Bundle URL path is invalid.');
    }
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    fail('Bundle URL is invalid.');
  }
  if (
    parsed.protocol !== `${APP_SCHEME}:` ||
    parsed.hostname !== APP_HOST ||
    parsed.username ||
    parsed.password ||
    parsed.port ||
    parsed.search ||
    parsed.hash ||
    /%(?:2f|5c|25)/i.test(parsed.pathname)
  ) {
    fail('Bundle URL is outside the packaged application.');
  }

  let decoded;
  try {
    decoded = decodeURIComponent(parsed.pathname);
  } catch {
    fail('Bundle URL encoding is invalid.');
  }
  if (
    !decoded.startsWith('/') ||
    decoded.includes('\\') ||
    decoded.includes('//') ||
    CONTROL_CHARACTER.test(decoded)
  ) {
    fail('Bundle URL path is invalid.');
  }

  const key = decoded === '/' ? 'index.html' : decoded.slice(1);
  const segments = key.split('/');
  if (
    segments.some(
      (segment) =>
        !segment ||
        segment === '.' ||
        segment === '..' ||
        segment.startsWith('.') ||
        !SAFE_API_SEGMENT.test(segment),
    )
  ) {
    fail('Bundle URL path is invalid.');
  }
  return key;
}

/** @param {unknown} value */
export function isTrustedSenderUrl(value) {
  return value === APP_ENTRY_URL;
}

/** @param {unknown} value */
export function isAllowedDownloadUrl(value) {
  return (
    typeof value === 'string' &&
    value.length <= 4096 &&
    !CONTROL_CHARACTER.test(value) &&
    value.startsWith(`blob:${APP_SCHEME}://${APP_HOST}/`)
  );
}

/** @param {unknown} value */
export function sanitizeDownloadName(value) {
  const fallback = 'TBM-export.bin';
  if (typeof value !== 'string') return fallback;
  const basename = value.replaceAll('\\', '/').split('/').at(-1) ?? '';
  const cleaned = basename
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[/:*?"<>|]/g, '_')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 180);
  return cleaned || fallback;
}

/** @param {Record<string, string | string[] | undefined>} headers */
export function normalizeResponseHeaders(headers) {
  /** @type {Record<string, string>} */
  const result = Object.create(null);
  for (const [rawName, rawValue] of Object.entries(headers)) {
    const name = rawName.toLowerCase();
    if (!ALLOWED_RESPONSE_HEADERS.has(name) || rawValue === undefined) continue;
    const value = Array.isArray(rawValue) ? rawValue.join(', ') : rawValue;
    if (
      value.length > 2048 ||
      CONTROL_CHARACTER.test(value) ||
      Object.hasOwn(result, name)
    ) {
      continue;
    }
    result[name] = value;
  }
  return Object.freeze(result);
}
