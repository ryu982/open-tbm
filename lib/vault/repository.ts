import {
  CONTENT_LIBRARY_STORAGE_KEY,
  LEGACY_DRAFT_STORAGE_KEY,
  LOG_STORAGE_KEY,
  loadContentLibrary as loadLegacyContentLibrary,
  loadLogs as loadLegacyLogs,
  type ContentLibraryState,
  type HazardFollowUp,
  type LoadLogsResult,
  type Photo,
  type TBMLog,
} from '../storage';
import { apiResponse, bytesFromJSON, bytesToJSON } from './api';
import {
  decodeObject,
  encodeObject,
  openObject,
  sealObject,
  VAULT_CRYPTO_LIMITS,
  VAULT_SUITE,
  type ObjectContext,
  type UnlockedVault,
  type VaultKeyBundle,
} from './crypto';
import {
  transactionDone,
  type LocalHead,
  type StoredObject,
  type VaultDB,
} from './idb';
import type { SaveResult, TBMStoragePort } from './port';
import type { SignatureEvidence, SignatureSource } from '../signatures';
import {fetchSignatureEvidence,mergeSignatureEvidence,validateSignatureEvidence} from '../signature-evidence';

export type VaultStatus = {
  dataVersion?: number;
  remoteChecked?: boolean;
  state:
    | 'idle'
    | 'saving'
    | 'syncing'
    | 'offline'
    | 'conflict'
    | 'error'
    | 'synced';
  pending: number;
  message: string;
  bytes: number;
};

// localOnly marks a revision that has never left this device (no upload
// attempt, backup export, or import). Only such revisions may be collapsed.
type RepositoryHead = LocalHead & { sequence?: number; localOnly?: boolean };
type RepositoryRevision = RepositoryHead & {
  remote?: boolean;
  superseded?: boolean;
};

type AttachmentRef = {
  format: 'tbm-photo-ref';
  version: 1;
  objectId: string;
  revisionId: string;
  mime: string;
  size: number;
};

type StoredPhoto = Photo & { dataUrl: ''; __attachment: AttachmentRef };

type RepositoryPayload = {
  format: 'tbm-repository-payload';
  version: 1;
  type: 'log' | 'library' | 'legacy-archive' | 'library-conflict' | 'followup';
  recordId: string;
  order?: number;
  log?: TBMLog;
  state?: ContentLibraryState;
  raw?: { logs: string | null; draft: string | null; library: string | null };
  digest?: string;
  logId?: string;
  followUps?: Record<string, HazardFollowUp>;
  conflictCopyOf?: string;
  deleted?: boolean;
};

type LoadedLogBaseline = {
  recordId: string;
  revisionId: string | null;
  signature: string;
  storedLog?: TBMLog;
  deleted: boolean;
};

type LibraryBaseline = {
  recordId: string;
  revisionId: string | null;
  signature: string;
};

type PreparedCommit = {
  head: RepositoryHead;
  revision: RepositoryRevision;
  objects: StoredObject[];
  expected: string | null;
};

type SourceAttachmentMapping = { url: string; ref: AttachmentRef };
type StagedAttachment = SourceAttachmentMapping & { object: StoredObject };

type WireChange = {
  recordId: string;
  revisionId: string;
  parentRevisionId: string | null;
  objectId: string;
  objectIds: string[];
  deleted: boolean;
  sequence: number;
};

type BackupObjectEntry = {
  id: string;
  length: number;
  sha256: string;
  context: ObjectContext;
};

type BackupManifest = {
  format: 'tbm-encrypted-backup-manifest';
  version: 1 | 2;
  vaultId: string;
  backupId: string;
  createdAt: number;
  objects: BackupObjectEntry[];
  heads: RepositoryHead[];
  revisions: RepositoryRevision[];
  libraryRecordId?: string;
  totalObjectBytes: number;
  signatureObjectIds?: string[];
};

const EMPTY_LIBRARY: ContentLibraryState = {
  schemaVersion: 1,
  customItems: [],
  overrides: {},
  hiddenDefaultIds: [],
};

const PRIMARY_KIND = 'record';
const PHOTO_KIND = 'photo';
const BACKUP_KIND = 'backup-manifest';
const MAX_SERVER_OBJECT_BYTES = 25 * 1024 * 1024;
const MAX_BACKUP_BYTES = 512 * 1024 * 1024;
const MAX_BACKUP_OBJECTS = 10_000;
const MAX_BACKUP_BUNDLE_BYTES = 64 * 1024;
const MAX_BACKUP_MANIFEST_BYTES = 22 * 1024 * 1024;
// Server commit schema allows at most 100 unique objects, including the primary record object.
const MAX_REVISION_OBJECTS = 100;
const PULL_PREFETCH_WINDOW = 4;
// Two-step rollout: this release marks, claims, and pins localOnly revisions
// but does not collapse them. Tabs still running the previous release share
// the same IndexedDB and post without claiming, so collapsing now could
// rewrite a revision they are sending. Enable once this release is the oldest
// code that can still be open. Markers written while such tabs coexisted can
// survive (the old code copies rows verbatim on post, export, and import), so
// the enabling release must not trust them: clear existing localOnly markers
// once on first run, or switch collapse to a new marker key.
const COLLAPSE_LOCAL_REVISIONS = false;
// Two-step rollout, like collapsing: this release reads follow-up records and
// skips record types it does not know, but writes none. The previous release
// stops syncing (and fails to list records) on an unknown type, so enable
// writes only once this release is the oldest code in use and the oldest
// rollback target.
const FOLLOW_UP_RECORDS = false;
const BACKUP_HEADER_BYTES = 32;
const BACKUP_MAGIC = new TextEncoder().encode('TBMBKP01');
const utf8 = new TextEncoder();
const utf8Fatal = new TextDecoder('utf-8', { fatal: true });
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

class RepositoryConflictError extends Error {
  constructor(
    message = '다른 탭이나 기기에서 기록이 변경되었습니다. 새로 불러온 뒤 다시 저장하세요.',
  ) {
    super(message);
    this.name = 'RepositoryConflictError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

function newId(): string {
  return crypto.randomUUID().toLowerCase();
}

function copyBytes(value: Uint8Array): Uint8Array<ArrayBuffer> {
  const result = new Uint8Array(value.byteLength);
  result.set(value);
  return result;
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  let difference = 0;
  for (let index = 0; index < left.byteLength; index += 1)
    difference |= left[index] ^ right[index];
  return difference === 0;
}

function normalizeJson(value: unknown, stack = new Set<object>()): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean')
    return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (
    typeof value === 'undefined' ||
    typeof value === 'function' ||
    typeof value === 'symbol'
  )
    return undefined;
  if (typeof value === 'bigint')
    throw new TypeError('BigInt 값은 기록에 저장할 수 없습니다.');
  if (typeof value !== 'object') return undefined;
  if (stack.has(value))
    throw new TypeError('순환 참조가 있는 값은 기록에 저장할 수 없습니다.');
  stack.add(value);
  let normalized: unknown;
  if (Array.isArray(value)) {
    normalized = value.map((item) => normalizeJson(item, stack) ?? null);
  } else {
    const output: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const item = normalizeJson(
        (value as Record<string, unknown>)[key],
        stack,
      );
      if (item !== undefined) output[key] = item;
    }
    normalized = output;
  }
  stack.delete(value);
  return normalized;
}

function canonicalJson(value: unknown): string {
  const normalized = normalizeJson(value);
  if (normalized === undefined) throw new TypeError('저장할 수 없는 값입니다.');
  return JSON.stringify(normalized);
}

function encodeJson(value: unknown): Uint8Array {
  const bytes = utf8.encode(canonicalJson(value));
  if (bytes.byteLength > VAULT_CRYPTO_LIMITS.maxPlaintextBytes) {
    throw new Error('암호화할 기록이 허용 크기를 초과합니다.');
  }
  return bytes;
}

function parseJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(utf8Fatal.decode(bytes)) as unknown;
  } catch {
    throw new Error('암호화된 기록의 JSON 형식이 올바르지 않습니다.');
  }
}

function uniqueIds(primary: string, values: readonly string[]): string[] {
  const result = [primary, ...values.filter((value) => value !== primary)];
  return [...new Set(result)];
}

function apiCode(error: unknown): string | undefined {
  if (!isRecord(error)) return undefined;
  return typeof error.code === 'string' ? error.code : undefined;
}

function apiStatus(error: unknown): number | undefined {
  if (!isRecord(error)) return undefined;
  return typeof error.status === 'number' ? error.status : undefined;
}

function safeApiMessage(error: unknown): string {
  return error instanceof Error
    ? error.message
    : '동기화 요청을 처리하지 못했습니다.';
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const input =
    bytes.buffer instanceof ArrayBuffer
      ? (bytes as Uint8Array<ArrayBuffer>)
      : new Uint8Array(bytes);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', input));
  return [...digest]
    .map((value) => value.toString(16).padStart(2, '0'))
    .join('');
}

function contextEqual(left: ObjectContext, right: ObjectContext): boolean {
  return (
    left.id === right.id &&
    left.revision === right.revision &&
    left.kind === right.kind
  );
}

function validateAttachment(value: unknown): AttachmentRef {
  if (
    !isRecord(value) ||
    value.format !== 'tbm-photo-ref' ||
    value.version !== 1 ||
    !isUuid(value.objectId) ||
    value.revisionId !== value.objectId ||
    typeof value.mime !== 'string' ||
    !/^image\/[a-z0-9.+-]{1,100}$/i.test(value.mime) ||
    !Number.isSafeInteger(value.size) ||
    (value.size as number) < 0 ||
    (value.size as number) > VAULT_CRYPTO_LIMITS.maxPlaintextBytes
  ) {
    throw new Error('암호화된 사진 참조가 올바르지 않습니다.');
  }
  return {
    format: 'tbm-photo-ref',
    version: 1,
    objectId: value.objectId,
    revisionId: value.objectId,
    mime: value.mime,
    size: value.size as number,
  };
}

const KNOWN_PAYLOAD_TYPES = [
  'log',
  'library',
  'legacy-archive',
  'library-conflict',
  'followup',
];

/**
 * A record type added by a newer release is authenticated like any other but
 * skipped by every reader here, so a newer device never stops this one from
 * syncing (and an older release can still be deployed as a rollback).
 */
function isKnownPayload(payload: RepositoryPayload): boolean {
  return KNOWN_PAYLOAD_TYPES.includes(payload.type);
}

function validatePayload(
  value: unknown,
  expectedRecordId?: string,
): RepositoryPayload {
  if (
    !isRecord(value) ||
    value.format !== 'tbm-repository-payload' ||
    value.version !== 1 ||
    !isUuid(value.recordId) ||
    (expectedRecordId && value.recordId !== expectedRecordId) ||
    typeof value.type !== 'string' ||
    !/^[a-z][a-z0-9-]{0,40}$/.test(value.type)
  ) {
    throw new Error('암호화된 저장 레코드 형식이 올바르지 않습니다.');
  }
  if (!KNOWN_PAYLOAD_TYPES.includes(value.type)) {
    return value as unknown as RepositoryPayload;
  }
  if (value.type === 'log') {
    if (
      !isRecord(value.log) ||
      typeof value.log.id !== 'string' ||
      !Array.isArray(value.log.photos)
    ) {
      throw new Error('암호화된 TBM 기록 형식이 올바르지 않습니다.');
    }
    for (const photo of value.log.photos) {
      if (!isRecord(photo) || typeof photo.dataUrl !== 'string')
        throw new Error('암호화된 사진 메타데이터가 올바르지 않습니다.');
      if (photo.dataUrl !== '' || photo.__attachment === undefined)
        throw new Error('사진 평문은 레코드 객체에 포함할 수 없습니다.');
      validateAttachment(photo.__attachment);
    }
    if (
      value.order !== undefined &&
      (!Number.isSafeInteger(value.order) || (value.order as number) < 0)
    ) {
      throw new Error('암호화된 TBM 기록 순서가 올바르지 않습니다.');
    }
  } else if (value.type === 'followup') {
    if (
      typeof value.logId !== 'string' ||
      !value.logId ||
      !isRecord(value.followUps) ||
      !Object.values(value.followUps).every(
        (entry) => isRecord(entry) && typeof entry.updatedAt === 'number',
      )
    ) {
      throw new Error('암호화된 조치 현황 형식이 올바르지 않습니다.');
    }
  } else if (value.type === 'library' || value.type === 'library-conflict') {
    if (
      !isRecord(value.state) ||
      value.state.schemaVersion !== 1 ||
      !Array.isArray(value.state.customItems) ||
      !isRecord(value.state.overrides) ||
      !Array.isArray(value.state.hiddenDefaultIds)
    ) {
      throw new Error('암호화된 콘텐츠 라이브러리 형식이 올바르지 않습니다.');
    }
  } else {
    const raw = value.raw;
    if (
      !isRecord(raw) ||
      !['logs', 'draft', 'library'].every(
        (key) => raw[key] === null || typeof raw[key] === 'string',
      ) ||
      typeof value.digest !== 'string' ||
      !/^[0-9a-f]{64}$/.test(value.digest)
    ) {
      throw new Error('암호화된 이전 자료 보관본 형식이 올바르지 않습니다.');
    }
  }
  return value as RepositoryPayload;
}

/**
 * Bounds a sync request. Sync passes its own cancel signal, which would
 * otherwise replace the API client's default timeout, so one stalled request
 * could hold the single in-flight sync forever.
 */
function withTimeout(signal: AbortSignal, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  if (typeof AbortSignal.any === 'function')
    return AbortSignal.any([signal, timeout]);
  const controller = new AbortController();
  const forward = (source: AbortSignal) => controller.abort(source.reason);
  if (signal.aborted) forward(signal);
  else signal.addEventListener('abort', () => forward(signal), { once: true });
  timeout.addEventListener('abort', () => forward(timeout), { once: true });
  return controller.signal;
}

function cloneJson<T>(value: T): T {
  return JSON.parse(canonicalJson(value)) as T;
}

function withoutLocalOnly<T extends RepositoryHead>(value: T): T {
  const { localOnly: _localOnly, ...rest } = value;
  return rest as T;
}

function sameAttachmentRef(
  known: AttachmentRef | undefined,
  ref: AttachmentRef,
): boolean {
  return Boolean(
    known &&
    known.objectId === ref.objectId &&
    known.revisionId === ref.revisionId &&
    known.mime === ref.mime &&
    known.size === ref.size,
  );
}

function sameWireRevision(
  local: RepositoryRevision,
  change: WireChange,
): boolean {
  return (
    local.recordId === change.recordId &&
    local.objectId === change.objectId &&
    local.parentRevisionId === change.parentRevisionId &&
    local.deleted === change.deleted &&
    canonicalJson([...local.objectIds].sort()) ===
      canonicalJson([...change.objectIds].sort())
  );
}

function bodyBytes(bytes: Uint8Array): ArrayBuffer {
  return copyBytes(bytes).buffer;
}

function emptyLoadResult(): LoadLogsResult {
  return [] as LoadLogsResult;
}

function isOwnedBlobUrl(value: string): boolean {
  return value.startsWith('blob:');
}

function decodeDataUrl(value: string): { mime: string; bytes: Uint8Array } {
  if (value.length > 28 * 1024 * 1024)
    throw new Error('사진이 허용 크기를 초과합니다.');
  const comma = value.indexOf(',');
  if (!value.startsWith('data:') || comma < 6)
    throw new Error('사진 데이터 URL 형식이 올바르지 않습니다.');
  const descriptor = value.slice(5, comma);
  const parts = descriptor.split(';');
  const mime = (parts.shift() || '').toLowerCase();
  const base64 = parts.length === 1 && parts[0].toLowerCase() === 'base64';
  if (
    !/^image\/[a-z0-9.+-]{1,100}$/i.test(mime) ||
    (!base64 && parts.length > 0)
  ) {
    throw new Error('지원하지 않는 사진 형식입니다.');
  }
  let bytes: Uint8Array;
  try {
    if (base64) {
      const encoded = value.slice(comma + 1);
      if (
        encoded.length >
        Math.ceil(VAULT_CRYPTO_LIMITS.maxPlaintextBytes / 3) * 4 + 4
      )
        throw new Error('large');
      const raw = atob(encoded);
      bytes = Uint8Array.from(raw, (char) => char.charCodeAt(0));
    } else {
      bytes = utf8.encode(decodeURIComponent(value.slice(comma + 1)));
    }
  } catch {
    throw new Error('사진 데이터 URL을 해석하지 못했습니다.');
  }
  if (bytes.byteLength > VAULT_CRYPTO_LIMITS.maxPlaintextBytes)
    throw new Error('사진이 허용 크기를 초과합니다.');
  return { mime, bytes };
}

