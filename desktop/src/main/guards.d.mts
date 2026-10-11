export const APP_SCHEME: 'app';
export const APP_HOST: 'bundle';
export const APP_ENTRY_URL: 'app://bundle/index.html';
export const IPC_CHANNEL: 'tbm-desktop:request';
export const DESKTOP_PARTITION: 'persist:tbm-secure-v1';
export const MAX_REQUEST_BODY_BYTES: number;
export const MAX_RESPONSE_BODY_BYTES: number;
export const MAX_CONCURRENT_REQUESTS: number;
export const REQUEST_TIMEOUT_MS: number;
export const SECURE_WEB_PREFERENCES: Readonly<{
  nodeIntegration: false;
  nodeIntegrationInWorker: false;
  nodeIntegrationInSubFrames: false;
  contextIsolation: true;
  sandbox: true;
  webviewTag: false;
  webSecurity: true;
  allowRunningInsecureContent: false;
  experimentalFeatures: false;
  safeDialogs: true;
  navigateOnDragDrop: false;
  spellcheck: false;
}>;

export interface ValidatedBridgeRequest {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
  headers: Readonly<Record<string, string>>;
  body?: Buffer;
}

export function parseBuildOrigin(value: unknown, label?: string): string;
export function parseApiRelativePath(value: unknown): string;
export function buildApiUrl(apiOrigin: string, relativePath: unknown): URL;
export function validateRequestHeaders(
  value: unknown,
): Readonly<Record<string, string>>;
export function decodeBodyBase64(value: unknown): Buffer | undefined;
export function validateBridgeRequest(value: unknown): ValidatedBridgeRequest;
export function parseBundleAssetUrl(value: unknown): string;
export function isTrustedSenderUrl(value: unknown): boolean;
export function isAllowedDownloadUrl(value: unknown): boolean;
export function sanitizeDownloadName(value: unknown): string;
export function normalizeResponseHeaders(
  headers: Record<string, string | string[] | undefined>,
): Readonly<Record<string, string>>;
