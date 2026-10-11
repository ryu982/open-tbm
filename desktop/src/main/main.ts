import {
  app,
  BrowserWindow,
  ipcMain,
  Menu,
  net,
  protocol,
  session,
  type Session,
  type WebContents,
} from 'electron';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  APP_ENTRY_URL,
  APP_SCHEME,
  DESKTOP_PARTITION,
  IPC_CHANNEL,
  MAX_CONCURRENT_REQUESTS,
  MAX_RESPONSE_BODY_BYTES,
  REQUEST_TIMEOUT_MS,
  SECURE_WEB_PREFERENCES,
  buildApiUrl,
  isAllowedDownloadUrl,
  isTrustedSenderUrl,
  normalizeResponseHeaders,
  parseBuildOrigin,
  parseBundleAssetUrl,
  sanitizeDownloadName,
  validateBridgeRequest,
  type ValidatedBridgeRequest,
} from './guards.mjs';

const API_ORIGIN = parseBuildOrigin(__TBM_API_ORIGIN__, 'TBM_API_ORIGIN');
const TRUSTED_APP_ORIGIN = parseBuildOrigin(
  __TBM_APP_ORIGIN__,
  'TBM_APP_ORIGIN',
);
const RENDERER_ROOT = path.resolve(__dirname, '../renderer');
const PRELOAD_PATH = path.resolve(__dirname, 'preload.cjs');

const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "base-uri 'none'",
  "object-src 'none'",
  "frame-src 'none'",
  "child-src 'none'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "media-src 'self' data: blob:",
  'connect-src blob:',
  "worker-src 'self' blob:",
  "manifest-src 'none'",
  "form-action 'none'",
].join('; ');

const SECURITY_HEADERS = Object.freeze({
  'Cache-Control': 'no-store',
  'Content-Security-Policy': CONTENT_SECURITY_POLICY,
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy':
    'camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), hid=(), bluetooth=(), display-capture=(), clipboard-read=()',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
});

const MIME_TYPES: Readonly<Record<string, string>> = Object.freeze({
  '.css': 'text/css; charset=utf-8',
  '.gif': 'image/gif',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
});

type DesktopResponse = Readonly<{
  status: number;
  headers: Record<string, string>;
  bodyBase64: string;
}>;

protocol.registerSchemesAsPrivileged([
  {
    scheme: APP_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      bypassCSP: false,
      allowServiceWorkers: false,
      supportFetchAPI: true,
      corsEnabled: false,
      stream: true,
      codeCache: true,
      allowExtensions: false,
    },
  },
]);
app.enableSandbox();

let mainWindow: BrowserWindow | null = null;
let inFlightRequests = 0;

async function createRendererManifest(
  root: string,
): Promise<ReadonlyMap<string, string>> {
  const manifest = new Map<string, string>();

  async function visit(directory: string, prefix: string): Promise<void> {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink() || entry.name.startsWith('.')) continue;
      const absolutePath = path.join(directory, entry.name);
      const key = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await visit(absolutePath, key);
      } else if (entry.isFile()) {
        manifest.set(key, absolutePath);
      }
    }
  }

  await visit(root, '');
  if (!manifest.has('index.html')) {
    throw new Error('The packaged renderer does not contain index.html.');
  }
  return manifest;
}

async function registerBundleProtocol(desktopSession: Session): Promise<void> {
  const manifest = await createRendererManifest(RENDERER_ROOT);
  desktopSession.protocol.handle(APP_SCHEME, async (request) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method not allowed', {
        status: 405,
        headers: {
          ...SECURITY_HEADERS,
          Allow: 'GET, HEAD',
          'Content-Type': 'text/plain; charset=utf-8',
        },
      });
    }

    let key: string;
    try {
      key = parseBundleAssetUrl(request.url);
    } catch {
      return new Response('Bad request', {
        status: 400,
        headers: {
          ...SECURITY_HEADERS,
          'Content-Type': 'text/plain; charset=utf-8',
        },
      });
    }

    const absolutePath = manifest.get(key);
    if (!absolutePath) {
      return new Response('Not found', {
        status: 404,
        headers: {
          ...SECURITY_HEADERS,
          'Content-Type': 'text/plain; charset=utf-8',
        },
      });
    }

    const headers = {
      ...SECURITY_HEADERS,
      'Content-Type':
        MIME_TYPES[path.extname(key).toLowerCase()] ??
        'application/octet-stream',
    };
    if (request.method === 'HEAD') {
      return new Response(null, { status: 200, headers });
    }
    const file = await fs.readFile(absolutePath);
    return new Response(new Uint8Array(file), { status: 200, headers });
  });
}

function configureSession(desktopSession: Session): void {
  desktopSession.setPermissionCheckHandler(() => false);
  desktopSession.setPermissionRequestHandler((_contents, _permission, callback) => {
    callback(false);
  });
  desktopSession.setDevicePermissionHandler(() => false);
  desktopSession.setSpellCheckerEnabled(false);
  desktopSession.setSSLConfig({ minVersion: 'tls1.2', maxVersion: 'tls1.3' });

  desktopSession.on('will-download', (event, item, contents) => {
    const sourceUrl = contents?.getURL();
    if (
      !mainWindow ||
      contents !== mainWindow.webContents ||
      !isTrustedSenderUrl(sourceUrl) ||
      !isAllowedDownloadUrl(item.getURL())
    ) {
      event.preventDefault();
      return;
    }

    item.setSaveDialogOptions({
      title: 'TBM 파일 내보내기',
      buttonLabel: '저장',
      defaultPath: sanitizeDownloadName(item.getFilename()),
    });
  });
}