function parseBundle(value: unknown): VaultKeyBundle {
  const converted = bytesFromJSON(value);
  const allowedKeys = [
    'ciphertext',
    'format',
    'keyGeneration',
    'nonce',
    'salt',
    'suite',
    'vaultId',
    'version',
  ];
  if (
    !isRecord(converted) ||
    converted.format !== 'tbm-vault-key-bundle' ||
    converted.version !== 1 ||
    converted.suite !== VAULT_SUITE ||
    typeof converted.vaultId !== 'string' ||
    converted.vaultId.length === 0 ||
    converted.vaultId.length > VAULT_CRYPTO_LIMITS.maxVaultIdBytes ||
    utf8.encode(converted.vaultId).byteLength >
      VAULT_CRYPTO_LIMITS.maxVaultIdBytes ||
    utf8Fatal.decode(utf8.encode(converted.vaultId)) !== converted.vaultId ||
    Object.keys(converted).sort().join('\0') !==
      allowedKeys.sort().join('\0') ||
    converted.keyGeneration !== 1 ||
    !(converted.salt instanceof Uint8Array) ||
    converted.salt.byteLength !== 32 ||
    !(converted.nonce instanceof Uint8Array) ||
    converted.nonce.byteLength !== 12 ||
    !(converted.ciphertext instanceof Uint8Array) ||
    converted.ciphertext.byteLength !== 48
  ) {
    throw new Error('백업 키 묶음 형식이 올바르지 않습니다.');
  }
  return converted as unknown as VaultKeyBundle;
}

export class VaultRepository implements TBMStoragePort {
  private readonly offlineOnly: boolean;
  private readonly collapseLocal: boolean;
  /** Present only when follow-up writes are enabled (see FOLLOW_UP_RECORDS). */
  readonly saveFollowUp?: (
    logId: string,
    hazardId: string,
    followUp: HazardFollowUp,
  ) => Promise<SaveResult>;
  private readonly requestTimeoutMs: number;
  private readonly onStatus?: (status: VaultStatus) => void;
  private readonly loadedLogs = new Map<string, LoadedLogBaseline>();
  private logsBaselineLoaded = false;
  private readonly recordIdByLogId = new Map<string, string>();
  private readonly logIdByRecordId = new Map<string, string>();
  private libraryBaseline: LibraryBaseline | null = null;
  private writeTail: Promise<void> = Promise.resolve();
  private lastWriteFailure: unknown = null;
  private syncPromise: Promise<void> | null = null;
  private syncAgain = false;
  private disposed = false;
  private dataVersion = 0;
  private remoteChecked = false;
  private estimatedBytes = 0;
  // Local objects are immutable and never deleted, so a size per ID keeps the
  // byte estimate exact without rereading photo ciphertext on every status.
  private readonly objectSizes = new Map<string, number>();
  // Follow-up records by record ID. Several may exist for one TBM record
  // (concurrent devices); reads keep the newest entry per hazard.
  private readonly followUpHeads = new Map<
    string,
    { logId: string; revisionId: string; followUps: Record<string, HazardFollowUp> }
  >();
  private readonly pushedRevisionIds = new Set<string>();
  private readonly blobUrlByObjectId = new Map<string, string>();
  private readonly attachmentByUrl = new Map<string, AttachmentRef>();
  private readonly committedSourceBlobUrls = new Set<string>();
  private readonly abortControllers = new Set<AbortController>();

  constructor(
    private readonly userId: string,
    private readonly keys: UnlockedVault,
    private readonly db: VaultDB,
    onStatus?: (status: VaultStatus) => void,
    options: {
      offlineOnly?: boolean;
      collapseLocalRevisions?: boolean;
      followUpRecords?: boolean;
      requestTimeoutMs?: number;
    } = {},
  ) {
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(userId))
      throw new Error('사용자 식별자가 올바르지 않습니다.');
    this.offlineOnly = Boolean(options.offlineOnly);
    this.collapseLocal =
      options.collapseLocalRevisions ?? COLLAPSE_LOCAL_REVISIONS;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
    if (options.followUpRecords ?? FOLLOW_UP_RECORDS)
      this.saveFollowUp = (logId, hazardId, followUp) =>
        this.writeFollowUp(logId, hazardId, followUp);
    this.onStatus = onStatus;
    void this.countStoredBytes().catch(() => undefined);
  }

  private request(
    path: string,
    init: RequestInit = {},
    timeoutMs = this.requestTimeoutMs,
  ): Promise<Response> {
    return apiResponse(
      path,
      init.signal ? { ...init, signal: withTimeout(init.signal, timeoutMs) } : init,
      {
        id: this.userId,
        vaultId: this.keys.vaultId,
      },
    );
  }

  private async apiJson<T>(
    path: string,
    body: unknown,
    signal: AbortSignal,
  ): Promise<T> {
    const response = await this.request(path, {
      method: body === undefined ? 'GET' : 'POST',
      ...(body === undefined
        ? {}
        : {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }),
      signal,
    });
    return response.json() as Promise<T>;
  }

  private assertActive(): void {
    if (this.disposed) throw new Error('닫힌 암호화 보관함입니다.');
  }

  private trackSize(id: string, bytes: number): void {
    if (this.objectSizes.has(id)) return;
    this.objectSizes.set(id, bytes);
    this.estimatedBytes += bytes;
  }

  private trackObjects(objects: readonly StoredObject[]): void {
    for (const object of objects)
      this.trackSize(object.id, object.bytes.byteLength);
  }

  /**
   * Counts existing ciphertext in short cursor batches. Holding one object at a
   * time avoids loading every photo into memory, and separate transactions let
   * saves proceed between batches.
   */
  private async countStoredBytes(): Promise<void> {
    let after: string | undefined;
    for (;;) {
      const batch = await new Promise<Array<[string, number]>>(
        (resolve, reject) => {
          const tx = this.db.db.transaction('objects');
          const sizes: Array<[string, number]> = [];
          const request = tx
            .objectStore('objects')
            .openCursor(
              after === undefined
                ? undefined
                : IDBKeyRange.lowerBound(after, true),
            );
          request.onsuccess = () => {
            const cursor = request.result;
            if (!cursor) return;
            const object = cursor.value as StoredObject;
            sizes.push([object.id, object.bytes.byteLength]);
            if (sizes.length < 64) cursor.continue();
          };
          tx.oncomplete = () => resolve(sizes);
          tx.onerror = tx.onabort = () =>
            reject(tx.error ?? new Error('기기 저장 용량을 읽지 못했습니다.'));
        },
      );
      if (this.disposed || batch.length === 0) return;
      for (const [id, bytes] of batch) this.trackSize(id, bytes);
      after = batch.at(-1)![0];
    }
  }

  private async pendingRevisionCount(): Promise<number> {
    const revisions = await this.db.all<RepositoryRevision>('revisions');
    return revisions.filter(
      (revision) => revision.pending && !revision.superseded,
    ).length;
  }

  private async emit(
    state: VaultStatus['state'],
    message: string,
  ): Promise<void> {
    if (this.disposed) return;
    const metrics = { pending: 0, bytes: this.estimatedBytes };
    try {
      metrics.pending = await this.pendingRevisionCount();
    } catch {
      /* keep the last safe estimate */
    }
    metrics.bytes = this.estimatedBytes;
    if (this.disposed) return;
    try {
      this.onStatus?.({
        state,
        message,
        ...metrics,
        dataVersion: this.dataVersion,
        remoteChecked: this.remoteChecked,
      });
    } catch {
      /* observers cannot invalidate a durable write */
    }
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    this.assertActive();
    const result = this.writeTail.then(operation);
    this.writeTail = result.then(
      () => undefined,
      (error) => {
        this.lastWriteFailure = error;
      },
    );
    return result;
  }

  private async objectForHead(head: LocalHead): Promise<StoredObject> {
    const stored = await this.db.get<StoredObject>('objects', head.objectId);
    if (!stored) throw new Error('암호화된 기록 객체가 기기에 없습니다.');
    return stored;
  }

  private async payloadForHead(head: LocalHead): Promise<RepositoryPayload> {
    const stored = await this.objectForHead(head);
    const sealed = decodeObject(stored.bytes);
    const plaintext = await openObject(this.keys, sealed, {
      id: head.objectId,
      revision: head.revisionId,
      kind: PRIMARY_KIND,
    });
    const payload = validatePayload(parseJson(plaintext), head.recordId);
    const references =
      payload.type === 'log' && payload.log
        ? payload.log.photos.map(
            (photo) =>
              validateAttachment((photo as StoredPhoto).__attachment).objectId,
          )
        : [];
    const expected = uniqueIds(head.objectId, references).sort();
    if (
      isKnownPayload(payload) &&
      canonicalJson(expected) !== canonicalJson([...head.objectIds].sort())
    ) {
      throw new Error(
        '기기 revision 객체 목록이 암호화 본문과 일치하지 않습니다.',
      );
    }
    return payload;
  }

  private validateStoredAttachment(
    ref: AttachmentRef,
    object: StoredObject,
  ): void {
    const sealed = decodeObject(object.bytes);
    if (
      sealed.vaultId !== this.keys.vaultId ||
      sealed.plaintextLength !== ref.size ||
      !contextEqual(sealed.context, {
        id: ref.objectId,
        revision: ref.revisionId,
        kind: PHOTO_KIND,
      })
    ) {
      throw new Error('기기 사진 객체의 인증 문맥이 참조와 일치하지 않습니다.');
    }
  }

  private async getOrCreateSpecialRecordId(metaKey: string): Promise<string> {
    const existing = await this.db.meta<unknown>(metaKey);
    if (isUuid(existing)) return existing;
    const candidate = newId();
    const tx = this.db.db.transaction('meta', 'readwrite');
    const done = transactionDone(tx);
    const store = tx.objectStore('meta');
    const request = store.get(metaKey);
    request.onsuccess = () => {
      const row = request.result as { key: string; value: unknown } | undefined;
      if (row && !isUuid(row.value)) {
        tx.abort();
        return;
      }
      if (!row) store.put({ key: metaKey, value: candidate });
    };
    await done;
    const selected = await this.db.meta<unknown>(metaKey);
    if (!isUuid(selected))
      throw new Error('특수 레코드 식별자를 저장하지 못했습니다.');
    return selected;
  }

  private async rememberLibraryConflict(recordId: string): Promise<void> {
    if (!isUuid(recordId))
      throw new Error('콘텐츠 충돌 레코드 ID가 올바르지 않습니다.');
    const existing = await this.db.meta<unknown>('libraryConflictIds');
    const ids = Array.isArray(existing) ? existing.filter(isUuid) : [];
    if (!ids.includes(recordId))
      await this.db.setMeta('libraryConflictIds', [...ids, recordId]);
  }

  private registerSourceMappings(
    mappings: readonly SourceAttachmentMapping[],
  ): void {
    for (const mapping of mappings) {
      this.attachmentByUrl.set(mapping.url, mapping.ref);
      if (mapping.url.startsWith('blob:'))
        this.committedSourceBlobUrls.add(mapping.url);
    }
  }

  /**
   * Photo references in committed heads were validated when they were stored
   * locally or downloaded, so re-saving them needs no ciphertext reread.
   */
  private committedPhotoRefs(): Map<string, AttachmentRef> {
    const refs = new Map<string, AttachmentRef>();
    for (const baseline of this.loadedLogs.values())
      for (const photo of baseline.storedLog?.photos ?? []) {
        const ref = (photo as StoredPhoto).__attachment;
        if (ref) refs.set(ref.objectId, ref);
      }
    return refs;
  }

  private async preparePhoto(
    photo: Photo,
    stagedAttachments: Map<string, StagedAttachment>,
    committedRefs?: ReadonlyMap<string, AttachmentRef>,
  ): Promise<{
    photo: StoredPhoto;
    object?: StoredObject;
    sourceMapping?: SourceAttachmentMapping;
  }> {
    const staged =
      typeof photo.dataUrl === 'string'
        ? stagedAttachments.get(photo.dataUrl)
        : undefined;
    const knownByUrl =
      staged?.ref ??
      (typeof photo.dataUrl === 'string'
        ? this.attachmentByUrl.get(photo.dataUrl)
        : undefined);
    const rawRef = isRecord(photo) ? photo.__attachment : undefined;
    let ref: AttachmentRef | undefined;
    if (knownByUrl) {
      ref = knownByUrl;
      if (
        staged ||
        !sameAttachmentRef(committedRefs?.get(ref.objectId), ref)
      ) {
        const object =
          staged?.object ??
          (await this.db.get<StoredObject>('objects', knownByUrl.objectId));
        if (!object)
          throw new Error('사진 객체 참조가 기기에서 사라졌습니다.');
        this.validateStoredAttachment(ref, object);
      }
    } else if (
      rawRef !== undefined &&
      (!photo.dataUrl || isOwnedBlobUrl(photo.dataUrl))
    ) {
      ref = validateAttachment(rawRef);
      if (!sameAttachmentRef(committedRefs?.get(ref.objectId), ref)) {
        const object = await this.db.get<StoredObject>(
          'objects',
          ref.objectId,
        );
        if (!object) throw new Error('사진 객체 참조가 기기에 없습니다.');
        this.validateStoredAttachment(ref, object);
      }
    }
    if (ref) {
      // Callers needing a detached copy clone the whole prepared log once.
      return {
        photo: {
          ...photo,
          dataUrl: '',
          __attachment: ref,
        } as StoredPhoto,
      };
    }

    let mime: string;
    let bytes: Uint8Array;
    if (photo.dataUrl.startsWith('data:')) {
      ({ mime, bytes } = decodeDataUrl(photo.dataUrl));
    } else if (photo.dataUrl.startsWith('blob:')) {
      const response = await fetch(photo.dataUrl);
      if (!response.ok) throw new Error('사진 Blob을 읽지 못했습니다.');
      const blob = await response.blob();
      mime = blob.type.toLowerCase();
      if (!/^image\/[a-z0-9.+-]{1,100}$/i.test(mime))
        throw new Error('지원하지 않는 사진 형식입니다.');
      if (blob.size > VAULT_CRYPTO_LIMITS.maxPlaintextBytes)
        throw new Error('사진이 허용 크기를 초과합니다.');
      bytes = new Uint8Array(await blob.arrayBuffer());
    } else {
      throw new Error('사진은 기기 Blob 또는 Data URL이어야 합니다.');
    }
    const objectId = newId();
    const context = { id: objectId, revision: objectId, kind: PHOTO_KIND };
    const sealed = await sealObject(this.keys, context, bytes, false);
    const encoded = encodeObject(sealed);
    if (encoded.byteLength > MAX_SERVER_OBJECT_BYTES)
      throw new Error('암호화된 사진이 서버 객체 제한을 초과합니다.');
    ref = {
      format: 'tbm-photo-ref',
      version: 1,
      objectId,
      revisionId: objectId,
      mime,
      size: bytes.byteLength,
    };
    const object = {
      id: objectId,
      bytes: encoded,
      uploaded: false,
    } satisfies StoredObject;
    const sourceMapping = {
      url: photo.dataUrl,
      ref,
    } satisfies SourceAttachmentMapping;
    stagedAttachments.set(photo.dataUrl, { ...sourceMapping, object });
    return {
      photo: {
        ...photo,
        dataUrl: '',
        __attachment: ref,
      } as StoredPhoto,
      object,
      sourceMapping,
    };
  }

  /**
   * Maps photos to stored references without detaching the caller's objects.
   * The result is only for signing/encoding; persist a clone, never this view.
   */
  private async prepareStoredLogView(
    log: TBMLog,
    stagedAttachments = new Map<string, StagedAttachment>(),
    committedRefs?: ReadonlyMap<string, AttachmentRef>,
  ): Promise<{
    log: TBMLog;
    objects: StoredObject[];
    sourceMappings: SourceAttachmentMapping[];
  }> {
    if (
      !log ||
      typeof log.id !== 'string' ||
      log.id.length === 0 ||
      !Array.isArray(log.photos)
    ) {
      throw new Error('저장할 TBM 기록 형식이 올바르지 않습니다.');
    }
    const prepared: Array<{
      photo: StoredPhoto;
      object?: StoredObject;
      sourceMapping?: SourceAttachmentMapping;
    }> = [];
    for (const photo of log.photos)
      prepared.push(
        await this.preparePhoto(photo, stagedAttachments, committedRefs),
      );
    return {
      log: { ...log, photos: prepared.map((item) => item.photo) },
      objects: prepared.flatMap((item) => (item.object ? [item.object] : [])),
      sourceMappings: prepared.flatMap((item) =>
        item.sourceMapping ? [item.sourceMapping] : [],
      ),
    };
  }

  private async prepareStoredLog(
    log: TBMLog,
    stagedAttachments = new Map<string, StagedAttachment>(),
  ): Promise<{
    log: TBMLog;
    objects: StoredObject[];
    sourceMappings: SourceAttachmentMapping[];
  }> {
    const prepared = await this.prepareStoredLogView(log, stagedAttachments);
    return { ...prepared, log: cloneJson(prepared.log) };
  }

  private async preparePrimary(
    payload: RepositoryPayload,
    recordId: string,
    parentRevisionId: string | null,
    deleted: boolean,
    referencedObjects: readonly string[],
    extraObjects: StoredObject[],
  ): Promise<PreparedCommit> {
    const revisionId = newId();
    const objectId = newId();
    const sealed = await sealObject(
      this.keys,
      { id: objectId, revision: revisionId, kind: PRIMARY_KIND },
      encodeJson(payload),
      true,
    );
    const encoded = encodeObject(sealed);
    if (encoded.byteLength > MAX_SERVER_OBJECT_BYTES)
      throw new Error('암호화된 기록이 서버 객체 제한을 초과합니다.');
    const objectIds = uniqueIds(objectId, referencedObjects);
    if (objectIds.length > MAX_REVISION_OBJECTS)
      throw new Error('한 기록의 첨부 객체가 너무 많습니다.');
    // LocalHead requires this field, but queue topology comes from parent links.
    // Keep it constant so IndexedDB does not expose the user's save time.
    const createdAt = 0;
    const head: RepositoryHead = {
      recordId,
      revisionId,
      objectId,
      objectIds,
      parentRevisionId,
      deleted,
      pending: true,
      createdAt,
      localOnly: true,
    };
    return {
      head,
      revision: { ...head },
      objects: [
        { id: objectId, bytes: encoded, uploaded: false },
        ...extraObjects,
      ],
      expected: parentRevisionId,
    };
  }

  private async commitBatch(commits: PreparedCommit[]): Promise<void> {
    if (commits.length === 0) return;
    const recordIds = new Set(commits.map((commit) => commit.head.recordId));
    if (recordIds.size !== commits.length)
      throw new Error('한 번의 저장에 같은 레코드를 두 번 변경할 수 없습니다.');
    await new Promise<void>((resolve, reject) => {
      const tx = this.db.db.transaction(
        ['heads', 'revisions', 'objects'],
        'readwrite',
      );
      const heads = tx.objectStore('heads');
      const revisions = tx.objectStore('revisions');
      const objects = tx.objectStore('objects');
      let remaining = commits.length;
      let conflict = false;
      tx.oncomplete = () => resolve();
      tx.onerror = (event) =>
        reject(
          (event.target as IDBRequest | null)?.error ??
            tx.error ??
            new Error('기기 암호화 저장에 실패했습니다.'),
        );
      tx.onabort = () =>
        reject(
          conflict
            ? new RepositoryConflictError()
            : (tx.error ?? new Error('기기 암호화 저장에 실패했습니다.')),
        );
      for (const commit of commits) {
        const request = heads.get(commit.head.recordId);
        request.onerror = () => tx.abort();
        request.onsuccess = () => {
          const actual = request.result as RepositoryHead | undefined;
          if ((actual?.revisionId ?? null) !== commit.expected) {
            conflict = true;
            tx.abort();
            return;
          }
          remaining -= 1;
          if (remaining !== 0) return;
          for (const item of commits) {
            for (const object of item.objects) objects.put(object);
            revisions.put(item.revision);
            heads.put(item.head);
          }
        };
      }
    });
    for (const commit of commits) this.trackObjects(commit.objects);
  }

  async loadLogs(): Promise<LoadLogsResult> {
    this.assertActive();
    await this.writeTail;
    const libraryRecordId = await this.db.meta<string>('libraryRecordId');
    const heads = (await this.db.all<RepositoryHead>('heads')).filter(
      (head) => !head.deleted && head.recordId !== libraryRecordId,
    );
    const rows: Array<{ payload: RepositoryPayload; head: RepositoryHead }> =
      [];
    const followUps = new Map<
      string,
      { logId: string; revisionId: string; followUps: Record<string, HazardFollowUp> }
    >();
    for (const head of heads) {
      const payload = await this.payloadForHead(head);
      if (payload.type === 'log' && payload.log) rows.push({ payload, head });
      else if (payload.type === 'followup' && payload.logId && payload.followUps)
        followUps.set(head.recordId, {
          logId: payload.logId,
          revisionId: head.revisionId,
          followUps: payload.followUps,
        });
    }
    rows.sort((left, right) => {
      const leftCreated =
        typeof left.payload.log?.createdAt === 'number'
          ? left.payload.log.createdAt
          : 0;
      const rightCreated =
        typeof right.payload.log?.createdAt === 'number'
          ? right.payload.log.createdAt
          : 0;
      return (
        rightCreated - leftCreated ||
        String(left.payload.log?.id).localeCompare(
          String(right.payload.log?.id),
        )
      );
    });
    const result = emptyLoadResult();
    const nextBaselines = new Map<string, LoadedLogBaseline>();
    const seen = new Set<string>();
    for (const { payload, head } of rows) {
      const log = cloneJson(payload.log as TBMLog);
      if (seen.has(log.id))
        throw new Error('복호화된 기록 ID가 중복되었습니다.');
      seen.add(log.id);
      result.push(log);
      const signature = canonicalJson(log);
      nextBaselines.set(log.id, {
        recordId: head.recordId,
        revisionId: head.revisionId,
        signature,
        storedLog: log,
        deleted: false,
      });
      this.recordIdByLogId.set(log.id, head.recordId);
      this.logIdByRecordId.set(head.recordId, log.id);
    }
    this.assertActive();
    this.loadedLogs.clear();
    for (const [id, baseline] of nextBaselines)
      this.loadedLogs.set(id, baseline);
    this.logsBaselineLoaded = true;
    this.followUpHeads.clear();
    for (const [recordId, entry] of followUps)
      this.followUpHeads.set(recordId, entry);
    return result;
  }

  private mergedFollowUps(logId: string): Record<string, HazardFollowUp> {
    const merged: Record<string, HazardFollowUp> = {};
    for (const entry of this.followUpHeads.values()) {
      if (entry.logId !== logId) continue;
      for (const [hazardId, followUp] of Object.entries(entry.followUps))
        if (!merged[hazardId] || merged[hazardId].updatedAt < followUp.updatedAt)
          merged[hazardId] = followUp;
    }
    return merged;
  }

  loadFollowUps(): Record<string, Record<string, HazardFollowUp>> {
    const logIds = new Set([...this.followUpHeads.values()].map((entry) => entry.logId));
    return Object.fromEntries(
      [...logIds].map((logId) => [logId, this.mergedFollowUps(logId)]),
    );
  }

  private async writeFollowUp(
    logId: string,
    hazardId: string,
    followUp: HazardFollowUp,
  ): Promise<SaveResult> {
    const result = await this.enqueue(async (): Promise<SaveResult> => {
      try {
        // Each device writes only its own record per TBM record, so two
        // devices never race on one record on the server. Tabs on this device
        // share it; a local race re-reads the record and retries once.
        const own =
          (await this.db.meta<Record<string, string>>('followUpRecordIds')) ?? {};
        const recordId = isUuid(own[logId]) ? own[logId] : newId();
        for (let attempt = 0; ; attempt += 1) {
          const head = await this.db.get<RepositoryHead>('heads', recordId);
          const stored =
            head && !head.deleted ? await this.payloadForHead(head) : undefined;
          const followUps = { ...this.mergedFollowUps(logId) };
          for (const [id, entry] of Object.entries(stored?.followUps ?? {}))
            if (!followUps[id] || followUps[id].updatedAt < entry.updatedAt)
              followUps[id] = entry;
          followUps[hazardId] = cloneJson(followUp);
          const commit = await this.preparePrimary(
            {
              format: 'tbm-repository-payload',
              version: 1,
              type: 'followup',
              recordId,
              logId,
              followUps,
            },
            recordId,
            head?.revisionId ?? null,
            false,
            [],
            [],
          );
          try {
            await this.commitBatch([commit]);
          } catch (error) {
            if (error instanceof RepositoryConflictError && attempt === 0) continue;
            throw error;
          }
          this.followUpHeads.set(recordId, {
            logId,
            revisionId: commit.head.revisionId,
            followUps,
          });
          if (own[logId] !== recordId)
            await this.db.setMeta('followUpRecordIds', { ...own, [logId]: recordId });
          break;
        }
        await this.emit(
          this.offlineOnly ? 'offline' : 'idle',
          '조치 현황을 기기에 암호화 저장했습니다.',
        );
        return { ok: true };
      } catch (error) {
        // Not remembered as a pending write failure: a follow-up never holds
        // unsaved editor input, so it must not block lock or backup.
        await this.emit('error', '조치 현황을 저장하지 못했습니다.');
        return { ok: false, error };
      }
    });
    if (result.ok && !this.offlineOnly) void this.sync().catch(() => undefined);
    return result;
  }

  async saveLogs(logs: TBMLog[]): Promise<SaveResult> {
    const result = await this.enqueue(async (): Promise<SaveResult> => {
      await this.emit('saving', '기기에서 기록을 암호화하고 있습니다.');
      try {
        if (!this.logsBaselineLoaded)
          throw new RepositoryConflictError(
            'TBM 기록을 먼저 불러온 뒤 저장하세요.',
          );
        const ids = new Set<string>();
        for (const log of logs) {
          if (typeof log.id !== 'string' || !log.id || ids.has(log.id))
            throw new Error('TBM 기록 ID가 없거나 중복되었습니다.');
          ids.add(log.id);
        }
        const commits: PreparedCommit[] = [];
        const updates: Array<{
          id: string;
          baseline: LoadedLogBaseline;
          sourceMappings: SourceAttachmentMapping[];
        }> = [];
        const stagedAttachments = new Map<string, StagedAttachment>();
        const committedRefs = this.committedPhotoRefs();
        for (const input of logs) {
          const baseline = this.loadedLogs.get(input.id);
          if (!baseline) {
            const known = this.recordIdByLogId.get(input.id);
            if (known) throw new RepositoryConflictError();
          }
          const recordId = baseline?.recordId ?? newId();
          const prepared = await this.prepareStoredLogView(
            input,
            stagedAttachments,
            committedRefs,
          );
          // One canonical serialization both detects unchanged records and
          // yields the detached copy kept as the next baseline.
          const signature = canonicalJson(prepared.log);
          if (baseline && !baseline.deleted && signature === baseline.signature)
            continue;
          const storedLog = JSON.parse(signature) as TBMLog;
          const refs = storedLog.photos.map(
            (photo) =>
              validateAttachment((photo as StoredPhoto).__attachment).objectId,
          );
          const payload: RepositoryPayload = {
            format: 'tbm-repository-payload',
            version: 1,
            type: 'log',
            recordId,
            log: storedLog,
          };
          const commit = await this.preparePrimary(
            payload,
            recordId,
            baseline?.revisionId ?? null,
            false,
            refs,
            prepared.objects,
          );
          commits.push(commit);
          updates.push({
            id: input.id,
            baseline: {
              recordId,
              revisionId: commit.head.revisionId,
              signature,
              storedLog,
              deleted: false,
            },
            sourceMappings: prepared.sourceMappings,
          });
        }
        for (const [id, baseline] of this.loadedLogs) {
          if (ids.has(id) || baseline.deleted || !baseline.storedLog) continue;
          const stored = baseline.storedLog;
          const refs = stored.photos.map(
            (photo) =>
              validateAttachment((photo as StoredPhoto).__attachment).objectId,
          );
          const payload: RepositoryPayload = {
            format: 'tbm-repository-payload',
            version: 1,
            type: 'log',
            recordId: baseline.recordId,
            log: stored,
            deleted: true,
          };
          const commit = await this.preparePrimary(
            payload,
            baseline.recordId,
            baseline.revisionId,
            true,
            refs,
            [],
          );
          commits.push(commit);
          updates.push({
            id,
            baseline: {
              ...baseline,
              revisionId: commit.head.revisionId,
              signature: '__deleted__',
              deleted: true,
            },
            sourceMappings: [],
          });
        }
        await this.commitBatch(commits);
        for (const update of updates) {
          this.loadedLogs.set(update.id, update.baseline);
          this.recordIdByLogId.set(update.id, update.baseline.recordId);
          this.logIdByRecordId.set(update.baseline.recordId, update.id);
          this.registerSourceMappings(update.sourceMappings);
        }
        await this.emit(
          this.offlineOnly ? 'offline' : 'idle',
          commits.length
            ? '기기에 암호화 저장했습니다.'
            : '변경된 기록이 없습니다.',
        );
        this.lastWriteFailure = null;
        return { ok: true };
      } catch (error) {
        this.lastWriteFailure = error;
        await this.emit(
          error instanceof RepositoryConflictError ? 'conflict' : 'error',
          error instanceof RepositoryConflictError
            ? error.message
            : '기기 암호화 저장에 실패했습니다.',
        );
        return { ok: false, error };
      }
    });
    if (result.ok && !this.offlineOnly) void this.sync().catch(() => undefined);
    return result;
  }

  async saveConflictCopies(logs: TBMLog[]): Promise<{ count: number }> {
    const result = await this.enqueue(async () => {
      if (!this.logsBaselineLoaded)
        throw new RepositoryConflictError(
          '충돌한 화면 기록의 기준 버전을 확인할 수 없습니다.',
        );
      await this.emit(
        'saving',
        '충돌한 화면 입력을 새 암호화 초안으로 보존하고 있습니다.',
      );
      const commits: PreparedCommit[] = [];
      const sourceMappings: SourceAttachmentMapping[] = [];
      const stagedAttachments = new Map<string, StagedAttachment>();
      for (const input of logs) {
        const baseline = this.loadedLogs.get(input.id);
        const prepared = await this.prepareStoredLog(input, stagedAttachments);
        if (
          baseline &&
          !baseline.deleted &&
          canonicalJson(prepared.log) === baseline.signature
        )
          continue;
        const forkLog = cloneJson(prepared.log);
        const originalLogId = forkLog.id;
        const now = Date.now();
        forkLog.id = newId();
        forkLog.status = 'draft';
        forkLog.completedAt = undefined;
        forkLog.revision = 1;
        forkLog.createdAt = now;
        forkLog.updatedAt = now;
        forkLog.conflictCopyOf = originalLogId;
        const recordId = newId();
        const refs = forkLog.photos.map(
          (photo) =>
            validateAttachment((photo as StoredPhoto).__attachment).objectId,
        );
        const payload: RepositoryPayload = {
          format: 'tbm-repository-payload',
          version: 1,
          type: 'log',
          recordId,
          log: forkLog,
          conflictCopyOf: baseline?.recordId,
        };
        commits.push(
          await this.preparePrimary(
            payload,
            recordId,
            null,
            false,
            refs,
            prepared.objects,
          ),
        );
        sourceMappings.push(...prepared.sourceMappings);
      }
      await this.commitBatch(commits);
      this.registerSourceMappings(sourceMappings);
      this.loadedLogs.clear();
      this.logsBaselineLoaded = false;
      this.libraryBaseline = null;
      this.lastWriteFailure = null;
      await this.emit(
        this.offlineOnly ? 'offline' : 'idle',
        commits.length
          ? `${commits.length}개의 화면 변경을 새 암호화 초안으로 보존했습니다.`
          : '삭제 충돌의 원본을 그대로 보존했습니다.',
      );
      return { count: commits.length };
    });
    if (!this.offlineOnly) void this.sync().catch(() => undefined);
    return result;
  }

  async loadContentLibrary(): Promise<{
    state: ContentLibraryState;
    error?: string;
    blocked?: boolean;
  }> {
    this.assertActive();
    await this.writeTail;
    const recordId = await this.getOrCreateSpecialRecordId('libraryRecordId');
    const head = await this.db.get<RepositoryHead>('heads', recordId);
    if (!head || head.deleted) {
      this.libraryBaseline = {
        recordId,
        revisionId: null,
        signature: canonicalJson(EMPTY_LIBRARY),
      };
      return { state: cloneJson(EMPTY_LIBRARY) };
    }
    const payload = await this.payloadForHead(head);
    if (payload.type !== 'library' || !payload.state)
      throw new Error('콘텐츠 라이브러리 레코드 종류가 올바르지 않습니다.');
    const state = cloneJson(payload.state);
    this.libraryBaseline = {
      recordId,
      revisionId: head.revisionId,
      signature: canonicalJson(state),
    };
    return { state };
  }

  async saveContentLibrary(state: ContentLibraryState): Promise<SaveResult> {
    const result = await this.enqueue(async (): Promise<SaveResult> => {
      await this.emit('saving', '콘텐츠 라이브러리를 암호화하고 있습니다.');
      try {
        const baseline = this.libraryBaseline;
        if (!baseline)
          throw new RepositoryConflictError(
            '콘텐츠 라이브러리를 먼저 불러온 뒤 저장하세요.',
          );
        const normalized = cloneJson(state);
        const signature = canonicalJson(normalized);
        if (signature === baseline.signature) return { ok: true };
        const payload: RepositoryPayload = {
          format: 'tbm-repository-payload',
          version: 1,
          type: 'library',
          recordId: baseline.recordId,
          state: normalized,
        };
        const commit = await this.preparePrimary(
          payload,
          baseline.recordId,
          baseline.revisionId,
          false,
          [],
          [],
        );
        await this.commitBatch([commit]);
        this.libraryBaseline = {
          recordId: baseline.recordId,
          revisionId: commit.head.revisionId,
          signature,
        };
        await this.emit(
          this.offlineOnly ? 'offline' : 'idle',
          '콘텐츠 라이브러리를 기기에 암호화 저장했습니다.',
        );
        this.lastWriteFailure = null;
        return { ok: true };
      } catch (error) {
        this.lastWriteFailure = error;
        await this.emit(
          error instanceof RepositoryConflictError ? 'conflict' : 'error',
          error instanceof RepositoryConflictError
            ? error.message
            : '콘텐츠 라이브러리 저장에 실패했습니다.',
        );
        return { ok: false, error };
      }
    });
    if (result.ok && !this.offlineOnly) void this.sync().catch(() => undefined);
    return result;
  }

  async saveLibraryConflictCopy(
    state: ContentLibraryState,
  ): Promise<{ count: number }> {
    const result = await this.enqueue(async () => {
      const baseline = this.libraryBaseline;
      if (!baseline)
        throw new RepositoryConflictError(
          '충돌한 콘텐츠 라이브러리의 기준 버전을 확인할 수 없습니다.',
        );
      if (canonicalJson(state) === baseline.signature) {
        this.lastWriteFailure = null;
        return { count: 0 };
      }
      await this.emit(
        'saving',
        '충돌한 콘텐츠 입력을 별도 암호화 사본으로 보존하고 있습니다.',
      );
      await this.preserveLibraryConflict(state, baseline.recordId, false);
      this.libraryBaseline = null;
      this.lastWriteFailure = null;
      await this.emit(
        this.offlineOnly ? 'offline' : 'idle',
        '콘텐츠 입력을 별도 암호화 충돌 사본으로 보존했습니다.',
      );
      return { count: 1 };
    });
    if (!this.offlineOnly) void this.sync().catch(() => undefined);
    return result;
  }

  async listLibraryConflictCopies(): Promise<
    Array<{ recordId: string; state: ContentLibraryState }>
  > {
    this.assertActive();
    await this.writeTail;
    const copies: Array<{ recordId: string; state: ContentLibraryState }> = [];
    for (const head of await this.db.all<RepositoryHead>('heads')) {
      if (head.deleted) continue;
      const payload = await this.payloadForHead(head);
      if (payload.type === 'library-conflict' && payload.state) {
        copies.push({
          recordId: head.recordId,
          state: cloneJson(payload.state),
        });
      }
    }
    return copies;
  }

  async resetLogs(): Promise<SaveResult> {
    return this.saveLogs([]);
  }

  async hydrateLog(log: TBMLog): Promise<TBMLog> {
    this.assertActive();
    const hydrated = cloneJson(log);
    hydrated.photos = await Promise.all(
      hydrated.photos.map(async (photo) => {
        const ref = validateAttachment((photo as StoredPhoto).__attachment);
        let url = this.blobUrlByObjectId.get(ref.objectId);
        if (!url) {
          let object = await this.db.get<StoredObject>('objects', ref.objectId);
          if (!object && !this.offlineOnly) {
            object = await this.downloadObject(ref.objectId);
            await this.db.put('objects', object);
            this.trackObjects([object]);
          }
          if (!object) throw new Error('암호화된 사진 객체가 기기에 없습니다.');
          const plaintext = await openObject(
            this.keys,
            decodeObject(object.bytes),
            {
              id: ref.objectId,
              revision: ref.revisionId,
              kind: PHOTO_KIND,
            },
          );
          if (plaintext.byteLength !== ref.size)
            throw new Error(
              '사진 크기 메타데이터가 암호문과 일치하지 않습니다.',
            );
          url = URL.createObjectURL(
            new Blob([bodyBytes(plaintext)], { type: ref.mime }),
          );
          this.blobUrlByObjectId.set(ref.objectId, url);
          this.attachmentByUrl.set(url, ref);
        }
        return { ...photo, dataUrl: url };
      }),
    );
    return hydrated;
  }

  estimateStorageBytes(): number {
    return this.estimatedBytes;
  }

  async flush(): Promise<void> {
    await this.writeTail;
    if (this.lastWriteFailure) throw this.lastWriteFailure;
  }

  /** Clear a remembered failed local save only after the UI confirms that its unsaved input was discarded. */
  acknowledgeDiscardedWrite(): void {
    this.assertActive();
    this.lastWriteFailure = null;
  }

  cancelSync(): void {
    for (const controller of this.abortControllers) controller.abort();
    this.abortControllers.clear();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelSync();
    for (const url of this.blobUrlByObjectId.values()) URL.revokeObjectURL(url);
    for (const url of this.committedSourceBlobUrls) URL.revokeObjectURL(url);
    this.blobUrlByObjectId.clear();
    this.committedSourceBlobUrls.clear();
    this.attachmentByUrl.clear();
    this.loadedLogs.clear();
    this.logsBaselineLoaded = false;
    this.followUpHeads.clear();
    this.recordIdByLogId.clear();
    this.logIdByRecordId.clear();
    this.libraryBaseline = null;
  }

  private async uploadObject(
    object: StoredObject,
    signal: AbortSignal,
  ): Promise<void> {
    if (object.bytes.byteLength > MAX_SERVER_OBJECT_BYTES)
      throw new Error('암호화 객체가 서버 제한을 초과합니다.');
    const digest = await sha256Hex(object.bytes);
    // 30 s plus 10 s per MiB covers a 25 MiB object on a slow field link.
    const uploadTimeout =
      this.requestTimeoutMs +
      Math.ceil(object.bytes.byteLength / (1024 * 1024)) * 10_000;
    await this.request(`/api/v1/objects/${object.id}`, {
      method: 'PUT',
      headers: {
        'content-type': 'application/octet-stream',
        'x-content-sha256': digest,
      },
      body: bodyBytes(object.bytes),
      signal,
    }, uploadTimeout);
    await new Promise<void>((resolve, reject) => {
      const tx = this.db.db.transaction('objects', 'readwrite');
      const store = tx.objectStore('objects');
      const request = store.get(object.id);
      tx.oncomplete = () => resolve();
      tx.onerror = () =>
        reject(
          tx.error ?? new Error('업로드 상태를 기기에 기록하지 못했습니다.'),
        );
      tx.onabort = () =>
        reject(
          tx.error ?? new Error('업로드 상태를 기기에 기록하지 못했습니다.'),
        );
      request.onerror = () => tx.abort();
      request.onsuccess = () => {
        const current = request.result as StoredObject | undefined;
        if (!current || !equalBytes(current.bytes, object.bytes)) {
          tx.abort();
          return;
        }
        store.put({ ...current, uploaded: true });
      };
    });
  }

  private async finishRevision(
    revision: RepositoryRevision,
    sequence: number,
  ): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const tx = this.db.db.transaction(['heads', 'revisions'], 'readwrite');
      const heads = tx.objectStore('heads');
      const revisions = tx.objectStore('revisions');
      const headRequest = heads.get(revision.recordId);
      const revisionRequest = revisions.get(revision.revisionId);
      let head: RepositoryHead | undefined;
      let storedRevision: RepositoryRevision | undefined;
      let remaining = 2;
      tx.oncomplete = () => resolve();
      tx.onerror = () =>
        reject(tx.error ?? new Error('동기화 상태 저장에 실패했습니다.'));
      tx.onabort = () =>
        reject(tx.error ?? new Error('동기화 상태 저장에 실패했습니다.'));
      const finish = () => {
        remaining -= 1;
        if (remaining) return;
        if (!storedRevision) {
          tx.abort();
          return;
        }
        revisions.put({
          ...storedRevision,
          pending: false,
          sequence,
          // A pull may already have stored this revision as the remote head of
          // a diverged record; keep that so conflict detection can still see it.
          remote: storedRevision.remote === true,
        });
        if (head?.revisionId === revision.revisionId)
          heads.put({ ...head, pending: false, sequence });
      };
      headRequest.onerror = revisionRequest.onerror = () => tx.abort();
      headRequest.onsuccess = () => {
        head = headRequest.result as RepositoryHead | undefined;
        finish();
      };
      revisionRequest.onsuccess = () => {
        storedRevision = revisionRequest.result as
          | RepositoryRevision
          | undefined;
        finish();
      };
    });
  }

  private async markObjectsForUpload(
    objectIds: readonly string[],
  ): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const tx = this.db.db.transaction('objects', 'readwrite');
      const store = tx.objectStore('objects');
      let remaining = objectIds.length;
      tx.oncomplete = () => resolve();
      tx.onerror = () =>
        reject(
          tx.error ?? new Error('객체 재시도 상태를 저장하지 못했습니다.'),
        );
      tx.onabort = () =>
        reject(
          tx.error ?? new Error('객체 재시도 상태를 저장하지 못했습니다.'),
        );
      if (!remaining) return;
      for (const objectId of objectIds) {
        const request = store.get(objectId);
        request.onerror = () => tx.abort();
        request.onsuccess = () => {
          const object = request.result as StoredObject | undefined;
          if (!object) {
            tx.abort();
            return;
          }
          store.put({ ...object, uploaded: false });
          remaining -= 1;
        };
      }
    });
  }

  private validateWireChange(value: unknown): WireChange {
    if (
      !isRecord(value) ||
      !isUuid(value.recordId) ||
      !isUuid(value.revisionId) ||
      !(value.parentRevisionId === null || isUuid(value.parentRevisionId)) ||
      !isUuid(value.objectId) ||
      !Array.isArray(value.objectIds) ||
      value.objectIds.length < 1 ||
      value.objectIds.length > MAX_REVISION_OBJECTS ||
      !value.objectIds.every(isUuid) ||
      new Set(value.objectIds).size !== value.objectIds.length ||
      !value.objectIds.includes(value.objectId) ||
      typeof value.deleted !== 'boolean' ||
      !Number.isSafeInteger(value.sequence) ||
      (value.sequence as number) < 1
    ) {
      throw new Error('서버 변경 목록 형식이 올바르지 않습니다.');
    }
    return {
      recordId: value.recordId,
      revisionId: value.revisionId,
      parentRevisionId: value.parentRevisionId,
      objectId: value.objectId,
      objectIds: [...value.objectIds],
      deleted: value.deleted,
      sequence: value.sequence as number,
    };
  }

  private async downloadObject(
    objectId: string,
    signal?: AbortSignal,
  ): Promise<StoredObject> {
    if (!isUuid(objectId))
      throw new Error('암호화 객체 ID가 올바르지 않습니다.');
    const response = await this.request(
      `/api/v1/objects/${objectId}`,
      { signal },
      this.requestTimeoutMs * 4,
    );
    const contentType = response.headers
      .get('content-type')
      ?.split(';', 1)[0]
      .trim()
      .toLowerCase();
    if (contentType !== 'application/octet-stream')
      throw new Error('서버 암호화 객체 응답 형식이 올바르지 않습니다.');
    const contentLength =
      response.headers.get('x-content-length') ??
      response.headers.get('content-length');
    if (
      contentLength &&
      (!/^\d+$/.test(contentLength) ||
        Number(contentLength) > MAX_SERVER_OBJECT_BYTES)
    ) {
      throw new Error('서버 암호화 객체 크기가 올바르지 않습니다.');
    }
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength === 0 || buffer.byteLength > MAX_SERVER_OBJECT_BYTES)
      throw new Error('서버 암호화 객체 크기가 올바르지 않습니다.');
    const bytes = new Uint8Array(buffer);
    const expectedHash = response.headers.get('x-content-sha256');
    if (
      expectedHash &&
      (!/^[0-9a-f]{64}$/.test(expectedHash) ||
        (await sha256Hex(bytes)) !== expectedHash)
    ) {
      throw new Error('서버 암호화 객체 해시가 일치하지 않습니다.');
    }
    const sealed = decodeObject(bytes);
    if (sealed.vaultId !== this.keys.vaultId || sealed.context.id !== objectId)
      throw new Error('서버 암호화 객체 문맥이 올바르지 않습니다.');
    return { id: objectId, bytes, uploaded: true };
  }

  private async validateDownloadedChange(
    change: WireChange,
    signal: AbortSignal,
    prefetched?: Map<string, Promise<StoredObject>>,
  ): Promise<{
    objects: StoredObject[];
    writes: StoredObject[];
    payload: RepositoryPayload;
  }> {
    const objects: StoredObject[] = [];
    // Objects already stored as uploaded are byte-identical; rewriting them
    // only repeats large IndexedDB writes.
    const writes: StoredObject[] = [];
    for (const objectId of change.objectIds) {
      const local = await this.db.get<StoredObject>('objects', objectId);
      const ahead = prefetched?.get(objectId);
      prefetched?.delete(objectId);
      const object =
        local ?? (await (ahead ?? this.downloadObject(objectId, signal)));
      const sealed = decodeObject(object.bytes);
      if (
        sealed.vaultId !== this.keys.vaultId ||
        sealed.context.id !== objectId
      )
        throw new Error('서버 암호화 객체의 보관함 문맥이 다릅니다.');
      if (objectId === change.objectId) {
        const expected = {
          id: objectId,
          revision: change.revisionId,
          kind: PRIMARY_KIND,
        };
        if (!contextEqual(sealed.context, expected))
          throw new Error('서버 기록 객체의 인증 문맥이 올바르지 않습니다.');
      } else {
        if (
          sealed.context.kind !== PHOTO_KIND ||
          sealed.context.revision !== objectId
        ) {
          throw new Error('서버 사진 객체의 인증 문맥이 올바르지 않습니다.');
        }
        await openObject(this.keys, sealed, {
          id: objectId,
          revision: objectId,
          kind: PHOTO_KIND,
        });
      }
      objects.push({ ...object, uploaded: true });
      if (!local?.uploaded) writes.push({ ...object, uploaded: true });
    }
    const primary = objects.find((object) => object.id === change.objectId);
    if (!primary) throw new Error('서버 기록 본문 객체가 없습니다.');
    const plaintext = await openObject(this.keys, decodeObject(primary.bytes), {
      id: change.objectId,
      revision: change.revisionId,
      kind: PRIMARY_KIND,
    });
    const payload = validatePayload(parseJson(plaintext), change.recordId);
    const payloadRefs =
      payload.type === 'log' && payload.log
        ? payload.log.photos.map(
            (photo) =>
              validateAttachment((photo as StoredPhoto).__attachment).objectId,
          )
        : [];
    const expectedObjectIds = uniqueIds(change.objectId, payloadRefs);
    if (
      isKnownPayload(payload) &&
      canonicalJson([...expectedObjectIds].sort()) !==
        canonicalJson([...change.objectIds].sort())
    ) {
      throw new Error(
        '서버 revision 객체 목록이 암호화 본문과 일치하지 않습니다.',
      );
    }
    return { objects, writes, payload };
  }

  private async storeRemoteChange(
    change: WireChange,
    objects: StoredObject[],
  ): Promise<'applied' | 'conflict' | 'known'> {
    this.assertActive();
    return new Promise((resolve, reject) => {
      const tx = this.db.db.transaction(
        ['heads', 'revisions', 'objects'],
        'readwrite',
      );
      const heads = tx.objectStore('heads');
      const revisions = tx.objectStore('revisions');
      const objectStore = tx.objectStore('objects');
      const request = heads.get(change.recordId);
      let outcome: 'applied' | 'conflict' | 'known' = 'applied';
      tx.oncomplete = () => resolve(outcome);
      tx.onerror = () =>
        reject(
          tx.error ?? new Error('서버 변경을 기기에 저장하지 못했습니다.'),
        );
      tx.onabort = () =>
        reject(
          tx.error ?? new Error('서버 변경을 기기에 저장하지 못했습니다.'),
        );
      request.onerror = () => tx.abort();
      request.onsuccess = () => {
        const current = request.result as RepositoryHead | undefined;
        for (const object of objects)
          objectStore.put({ ...object, uploaded: true });
        const remote: RepositoryRevision = {
          recordId: change.recordId,
          revisionId: change.revisionId,
          objectId: change.objectId,
          objectIds: [...change.objectIds],
          parentRevisionId: change.parentRevisionId,
          deleted: change.deleted,
          pending: false,
          createdAt: 0,
          sequence: change.sequence,
          remote: true,
        };
        if (current?.revisionId === change.revisionId) {
          outcome = 'known';
          const merged = {
            ...current,
            pending: false,
            sequence: change.sequence,
          };
          revisions.put({
            ...remote,
            createdAt: current.createdAt,
            remote: false,
          });
          heads.put(merged);
          return;
        }
        revisions.put(remote);
        if (current?.pending) {
          outcome = 'conflict';
          return;
        }
        const currentSequence = current?.sequence ?? 0;
        if (current && currentSequence >= change.sequence) {
          outcome = 'known';
          return;
        }
        if (current && change.parentRevisionId !== current.revisionId) {
          outcome = 'conflict';
          return;
        }
        heads.put(remote);
      };
    });
  }

  /**
   * Collapses chains of revisions that never left this device, so an offline
   * edit burst uploads as one server revision. A collapsed revision keeps its
   * local object for history; its only child is re-parented past it.
   */
  private async collapseLocalRevisions(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const tx = this.db.db.transaction(['heads', 'revisions'], 'readwrite');
      const heads = tx.objectStore('heads');
      const revisions = tx.objectStore('revisions');
      tx.oncomplete = () => resolve();
      tx.onerror = () =>
        reject(tx.error ?? new Error('동기화 대기열을 정리하지 못했습니다.'));
      tx.onabort = () =>
        reject(tx.error ?? new Error('동기화 대기열을 정리하지 못했습니다.'));
      const request = revisions.getAll();
      request.onerror = () => tx.abort();
      request.onsuccess = () => {
        const pending = (request.result as RepositoryRevision[]).filter(
          (revision) => revision.pending && !revision.superseded,
        );
        const byId = new Map(
          pending.map((revision) => [revision.revisionId, revision]),
        );
        const children = new Map<string, number>();
        for (const revision of pending) {
          const parent = revision.parentRevisionId;
          if (parent && byId.has(parent))
            children.set(parent, (children.get(parent) ?? 0) + 1);
        }
        const collapsible = (revision: RepositoryRevision) =>
          revision.localOnly === true &&
          children.get(revision.revisionId) === 1;
        for (const revision of pending) {
          if (revision.localOnly !== true || collapsible(revision)) continue;
          const skipped: RepositoryRevision[] = [];
          let parent = revision.parentRevisionId;
          while (parent !== null) {
            const ancestor = byId.get(parent);
            if (
              !ancestor ||
              ancestor.recordId !== revision.recordId ||
              !collapsible(ancestor)
            )
              break;
            skipped.push(ancestor);
            parent = ancestor.parentRevisionId;
          }
          if (!skipped.length) continue;
          for (const ancestor of skipped)
            revisions.put({
              ...withoutLocalOnly(ancestor),
              pending: false,
              superseded: true,
            });
          const parentRevisionId = parent;
          revisions.put({ ...revision, parentRevisionId });
          const headRequest = heads.get(revision.recordId);
          headRequest.onerror = () => tx.abort();
          headRequest.onsuccess = () => {
            const head = headRequest.result as RepositoryHead | undefined;
            if (head?.revisionId === revision.revisionId)
              heads.put({ ...head, parentRevisionId });
          };
        }
      };
    });
  }

  /**
   * Clears localOnly immediately before the revision is sent. Once the server
   * may hold it, a collapse must never rewrite it. Returns the current row, or
   * null when another tab collapsed it after this push listed it.
   */
  private async claimRevisionForUpload(
    revisionId: string,
  ): Promise<RepositoryRevision | null> {
    return new Promise((resolve, reject) => {
      const tx = this.db.db.transaction(['heads', 'revisions'], 'readwrite');
      const heads = tx.objectStore('heads');
      const revisions = tx.objectStore('revisions');
      let claimed: RepositoryRevision | null = null;
      tx.oncomplete = () => resolve(claimed);
      tx.onerror = () =>
        reject(tx.error ?? new Error('동기화 상태 저장에 실패했습니다.'));
      tx.onabort = () =>
        reject(tx.error ?? new Error('동기화 상태 저장에 실패했습니다.'));
      const request = revisions.get(revisionId);
      request.onerror = () => tx.abort();
      request.onsuccess = () => {
        const current = request.result as RepositoryRevision | undefined;
        if (!current || !current.pending || current.superseded) return;
        claimed = withoutLocalOnly(current);
        if (current.localOnly === undefined) return;
        revisions.put(claimed);
        const headRequest = heads.get(current.recordId);
        headRequest.onerror = () => tx.abort();
        headRequest.onsuccess = () => {
          const head = headRequest.result as RepositoryHead | undefined;
          if (head?.revisionId === revisionId && head.localOnly !== undefined)
            heads.put(withoutLocalOnly(head));
        };
      };
    });
  }

  private async pushPending(signal: AbortSignal): Promise<boolean> {
    if (this.collapseLocal) await this.collapseLocalRevisions();
    const candidates = (await this.db.all<RepositoryRevision>('revisions'))
      .filter((revision) => revision.pending && !revision.superseded)
      .sort(
        (left, right) =>
          left.createdAt - right.createdAt ||
          left.revisionId.localeCompare(right.revisionId),
      );
    const unresolved = new Map(
      candidates.map((revision) => [revision.revisionId, revision]),
    );
    const revisions: RepositoryRevision[] = [];
    while (unresolved.size) {
      const ready = [...unresolved.values()]
        .filter(
          (revision) =>
            revision.parentRevisionId === null ||
            !unresolved.has(revision.parentRevisionId),
        )
        .sort(
          (left, right) =>
            left.createdAt - right.createdAt ||
            left.revisionId.localeCompare(right.revisionId),
        );
      if (!ready.length)
        throw new Error('기기 revision 대기열의 부모 연결이 순환합니다.');
      for (const revision of ready) {
        revisions.push(revision);
        unresolved.delete(revision.revisionId);
      }
    }
    const blocked = new Set<string>();
    let conflict = false;
    for (const queued of revisions) {
      if (blocked.has(queued.recordId)) continue;
      let revision = queued;
      try {
        for (const objectId of queued.objectIds) {
          const object = await this.db.get<StoredObject>('objects', objectId);
          if (!object)
            throw new Error('동기화할 암호화 객체가 기기에 없습니다.');
          if (!object.uploaded) await this.uploadObject(object, signal);
        }
        const claimed = await this.claimRevisionForUpload(queued.revisionId);
        if (!claimed) continue;
        revision = claimed;
        const result = await this.apiJson<{
          revisionId: string;
          sequence: number;
        }>(
          `/api/v1/records/${revision.recordId}/revisions`,
          {
            revisionId: revision.revisionId,
            parentRevisionId: revision.parentRevisionId,
            objectId: revision.objectId,
            objectIds: revision.objectIds,
            deleted: revision.deleted,
          },
          signal,
        );
        if (
          result.revisionId !== revision.revisionId ||
          !Number.isSafeInteger(result.sequence) ||
          result.sequence < 1
        ) {
          throw new Error('서버 revision 응답 형식이 올바르지 않습니다.');
        }
        await this.finishRevision(revision, result.sequence);
        this.pushedRevisionIds.add(revision.revisionId);
      } catch (error) {
        if (
          apiStatus(error) === 409 &&
          (apiCode(error) === 'REVISION_CONFLICT' ||
            apiCode(error) === undefined)
        ) {
          blocked.add(revision.recordId);
          conflict = true;
          continue;
        }
        if (apiCode(error) === 'OBJECT_NOT_COMMITTED')
          await this.markObjectsForUpload(revision.objectIds);
        throw error;
      }
    }
    return conflict;
  }

  private async pullChanges(signal: AbortSignal): Promise<boolean> {
    let cursor = (await this.db.meta<number>('cursor')) ?? 0;
    if (!Number.isSafeInteger(cursor) || cursor < 0) cursor = 0;
    let conflict = false;
    for (let page = 0; page < 10_000; page += 1) {
      const result = await this.apiJson<{ changes: unknown[]; cursor: number }>(
        `/api/v1/changes?cursor=${cursor}&limit=100`,
        undefined,
        signal,
      );
      if (
        !Array.isArray(result.changes) ||
        result.changes.length > 100 ||
        !Number.isSafeInteger(result.cursor) ||
        result.cursor < cursor
      ) {
        throw new Error('서버 변경 커서 형식이 올바르지 않습니다.');
      }
      if (result.changes.length === 0 && result.cursor === cursor) break;
      if (result.cursor === cursor)
        throw new Error('서버 변경 목록 커서가 진행되지 않았습니다.');
      let previousSequence = cursor;
      const changes = result.changes.map((raw) => this.validateWireChange(raw));
      // Changes apply strictly in order, but their missing objects can be
      // fetched ahead. A new device otherwise waits one round trip per object.
      // A small window bounds the photos held in memory at once.
      const prefetched = new Map<string, Promise<StoredObject>>();
      let prefetchedUpTo = 0;
      const prefetchAhead = (index: number) => {
        // Echoed changes before this one were applied without downloads.
        prefetchedUpTo = Math.max(prefetchedUpTo, index);
        for (; prefetchedUpTo < Math.min(changes.length, index + PULL_PREFETCH_WINDOW); prefetchedUpTo += 1) {
          for (const objectId of changes[prefetchedUpTo].objectIds) {
            if (prefetched.has(objectId)) continue;
            const pending = this.db
              .get<StoredObject>('objects', objectId)
              .then((local) => local ?? this.downloadObject(objectId, signal));
            pending.catch(() => undefined);
            prefetched.set(objectId, pending);
          }
        }
      };
      for (const [index, change] of changes.entries()) {
        if (
          change.sequence <= previousSequence ||
          change.sequence > result.cursor
        )
          throw new Error('서버 변경 순서가 올바르지 않습니다.');
        previousSequence = change.sequence;
        const pushed = this.pushedRevisionIds.has(change.revisionId)
          ? await this.db.get<RepositoryRevision>(
              'revisions',
              change.revisionId,
            )
          : undefined;
        if (pushed && sameWireRevision(pushed, change)) {
          // This device sealed, validated, and uploaded these objects in this
          // session; the echo only contributes the server sequence.
          signal.throwIfAborted();
          const outcome = await this.storeRemoteChange(change, []);
          this.pushedRevisionIds.delete(change.revisionId);
          if (outcome === 'applied') this.dataVersion += 1;
          continue;
        }
        prefetchAhead(index);
        const downloaded = await this.validateDownloadedChange(
          change,
          signal,
          prefetched,
        );
        signal.throwIfAborted();
        const outcome = await this.storeRemoteChange(
          change,
          downloaded.writes,
        );
        // Objects another tab stored are new to this tab's estimate too. Tabs
        // share the cursor, so writes another tab already pulled are counted
        // only when this tab reopens the vault.
        this.trackObjects(downloaded.objects);
        if (outcome === 'applied') this.dataVersion += 1;
        if (downloaded.payload.type === 'log' && downloaded.payload.log) {
          const logId = downloaded.payload.log.id;
          const prior = this.recordIdByLogId.get(logId);
          if (prior && prior !== change.recordId) conflict = true;
          else {
            this.recordIdByLogId.set(logId, change.recordId);
            this.logIdByRecordId.set(change.recordId, logId);
          }
        } else if (downloaded.payload.type === 'library') {
          const existing = await this.db.meta<unknown>('libraryRecordId');
          if (existing && existing !== change.recordId) {
            const existingHead = isUuid(existing)
              ? await this.db.get<RepositoryHead>('heads', existing)
              : undefined;
            if (!existingHead)
              await this.db.setMeta('libraryRecordId', change.recordId);
            else {
              await this.rememberLibraryConflict(change.recordId);
              conflict = true;
            }
          } else if (!existing)
            await this.db.setMeta('libraryRecordId', change.recordId);
        }
      }
      if (result.changes.length > 0 && previousSequence !== result.cursor)
        throw new Error('서버 변경 커서가 마지막 변경 순서와 다릅니다.');
      signal.throwIfAborted();
      this.assertActive();
      await this.db.setMeta('cursor', result.cursor);
      cursor = result.cursor;
    }
    return conflict;
  }

  async sync(): Promise<void> {
    this.assertActive();
    if (this.offlineOnly) {
      await this.writeTail;
      this.assertActive();
      await this.emit('offline', '오프라인 암호화 보관함입니다.');
      return;
    }
    if (this.syncPromise) {
      // Work saved during a running sync (e.g. a just-completed record) would
      // otherwise wait for the next 30-second poll.
      this.syncAgain = true;
      return this.syncPromise;
    }
    const operation = (async () => {
      const controller = new AbortController();
      this.abortControllers.add(controller);
      try {
        await this.writeTail;
        this.assertActive();
        controller.signal.throwIfAborted();
        await this.emit('syncing', '암호문을 동기화하고 있습니다.');
        controller.signal.throwIfAborted();
        const pushConflict = await this.pushPending(controller.signal);
        const pullConflict = await this.pullChanges(controller.signal);
        controller.signal.throwIfAborted();
        this.assertActive();
        this.remoteChecked = true;
        const conflicts = await this.hasConflicts();
        controller.signal.throwIfAborted();
        if (pushConflict || pullConflict || conflicts) {
          await this.emit(
            'conflict',
            '다른 기기의 변경과 충돌했습니다. 내 변경을 별도 기록으로 보존할 수 있습니다.',
          );
        } else {
          await this.emit('synced', '클라우드와 동기화했습니다.');
        }
      } catch (error) {
        const status = apiStatus(error);
        const code = apiCode(error);
        if (status === 401 || status === 403) {
          await this.emit(
            'error',
            '로그인 권한이 만료되었거나 해지되었습니다.',
          );
          throw error;
        }
        if (status === 507 || code === 'QUOTA_EXCEEDED') {
          await this.emit(
            'error',
            '클라우드 저장 용량이 부족합니다. 기기 암호문은 보존됩니다.',
          );
          throw error;
        }
        if (
          code === 'OBJECT_UPLOAD_IN_PROGRESS' ||
          code === 'OBJECT_NOT_COMMITTED'
        ) {
          await this.emit(
            'offline',
            '서버가 암호문 업로드를 확정하는 중입니다. 같은 객체로 다시 시도합니다.',
          );
          throw error;
        }
        if (
          status === 503 ||
          code === 'STORAGE_UNAVAILABLE' ||
          error instanceof TypeError ||
          (error instanceof DOMException &&
            (error.name === 'AbortError' || error.name === 'TimeoutError'))
        ) {
          await this.emit(
            'offline',
            '클라우드에 연결하지 못했습니다. 기기 암호문은 보존됩니다.',
          );
          throw error;
        }
        await this.emit('error', safeApiMessage(error));
        throw error;
      } finally {
        this.abortControllers.delete(controller);
      }
    })();
    this.syncPromise = operation.finally(() => {
      this.syncPromise = null;
      if (this.syncAgain && !this.disposed) {
        this.syncAgain = false;
        void this.sync().catch(() => undefined);
      }
    });
    return this.syncPromise;
  }

  private async hasConflicts(): Promise<boolean> {
    const [heads, revisions] = await Promise.all([
      this.db.all<RepositoryHead>('heads'),
      this.db.all<RepositoryRevision>('revisions'),
    ]);
    const libraryConflicts = await this.db.meta<unknown>('libraryConflictIds');
    if (Array.isArray(libraryConflicts) && libraryConflicts.some(isUuid))
      return true;
    const byId = new Map(
      revisions.map((revision) => [revision.revisionId, revision]),
    );
    for (const head of heads) {
      if (!head.pending) continue;
      const latestRemote = revisions
        .filter(
          (revision) =>
            revision.recordId === head.recordId &&
            revision.remote &&
            !revision.pending,
        )
        .sort((left, right) => (right.sequence ?? 0) - (left.sequence ?? 0))[0];
      if (
        latestRemote &&
        !isRevisionAncestor(latestRemote.revisionId, head.revisionId, byId)
      )
        return true;
    }
    return false;
  }

  private async commitConflictResolution(
    original: RepositoryHead,
    remote: RepositoryRevision,
    fork: PreparedCommit,
    originalPending: RepositoryRevision[],
  ): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const tx = this.db.db.transaction(
        ['heads', 'revisions', 'objects'],
        'readwrite',
      );
      const heads = tx.objectStore('heads');
      const revisions = tx.objectStore('revisions');
      const objects = tx.objectStore('objects');
      let conflict = false;
      const headRequest = heads.get(original.recordId);
      const revisionsRequest = revisions.getAll();
      let current: RepositoryHead | undefined;
      let currentRevisions: RepositoryRevision[] = [];
      let remaining = 2;
      tx.oncomplete = () => resolve();
      tx.onerror = () =>
        reject(tx.error ?? new Error('충돌 사본 저장에 실패했습니다.'));
      tx.onabort = () =>
        reject(
          conflict
            ? new RepositoryConflictError()
            : (tx.error ?? new Error('충돌 사본 저장에 실패했습니다.')),
        );
      const fail = () => {
        conflict = true;
        tx.abort();
      };
      const finish = () => {
        remaining -= 1;
        if (remaining !== 0) return;
        const latestRemote = currentRevisions
          .filter(
            (item) =>
              item.recordId === original.recordId &&
              item.remote &&
              !item.pending,
          )
          .sort(
            (left, right) => (right.sequence ?? 0) - (left.sequence ?? 0),
          )[0];
        if (
          !current ||
          current.revisionId !== original.revisionId ||
          !current.pending
        ) {
          fail();
          return;
        }
        if (!latestRemote || latestRemote.revisionId !== remote.revisionId) {
          fail();
          return;
        }
        for (const object of fork.objects) objects.put(object);
        revisions.put(fork.revision);
        heads.put(fork.head);
        for (const pending of originalPending)
          revisions.put({ ...pending, pending: false, superseded: true });
        revisions.put({ ...remote, pending: false, remote: false });
        heads.put({ ...remote, pending: false, remote: false });
      };
      headRequest.onerror = revisionsRequest.onerror = () => tx.abort();
      headRequest.onsuccess = () => {
        current = headRequest.result as RepositoryHead | undefined;
        finish();
      };
      revisionsRequest.onsuccess = () => {
        currentRevisions = revisionsRequest.result as RepositoryRevision[];
        finish();
      };
    });
  }

  async resolveConflicts(): Promise<number> {
    if (this.syncPromise) await this.syncPromise.catch(() => undefined);
    const resolved = await this.enqueue(async () => {
      const { heads, revisions } = await this.revisionSnapshot();
      const revisionsByRecord = new Map<string, RepositoryRevision[]>();
      for (const revision of revisions) {
        const list = revisionsByRecord.get(revision.recordId) ?? [];
        list.push(revision);
        revisionsByRecord.set(revision.recordId, list);
      }
      let count = 0;
      for (const head of heads.filter((item) => item.pending)) {
        const related = revisionsByRecord.get(head.recordId) ?? [];
        const remote = related
          .filter((item) => item.remote && !item.pending)
          .sort(
            (left, right) => (right.sequence ?? 0) - (left.sequence ?? 0),
          )[0];
        const byId = new Map(
          related.map((revision) => [revision.revisionId, revision]),
        );
        if (
          !remote ||
          isRevisionAncestor(remote.revisionId, head.revisionId, byId)
        )
          continue;
        const payload = await this.payloadForHead(head);
        const forkRecordId = newId();
        let forkPayload: RepositoryPayload;
        let attachmentIds: string[] = [];
        let forkLogId: string | undefined;
        if (payload.type === 'log' && payload.log) {
          const forkLog = cloneJson(payload.log);
          const originalLogId = forkLog.id;
          forkLog.id = newId();
          forkLog.status = 'draft';
          forkLog.completedAt = undefined;
          forkLog.createdAt = Date.now();
          forkLog.updatedAt = forkLog.createdAt;
          forkLog.revision = 1;
          forkLog.conflictCopyOf = originalLogId;
          forkLogId = forkLog.id;
          attachmentIds = forkLog.photos.map(
            (photo) =>
              validateAttachment((photo as StoredPhoto).__attachment).objectId,
          );
          forkPayload = {
            format: 'tbm-repository-payload',
            version: 1,
            type: 'log',
            recordId: forkRecordId,
            log: forkLog,
            conflictCopyOf: head.recordId,
          };
        } else if (
          payload.type === 'followup' &&
          payload.logId &&
          payload.followUps
        ) {
          // Follow-up records merge per hazard on read, so a fork is just
          // another record for the same TBM record.
          forkPayload = {
            format: 'tbm-repository-payload',
            version: 1,
            type: 'followup',
            recordId: forkRecordId,
            logId: payload.logId,
            followUps: cloneJson(payload.followUps),
          };
        } else if (
          (payload.type === 'library' || payload.type === 'library-conflict') &&
          payload.state
        ) {
          forkPayload = {
            format: 'tbm-repository-payload',
            version: 1,
            type: 'library-conflict',
            recordId: forkRecordId,
            state: cloneJson(payload.state),
            conflictCopyOf: head.recordId,
          };
        } else {
          continue;
        }
        const fork = await this.preparePrimary(
          forkPayload,
          forkRecordId,
          null,
          false,
          attachmentIds,
          [],
        );
        await this.commitConflictResolution(
          head,
          remote,
          fork,
          related.filter((item) => item.pending),
        );
        this.trackObjects(fork.objects);
        if (forkLogId) {
          this.recordIdByLogId.set(forkLogId, forkRecordId);
          this.logIdByRecordId.set(forkRecordId, forkLogId);
        }
        count += 1;
      }
      const libraryConflicts =
        await this.db.meta<unknown>('libraryConflictIds');
      if (Array.isArray(libraryConflicts)) {
        const valid = [...new Set(libraryConflicts.filter(isUuid))];
        if (valid.length) {
          await this.db.setMeta('libraryConflictIds', []);
          count += valid.length;
        }
      }
      if (count) {
        this.loadedLogs.clear();
        this.logsBaselineLoaded = false;
        this.libraryBaseline = null;
        await this.emit(
          this.offlineOnly ? 'offline' : 'idle',
          `${count}개의 충돌 변경을 암호화 사본으로 보존했습니다.`,
        );
      }
      return count;
    });
    if (resolved && !this.offlineOnly) void this.sync().catch(() => undefined);
    return resolved;
  }

  private async revisionSnapshot(): Promise<{
    heads: RepositoryHead[];
    revisions: RepositoryRevision[];
  }> {
    return new Promise((resolve, reject) => {
      const tx = this.db.db.transaction(['heads', 'revisions'], 'readonly');
      const headRequest = tx.objectStore('heads').getAll();
      const revisionRequest = tx.objectStore('revisions').getAll();
      tx.oncomplete = () =>
        resolve({
          heads: headRequest.result as RepositoryHead[],
          revisions: revisionRequest.result as RepositoryRevision[],
        });
      tx.onerror = () =>
        reject(
          tx.error ?? new Error('기기 revision snapshot을 읽지 못했습니다.'),
        );
      tx.onabort = () =>
        reject(
          tx.error ?? new Error('기기 revision snapshot을 읽지 못했습니다.'),
        );
    });
  }

  private async findRecordIdForLog(logId: string): Promise<string | undefined> {
    const known = this.recordIdByLogId.get(logId);
    if (known) return known;
    const revisions = await this.db.all<RepositoryRevision>('revisions');
    for (const revision of revisions) {
      if (revision.deleted) continue;
      const payload = await this.payloadForHead(revision);
      if (payload.type === 'log' && payload.log?.id === logId) {
        this.recordIdByLogId.set(logId, revision.recordId);
        this.logIdByRecordId.set(revision.recordId, logId);
        return revision.recordId;
      }
    }
    return undefined;
  }

  async signatureSource(log: TBMLog): Promise<SignatureSource> {
    this.assertActive();
    await this.flush();
    const recordId = await this.findRecordIdForLog(log.id);
    const head = recordId ? await this.db.get<RepositoryHead>('heads', recordId) : undefined;
    if (!head || head.deleted || head.pending) {
      const error = new Error('기록의 서버 동기화를 먼저 완료해 주세요.');
      // The panel waits for the next sync instead of showing a dead end.
      error.name = 'RecordNotSyncedError';
      throw error;
    }
    const payload = await this.payloadForHead(head);
    if (!payload.log || payload.log.updatedAt !== log.updatedAt || payload.log.status !== log.status)
      throw new Error('기록이 변경되었습니다. 새로 불러와 주세요.');
    return { recordId: head.recordId, revisionId: head.revisionId, log: await this.hydrateLog(payload.log) };
  }

  async signatureEvidence(recordId: string, refresh = true): Promise<SignatureEvidence | null> {
    this.assertActive();
    if (!isUuid(recordId)) throw new Error('기록 식별자가 올바르지 않습니다.');
    const key = 'signature-evidence:' + recordId;
    if (refresh) {
      if (this.offlineOnly) throw new Error('오프라인에서는 최신 서명 상태를 확인할 수 없습니다.');
      const evidence = await fetchSignatureEvidence(async path=>(await this.request(path)).json(),recordId);
      this.assertActive();
      await this.db.setMeta(key,await this.sealEvidence(evidence.batches.length?mergeSignatureEvidence([evidence]):[evidence],'signature-evidence'));
      return evidence;
    }
    const chunks = await this.db.meta<Uint8Array[]>(key);
    if(!chunks)return null;
    const items=await this.openEvidence(chunks,'signature-evidence');
    return {version:1,checkedAt:items[0]!.checkedAt,batches:items.flatMap(item=>item.batches)};
  }

  private async sealEvidence(items:SignatureEvidence[],kind:string):Promise<Uint8Array[]> {
    const chunks:Uint8Array[]=[];
    for(const item of items){const id=newId();chunks.push(encodeObject(await sealObject(this.keys,{id,revision:id,kind},encodeJson(item),true)));}
    return chunks;
  }
  private async openEvidence(chunks:Uint8Array[],kind:string):Promise<SignatureEvidence[]> {
    const items:SignatureEvidence[]=[];
    for(const bytes of chunks){const sealed=decodeObject(bytes);items.push(validateSignatureEvidence(JSON.parse(utf8Fatal.decode(await openObject(this.keys,sealed,{...sealed.context,kind})))));}
    this.assertActive();return items;
  }

  async history(
    logId: string,
  ): Promise<Array<{ revisionId: string; log: TBMLog }>> {
    this.assertActive();
    await this.writeTail;
    const recordId = await this.findRecordIdForLog(logId);
    if (!recordId) return [];
    const revisions = (await this.db.all<RepositoryRevision>('revisions'))
      .filter((revision) => revision.recordId === recordId && !revision.deleted)
      .sort((left, right) => right.revisionId.localeCompare(left.revisionId));
    const output: Array<{ revisionId: string; log: TBMLog }> = [];
    for (const revision of revisions) {
      const payload = await this.payloadForHead(revision);
      if (payload.type === 'log' && payload.log)
        output.push({
          revisionId: revision.revisionId,
          log: cloneJson(payload.log),
        });
    }
    return output.sort((left, right) => {
      const leftUpdated =
        typeof left.log.updatedAt === 'number' ? left.log.updatedAt : 0;
      const rightUpdated =
        typeof right.log.updatedAt === 'number' ? right.log.updatedAt : 0;
      return (
        rightUpdated - leftUpdated ||
        right.revisionId.localeCompare(left.revisionId)
      );
    });
  }

  private async legacyArchiveExists(digest: string): Promise<boolean> {
    const heads = await this.db.all<RepositoryHead>('heads');
    for (const head of heads) {
      if (head.deleted) continue;
      const payload = await this.payloadForHead(head);
      if (payload.type === 'legacy-archive' && payload.digest === digest)
        return true;
    }
    return false;
  }

  private async archiveLegacy(raw: {
    logs: string | null;
    draft: string | null;
    library: string | null;
  }): Promise<void> {
    const digest = await sha256Hex(encodeJson(raw));
    if (await this.legacyArchiveExists(digest)) return;
    const recordId = newId();
    const payload: RepositoryPayload = {
      format: 'tbm-repository-payload',
      version: 1,
      type: 'legacy-archive',
      recordId,
      raw,
      digest,
    };
    const commit = await this.preparePrimary(
      payload,
      recordId,
      null,
      false,
      [],
      [],
    );
    await this.commitBatch([commit]);
  }

  private async preserveLibraryConflict(
    state: ContentLibraryState,
    conflictCopyOf: string,
    rememberForResolution = true,
  ): Promise<void> {
    const recordId = newId();
    const payload: RepositoryPayload = {
      format: 'tbm-repository-payload',
      version: 1,
      type: 'library-conflict',
      recordId,
      state: cloneJson(state),
      conflictCopyOf,
    };
    const commit = await this.preparePrimary(
      payload,
      recordId,
      null,
      false,
      [],
      [],
    );
    await this.commitBatch([commit]);
    if (rememberForResolution) await this.rememberLibraryConflict(recordId);
  }

  async importLegacy(): Promise<{ logs: number }> {
    this.assertActive();
    if (typeof window === 'undefined' || typeof localStorage === 'undefined')
      throw new Error('이 브라우저의 이전 저장소를 사용할 수 없습니다.');
    let raw: {
      logs: string | null;
      draft: string | null;
      library: string | null;
    };
    try {
      raw = {
        logs: localStorage.getItem(LOG_STORAGE_KEY),
        draft: localStorage.getItem(LEGACY_DRAFT_STORAGE_KEY),
        library: localStorage.getItem(CONTENT_LIBRARY_STORAGE_KEY),
      };
    } catch {
      throw new Error(
        '이전 브라우저 자료를 읽지 못했습니다. 원본은 변경하지 않았습니다.',
      );
    }
    const legacyLogs = loadLegacyLogs();
    const legacyLibrary = loadLegacyContentLibrary();
    await this.enqueue(async () => {
      await this.archiveLegacy(raw);
      await this.emit('idle', '이전 자료 원문을 먼저 암호화 보존했습니다.');
    });

    const current = await this.loadLogs();
    const existingIds = new Set(current.map((log) => log.id));
    const additions = legacyLogs.filter((log) => !existingIds.has(log.id));
    if (additions.length) {
      const saved = await this.saveLogs([...current, ...additions]);
      if (!saved.ok) throw saved.error;
    }
    if (raw.library !== null && !legacyLibrary.blocked) {
      const current = await this.loadContentLibrary();
      if (canonicalJson(current.state) !== canonicalJson(legacyLibrary.state)) {
        if (canonicalJson(current.state) === canonicalJson(EMPTY_LIBRARY)) {
          const saved = await this.saveContentLibrary(legacyLibrary.state);
          if (!saved.ok) throw saved.error;
        } else {
          const libraryRecordId = this.libraryBaseline?.recordId;
          if (!libraryRecordId)
            throw new RepositoryConflictError(
              '현재 콘텐츠 라이브러리 기준을 확인하지 못했습니다.',
            );
          await this.enqueue(async () => {
            await this.preserveLibraryConflict(
              legacyLibrary.state,
              libraryRecordId,
            );
            await this.emit(
              'conflict',
              '기존 콘텐츠 라이브러리를 별도 암호화 충돌 사본으로 보존했습니다.',
            );
          });
        }
      }
    }
    if (!this.offlineOnly) void this.sync().catch(() => undefined);
    return { logs: additions.length };
  }

  async readSignatureArchive(): Promise<SignatureEvidence[]> {
    this.assertActive();
    return this.openEvidence(await this.db.meta<Uint8Array[]>('signature-archive')??[],'signature-archive');
  }

  async readCachedSignatureEvidence():Promise<SignatureEvidence[]> {
    this.assertActive();const items:SignatureEvidence[]=[];
    for(const entry of await this.db.all<{key:string;value:unknown}>('meta'))
      if(entry.key.startsWith('signature-evidence:'))items.push(...await this.openEvidence(entry.value as Uint8Array[],'signature-evidence'));
    return mergeSignatureEvidence(items);
  }

  async exportBackup(bundle: VaultKeyBundle, evidence?: SignatureEvidence[]): Promise<Blob> {
    this.assertActive();
    await this.writeTail;
    const checkedBundle = parseBundle(bytesToJSON(bundle));
    if (checkedBundle.vaultId !== this.keys.vaultId)
      throw new Error('현재 보관함과 키 묶음이 다릅니다.');
    const snapshot = await this.backupSnapshot();
    const { heads, revisions, objects: storedObjects } = snapshot;
    if (
      heads.length > MAX_BACKUP_OBJECTS ||
      revisions.length > MAX_BACKUP_OBJECTS * 10
    )
      throw new Error('백업 레코드 수가 허용 범위를 초과합니다.');
    const referenced = new Set<string>();
    for (const revision of revisions)
      for (const objectId of revision.objectIds) referenced.add(objectId);
    for (const head of heads)
      for (const objectId of head.objectIds) referenced.add(objectId);
    if (referenced.size > MAX_BACKUP_OBJECTS)
      throw new Error('백업 객체 수가 허용 범위를 초과합니다.');
    const byId = new Map(storedObjects.map((object) => [object.id, object]));
    const selected: StoredObject[] = [];
    for (const id of [...referenced].sort()) {
      const object = byId.get(id);
      if (!object)
        throw new Error('백업에 필요한 암호화 객체가 기기에 없습니다.');
      selected.push(object);
    }
    const signatureItems=mergeSignatureEvidence([...await this.readSignatureArchive(),...await this.readCachedSignatureEvidence(),...(evidence??[])]);
    const signatureObjectIds:string[]=[];
    for(const bytes of await this.sealEvidence(signatureItems,'signature-archive')) {
      const id=decodeObject(bytes).context.id;signatureObjectIds.push(id);selected.push({id,bytes,uploaded:false});
    }
    if(selected.length>MAX_BACKUP_OBJECTS)throw new Error('백업 객체 수가 허용 범위를 초과합니다.');
    const entries = await Promise.all(
      selected.map(async (object) => {
        const sealed = decodeObject(object.bytes);
        if (
          sealed.vaultId !== this.keys.vaultId ||
          sealed.context.id !== object.id
        )
          throw new Error('백업 객체 문맥이 현재 보관함과 다릅니다.');
        return {
          id: object.id,
          length: object.bytes.byteLength,
          sha256: await sha256Hex(object.bytes),
          context: { ...sealed.context },
        } satisfies BackupObjectEntry;
      }),
    );
    const backupId = newId();
    const libraryRecordId = snapshot.libraryRecordId;
    const manifest: BackupManifest = {
      format: 'tbm-encrypted-backup-manifest',
      version: signatureItems.length ? 2 : 1,
      ...(signatureObjectIds.length ? {signatureObjectIds} : {}),
      vaultId: this.keys.vaultId,
      backupId,
      createdAt: Date.now(),
      objects: entries,
      heads: heads.map((head) => cloneJson(head)),
      revisions: revisions.map((revision) => cloneJson(revision)),
      ...(isUuid(libraryRecordId) &&
      heads.some((head) => head.recordId === libraryRecordId)
        ? { libraryRecordId }
        : {}),
      totalObjectBytes: selected.reduce(
        (sum, object) => sum + object.bytes.byteLength,
        0,
      ),
    };
    const manifestSealed = await sealObject(
      this.keys,
      {
        id: backupId,
        revision: backupId,
        kind: BACKUP_KIND,
      },
      encodeJson(manifest),
      true,
    );
    const manifestBytes = encodeObject(manifestSealed);
    if (manifestBytes.byteLength > MAX_BACKUP_MANIFEST_BYTES)
      throw new Error('암호화된 백업 manifest가 너무 큽니다.');
    const backupIdBytes = utf8.encode(backupId);
    const bundleBytes = utf8.encode(canonicalJson(bytesToJSON(checkedBundle)));
    if (bundleBytes.byteLength > MAX_BACKUP_BUNDLE_BYTES)
      throw new Error('백업 키 묶음이 너무 큽니다.');
    const header = makeBackupHeader(
      backupIdBytes.byteLength,
      bundleBytes.byteLength,
      manifestBytes.byteLength,
      selected.length,
    );
    const parts: BlobPart[] = [
      bodyBytes(header),
      bodyBytes(backupIdBytes),
      bodyBytes(bundleBytes),
      bodyBytes(manifestBytes),
    ];
    for (const object of selected) {
      const length = new Uint8Array(4);
      new DataView(length.buffer).setUint32(0, object.bytes.byteLength, false);
      parts.push(bodyBytes(length), bodyBytes(object.bytes));
    }
    const blob = new Blob(parts, { type: 'application/octet-stream' });
    if (blob.size > MAX_BACKUP_BYTES)
      throw new Error('백업 파일이 허용 크기를 초과합니다.');
    return blob;
  }

  private async backupSnapshot(): Promise<{
    heads: RepositoryHead[];
    revisions: RepositoryRevision[];
    objects: StoredObject[];
    libraryRecordId: unknown;
  }> {
    return new Promise((resolve, reject) => {
      // Read-write so pending revisions written into the backup lose localOnly
      // atomically. A later restore may push them, so they must stay as exported.
      const tx = this.db.db.transaction(
        ['meta', 'objects', 'heads', 'revisions'],
        'readwrite',
      );
      const heads = tx.objectStore('heads');
      const revisions = tx.objectStore('revisions');
      const objectRequest = tx.objectStore('objects').getAll();
      const headRequest = heads.getAll();
      const revisionRequest = revisions.getAll();
      const libraryRequest = tx.objectStore('meta').get('libraryRecordId');
      const pin = (store: IDBObjectStore, rows: RepositoryHead[]) => {
        for (const row of rows)
          if (row.localOnly !== undefined) store.put(withoutLocalOnly(row));
      };
      headRequest.onsuccess = () =>
        pin(heads, headRequest.result as RepositoryHead[]);
      revisionRequest.onsuccess = () =>
        pin(revisions, revisionRequest.result as RepositoryRevision[]);
      tx.oncomplete = () =>
        resolve({
          objects: objectRequest.result as StoredObject[],
          heads: (headRequest.result as RepositoryHead[]).map(withoutLocalOnly),
          revisions: (revisionRequest.result as RepositoryRevision[]).map(
            withoutLocalOnly,
          ),
          libraryRecordId: (
            libraryRequest.result as { value?: unknown } | undefined
          )?.value,
        });
      tx.onerror = () =>
        reject(
          tx.error ?? new Error('백업용 기기 snapshot을 읽지 못했습니다.'),
        );
      tx.onabort = () =>
        reject(
          tx.error ?? new Error('백업용 기기 snapshot을 읽지 못했습니다.'),
        );
    });
  }

  private async commitImportedBackup(parsed: ParsedBackup, archiveBytes?:Uint8Array[]): Promise<void> {
    const activeRevisionIds = activeBackupRevisionIds(parsed.manifest);
    await new Promise<void>((resolve, reject) => {
      const tx = this.db.db.transaction(
        ['meta', 'objects', 'heads', 'revisions'],
        'readwrite',
      );
      const meta = tx.objectStore('meta');
      const objects = tx.objectStore('objects');
      const heads = tx.objectStore('heads');
      const revisions = tx.objectStore('revisions');
      const objectRequest = objects.getAll();
      const headRequest = heads.getAll();
      const revisionRequest = revisions.getAll();
      const libraryRequest = meta.get('libraryRecordId');
      let existingObjects: StoredObject[] = [];
      let existingHeads: RepositoryHead[] = [];
      let existingRevisions: RepositoryRevision[] = [];
      let existingLibrary: unknown;
      let remaining = 4;
      let validationError: unknown;
      tx.oncomplete = () => resolve();
      tx.onerror = () =>
        reject(
          validationError ??
            tx.error ??
            new Error('백업을 기기에 저장하지 못했습니다.'),
        );
      tx.onabort = () =>
        reject(
          validationError ??
            tx.error ??
            new Error('백업을 기기에 저장하지 못했습니다.'),
        );
      const fail = (error: unknown) => {
        validationError = error;
        tx.abort();
      };
      const finish = () => {
        remaining -= 1;
        if (remaining !== 0) return;
        try {
          const objectMap = new Map(
            existingObjects.map((object) => [object.id, object]),
          );
          const headMap = new Map(
            existingHeads.map((head) => [head.recordId, head]),
          );
          const revisionMap = new Map(
            existingRevisions.map((revision) => [
              revision.revisionId,
              revision,
            ]),
          );
          for (const imported of parsed.objects) {
            const existing = objectMap.get(imported.id);
            if (existing && !equalBytes(existing.bytes, imported.bytes))
              throw new RepositoryConflictError(
                '같은 ID의 다른 암호화 객체가 이미 있습니다.',
              );
          }
          for (const imported of parsed.manifest.revisions) {
            const existing = revisionMap.get(imported.revisionId);
            if (
              existing &&
              canonicalJson(revisionComparable(existing)) !==
                canonicalJson(revisionComparable(imported))
            ) {
              throw new RepositoryConflictError(
                '같은 revision ID의 다른 이력이 이미 있습니다.',
              );
            }
          }
          for (const imported of parsed.manifest.heads) {
            const existing = headMap.get(imported.recordId);
            if (existing && existing.revisionId !== imported.revisionId) {
              throw new RepositoryConflictError(
                '현재 보관함과 백업의 레코드 head가 다릅니다. 독립 백업으로 열어 확인하세요.',
              );
            }
          }
          if (
            parsed.manifest.libraryRecordId &&
            existingLibrary !== undefined &&
            existingLibrary !== parsed.manifest.libraryRecordId
          ) {
            throw new RepositoryConflictError(
              '현재 보관함과 백업의 콘텐츠 라이브러리가 다릅니다.',
            );
          }
          if(archiveBytes) meta.put({key:'signature-archive',value:archiveBytes});
          for (const imported of parsed.objects) {
            if (!objectMap.has(imported.id))
              objects.put({
                ...imported,
                bytes: copyBytes(imported.bytes),
                uploaded: false,
              });
          }
          for (const imported of parsed.manifest.revisions) {
            if (!revisionMap.has(imported.revisionId)) {
              const pending =
                activeRevisionIds.has(imported.revisionId) &&
                !imported.superseded;
              revisions.put(
                cloneJson({
                  ...withoutLocalOnly(imported),
                  pending,
                  ...(pending ? { remote: false, sequence: undefined } : {}),
                }),
              );
            }
          }
          for (const imported of parsed.manifest.heads) {
            if (!headMap.has(imported.recordId)) {
              heads.put(
                cloneJson({
                  ...withoutLocalOnly(imported),
                  pending: activeRevisionIds.has(imported.revisionId),
                  sequence: undefined,
                }),
              );
            }
          }
          if (
            parsed.manifest.libraryRecordId &&
            existingLibrary === undefined
          ) {
            meta.put({
              key: 'libraryRecordId',
              value: parsed.manifest.libraryRecordId,
            });
          }
          meta.put({ key: 'cursor', value: 0 });
          meta.put({
            key: 'lastBackupImport',
            value: {
              version: 1,
              objects: parsed.objects.length,
              revisions: parsed.manifest.revisions.length,
            },
          });
        } catch (error) {
          fail(error);
        }
      };
      const requestError = () =>
        fail(tx.error ?? new Error('기존 보관함 상태를 읽지 못했습니다.'));
      objectRequest.onerror =
        headRequest.onerror =
        revisionRequest.onerror =
        libraryRequest.onerror =
          requestError;
      objectRequest.onsuccess = () => {
        existingObjects = objectRequest.result as StoredObject[];
        finish();
      };
      headRequest.onsuccess = () => {
        existingHeads = headRequest.result as RepositoryHead[];
        finish();
      };
      revisionRequest.onsuccess = () => {
        existingRevisions = revisionRequest.result as RepositoryRevision[];
        finish();
      };
      libraryRequest.onsuccess = () => {
        existingLibrary = (
          libraryRequest.result as { value?: unknown } | undefined
        )?.value;
        finish();
      };
    });
  }

  async importBackup(file: Blob): Promise<void> {
    this.assertActive();
    const parsed = await parseAndValidateBackup(file, this.keys);
    if (
      parsed.bundle.vaultId !== this.keys.vaultId ||
      parsed.manifest.vaultId !== this.keys.vaultId
    ) {
      throw new Error('백업과 현재 보관함이 다릅니다.');
    }
    await this.enqueue(async () => {
      const archiveBytes=parsed.signatureEvidence.length
        ? await this.sealEvidence(mergeSignatureEvidence([...await this.readSignatureArchive(),...parsed.signatureEvidence]),'signature-archive')
        : undefined;
      // Archives never become active server receipts or live status caches.
      await this.commitImportedBackup(parsed,archiveBytes);
      this.trackObjects(parsed.objects);
      for (const url of this.blobUrlByObjectId.values())
        URL.revokeObjectURL(url);
      for (const url of this.committedSourceBlobUrls) URL.revokeObjectURL(url);
      this.blobUrlByObjectId.clear();
      this.committedSourceBlobUrls.clear();
      this.attachmentByUrl.clear();
      this.loadedLogs.clear();
      this.logsBaselineLoaded = false;
      this.recordIdByLogId.clear();
      this.logIdByRecordId.clear();
      this.libraryBaseline = null;
      this.lastWriteFailure = null;
      await this.emit(
        this.offlineOnly ? 'offline' : 'idle',
        '백업 전체를 검증한 뒤 기기에 암호화 복원했습니다.',
      );
    });
  }
}