function lockDownWebContents(contents: WebContents): void {
  contents.on('will-attach-webview', (event) => event.preventDefault());
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', (event, navigationUrl) => {
    if (!isTrustedSenderUrl(navigationUrl)) event.preventDefault();
  });
  contents.on('will-redirect', (event) => event.preventDefault());
}

function performApiRequest(
  desktopSession: Session,
  input: ValidatedBridgeRequest,
): Promise<DesktopResponse> {
  const target = buildApiUrl(API_ORIGIN, input.path);

  return new Promise((resolve, reject) => {
    let settled = false;
    let responseBytes = 0;

    const fixedHeaders: Record<string, string> = {
      Accept: 'application/json, application/octet-stream',
      'Cache-Control': 'no-store',
      Origin: TRUSTED_APP_ORIGIN,
      'X-TBM-Desktop-Version': app.getVersion(),
      ...input.headers,
    };

    const request = net.request({
      url: target.href,
      method: input.method,
      headers: fixedHeaders,
      session: desktopSession,
      credentials: 'include',
      redirect: 'error',
      origin: TRUSTED_APP_ORIGIN,
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
    });

    const timeout = setTimeout(() => {
      request.abort();
      finishWithError(new Error('API request timed out.'));
    }, REQUEST_TIMEOUT_MS);

    function finishWithError(error: Error): void {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      reject(error);
    }

    function finishWithResponse(response: DesktopResponse): void {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve(response);
    }

    request.on('login', (_authInfo, callback) => callback());
    request.on('redirect', () => {
      request.abort();
      finishWithError(new Error('API redirects are not allowed.'));
    });
    request.on('error', () => {
      finishWithError(new Error('The TBM API request failed.'));
    });
    request.on('response', (response) => {
      const declaredLength = Number(response.headers['content-length']?.[0]);
      if (
        Number.isFinite(declaredLength) &&
        declaredLength > MAX_RESPONSE_BODY_BYTES
      ) {
        request.abort();
        finishWithError(new Error('API response exceeds the size limit.'));
        return;
      }

      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer | Uint8Array | string) => {
        if (settled) return;
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        responseBytes += bytes.length;
        if (responseBytes > MAX_RESPONSE_BODY_BYTES) {
          request.abort();
          finishWithError(new Error('API response exceeds the size limit.'));
          return;
        }
        chunks.push(bytes);
      });
      response.on('error', () => {
        finishWithError(new Error('The TBM API response failed.'));
      });
      response.on('aborted', () => {
        finishWithError(new Error('The TBM API response was interrupted.'));
      });
      response.on('end', () => {
        if (settled) return;
        if (response.headers['set-cookie']) {
          void desktopSession.cookies.flushStore().catch(() => undefined);
        }
        finishWithResponse(
          Object.freeze({
            status: response.statusCode ?? 502,
            headers: normalizeResponseHeaders(response.headers),
            bodyBase64: Buffer.concat(chunks, responseBytes).toString('base64'),
          }),
        );
      });
    });

    if (input.body !== undefined) request.write(input.body);
    request.end();
  });
}

function registerIpc(desktopSession: Session): void {
  ipcMain.handle(IPC_CHANNEL, async (event, rawInput: unknown) => {
    if (
      !mainWindow ||
      event.sender !== mainWindow.webContents ||
      event.senderFrame !== event.sender.mainFrame ||
      !isTrustedSenderUrl(event.senderFrame.url)
    ) {
      throw new Error('Untrusted IPC sender.');
    }
    if (inFlightRequests >= MAX_CONCURRENT_REQUESTS) {
      throw new Error('Too many API requests are in progress.');
    }

    const input = validateBridgeRequest(rawInput);
    inFlightRequests += 1;
    try {
      return await performApiRequest(desktopSession, input);
    } finally {
      inFlightRequests -= 1;
    }
  });
}

async function createWindow(desktopSession: Session): Promise<void> {
  const window = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 840,
    minHeight: 640,
    show: false,
    backgroundColor: '#f8fafc',
    autoHideMenuBar: true,
    webPreferences: {
      ...SECURE_WEB_PREFERENCES,
      preload: PRELOAD_PATH,
      session: desktopSession,
      devTools: !app.isPackaged,
    },
  });
  mainWindow = window;
  lockDownWebContents(window.webContents);
  window.setMenuBarVisibility(false);
  window.once('ready-to-show', () => window.show());
  window.on('closed', () => {
    if (mainWindow === window) mainWindow = null;
  });
  await window.loadURL(APP_ENTRY_URL);
}

const ownsInstance = app.requestSingleInstanceLock();
if (!ownsInstance) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  app.on('web-contents-created', (_event, contents) => {
    contents.on('will-attach-webview', (event) => event.preventDefault());
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  });

  app.whenReady()
    .then(async () => {
      Menu.setApplicationMenu(null);
      if (process.platform === 'win32') {
        app.setAppUserModelId('kr.tbm.secure');
      }
      const desktopSession = session.fromPartition(DESKTOP_PARTITION, {
        cache: true,
      });
      configureSession(desktopSession);
      await registerBundleProtocol(desktopSession);
      registerIpc(desktopSession);
      await createWindow(desktopSession);

      app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) {
          void createWindow(desktopSession);
        }
      });
    })
    .catch(() => app.quit());
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