function revisionComparable(revision: RepositoryRevision): unknown {
  return {
    recordId: revision.recordId,
    revisionId: revision.revisionId,
    objectId: revision.objectId,
    objectIds: revision.objectIds,
    parentRevisionId: revision.parentRevisionId,
    deleted: revision.deleted,
  };
}

function isRevisionAncestor(
  ancestorId: string,
  descendantId: string,
  revisions: ReadonlyMap<string, RepositoryRevision>,
): boolean {
  let current: string | null = descendantId;
  const seen = new Set<string>();
  while (current !== null && !seen.has(current)) {
    if (current === ancestorId) return true;
    seen.add(current);
    current = revisions.get(current)?.parentRevisionId ?? null;
  }
  return false;
}

function activeBackupRevisionIds(manifest: BackupManifest): Set<string> {
  const byId = new Map(
    manifest.revisions.map((revision) => [revision.revisionId, revision]),
  );
  const active = new Set<string>();
  for (const head of manifest.heads) {
    let current: string | null = head.revisionId;
    while (current !== null && !active.has(current)) {
      active.add(current);
      current = byId.get(current)?.parentRevisionId ?? null;
    }
  }
  return active;
}

function makeBackupHeader(
  backupIdLength: number,
  bundleLength: number,
  manifestLength: number,
  objectCount: number,
): Uint8Array {
  if (
    backupIdLength < 1 ||
    backupIdLength > 256 ||
    bundleLength < 1 ||
    bundleLength > MAX_BACKUP_BUNDLE_BYTES ||
    manifestLength < 1 ||
    manifestLength > MAX_BACKUP_MANIFEST_BYTES ||
    objectCount < 0 ||
    objectCount > MAX_BACKUP_OBJECTS
  ) {
    throw new Error('백업 header 값이 허용 범위를 벗어났습니다.');
  }
  const header = new Uint8Array(BACKUP_HEADER_BYTES);
  header.set(BACKUP_MAGIC, 0);
  const view = new DataView(header.buffer);
  view.setUint16(8, 1, false);
  view.setUint16(10, 0, false);
  view.setUint16(12, backupIdLength, false);
  view.setUint16(14, 0, false);
  view.setUint32(16, bundleLength, false);
  view.setUint32(20, manifestLength, false);
  view.setUint32(24, objectCount, false);
  view.setUint32(28, 0, false);
  return header;
}

type BackupPreamble = {
  backupId: string;
  bundle: VaultKeyBundle;
  manifestOffset: number;
  manifestLength: number;
  objectCount: number;
};

async function parseBackupPreamble(file: Blob): Promise<BackupPreamble> {
  if (
    !(file instanceof Blob) ||
    file.size < BACKUP_HEADER_BYTES ||
    file.size > MAX_BACKUP_BYTES
  )
    throw new Error('백업 파일 크기가 올바르지 않습니다.');
  const header = new Uint8Array(
    await file.slice(0, BACKUP_HEADER_BYTES).arrayBuffer(),
  );
  if (!equalBytes(header.subarray(0, 8), BACKUP_MAGIC))
    throw new Error('지원하지 않는 백업 파일입니다.');
  const view = new DataView(
    header.buffer,
    header.byteOffset,
    header.byteLength,
  );
  const version = view.getUint16(8, false);
  const flags = view.getUint16(10, false);
  const backupIdLength = view.getUint16(12, false);
  const reserved16 = view.getUint16(14, false);
  const bundleLength = view.getUint32(16, false);
  const manifestLength = view.getUint32(20, false);
  const objectCount = view.getUint32(24, false);
  const reserved32 = view.getUint32(28, false);
  if (
    version !== 1 ||
    flags !== 0 ||
    reserved16 !== 0 ||
    reserved32 !== 0 ||
    backupIdLength < 1 ||
    backupIdLength > 256 ||
    bundleLength < 1 ||
    bundleLength > MAX_BACKUP_BUNDLE_BYTES ||
    manifestLength < 1 ||
    manifestLength > MAX_BACKUP_MANIFEST_BYTES ||
    objectCount > MAX_BACKUP_OBJECTS
  )
    throw new Error('지원하지 않거나 손상된 백업 header입니다.');
  const prefixEnd =
    BACKUP_HEADER_BYTES + backupIdLength + bundleLength + manifestLength;
  if (!Number.isSafeInteger(prefixEnd) || prefixEnd > file.size)
    throw new Error('백업 파일 길이가 header와 일치하지 않습니다.');
  let backupId: string;
  let bundleRaw: unknown;
  try {
    backupId = utf8Fatal.decode(
      new Uint8Array(
        await file
          .slice(BACKUP_HEADER_BYTES, BACKUP_HEADER_BYTES + backupIdLength)
          .arrayBuffer(),
      ),
    );
    bundleRaw = JSON.parse(
      utf8Fatal.decode(
        new Uint8Array(
          await file
            .slice(
              BACKUP_HEADER_BYTES + backupIdLength,
              BACKUP_HEADER_BYTES + backupIdLength + bundleLength,
            )
            .arrayBuffer(),
        ),
      ),
    ) as unknown;
  } catch {
    throw new Error('백업 식별자 또는 키 묶음 인코딩이 올바르지 않습니다.');
  }
  if (!isUuid(backupId)) throw new Error('백업 식별자가 올바르지 않습니다.');
  return {
    backupId,
    bundle: parseBundle(bundleRaw),
    manifestOffset: BACKUP_HEADER_BYTES + backupIdLength + bundleLength,
    manifestLength,
    objectCount,
  };
}

export async function readBackupBundle(file: Blob): Promise<VaultKeyBundle> {
  return (await parseBackupPreamble(file)).bundle;
}

type ParsedBackup = {
  signatureEvidence:SignatureEvidence[];
  bundle: VaultKeyBundle;
  manifest: BackupManifest;
  objects: StoredObject[];
};

function validateBackupHead(value: unknown, name: string): RepositoryHead {
  if (
    !isRecord(value) ||
    !isUuid(value.recordId) ||
    !isUuid(value.revisionId) ||
    !isUuid(value.objectId) ||
    !Array.isArray(value.objectIds) ||
    value.objectIds.length < 1 ||
    value.objectIds.length > MAX_REVISION_OBJECTS ||
    !value.objectIds.every(isUuid) ||
    new Set(value.objectIds).size !== value.objectIds.length ||
    !value.objectIds.includes(value.objectId) ||
    !(value.parentRevisionId === null || isUuid(value.parentRevisionId)) ||
    typeof value.deleted !== 'boolean' ||
    typeof value.pending !== 'boolean' ||
    typeof value.createdAt !== 'number' ||
    !Number.isSafeInteger(value.createdAt) ||
    value.createdAt < 0 ||
    (value.sequence !== undefined &&
      (!Number.isSafeInteger(value.sequence) || (value.sequence as number) < 1))
  ) {
    throw new Error(`${name} 형식이 올바르지 않습니다.`);
  }
  return cloneJson(value) as RepositoryHead;
}

function validateBackupRevision(
  value: unknown,
  name: string,
): RepositoryRevision {
  validateBackupHead(value, name);
  const record = value as Record<string, unknown>;
  if (
    (record.remote !== undefined && typeof record.remote !== 'boolean') ||
    (record.superseded !== undefined && typeof record.superseded !== 'boolean')
  ) {
    throw new Error(`${name} 상태 형식이 올바르지 않습니다.`);
  }
  return cloneJson(value) as RepositoryRevision;
}

function validateBackupManifest(
  value: unknown,
  preamble: BackupPreamble,
): BackupManifest {
  if (
    !isRecord(value) ||
    value.format !== 'tbm-encrypted-backup-manifest' ||
    (value.version !== 1 && value.version !== 2) ||
    value.vaultId !== preamble.bundle.vaultId ||
    value.backupId !== preamble.backupId ||
    typeof value.createdAt !== 'number' ||
    !Number.isSafeInteger(value.createdAt) ||
    value.createdAt < 0 ||
    !Array.isArray(value.objects) ||
    value.objects.length !== preamble.objectCount ||
    value.objects.length > MAX_BACKUP_OBJECTS ||
    !Array.isArray(value.heads) ||
    value.heads.length > MAX_BACKUP_OBJECTS ||
    !Array.isArray(value.revisions) ||
    value.revisions.length > MAX_BACKUP_OBJECTS * 10 ||
    !Number.isSafeInteger(value.totalObjectBytes) ||
    (value.totalObjectBytes as number) < 0 ||
    (value.libraryRecordId !== undefined && !isUuid(value.libraryRecordId))
  ) {
    throw new Error('암호화된 백업 manifest 형식이 올바르지 않습니다.');
  }
  if(value.signatureObjectIds!==undefined && (value.version!==2 || !Array.isArray(value.signatureObjectIds) || value.signatureObjectIds.length>MAX_BACKUP_OBJECTS || !value.signatureObjectIds.every(isUuid) || new Set(value.signatureObjectIds).size!==value.signatureObjectIds.length))
    throw new Error('서명 증빙 백업 목록이 올바르지 않습니다.');
  const signatureIds=(value.signatureObjectIds??[]) as string[];
  const objectIds = new Set<string>();
  let totalObjectBytes = 0;
  const objects = value.objects.map((item, index): BackupObjectEntry => {
    if (
      !isRecord(item) ||
      !isUuid(item.id) ||
      objectIds.has(item.id) ||
      !Number.isSafeInteger(item.length) ||
      (item.length as number) < 1 ||
      (item.length as number) > MAX_SERVER_OBJECT_BYTES ||
      typeof item.sha256 !== 'string' ||
      !/^[0-9a-f]{64}$/.test(item.sha256) ||
      !isRecord(item.context) ||
      item.context.id !== item.id ||
      typeof item.context.revision !== 'string' ||
      typeof item.context.kind !== 'string'
    ) {
      throw new Error(`백업 객체 ${index + 1} manifest가 올바르지 않습니다.`);
    }
    objectIds.add(item.id);
    totalObjectBytes += item.length as number;
    if (
      !Number.isSafeInteger(totalObjectBytes) ||
      totalObjectBytes > MAX_BACKUP_BYTES
    )
      throw new Error('백업 객체 합계가 허용 크기를 초과합니다.');
    return {
      id: item.id,
      length: item.length as number,
      sha256: item.sha256,
      context: {
        id: item.context.id,
        revision: item.context.revision,
        kind: item.context.kind,
      },
    };
  });
  if (totalObjectBytes !== value.totalObjectBytes)
    throw new Error('백업 객체 합계가 manifest와 일치하지 않습니다.');

  const revisions = value.revisions.map((item, index) =>
    validateBackupRevision(item, `백업 revision ${index + 1}`),
  );
  const revisionIds = new Set<string>();
  const primaryObjectIds = new Set<string>();
  const revisionById = new Map<string, RepositoryRevision>();
  for (const revision of revisions) {
    if (revisionIds.has(revision.revisionId))
      throw new Error('백업 revision ID가 중복되었습니다.');
    if (primaryObjectIds.has(revision.objectId))
      throw new Error('백업 record 객체가 여러 revision에 재사용되었습니다.');
    revisionIds.add(revision.revisionId);
    primaryObjectIds.add(revision.objectId);
    revisionById.set(revision.revisionId, revision);
    for (const id of revision.objectIds)
      if (!objectIds.has(id))
        throw new Error('백업 revision이 없는 객체를 참조합니다.');
  }
  for (const revision of revisions) {
    if (revision.parentRevisionId !== null) {
      const parent = revisionById.get(revision.parentRevisionId);
      if (!parent || parent.recordId !== revision.recordId)
        throw new Error('백업 revision 부모 연결이 올바르지 않습니다.');
    }
  }
  const checkedChains = new Set<string>();
  for (const revision of revisions) {
    const chain = new Set<string>();
    let current: RepositoryRevision | undefined = revision;
    while (current && !checkedChains.has(current.revisionId)) {
      if (chain.has(current.revisionId))
        throw new Error('백업 revision 부모 연결이 순환합니다.');
      chain.add(current.revisionId);
      current =
        current.parentRevisionId === null
          ? undefined
          : revisionById.get(current.parentRevisionId);
    }
    for (const revisionId of chain) checkedChains.add(revisionId);
  }
  const heads = value.heads.map((item, index) =>
    validateBackupHead(item, `백업 head ${index + 1}`),
  );
  const recordIds = new Set<string>();
  for (const head of heads) {
    if (recordIds.has(head.recordId))
      throw new Error('백업 record head가 중복되었습니다.');
    recordIds.add(head.recordId);
    const revision = revisionById.get(head.revisionId);
    if (
      !revision ||
      canonicalJson(revisionComparable(revision)) !==
        canonicalJson(revisionComparable(head))
    ) {
      throw new Error('백업 head가 revision 이력과 일치하지 않습니다.');
    }
    if (
      revision.superseded ||
      revision.pending !== head.pending ||
      revision.createdAt !== head.createdAt ||
      revision.sequence !== head.sequence
    ) {
      throw new Error(
        '백업 head의 동기화 상태가 revision 이력과 일치하지 않습니다.',
      );
    }
  }
  const referenced = new Set(
    revisions.flatMap((revision) => revision.objectIds),
  );
  for(const id of signatureIds) {
    if(referenced.has(id)||!objectIds.has(id))throw new Error('서명 증빙 객체 연결이 올바르지 않습니다.');
    referenced.add(id);
  }
  for (const id of objectIds)
    if (!referenced.has(id))
      throw new Error('백업에 revision이 참조하지 않는 객체가 있습니다.');
  if (
    value.libraryRecordId !== undefined &&
    !recordIds.has(value.libraryRecordId)
  ) {
    throw new Error('백업 콘텐츠 라이브러리 head가 없습니다.');
  }
  return {
    format: 'tbm-encrypted-backup-manifest',
    version: value.version as 1 | 2,
    ...(signatureIds.length?{signatureObjectIds:signatureIds}:{}),
    vaultId: value.vaultId as string,
    backupId: value.backupId as string,
    createdAt: value.createdAt as number,
    objects,
    heads,
    revisions,
    ...(value.libraryRecordId !== undefined
      ? { libraryRecordId: value.libraryRecordId as string }
      : {}),
    totalObjectBytes,
  };
}

async function parseAndValidateBackup(
  file: Blob,
  keys: UnlockedVault,
): Promise<ParsedBackup> {
  const preamble = await parseBackupPreamble(file);
  if (preamble.bundle.vaultId !== keys.vaultId)
    throw new Error('백업 키 묶음과 현재 보관함이 다릅니다.');
  const manifestBytes = new Uint8Array(
    await file
      .slice(
        preamble.manifestOffset,
        preamble.manifestOffset + preamble.manifestLength,
      )
      .arrayBuffer(),
  );
  const manifestSealed = decodeObject(manifestBytes);
  const expectedManifestContext = {
    id: preamble.backupId,
    revision: preamble.backupId,
    kind: BACKUP_KIND,
  };
  if (
    manifestSealed.vaultId !== keys.vaultId ||
    !contextEqual(manifestSealed.context, expectedManifestContext)
  ) {
    throw new Error('백업 manifest 인증 문맥이 올바르지 않습니다.');
  }
  const manifestPlaintext = await openObject(
    keys,
    manifestSealed,
    expectedManifestContext,
  );
  const manifest = validateBackupManifest(
    parseJson(manifestPlaintext),
    preamble,
  );
  const objectById = new Map(
    manifest.objects.map((entry) => [entry.id, entry]),
  );
  const primaryRevisionByObject = new Map(
    manifest.revisions.map((revision) => [revision.objectId, revision]),
  );
  const signatureEvidence:SignatureEvidence[]=[];
  const signatureIds=new Set(manifest.signatureObjectIds??[]);
  const parsedObjects: StoredObject[] = [];
  const payloadByObject = new Map<string, RepositoryPayload>();
  let offset = preamble.manifestOffset + preamble.manifestLength;
  for (const entry of manifest.objects) {
    if (offset + 4 > file.size)
      throw new Error('백업 객체 길이 prefix가 잘렸습니다.');
    const lengthBytes = new Uint8Array(
      await file.slice(offset, offset + 4).arrayBuffer(),
    );
    const length = new DataView(
      lengthBytes.buffer,
      lengthBytes.byteOffset,
      4,
    ).getUint32(0, false);
    offset += 4;
    if (
      length !== entry.length ||
      length < 1 ||
      length > MAX_SERVER_OBJECT_BYTES ||
      offset + length > file.size
    ) {
      throw new Error('백업 객체 길이가 manifest와 일치하지 않습니다.');
    }
    const bytes = new Uint8Array(
      await file.slice(offset, offset + length).arrayBuffer(),
    );
    offset += length;
    if ((await sha256Hex(bytes)) !== entry.sha256)
      throw new Error('백업 객체 해시가 일치하지 않습니다.');
    const sealed = decodeObject(bytes);
    if (
      sealed.vaultId !== keys.vaultId ||
      !contextEqual(sealed.context, entry.context)
    )
      throw new Error('백업 객체 인증 문맥이 manifest와 다릅니다.');
    const revision = primaryRevisionByObject.get(entry.id);
    let plaintext: Uint8Array;
    if (revision) {
      if (
        entry.context.kind !== PRIMARY_KIND ||
        entry.context.revision !== revision.revisionId
      )
        throw new Error('백업 기록 객체 문맥이 revision과 다릅니다.');
      plaintext = await openObject(keys, sealed, {
        id: entry.id,
        revision: revision.revisionId,
        kind: PRIMARY_KIND,
      });
      payloadByObject.set(
        entry.id,
        validatePayload(parseJson(plaintext), revision.recordId),
      );
    } else if(signatureIds.has(entry.id)) {
      if(entry.context.kind!=='signature-archive'||entry.context.revision!==entry.id)throw new Error('서명 증빙 객체 문맥이 올바르지 않습니다.');
      plaintext=await openObject(keys,sealed,{id:entry.id,revision:entry.id,kind:'signature-archive'});
      signatureEvidence.push(validateSignatureEvidence(parseJson(plaintext)));
    } else {
      if (
        entry.context.kind !== PHOTO_KIND ||
        entry.context.revision !== entry.id
      )
        throw new Error('백업 첨부 객체 문맥이 올바르지 않습니다.');
      plaintext = await openObject(keys, sealed, {
        id: entry.id,
        revision: entry.id,
        kind: PHOTO_KIND,
      });
    }
    if (plaintext.byteLength !== sealed.plaintextLength)
      throw new Error('백업 객체 평문 길이가 인증 header와 다릅니다.');
    parsedObjects.push({ id: entry.id, bytes, uploaded: false });
  }
  if (offset !== file.size)
    throw new Error('백업 파일 끝에 해석되지 않은 바이트가 있습니다.');
  if (
    parsedObjects.length !== preamble.objectCount ||
    objectById.size !== parsedObjects.length
  )
    throw new Error('백업 객체 수가 manifest와 다릅니다.');
  for (const revision of manifest.revisions) {
    const payload = payloadByObject.get(revision.objectId);
    if (!payload) throw new Error('백업 revision 본문을 검증하지 못했습니다.');
    if (payload.type === 'log' && payload.log) {
      const refs = payload.log.photos.map(
        (photo) =>
          validateAttachment((photo as StoredPhoto).__attachment).objectId,
      );
      const expected = uniqueIds(revision.objectId, refs).sort();
      if (
        canonicalJson(expected) !==
        canonicalJson([...revision.objectIds].sort())
      ) {
        throw new Error(
          '백업 revision 객체 목록이 암호화 본문과 일치하지 않습니다.',
        );
      }
    } else if (
      isKnownPayload(payload) &&
      (revision.objectIds.length !== 1 ||
        revision.objectIds[0] !== revision.objectId)
    ) {
      throw new Error('백업 비첨부 레코드에 알 수 없는 객체 참조가 있습니다.');
    }
  }
  return { bundle: preamble.bundle, manifest, objects: parsedObjects.filter(object=>!signatureIds.has(object.id)),signatureEvidence };
}
