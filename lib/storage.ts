import {
  DEFAULT_CONTENT,
  cloneContentItem,
  getDefaultContentResponses,
  type ContentFieldDefinition,
  type ContentFieldValue,
  type ContentGuideSection,
  type ContentItem,
} from './content';

export type Hazard = {
  id: string;
  name: string;
  level: '낮음' | '중간' | '높음';
  outcome: string;
  control: string;
  status: '미조치' | '진행중' | '완료';
  /** Optional owner and due date (YYYY-MM-DD) set during the briefing. */
  assignee?: string;
  dueDate?: string;
  /** Preserve fields from older/future risk-assessment versions. */
  [key: string]: unknown;
};

export type Photo = {
  id: string;
  dataUrl: string;
  caption: string;
  include: boolean;
  source: string;
  capturedAt?: string;
  registeredAt?: string;
  captureTimeSource?: string;
  timeZone?: string;
  watermarkVersion?: string;
  /** Keep future camera/watermark metadata when a legacy record is migrated. */
  [key: string]: unknown;
};

/** The risk decision is deliberately independent from the legacy boolean. */
export type RiskDecision = 'unanswered' | 'yes' | 'no';

export type ContentSnapshot = {
  id: string;
  category?: string;
  title: string;
  summary: string;
  reviewDate?: string;
  sourceOrg: string;
  sourceTitle: string;
  sourceUrl: string;
  version: string;
  disclaimer: string;
  guide?: ContentGuideSection[];
  fields?: ContentFieldDefinition[];
  presetLabel?: string;
  capturedAt?: number;
  /** A snapshot is intentionally self-contained; retain unknown metadata. */
  [key: string]: unknown;
};

export type TBMContentEntry = {
  id: string;
  contentId: string;
  selected: boolean;
  selectedAt: number;
  snapshot: ContentSnapshot;
  responses: Record<string, ContentFieldValue>;
  /** Preserve extension metadata on migrated entries. */
  [key: string]: unknown;
};

export type TBMLog = {
  id: string;
  date: string;
  time: string;
  /** Optional end of the briefing (HH:MM), for attendance-time totals. */
  endTime?: string;
  site: string;
  place: string;
  work: string;
  description: string;
  leader: string;
  attendees: string[];
  employeeIds?: string[];
  riskAssessment: boolean;
  riskAssessmentDecision?: RiskDecision;
  hazards: Hazard[];
  checklist: Record<string, boolean>;
  topic: string;
  keyPoints: string;
  procedureChanges: string;
  incidents: string;
  comments: string;
  understanding: string;
  exercise: boolean;
  photos: Photo[];
  contentSnapshots?: ContentSnapshot[];
  tbmContents?: TBMContentEntry[];
  selectedContentIds?: string[];
  schemaVersion?: 2;
  status: 'draft' | 'completed';
  revision: number;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
  /** Preserve fields introduced by future/legacy versions. */
  [key: string]: unknown;
};

/**
 * Action follow-up kept outside the TBM record, so updating it never turns a
 * completed (possibly signed) record back into a draft.
 */
export type HazardFollowUp = {
  status: Hazard['status'];
  assignee: string;
  dueDate: string;
  /** YYYY-MM-DD when the action was completed. */
  resolvedAt: string;
  note: string;
  updatedAt: number;
};

export type ContentLibraryState = {
  schemaVersion: 1;
  customItems: ContentItem[];
  overrides: Record<string, ContentItem>;
  hiddenDefaultIds: string[];
};

export type {
  ContentFieldDefinition,
  ContentFieldType,
  ContentFieldValue,
} from './content';

/** Public keys make the local-only storage contract explicit for integrations/tests. */
export const LOG_STORAGE_KEY = 'tbm-logs';
export const LEGACY_DRAFT_STORAGE_KEY = 'tbm-daily-draft-v1';
export const CONTENT_LIBRARY_STORAGE_KEY = 'tbm-content-library-v1';

// Private aliases keep the rest of this module readable while preserving the
// original localStorage key names exactly.
const LOG_KEY = LOG_STORAGE_KEY;
const LEGACY_DRAFT_KEY = LEGACY_DRAFT_STORAGE_KEY;
const CONTENT_LIBRARY_KEY = CONTENT_LIBRARY_STORAGE_KEY;

// A malformed/partially malformed library must never be overwritten by a
// later CRUD action.  This module-level guard is set by loadContentLibrary and
// cleared only after an explicit reset (or when a clean key is loaded).
let contentLibraryWriteBlocked = false;
let contentLibraryBlockedRaw: string | null = null;
let logsWriteBlocked = false;
// A valid legacy draft is removed only after a replacement v2 write has
// completed. Keeping this state separate from the write guard avoids a
// migration accidentally deleting a draft before its v2 copy exists.
let legacyDraftPendingMigration = false;

const emptyLibraryState = (): ContentLibraryState => ({
  schemaVersion: 1,
  customItems: [],
  overrides: {},
  hiddenDefaultIds: [],
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value));
const asString = (value: unknown, fallback = '') =>
  typeof value === 'string' ||
  typeof value === 'number' ||
  typeof value === 'boolean'
    ? String(value)
    : fallback;
const asNonEmptyString = (value: unknown, fallback = '') => {
  const candidate = asString(value).trim();
  return candidate || fallback;
};
const asNumber = (value: unknown, fallback: number) =>
  typeof value === 'number' && Number.isFinite(value)
    ? value
    : typeof value === 'string' && value.trim()
      ? Number.isFinite(Number(value))
        ? Number(value)
        : Number.isFinite(Date.parse(value))
          ? Date.parse(value)
          : fallback
      : fallback;
const asBoolean = (value: unknown, fallback = false) => {
  if (typeof value === 'boolean') return value;
  // A few early MVP exports serialised checkbox values as strings or 0/1.
  // Accept only unambiguous spellings so arbitrary text is not accidentally
  // treated as a checked control.
  if (typeof value === 'number') {
    if (value === 1) return true;
    if (value === 0) return false;
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (['true', 'yes', 'y', '1', '예', '완료', 'checked'].includes(normalized))
      return true;
    if (
      ['false', 'no', 'n', '0', '아니오', '미완료', 'unchecked'].includes(
        normalized,
      )
    )
      return false;
  }
  return fallback;
};
const asArray = <T>(value: unknown): T[] =>
  Array.isArray(value) ? (value as T[]) : [];
const safeHttpUrl = (value: unknown): string => {
  const candidate = asString(value).trim();
  if (!candidate) return '';
  try {
    const parsed = new URL(candidate);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
      ? candidate
      : '';
  } catch {
    return '';
  }
};

type ProjectionSnapshotRole = 'r1' | 'm1' | 'b1' | 'e1';

/**
 * Canonical identity has three intentionally distinct states. Treating both
 * "no known role" and "several contradictory roles" as null used to let a
 * corrupt entry influence snapshot selection without recording a diagnostic.
 */
type ProjectionIdentity =
  | { state: 'none' }
  | { state: 'single'; role: ProjectionSnapshotRole }
  | { state: 'conflict'; roles: ProjectionSnapshotRole[] };

const projectionRoleForIdentity = (
  value: string,
): ProjectionSnapshotRole | null => {
  if (value === 'r1' || value === '안전보호구 점검') return 'r1';
  if (value === 'm1' || value === '작업전스트레칭') return 'm1';
  if (value === 'b1' || value === 'TBM 점검·브리핑') return 'b1';
  if (value === 'e1' || value === '안전보건교육') return 'e1';
  return null;
};

const projectionRoleFromIdentities = (
  identities: readonly string[],
): ProjectionIdentity => {
  const roles = [
    ...new Set(
      identities
        .map(projectionRoleForIdentity)
        .filter((role): role is ProjectionSnapshotRole => Boolean(role)),
    ),
  ];
  if (!roles.length) return { state: 'none' };
  if (roles.length === 1) return { state: 'single', role: roles[0] };
  return { state: 'conflict', roles };
};

const roleFromProjectionIdentity = (
  identity: ProjectionIdentity,
): ProjectionSnapshotRole | null =>
  identity.state === 'single' ? identity.role : null;

const uniqueContentId = (candidate: string, used: Set<string>) => {
  const base = candidate.trim() || 'custom-content';
  if (!used.has(base)) return base;
  let suffix = 2;
  let next = `${base}--custom-${suffix}`;
  while (used.has(next)) {
    suffix += 1;
    next = `${base}--custom-${suffix}`;
  }
  return next;
};
const validFieldType = (value: unknown): ContentFieldDefinition['type'] =>
  value === 'textarea' || value === 'boolean' || value === 'select'
    ? value
    : 'text';

const normalizeGuide = (raw: unknown): ContentGuideSection[] | undefined => {
  if (!Array.isArray(raw)) return undefined;
  const guide = raw.flatMap((section) => {
    if (!isRecord(section)) return [];
    const title = asString(section.title).trim();
    const items = asArray<unknown>(section.items)
      .map((item) => asString(item).trim())
      .filter(Boolean);
    return title && items.length ? [{ title, items }] : [];
  });
  return guide.length ? guide : undefined;
};

const isPersistedGuide = (raw: unknown): boolean => {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 6) return false;
  return raw.every((section) => {
    if (!isRecord(section)) return false;
    const title = asString(section.title).trim();
    const items = section.items;
    return (
      Boolean(title) &&
      title.length <= 80 &&
      Array.isArray(items) &&
      items.length > 0 &&
      items.length <= 8 &&
      items.every(
        (item) =>
          typeof item === 'string' &&
          item.trim().length > 0 &&
          item.length <= 300,
      )
    );
  });
};
const CONTENT_CATEGORIES = [
  '루틴점검',
  'TBM 주제',
  '교육',
  '근골격계 예방체조',
  '비상대응',
  '기타',
] as const;

const normalizeField = (
  raw: unknown,
  index: number,
): ContentFieldDefinition | null => {
  if (!isRecord(raw)) return null;
  const id = asString(raw.id, `field-${index + 1}`).trim();
  const label = asString(raw.label).trim();
  if (!id || !label) return null;
  const options = asArray<unknown>(raw.options)
    .map((option) => asString(option).trim())
    .filter(Boolean);
  return {
    ...raw,
    id,
    label,
    type: validFieldType(raw.type),
    required: asBoolean(raw.required),
    placeholder: asString(raw.placeholder).trim() || undefined,
    options: options.length ? options : undefined,
    order: asNumber(raw.order, index),
  };
};

export function normalizeContentItem(
  raw: unknown,
  origin: 'builtin' | 'custom' = 'custom',
): ContentItem | null {
  if (!isRecord(raw)) return null;
  const id = asString(raw.id).trim();
  const title = asString(raw.title).trim();
  if (!id || !title) return null;
  const category = CONTENT_CATEGORIES.includes(
    raw.category as (typeof CONTENT_CATEGORIES)[number],
  )
    ? (raw.category as ContentItem['category'])
    : '기타';
  const fields = asArray<unknown>(raw.fields)
    .map(normalizeField)
    .filter((item): item is ContentFieldDefinition => Boolean(item))
    .sort((a, b) => a.order - b.order);
  const createdAt = asNumber(raw.createdAt, Number.NaN);
  const updatedAt = asNumber(raw.updatedAt, Number.NaN);
  return {
    ...raw,
    id,
    category,
    title,
    summary: asString(raw.summary).trim(),
    reviewDate: asString(raw.reviewDate).trim(),
    version: asString(raw.version, '1.0').trim() || '1.0',
    sourceOrg: asString(raw.sourceOrg).trim(),
    sourceTitle: asString(raw.sourceTitle).trim(),
    sourceUrl: safeHttpUrl(raw.sourceUrl),
    disclaimer: asString(raw.disclaimer).trim(),
    guide: normalizeGuide(raw.guide),
    builtinKey: asString(raw.builtinKey).trim() || undefined,
    presetLabel: asString(raw.presetLabel).trim() || undefined,
    fields: fields.length ? fields : undefined,
    origin,
    createdAt: Number.isFinite(createdAt) ? createdAt : undefined,
    updatedAt: Number.isFinite(updatedAt) ? updatedAt : undefined,
  };
}

type NormalizedLibraryState = {
  state: ContentLibraryState;
  remappedCustomCount: number;
  invalidCount: number;
  malformed: boolean;
};

/** Validate the persisted CRUD envelope before normalizing it. */
const isPersistedContentItem = (
  raw: unknown,
): raw is Record<string, unknown> => {
  if (!isRecord(raw)) return false;
  const id = asString(raw.id).trim();
  const title = asString(raw.title).trim();
  const summary = asString(raw.summary).trim();
  if (!id || !title || title.length > 120 || !summary || summary.length > 1000)
    return false;
  if (
    !CONTENT_CATEGORIES.includes(
      raw.category as (typeof CONTENT_CATEGORIES)[number],
    )
  )
    return false;
  const sourceUrl = asString(raw.sourceUrl).trim();
  if (sourceUrl && !/^https?:\/\//i.test(sourceUrl)) return false;
  if (raw.guide !== undefined && !isPersistedGuide(raw.guide)) return false;
  const reviewDate = asString(raw.reviewDate).trim();
  if (reviewDate && !/^\d{4}\.\d{2}$/.test(reviewDate)) return false;
  if (raw.fields === undefined) return true;
  if (!Array.isArray(raw.fields) || raw.fields.length > 20) return false;
  const ids = new Set<string>();
  const labels = new Set<string>();
  for (const candidate of raw.fields) {
    if (!isRecord(candidate)) return false;
    const fieldId = asString(candidate.id).trim();
    const label = asString(candidate.label).trim();
    if (!fieldId || !label || label.length > 80) return false;
    if (ids.has(fieldId) || labels.has(label)) return false;
    ids.add(fieldId);
    labels.add(label);
    const type = candidate.type;
    if (
      type !== undefined &&
      type !== 'text' &&
      type !== 'textarea' &&
      type !== 'boolean' &&
      type !== 'select'
    )
      return false;
    if (type === 'select') {
      if (!Array.isArray(candidate.options)) return false;
      const options = candidate.options
        .map((option) => asString(option).trim())
        .filter(Boolean);
      if (!options.length) return false;
    }
  }
  return true;
};

const normalizeLibraryState = (raw: unknown): NormalizedLibraryState | null => {
  if (!isRecord(raw)) return null;
  // The persisted contract is an envelope.  Treat missing/wrong top-level
  // members as malformed rather than silently treating them as empty arrays;
  // the original value remains in localStorage for recovery.
  const envelopeShapeValid =
    asNumber(raw.schemaVersion, Number.NaN) === 1 &&
    Array.isArray(raw.customItems) &&
    isRecord(raw.overrides) &&
    Array.isArray(raw.hiddenDefaultIds);
  if (!envelopeShapeValid)
    return {
      state: emptyLibraryState(),
      remappedCustomCount: 0,
      invalidCount: 1,
      malformed: true,
    };

  let invalidCount = 0;
  const importedCustomItems: ContentItem[] = [];
  for (const item of asArray<unknown>(raw.customItems)) {
    if (!isPersistedContentItem(item)) {
      invalidCount += 1;
      continue;
    }
    const normalized = normalizeContentItem(item, 'custom');
    if (normalized) importedCustomItems.push(normalized);
    else invalidCount += 1;
  }
  // A manually edited storage value can accidentally reuse a built-in id (or
  // another custom id). Do not silently lose that card: keep it under a stable
  // local id. Existing log snapshots remain independent of this library id.
  const usedIds = new Set(DEFAULT_CONTENT.map((item) => item.id));
  let remappedCustomCount = 0;
  const customItems = importedCustomItems.map((item) => {
    const id = uniqueContentId(item.id, usedIds);
    usedIds.add(id);
    if (id === item.id) return item;
    remappedCustomCount += 1;
    return { ...item, id };
  });
  const overrides: Record<string, ContentItem> = {};
  for (const [id, value] of Object.entries(
    isRecord(raw.overrides) ? raw.overrides : {},
  )) {
    if (!isPersistedContentItem(value)) {
      invalidCount += 1;
      continue;
    }
    const item = normalizeContentItem(value, 'builtin');
    // An override is keyed by the built-in id; do not let an inconsistent
    // nested id replace the identity of the built-in card it overrides.
    if (item) overrides[id] = { ...item, id, origin: 'builtin' };
    else invalidCount += 1;
  }
  const hiddenDefaultIds: string[] = [];
  for (const id of asArray<unknown>(raw.hiddenDefaultIds)) {
    if (typeof id !== 'string' || !id.trim()) {
      invalidCount += 1;
      continue;
    }
    if (!DEFAULT_CONTENT.some((item) => item.id === id.trim()))
      invalidCount += 1;
    hiddenDefaultIds.push(id.trim());
  }
  return {
    state: {
      schemaVersion: 1,
      customItems,
      overrides,
      hiddenDefaultIds: [...new Set(hiddenDefaultIds)],
    },
    remappedCustomCount,
    invalidCount,
    malformed: false,
  };
};

export function loadContentLibrary(): {
  state: ContentLibraryState;
  error?: string;
  blocked?: boolean;
  invalidCount?: number;
} {
  if (typeof window === 'undefined') return { state: emptyLibraryState() };
  try {
    const raw = localStorage.getItem(CONTENT_LIBRARY_KEY);
    if (raw === null) {
      contentLibraryWriteBlocked = false;
      contentLibraryBlockedRaw = null;
      return { state: emptyLibraryState() };
    }
    const parsed: unknown = JSON.parse(raw);
    const normalized = normalizeLibraryState(parsed);
    if (!normalized) {
      contentLibraryWriteBlocked = true;
      contentLibraryBlockedRaw = raw;
      return {
        state: emptyLibraryState(),
        error:
          '콘텐츠 라이브러리 형식이 올바르지 않습니다. 원본을 보존했습니다.',
        blocked: true,
        invalidCount: 1,
      };
    }
    contentLibraryWriteBlocked =
      normalized.malformed || normalized.invalidCount > 0;
    contentLibraryBlockedRaw = contentLibraryWriteBlocked ? raw : null;
    const errors: string[] = [];
    if (normalized.malformed)
      errors.push(
        '콘텐츠 라이브러리 형식이 올바르지 않습니다. 원본을 보존했습니다.',
      );
    if (normalized.invalidCount)
      errors.push(
        `${normalized.invalidCount}개의 손상된 콘텐츠 항목을 건너뛰었습니다. 원본을 보존했으며 복구 전에는 저장할 수 없습니다.`,
      );
    if (normalized.remappedCustomCount)
      errors.push(
        `${normalized.remappedCustomCount}개의 사용자 콘텐츠 ID가 기본 콘텐츠와 겹쳐 안전한 새 ID로 표시됩니다. 다음 정상 저장 시 반영됩니다.`,
      );
    return {
      state: normalized.state,
      ...(errors.length ? { error: errors.join(' ') } : {}),
      ...(contentLibraryWriteBlocked ? { blocked: true } : {}),
      ...(normalized.invalidCount
        ? { invalidCount: normalized.invalidCount }
        : {}),
    };
  } catch {
    contentLibraryWriteBlocked = true;
    // `raw` is scoped to the try block, so a parse/read failure cannot safely
    // identify a replacement value. Keeping a null marker still blocks writes
    // until a repaired library is loaded.
    contentLibraryBlockedRaw = null;
    return {
      state: emptyLibraryState(),
      error: '콘텐츠 라이브러리를 읽지 못했습니다. 저장된 원본은 보존됩니다.',
      blocked: true,
      invalidCount: 1,
    };
  }
}

export function saveContentLibrary(
  state: ContentLibraryState,
): { ok: true } | { ok: false; error: unknown } {
  if (typeof window === 'undefined')
    return {
      ok: false,
      error: new Error('브라우저 저장소를 사용할 수 없습니다.'),
    };
  if (contentLibraryWriteBlocked) {
    // If another tab/test repaired the key after load, re-validate the new
    // value before lifting the guard. Never let a stale module-level flag
    // prevent a clearly valid envelope from being saved.
    let currentRaw: string | null = null;
    let repaired = false;
    try {
      currentRaw = localStorage.getItem(CONTENT_LIBRARY_KEY);
      if (currentRaw !== contentLibraryBlockedRaw && currentRaw) {
        const parsed = JSON.parse(currentRaw) as unknown;
        const normalized = normalizeLibraryState(parsed);
        repaired = Boolean(
          normalized && !normalized.malformed && normalized.invalidCount === 0,
        );
      }
    } catch {
      repaired = false;
    }
    if (!repaired)
      return {
        ok: false,
        error: new Error(
          '콘텐츠 라이브러리를 안전하게 읽을 수 없어 원본을 보존하고 있습니다. 백업을 보관한 뒤 관리자에게 복구를 요청해 주세요.',
        ),
      };
    contentLibraryWriteBlocked = false;
    contentLibraryBlockedRaw = null;
  }
  let previous: string | null = null;
  try {
    previous = localStorage.getItem(CONTENT_LIBRARY_KEY);
    localStorage.setItem(
      CONTENT_LIBRARY_KEY,
      JSON.stringify({
        schemaVersion: 1,
        customItems: state.customItems,
        overrides: state.overrides,
        hiddenDefaultIds: [...new Set(state.hiddenDefaultIds)],
      }),
    );
    contentLibraryWriteBlocked = false;
    contentLibraryBlockedRaw = null;
    return { ok: true };
  } catch (error) {
    // Some test/storage adapters can mutate before throwing. Best-effort
    // restoration keeps the previous serialized envelope intact on quota or
    // private-mode failures.
    try {
      if (previous === null) localStorage.removeItem(CONTENT_LIBRARY_KEY);
      else localStorage.setItem(CONTENT_LIBRARY_KEY, previous);
    } catch {
      // Preserve the original error for the caller; never replace it with a
      // restoration failure.
    }
    return { ok: false, error };
  }
}

/** Merge defaults → overrides → hidden removal → custom append, de-duplicating ids. */
export function mergeContentLibrary(
  defaults: readonly ContentItem[] = DEFAULT_CONTENT,
  state: ContentLibraryState = emptyLibraryState(),
): ContentItem[] {
  const hidden = new Set(state.hiddenDefaultIds);
  const byId = new Map<string, ContentItem>();
  for (const item of defaults) {
    if (hidden.has(item.id)) continue;
    const override = state.overrides[item.id];
    byId.set(
      item.id,
      cloneContentItem(
        override ? { ...item, ...override, origin: 'builtin' } : item,
      ),
    );
  }
  for (const item of state.customItems) {
    // Preserve malformed/imported duplicate custom cards instead of silently
    // dropping them behind a default card. The deterministic suffix is also
    // applied by the loader, so this is a defensive direct-call fallback.
    const id = uniqueContentId(
      item.id,
      new Set([
        ...DEFAULT_CONTENT.map((defaultItem) => defaultItem.id),
        ...byId.keys(),
      ]),
    );
    byId.set(id, cloneContentItem({ ...item, id, origin: 'custom' }));
  }
  return [...byId.values()];
}

const checklistDefaults = [
  '보호구 착용',
  '장비·공구 상태',
  '작업구역 정리',
  '통로·비상구 확보',
  '비상연락망 공유',
];
const makeId = () =>
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;

type NormalizedLogResult = {
  log: TBMLog | null;
  /** A normal-looking record can still contain a lossy nested migration. */
  issues: string[];
  futureVersion: boolean;
};

const hasOwn = (record: Record<string, unknown>, key: string) =>
  Object.prototype.hasOwnProperty.call(record, key);

const addIssue = (issues: string[], path: string) => {
  if (!issues.includes(path)) issues.push(path);
};

/** JSON values from localStorage need a stable comparison for safe de-duping. */
const stableSerialize = (value: unknown): string => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value))
    return `[${value.map((item) => stableSerialize(item)).join(',')}]`;
  return `{${Object.keys(value as Record<string, unknown>)
    .sort()
    .map(
      (key) =>
        `${JSON.stringify(key)}:${stableSerialize(
          (value as Record<string, unknown>)[key],
        )}`,
    )
    .join(',')}}`;
};

const sameStoredValue = (left: unknown, right: unknown) =>
  stableSerialize(left) === stableSerialize(right);

/**
 * Nested objects are normalized for the UI, but we must never silently turn a
 * malformed value into a different value and then overwrite the original
 * record. These audit helpers mark such records read-only while still letting
 * the valid neighbours render.
 */
const auditFieldArray = (raw: unknown, path: string, issues: string[]) => {
  if (raw === undefined) return;
  if (!Array.isArray(raw)) {
    addIssue(issues, path);
    return;
  }
  raw.forEach((candidate, index) => {
    const fieldPath = `${path}[${index}]`;
    if (!isRecord(candidate)) {
      addIssue(issues, fieldPath);
      return;
    }
    const id = candidate.id;
    const label = candidate.label;
    if (
      (hasOwn(candidate, 'id') && (typeof id !== 'string' || !id.trim())) ||
      !hasOwn(candidate, 'id') ||
      (hasOwn(candidate, 'label') &&
        (typeof label !== 'string' || !label.trim())) ||
      !hasOwn(candidate, 'label')
    )
      addIssue(issues, fieldPath);
    if (
      hasOwn(candidate, 'type') &&
      candidate.type !== 'text' &&
      candidate.type !== 'textarea' &&
      candidate.type !== 'boolean' &&
      candidate.type !== 'select'
    )
      addIssue(issues, fieldPath);
    if (
      hasOwn(candidate, 'required') &&
      typeof candidate.required !== 'boolean'
    )
      addIssue(issues, fieldPath);
    if (
      hasOwn(candidate, 'placeholder') &&
      typeof candidate.placeholder !== 'string'
    )
      addIssue(issues, fieldPath);
    if (
      hasOwn(candidate, 'order') &&
      (typeof candidate.order !== 'number' || !Number.isFinite(candidate.order))
    )
      addIssue(issues, fieldPath);
    if (hasOwn(candidate, 'options')) {
      if (!Array.isArray(candidate.options)) {
        addIssue(issues, fieldPath);
      } else if (
        candidate.options.some(
          (option) => typeof option !== 'string' || !option.trim(),
        )
      ) {
        addIssue(issues, fieldPath);
      }
    }
  });
};

const auditSnapshot = (raw: unknown, path: string, issues: string[]) => {
  if (!isRecord(raw)) {
    addIssue(issues, path);
    return;
  }
  if (
    !hasOwn(raw, 'title') ||
    typeof raw.title !== 'string' ||
    !raw.title.trim()
  )
    addIssue(issues, path);
  for (const key of [
    'id',
    'category',
    'summary',
    'reviewDate',
    'sourceOrg',
    'sourceTitle',
    'version',
    'disclaimer',
    'builtinKey',
    'presetLabel',
  ]) {
    if (hasOwn(raw, key) && typeof raw[key] !== 'string')
      addIssue(issues, path);
  }
  if (hasOwn(raw, 'id') && typeof raw.id === 'string' && !raw.id.trim())
    addIssue(issues, path);
  if (hasOwn(raw, 'sourceUrl')) {
    const sourceUrl = raw.sourceUrl;
    if (
      typeof sourceUrl !== 'string' ||
      (sourceUrl.trim() !== '' && !/^https?:\/\//i.test(sourceUrl.trim()))
    )
      addIssue(issues, path);
  }
  if (hasOwn(raw, 'guide') && !isPersistedGuide(raw.guide))
    addIssue(issues, `${path}.guide`);
  if (
    hasOwn(raw, 'capturedAt') &&
    (typeof raw.capturedAt !== 'number' || !Number.isFinite(raw.capturedAt))
  )
    addIssue(issues, path);
  // A contradictory builtin id/preset is not a harmless unknown field: it can
  // otherwise make migration pick the wrong selected content. Keep the raw
  // record read-only until the user explicitly resolves or resets it.
  if (
    projectionRoleFromIdentities([
      asString(raw.id),
      asString(raw.builtinKey),
      asString(raw.presetLabel),
    ]).state === 'conflict'
  )
    addIssue(issues, path);
  auditFieldArray(raw.fields, `${path}.fields`, issues);
};

const auditPhoto = (raw: unknown, path: string, issues: string[]) => {
  if (!isRecord(raw)) {
    addIssue(issues, path);
    return;
  }
  if (
    typeof raw.dataUrl !== 'string' ||
    !raw.dataUrl ||
    (hasOwn(raw, 'id') && (typeof raw.id !== 'string' || !raw.id.trim()))
  )
    addIssue(issues, path);
  for (const key of [
    'caption',
    'source',
    'capturedAt',
    'registeredAt',
    'captureTimeSource',
    'timeZone',
    'watermarkVersion',
  ]) {
    if (hasOwn(raw, key) && typeof raw[key] !== 'string')
      addIssue(issues, path);
  }
  if (hasOwn(raw, 'include') && typeof raw.include !== 'boolean')
    addIssue(issues, path);
};

const auditHazard = (raw: unknown, path: string, issues: string[]) => {
  if (!isRecord(raw)) {
    addIssue(issues, path);
    return;
  }
  for (const key of ['id', 'name', 'outcome', 'control']) {
    if (hasOwn(raw, key) && typeof raw[key] !== 'string')
      addIssue(issues, path);
  }
  if (hasOwn(raw, 'id') && typeof raw.id === 'string' && !raw.id.trim())
    addIssue(issues, path);
  if (
    hasOwn(raw, 'level') &&
    raw.level !== '낮음' &&
    raw.level !== '중간' &&
    raw.level !== '높음'
  )
    addIssue(issues, path);
  if (
    hasOwn(raw, 'status') &&
    raw.status !== '미조치' &&
    raw.status !== '진행중' &&
    raw.status !== '완료'
  )
    addIssue(issues, path);
};

const auditEntry = (raw: unknown, path: string, issues: string[]) => {
  if (!isRecord(raw)) {
    addIssue(issues, path);
    return;
  }
  auditSnapshot(raw.snapshot, `${path}.snapshot`, issues);
  if (hasOwn(raw, 'id') && (typeof raw.id !== 'string' || !raw.id.trim()))
    addIssue(issues, path);
  if (
    hasOwn(raw, 'contentId') &&
    (typeof raw.contentId !== 'string' || !raw.contentId.trim())
  )
    addIssue(issues, path);
  if (hasOwn(raw, 'selected') && typeof raw.selected !== 'boolean')
    addIssue(issues, path);
  if (
    hasOwn(raw, 'selectedAt') &&
    (typeof raw.selectedAt !== 'number' || !Number.isFinite(raw.selectedAt))
  )
    addIssue(issues, path);
  if (hasOwn(raw, 'responses')) {
    if (!isRecord(raw.responses)) {
      addIssue(issues, path);
      return;
    }
    const definitions =
      isRecord(raw.snapshot) && Array.isArray(raw.snapshot.fields)
        ? raw.snapshot.fields.filter(isRecord)
        : [];
    const definitionTypes = new Map(
      definitions
        .filter((definition) => typeof definition.id === 'string')
        .map((definition) => [definition.id as string, definition.type]),
    );
    for (const [key, value] of Object.entries(raw.responses)) {
      if (
        typeof value !== 'string' &&
        typeof value !== 'boolean' &&
        value !== null
      ) {
        addIssue(issues, path);
        continue;
      }
      const type = definitionTypes.get(key);
      if (
        (type === 'boolean' && value !== null && typeof value !== 'boolean') ||
        (type !== undefined &&
          type !== 'boolean' &&
          value !== null &&
          typeof value !== 'string')
      )
        addIssue(issues, path);
    }
  }
};

const auditNestedLogData = (raw: Record<string, unknown>, issues: string[]) => {
  const arrays: Array<{
    key: 'photos' | 'tbmContents' | 'contentSnapshots' | 'hazards';
    audit: (value: unknown, path: string, target: string[]) => void;
  }> = [
    { key: 'photos', audit: auditPhoto },
    { key: 'tbmContents', audit: auditEntry },
    { key: 'contentSnapshots', audit: auditSnapshot },
    { key: 'hazards', audit: auditHazard },
  ];
  for (const { key, audit } of arrays) {
    if (!hasOwn(raw, key)) continue;
    if (!Array.isArray(raw[key])) {
      addIssue(issues, key);
      continue;
    }
    (raw[key] as unknown[]).forEach((item, index) =>
      audit(item, `${key}[${index}]`, issues),
    );
  }
};

const normalizePhoto = (raw: unknown, index: number): Photo | null => {
  if (!isRecord(raw) || typeof raw.dataUrl !== 'string' || !raw.dataUrl)
    return null;
  return {
    ...raw,
    id: asNonEmptyString(raw.id, `photo-${index + 1}`),
    // Keep dataUrl as the original string. Migration must never decode or
    // re-encode an already saved image, because that would change its bytes.
    dataUrl: asString(raw.dataUrl),
    caption: asString(raw.caption),
    include: asBoolean(raw.include, true),
    source: asString(raw.source, '파일'),
    ...(asString(raw.capturedAt)
      ? { capturedAt: asString(raw.capturedAt) }
      : {}),
    ...(asString(raw.registeredAt)
      ? { registeredAt: asString(raw.registeredAt) }
      : {}),
    ...(asString(raw.captureTimeSource)
      ? { captureTimeSource: asString(raw.captureTimeSource) }
      : {}),
    ...(asString(raw.timeZone) ? { timeZone: asString(raw.timeZone) } : {}),
    ...(asString(raw.watermarkVersion)
      ? { watermarkVersion: asString(raw.watermarkVersion) }
      : {}),
  };
};

const snapshotFromRaw = (
  raw: unknown,
  fallbackId?: string,
): ContentSnapshot | null => {
  if (!isRecord(raw)) return null;
  const title = asString(raw.title).trim();
  if (!title) return null;
  const fields = asArray<unknown>(raw.fields)
    .map(normalizeField)
    .filter((item): item is ContentFieldDefinition => Boolean(item));
  const capturedAt = asNumber(raw.capturedAt, Number.NaN);
  return {
    // Keep extension metadata (for example a source checksum) in the
    // snapshot.  Known fields below are normalized and therefore win over
    // untrusted raw representations.
    ...raw,
    id: asNonEmptyString(raw.id, fallbackId || makeId()),
    ...(asString(raw.category) ? { category: asString(raw.category) } : {}),
    title,
    summary: asString(raw.summary),
    ...(asString(raw.reviewDate)
      ? { reviewDate: asString(raw.reviewDate) }
      : {}),
    sourceOrg: asString(raw.sourceOrg),
    sourceTitle: asString(raw.sourceTitle),
    sourceUrl: safeHttpUrl(raw.sourceUrl),
    version: asString(raw.version, '1.0'),
    disclaimer: asString(raw.disclaimer),
    guide: normalizeGuide(raw.guide),
    fields: fields.length ? fields : undefined,
    presetLabel: asString(raw.presetLabel).trim() || undefined,
    capturedAt: Number.isFinite(capturedAt) ? capturedAt : undefined,
  };
};

const snapshotFromContent = (item: ContentItem): ContentSnapshot => ({
  ...item,
  id: item.id,
  category: item.category,
  title: item.title,
  summary: item.summary,
  reviewDate: item.reviewDate,
  sourceOrg: item.sourceOrg,
  sourceTitle: item.sourceTitle,
  sourceUrl: item.sourceUrl,
  version: item.version,
  disclaimer: item.disclaimer,
  guide: item.guide?.map((section) => ({
    ...section,
    items: [...section.items],
  })),
  fields: item.fields?.map((definition) => ({
    ...definition,
    options: definition.options ? [...definition.options] : undefined,
  })),
  presetLabel: item.presetLabel,
  capturedAt: Date.now(),
});

const entryFromSnapshot = (
  snapshot: ContentSnapshot,
  rawResponses?: unknown,
  selected = true,
  selectedAt = 0,
  entryId = `entry-${snapshot.id}`,
): TBMContentEntry => {
  const responses: Record<string, ContentFieldValue> = {};
  const definitions = snapshot.fields ?? [];
  const source = isRecord(rawResponses) ? rawResponses : {};
  // Preserve primitive responses for extension fields that are not present in
  // the current snapshot schema. Objects/functions are intentionally omitted
  // because they cannot be rendered as a ContentFieldValue.
  for (const [key, value] of Object.entries(source)) {
    if (
      typeof value === 'string' ||
      typeof value === 'boolean' ||
      value === null
    )
      responses[key] = value;
  }
  for (const definition of definitions) {
    const value = source[definition.id];
    responses[definition.id] =
      definition.type === 'boolean'
        ? typeof value === 'boolean'
          ? value
          : null
        : typeof value === 'string'
          ? value
          : '';
  }
  return {
    id: entryId,
    contentId: snapshot.id,
    selected,
    selectedAt,
    snapshot,
    responses,
  };
};

const normalizeEntry = (
  raw: unknown,
  index: number,
): TBMContentEntry | null => {
  if (!isRecord(raw)) return null;
  const snapshot = snapshotFromRaw(
    raw.snapshot,
    asNonEmptyString(raw.contentId, `legacy-entry-${index}`),
  );
  if (!snapshot) return null;
  const entryTimestamp =
    typeof raw.selectedAt === 'number' && Number.isFinite(raw.selectedAt)
      ? raw.selectedAt
      : index;
  const base = entryFromSnapshot(
    snapshot,
    raw.responses,
    asBoolean(raw.selected, true),
    entryTimestamp,
    `entry-${asNonEmptyString(raw.contentId, snapshot.id)}-${index}`,
  );
  return {
    ...raw,
    ...base,
    id: asNonEmptyString(raw.id, base.id),
    contentId: asNonEmptyString(raw.contentId, snapshot.id),
    snapshot: {
      ...base.snapshot,
      ...snapshot,
      guide: snapshot.guide?.map((section) => ({
        ...section,
        items: [...section.items],
      })),
      fields: snapshot.fields?.map((field) => ({
        ...field,
        options: field.options ? [...field.options] : undefined,
      })),
    },
    responses: { ...base.responses },
  };
};

const cloneSnapshotVariant = (snapshot: ContentSnapshot): ContentSnapshot => ({
  ...snapshot,
  guide: snapshot.guide?.map((section) => ({
    ...section,
    items: [...section.items],
  })),
  fields: snapshot.fields?.map((field) => ({
    ...field,
    options: field.options ? [...field.options] : undefined,
  })),
});

const mergeSnapshots = (
  primary: ContentSnapshot,
  incoming: ContentSnapshot,
): ContentSnapshot => {
  const merged: ContentSnapshot = { ...primary };
  // Non-conflicting metadata is useful to the current UI, while conflicting
  // metadata remains recoverable as a complete variant below.
  for (const [key, value] of Object.entries(incoming)) {
    if (merged[key] === undefined) merged[key] = value;
  }
  if (sameStoredValue(primary, incoming)) return merged;

  const variants = [
    ...(Array.isArray(primary.snapshotVariants)
      ? primary.snapshotVariants
      : []),
    ...(Array.isArray(incoming.snapshotVariants)
      ? incoming.snapshotVariants
      : []),
  ];
  const candidate = cloneSnapshotVariant(incoming);
  delete candidate.snapshotVariants;
  if (!variants.some((variant) => sameStoredValue(variant, candidate)))
    variants.push(candidate);
  merged.snapshotVariants = variants;
  return merged;
};

const entryVariant = (entry: TBMContentEntry): TBMContentEntry => {
  const variant: TBMContentEntry = {
    ...entry,
    snapshot: cloneSnapshotVariant(entry.snapshot),
  };
  delete variant.entryVariants;
  return variant;
};

const dedupeEntries = (entries: TBMContentEntry[]): TBMContentEntry[] => {
  const byContentId = new Map<string, TBMContentEntry>();
  for (const entry of entries) {
    const previous = byContentId.get(entry.contentId);
    if (!previous) {
      byContentId.set(entry.contentId, entry);
      continue;
    }
    // Keep a single visible contentId, but never make a separate historical
    // snapshot or a conflicting response disappear. Canonical values remain
    // convenient for the UI; alternate complete entries are retained in an
    // extension field and survive the next successful save.
    const responses = { ...previous.responses };
    const responseVariants = isRecord(previous.responseVariants)
      ? { ...previous.responseVariants }
      : {};
    for (const [key, value] of Object.entries(entry.responses)) {
      const current = responses[key];
      const currentEmpty =
        current === null || current === undefined || current === '';
      const incomingEmpty =
        value === null || value === undefined || value === '';
      if (currentEmpty && !incomingEmpty) responses[key] = value;
      else if (!currentEmpty && !incomingEmpty && current !== value) {
        const alternatives = Array.isArray(responseVariants[key])
          ? [...responseVariants[key]]
          : [];
        if (!alternatives.some((item) => item === value))
          alternatives.push(value);
        responseVariants[key] = alternatives;
      }
    }
    const variants = [
      ...(Array.isArray(previous.entryVariants) ? previous.entryVariants : []),
      ...(Array.isArray(entry.entryVariants) ? entry.entryVariants : []),
    ];
    const candidate = entryVariant(entry);
    if (!variants.some((variant) => sameStoredValue(variant, candidate)))
      variants.push(candidate);
    byContentId.set(entry.contentId, {
      ...previous,
      // Keep a selected entry if either representation was selected; a
      // deliberate deselection remains represented by selected=false when no
      // duplicate says it is selected.
      selected: previous.selected || entry.selected,
      selectedAt: previous.selectedAt || entry.selectedAt,
      snapshot: mergeSnapshots(previous.snapshot, entry.snapshot),
      responses,
      ...(Object.keys(responseVariants).length ? { responseVariants } : {}),
      ...(variants.length ? { entryVariants: variants } : {}),
    });
  }
  return [...byContentId.values()];
};

const normalizeAttendees = (raw: unknown): string[] => {
  const values = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[,，\n]/)
      : [];
  return values.map((item) => asString(item).trim()).filter(Boolean);
};

const normalizeChecklist = (raw: unknown): Record<string, boolean> => {
  const checklist: Record<string, boolean> = {};
  if (isRecord(raw)) {
    for (const [key, value] of Object.entries(raw))
      checklist[key] = asBoolean(value);
    return checklist;
  }
  if (Array.isArray(raw)) {
    raw.forEach((item, index) => {
      if (typeof item === 'string' && item.trim())
        checklist[item.trim()] = true;
      if (isRecord(item)) {
        const label = asString(item.label, asString(item.name)).trim();
        if (label)
          checklist[label] = asBoolean(
            item.checked,
            asBoolean(item.value, asBoolean(item.completed)),
          );
      }
      if (typeof item === 'boolean' && checklistDefaults[index])
        checklist[checklistDefaults[index]] = item;
    });
  }
  return checklist;
};

const briefingKeys = [
  'topic',
  'keyPoints',
  'procedureChanges',
  'incidents',
  'comments',
  'understanding',
] as const;
type BriefingKey = (typeof briefingKeys)[number];

const briefingLabels: Record<BriefingKey, string> = {
  topic: '브리핑 주제',
  keyPoints: '핵심 전달사항',
  procedureChanges: '절차·변경사항',
  incidents: '사고·아차사고',
  comments: '의견·특이사항',
  understanding: '이해도 확인',
};

const snapshotProjectionIdentity = (snapshot: ContentSnapshot) =>
  projectionRoleFromIdentities([
    snapshot.id,
    asString(snapshot.builtinKey),
    asString(snapshot.presetLabel),
  ]);

const entryProjectionIdentity = (entry: TBMContentEntry) =>
  projectionRoleFromIdentities([
    entry.contentId,
    entry.snapshot.id,
    asString(entry.snapshot.builtinKey),
    asString(entry.snapshot.presetLabel),
  ]);

const snapshotProjectionRole = (snapshot: ContentSnapshot) =>
  roleFromProjectionIdentity(snapshotProjectionIdentity(snapshot));

const entryProjectionRole = (entry: TBMContentEntry) =>
  roleFromProjectionIdentity(entryProjectionIdentity(entry));

const entryMatchesRoutineProjection = (entry: TBMContentEntry) =>
  entry.contentId === 'legacy-checklist' || entryProjectionRole(entry) === 'r1';

const entryMatchesStretchingProjection = (entry: TBMContentEntry) =>
  entry.contentId === 'legacy-checklist' || entryProjectionRole(entry) === 'm1';

const entryMatchesBriefingProjection = (entry: TBMContentEntry) => {
  if (entry.contentId === 'legacy-briefing') return true;
  const role = entryProjectionRole(entry);
  return role === 'b1' || role === 'e1';
};

/** A false answer is meaningful; blank strings and null defaults are not. */
const entryHasResponseSource = (entry: TBMContentEntry) =>
  Object.values(entry.responses).some(
    (value) =>
      typeof value === 'boolean' || (typeof value === 'string' && value.trim()),
  );

const textField = (
  snapshot: ContentSnapshot,
  ids: readonly string[],
  labels: readonly string[],
) => {
  const matches = (snapshot.fields ?? []).filter(
    (field) =>
      field.type !== 'boolean' &&
      (ids.includes(field.id) || labels.includes(field.label)),
  );
  return matches.length === 1 ? matches[0] : undefined;
};

const booleanField = (
  snapshot: ContentSnapshot,
  ids: readonly string[],
  labels: readonly string[],
) => {
  const matches = (snapshot.fields ?? []).filter(
    (field) =>
      field.type === 'boolean' &&
      (ids.includes(field.id) || labels.includes(field.label)),
  );
  return matches.length === 1 ? matches[0] : undefined;
};

const checklistFieldIds: Record<(typeof checklistDefaults)[number], string> = {
  '보호구 착용': 'ppe-worn',
  '장비·공구 상태': 'equipment-checked',
  '작업구역 정리': 'area-organized',
  '통로·비상구 확보': 'passage-secured',
  '비상연락망 공유': 'emergency-contact-shared',
};

const mapChecklistToSnapshot = (
  snapshot: ContentSnapshot,
  checklist: Record<string, boolean>,
): Record<string, ContentFieldValue> | null => {
  const labels = Object.keys(checklist);
  if (!labels.length) return {};
  if (snapshotProjectionRole(snapshot) !== 'r1') return null;
  const responses: Record<string, ContentFieldValue> = {};
  for (const label of labels) {
    const field = booleanField(
      snapshot,
      checklistDefaults.includes(label as (typeof checklistDefaults)[number])
        ? [checklistFieldIds[label as (typeof checklistDefaults)[number]]]
        : [],
      [label],
    );
    // A partial mapping would make the remaining legacy response invisible.
    // Let syntheticEntries render the original record instead.
    if (!field) return null;
    responses[field.id] = checklist[label];
  }
  return responses;
};

const mapExerciseToSnapshot = (
  snapshot: ContentSnapshot,
  raw: Record<string, unknown>,
): Record<string, ContentFieldValue> | null => {
  if (!hasOwn(raw, 'exercise')) return {};
  if (snapshotProjectionRole(snapshot) !== 'm1') return null;
  const field = booleanField(
    snapshot,
    ['stretching-completed', 'legacy-stretching'],
    ['스트레칭 완료', '작업 전 스트레칭'],
  );
  return field ? { [field.id]: asBoolean(raw.exercise) } : null;
};

const mapBriefingToSnapshot = (
  snapshot: ContentSnapshot,
  raw: Record<string, unknown>,
  keys: readonly BriefingKey[],
): Record<string, ContentFieldValue> | null => {
  if (!keys.length) return {};
  const role = snapshotProjectionRole(snapshot);
  const responses: Record<string, ContentFieldValue> = {};
  if (role === 'b1') {
    for (const key of keys) {
      const field = textField(snapshot, [key], [briefingLabels[key]]);
      if (!field) return null;
      responses[field.id] = asString(raw[key]);
    }
    return responses;
  }
  if (role !== 'e1') return null;
  const educationMap: Partial<
    Record<BriefingKey, { ids: string[]; labels: string[] }>
  > = {
    topic: { ids: ['education-topic'], labels: ['교육 주제'] },
    keyPoints: {
      ids: ['education-key-points'],
      labels: ['교육 핵심내용'],
    },
    understanding: { ids: ['understanding'], labels: ['이해도 확인'] },
  };
  for (const key of keys) {
    const mapping = educationMap[key];
    if (!mapping) return null;
    const field = textField(snapshot, mapping.ids, mapping.labels);
    if (!field) return null;
    responses[field.id] = asString(raw[key]);
  }
  return responses;
};

type ProjectionSources = {
  /** Current source gates: either a real response or a trusted deselection. */
  checklist: boolean;
  exercise: boolean;
  briefing: boolean;
  /** A selected entry with real answers is already visible in the report. */
  selectedChecklist: boolean;
  selectedExercise: boolean;
  selectedBriefing: boolean;
  /** Explicit deselection prevents a v2 stale flat projection from reviving. */
  deselectedChecklist: boolean;
  deselectedExercise: boolean;
  deselectedBriefing: boolean;
  /** Only actual entries/deselection states need raw conflict preservation. */
  preserveChecklist: boolean;
  preserveBriefing: boolean;
};

const projectionSourcesFromEntries = (
  entries: TBMContentEntry[],
): ProjectionSources => {
  const responseEntries = entries.filter(entryHasResponseSource);
  const selectedResponseEntries = responseEntries.filter(
    (entry) => entry.selected,
  );
  const deselectedEntries = entries.filter((entry) => !entry.selected);
  const responseChecklist = responseEntries.some(entryMatchesRoutineProjection);
  const responseExercise = responseEntries.some(
    entryMatchesStretchingProjection,
  );
  const responseBriefing = responseEntries.some(entryMatchesBriefingProjection);
  const selectedChecklist = selectedResponseEntries.some(
    entryMatchesRoutineProjection,
  );
  const selectedExercise = selectedResponseEntries.some(
    entryMatchesStretchingProjection,
  );
  const selectedBriefing = selectedResponseEntries.some(
    entryMatchesBriefingProjection,
  );
  const deselectedChecklist = deselectedEntries.some(
    entryMatchesRoutineProjection,
  );
  const deselectedExercise = deselectedEntries.some(
    entryMatchesStretchingProjection,
  );
  const deselectedBriefing = deselectedEntries.some(
    entryMatchesBriefingProjection,
  );
  return {
    checklist: responseChecklist || deselectedChecklist,
    exercise: responseExercise || deselectedExercise,
    briefing: responseBriefing || deselectedBriefing,
    selectedChecklist,
    selectedExercise,
    selectedBriefing,
    deselectedChecklist,
    deselectedExercise,
    deselectedBriefing,
    preserveChecklist: responseChecklist || deselectedChecklist,
    preserveBriefing: responseBriefing || deselectedBriefing,
  };
};

const trustedEntryForSnapshot = (
  snapshot: ContentSnapshot,
  snapshots: ContentSnapshot[],
  entries: TBMContentEntry[],
): TBMContentEntry | undefined => {
  const snapshotIdentity = snapshotProjectionIdentity(snapshot);
  if (snapshotIdentity.state !== 'single') return undefined;
  const roleEntries = entries.filter((entry) => {
    const identity = entryProjectionIdentity(entry);
    return (
      identity.state === 'single' && identity.role === snapshotIdentity.role
    );
  });
  const directEntries = roleEntries.filter(
    (entry) =>
      entry.contentId === snapshot.id || entry.snapshot.id === snapshot.id,
  );
  // Even direct IDs must agree on one non-conflicting canonical role.
  if (directEntries.length === 1) return directEntries[0];
  const roleSnapshots = snapshots.filter((candidate) => {
    const identity = snapshotProjectionIdentity(candidate);
    return (
      identity.state === 'single' && identity.role === snapshotIdentity.role
    );
  });
  // Historical snapshots sometimes received a new id. Inherit an explicit
  // selection only when there is exactly one trustworthy candidate on both
  // sides; otherwise leaving the snapshot independently visible is safer.
  return roleEntries.length === 1 && roleSnapshots.length === 1
    ? roleEntries[0]
    : undefined;
};

type SnapshotEntriesResult = {
  entries: TBMContentEntry[];
  sources: ProjectionSources;
  /** v2 flat data was suppressed by a deselection we cannot prove is paired. */
  unsafeDeselectedFlatProjection: boolean;
};

const snapshotEntriesWithFlatResponses = (
  snapshots: ContentSnapshot[],
  raw: Record<string, unknown>,
  checklist: Record<string, boolean>,
  schemaVersion: number,
  entryRecords: TBMContentEntry[],
  stableTimestamp: number,
  now: number,
): SnapshotEntriesResult => {
  const sources = projectionSourcesFromEntries(entryRecords);
  const roleCounts = snapshots.reduce(
    (counts, snapshot) => {
      const role = snapshotProjectionRole(snapshot);
      if (role) counts[role] += 1;
      return counts;
    },
    { r1: 0, m1: 0, b1: 0, e1: 0 } as Record<ProjectionSnapshotRole, number>,
  );
  const briefingRecipient: ProjectionSnapshotRole | null =
    roleCounts.b1 === 1 && roleCounts.e1 === 0
      ? 'b1'
      : roleCounts.e1 === 1 && roleCounts.b1 === 0
        ? 'e1'
        : null;
  const trustedEntries = snapshots.map((snapshot) =>
    trustedEntryForSnapshot(snapshot, snapshots, entryRecords),
  );
  const allFamilySnapshotsAreTrustedDeselected = (
    roles: readonly ProjectionSnapshotRole[],
  ) => {
    for (const [snapshotIndex, snapshot] of snapshots.entries()) {
      const role = snapshotProjectionRole(snapshot);
      if (!role || !roles.includes(role)) continue;
      if (trustedEntries[snapshotIndex]?.selected !== false) return false;
    }
    return true;
  };
  // A stale v2 compatibility projection may be suppressed only when every
  // canonical recipient is provably the same trusted deselection. If a
  // selected/ambiguous snapshot remains, hiding its flat value would create an
  // unreadable record, so loadLogs must keep the original write-blocked.
  const unsafeDeselectedFlatProjection =
    schemaVersion === 2 &&
    ((sources.deselectedChecklist &&
      !sources.selectedChecklist &&
      hasMeaningfulChecklistValues(checklist, schemaVersion) &&
      !allFamilySnapshotsAreTrustedDeselected(['r1'])) ||
      (sources.deselectedExercise &&
        !sources.selectedExercise &&
        hasMeaningfulExerciseProjection(raw, schemaVersion) &&
        !allFamilySnapshotsAreTrustedDeselected(['m1'])) ||
      (sources.deselectedBriefing &&
        !sources.selectedBriefing &&
        hasMeaningfulBriefingProjection(raw) &&
        !allFamilySnapshotsAreTrustedDeselected(['b1', 'e1'])));
  // A v2 deselection is authoritative over its stale flat compatibility
  // projection. Pre-v2 flat data had no such provenance: when its only
  // canonical counterpart is deselected, re-enable the legacy fallback so it
  // remains report-visible instead of surviving solely in an extension field.
  if (schemaVersion !== 2) {
    if (
      sources.deselectedChecklist &&
      !sources.selectedChecklist &&
      hasMeaningfulChecklistValues(checklist, schemaVersion)
    )
      sources.checklist = false;
    if (
      sources.deselectedExercise &&
      !sources.selectedExercise &&
      hasMeaningfulExerciseProjection(raw, schemaVersion)
    )
      sources.exercise = false;
    if (
      sources.deselectedBriefing &&
      !sources.selectedBriefing &&
      hasMeaningfulBriefingProjection(raw)
    )
      sources.briefing = false;
  }
  let checklistPending =
    !sources.checklist &&
    hasMeaningfulChecklistValues(checklist, schemaVersion);
  let exercisePending =
    !sources.exercise && hasMeaningfulExerciseProjection(raw, schemaVersion);
  let briefingPending = !sources.briefing
    ? briefingKeys.filter((key) => asString(raw[key]).trim())
    : [];
  const entries = snapshots.map((snapshot, snapshotIndex) => {
    const responses: Record<string, ContentFieldValue> = {};
    const role = snapshotProjectionRole(snapshot);
    const sourceEntry = trustedEntries[snapshotIndex];
    const selected = sourceEntry ? sourceEntry.selected : true;
    // A flat response may be consumed only after we know that the recipient
    // will be selected. Otherwise it would disappear from UI/PDF while the
    // deselected snapshot receives the only canonical copy.
    if (selected && checklistPending && role === 'r1' && roleCounts.r1 === 1) {
      const mapped = mapChecklistToSnapshot(snapshot, checklist);
      if (mapped) {
        Object.assign(responses, mapped);
        checklistPending = false;
        sources.checklist = true;
      }
    }
    if (selected && exercisePending && role === 'm1' && roleCounts.m1 === 1) {
      const mapped = mapExerciseToSnapshot(snapshot, raw);
      if (mapped) {
        Object.assign(responses, mapped);
        exercisePending = false;
        sources.exercise = true;
      }
    }
    if (selected && briefingPending.length && role === briefingRecipient) {
      const mapped = mapBriefingToSnapshot(snapshot, raw, briefingPending);
      if (mapped) {
        Object.assign(responses, mapped);
        briefingPending = [];
        sources.briefing = true;
      }
    }
    return entryFromSnapshot(
      snapshot,
      responses,
      selected,
      (stableTimestamp || now) + snapshotIndex,
      `legacy-entry-${snapshot.id}-${snapshotIndex}`,
    );
  });
  return { entries, sources, unsafeDeselectedFlatProjection };
};

/**
 * A brand-new v2 draft writes this exact compatibility shape even before a
 * routine card is selected. It is a UI default, not a historical checklist.
 */
const isDefaultV2ChecklistValues = (
  checklist: Record<string, boolean>,
  schemaVersion: number,
) => {
  if (schemaVersion !== 2) return false;
  const labels = Object.keys(checklist);
  return (
    labels.length === checklistDefaults.length &&
    labels.every((label) =>
      checklistDefaults.includes(label as (typeof checklistDefaults)[number]),
    ) &&
    checklistDefaults.every((label) => checklist[label] === false)
  );
};

const hasMeaningfulChecklistValues = (
  checklist: Record<string, boolean>,
  schemaVersion: number,
) =>
  !isDefaultV2ChecklistValues(checklist, schemaVersion) &&
  Object.keys(checklist).length > 0;

const isExplicitBooleanValue = (value: unknown) => {
  if (typeof value === 'boolean') return true;
  if (typeof value === 'number') return value === 0 || value === 1;
  if (typeof value !== 'string') return false;
  return [
    'true',
    'yes',
    'y',
    '1',
    '예',
    '완료',
    'checked',
    'false',
    'no',
    'n',
    '0',
    '아니오',
    '미완료',
    'unchecked',
  ].includes(value.trim().toLowerCase());
};

/**
 * v2 writes `exercise: false` before a stretching card is ever selected, so
 * that shape cannot by itself create a legacy selection. Older versions did
 * not have that UI default; their explicit false is an answer that must remain
 * printable when we hydrate an m1 snapshot or create the safe legacy fallback.
 */
const hasMeaningfulExerciseProjection = (
  raw: Record<string, unknown>,
  schemaVersion: number,
) =>
  hasOwn(raw, 'exercise') &&
  isExplicitBooleanValue(raw.exercise) &&
  (schemaVersion !== 2 || asBoolean(raw.exercise));

const hasStoredChecklistProjection = (
  checklist: Record<string, boolean>,
  raw: Record<string, unknown>,
) => Object.keys(checklist).length > 0 || hasOwn(raw, 'exercise');

const hasMeaningfulBriefingProjection = (raw: Record<string, unknown>) =>
  briefingKeys.some((key) => asString(raw[key]).trim());

type SyntheticEntriesResult = {
  entries: TBMContentEntry[];
  /** Flat values suppressed because canonical nested content already exists. */
  preserveChecklistProjection: boolean;
  preserveBriefingProjection: boolean;
};

const syntheticEntries = (
  raw: Record<string, unknown>,
  schemaVersion: number,
  sources: ProjectionSources,
): SyntheticEntriesResult => {
  const entries: TBMContentEntry[] = [];
  const checklist = normalizeChecklist(raw.checklist);
  const hasChecklistValues = hasMeaningfulChecklistValues(
    checklist,
    schemaVersion,
  );
  const hasExerciseProjection = hasMeaningfulExerciseProjection(
    raw,
    schemaVersion,
  );
  const hasStoredChecklist = hasStoredChecklistProjection(checklist, raw);
  const hasBriefingProjection = hasMeaningfulBriefingProjection(raw);
  const includeChecklist = hasChecklistValues && !sources.checklist;
  const includeExercise = hasExerciseProjection && !sources.exercise;
  const syntheticChecklistLabels = includeChecklist
    ? [
        ...checklistDefaults,
        ...Object.keys(checklist).filter(
          (label) =>
            !checklistDefaults.includes(
              label as (typeof checklistDefaults)[number],
            ),
        ),
      ]
    : [];
  // Snapshots are metadata until they either receive a safe flat-response
  // hydration or are accompanied by an actual nested response entry. Any
  // remaining meaningful value gets its own visible legacy entry rather than
  // being hidden solely in an extension field.
  if (includeChecklist || includeExercise) {
    const snapshot: ContentSnapshot = {
      id: 'legacy-checklist',
      category: '루틴점검',
      title: '기존 점검표',
      summary: '이전 형식 기록에서 가져온 점검표',
      sourceOrg: '',
      sourceTitle: '',
      sourceUrl: '',
      version: 'legacy',
      disclaimer: '',
      fields: [
        ...(includeChecklist
          ? syntheticChecklistLabels.map((label, order) => ({
              id: `legacy-check-${order}`,
              label,
              type: 'boolean' as const,
              required: false,
              order,
            }))
          : []),
        ...(includeExercise
          ? [
              {
                id: 'legacy-stretching',
                label: '작업 전 스트레칭',
                type: 'boolean' as const,
                required: false,
                order: includeChecklist ? syntheticChecklistLabels.length : 0,
              },
            ]
          : []),
      ],
      presetLabel: '기존 점검표',
      capturedAt: asNumber(raw.updatedAt, asNumber(raw.createdAt, 0)) || 0,
    };
    const responses: Record<string, ContentFieldValue> = {};
    if (includeChecklist)
      syntheticChecklistLabels.forEach((label, index) => {
        responses[`legacy-check-${index}`] = asBoolean(checklist[label]);
      });
    if (includeExercise)
      responses['legacy-stretching'] = asBoolean(raw.exercise);
    entries.push({
      id: 'legacy-entry-checklist',
      contentId: snapshot.id,
      selected: true,
      selectedAt: asNumber(raw.updatedAt, asNumber(raw.createdAt, 0)),
      snapshot,
      responses,
    });
  }
  if (hasBriefingProjection && !sources.briefing) {
    const snapshot: ContentSnapshot = {
      id: 'legacy-briefing',
      category: 'TBM 주제',
      title: '기존 브리핑 내용',
      summary: '이전 형식 기록에서 가져온 브리핑',
      sourceOrg: '',
      sourceTitle: '',
      sourceUrl: '',
      version: 'legacy',
      disclaimer: '',
      fields: briefingKeys.map((id, order) => ({
        id,
        label: briefingLabels[id],
        type: 'textarea' as const,
        required: false,
        order,
      })),
      presetLabel: '기존 브리핑',
      capturedAt: asNumber(raw.updatedAt, asNumber(raw.createdAt, 0)) || 0,
    };
    const responses: Record<string, ContentFieldValue> = {};
    briefingKeys.forEach((key) => {
      responses[key] = asString(raw[key]);
    });
    entries.push({
      id: 'legacy-entry-briefing',
      contentId: snapshot.id,
      selected: true,
      selectedAt: asNumber(raw.updatedAt, asNumber(raw.createdAt, 0)),
      snapshot,
      responses,
    });
  }
  return {
    entries,
    preserveChecklistProjection:
      hasStoredChecklist && sources.preserveChecklist,
    preserveBriefingProjection:
      hasBriefingProjection && sources.preserveBriefing,
  };
};

const appendProjectionVariant = (
  variants: Record<string, unknown>,
  key: string,
  value: Record<string, unknown>,
) => {
  if (!hasOwn(variants, key)) {
    variants[key] = value;
    return;
  }
  if (sameStoredValue(variants[key], value)) return;
  const historyKey = `${key}History`;
  const history = Array.isArray(variants[historyKey])
    ? [...(variants[historyKey] as unknown[])]
    : hasOwn(variants, historyKey)
      ? [variants[historyKey]]
      : [];
  if (!history.some((candidate) => sameStoredValue(candidate, value)))
    history.push(value);
  variants[historyKey] = history;
};

const preservedProjectionVariants = (
  raw: Record<string, unknown>,
  synthetic: SyntheticEntriesResult,
): Record<string, unknown> | undefined => {
  if (
    !synthetic.preserveChecklistProjection &&
    !synthetic.preserveBriefingProjection
  )
    return undefined;
  const variants: Record<string, unknown> = isRecord(
    raw.legacyProjectionVariants,
  )
    ? { ...raw.legacyProjectionVariants }
    : hasOwn(raw, 'legacyProjectionVariants')
      ? { originalLegacyProjectionVariants: raw.legacyProjectionVariants }
      : {};
  if (synthetic.preserveChecklistProjection) {
    const projection: Record<string, unknown> = {};
    if (hasOwn(raw, 'checklist')) projection.checklist = raw.checklist;
    if (hasOwn(raw, 'exercise')) projection.exercise = raw.exercise;
    appendProjectionVariant(variants, 'flatChecklist', projection);
  }
  if (synthetic.preserveBriefingProjection) {
    const projection: Record<string, unknown> = {};
    briefingKeys.forEach((key) => {
      if (hasOwn(raw, key)) projection[key] = raw[key];
    });
    appendProjectionVariant(variants, 'flatBriefing', projection);
  }
  return variants;
};

/** Normalize/migrate one record while preserving unknown fields and photo bytes. */
const normalizeLogWithDiagnostics = (
  raw: unknown,
  index = 0,
): NormalizedLogResult => {
  if (!isRecord(raw)) return { log: null, issues: [], futureVersion: false };
  const rawSchemaVersion = asNumber(raw.schemaVersion, 0);
  if (rawSchemaVersion > 2)
    return { log: null, issues: [], futureVersion: true };
  const hasLegacyIdentity = ['id', 'date', 'site', 'createdAt'].some((key) => {
    const value = raw[key];
    if (key === 'createdAt')
      return Number.isFinite(asNumber(value, Number.NaN));
    return asString(value).trim().length > 0;
  });
  if (!hasLegacyIdentity)
    return { log: null, issues: [], futureVersion: false };
  const issues: string[] = [];
  auditNestedLogData(raw, issues);
  const stableTimestamp = asNumber(raw.updatedAt, asNumber(raw.createdAt, 0));
  // Legacy records may lack timestamps. Use a deterministic zero fallback so
  // simply reopening the app cannot make synthesized entry ids/timestamps
  // change before the first normal v2 save.
  const now = stableTimestamp || 0;
  const rawSnapshots = asArray<unknown>(raw.contentSnapshots)
    .map((item, snapshotIndex) =>
      snapshotFromRaw(item, `legacy-snapshot-${index}-${snapshotIndex}`),
    )
    .filter((item): item is ContentSnapshot => Boolean(item));
  const entryRecords = asArray<unknown>(raw.tbmContents)
    .map(normalizeEntry)
    .filter((item): item is TBMContentEntry => Boolean(item));
  const checklist = normalizeChecklist(raw.checklist);
  const materializedSnapshots = snapshotEntriesWithFlatResponses(
    rawSnapshots,
    raw,
    checklist,
    rawSchemaVersion,
    entryRecords,
    stableTimestamp,
    now,
  );
  if (materializedSnapshots.unsafeDeselectedFlatProjection)
    addIssue(issues, 'flatProjection.deselection');
  const snapshotEntries = materializedSnapshots.entries;
  // A record can contain v2 entries, historical snapshots, and the original
  // flat projection at the same time. Always bring all three into the same
  // de-duper so a newer writer cannot hide a valid older representation.
  const legacyEntries = syntheticEntries(
    raw,
    rawSchemaVersion,
    materializedSnapshots.sources,
  );
  const legacyProjectionVariants = preservedProjectionVariants(
    raw,
    legacyEntries,
  );
  const entries = dedupeEntries([
    ...entryRecords,
    ...snapshotEntries,
    ...legacyEntries.entries,
  ]);
  const selectedContentIds = entries
    .filter((entry) => entry.selected)
    .map((entry) => entry.contentId);
  const snapshots = entries.length
    ? entries.filter((entry) => entry.selected).map((entry) => entry.snapshot)
    : rawSnapshots;
  const status: TBMLog['status'] =
    raw.status === 'completed' || raw.status === 'complete'
      ? 'completed'
      : 'draft';
  const hasLegacyHazards = asArray<unknown>(raw.hazards).some((hazard) => {
    if (!isRecord(hazard)) return false;
    return Boolean(
      asString(hazard.name).trim() ||
      asString(hazard.outcome).trim() ||
      asString(hazard.control).trim(),
    );
  });
  const decision: RiskDecision =
    raw.riskAssessmentDecision === 'yes' ||
    raw.riskAssessmentDecision === 'no' ||
    raw.riskAssessmentDecision === 'unanswered'
      ? raw.riskAssessmentDecision
      : asBoolean(raw.riskAssessment)
        ? 'yes'
        : status === 'completed' && hasLegacyHazards
          ? 'yes'
          : status === 'completed'
            ? 'no'
            : 'unanswered';
  const hazards: Hazard[] = asArray<unknown>(raw.hazards)
    .filter(isRecord)
    .map((hazard, hazardIndex) => ({
      ...hazard,
      id: asNonEmptyString(hazard.id, `hazard-${hazardIndex + 1}`),
      name: asString(hazard.name),
      level: (hazard.level === '낮음' || hazard.level === '높음'
        ? hazard.level
        : '중간') as Hazard['level'],
      outcome: asString(hazard.outcome),
      control: asString(hazard.control),
      status: (hazard.status === '진행중' || hazard.status === '완료'
        ? hazard.status
        : '미조치') as Hazard['status'],
    }));
  const photos = asArray<unknown>(raw.photos)
    .map(normalizePhoto)
    .filter((photo): photo is Photo => Boolean(photo));
  const normalized: TBMLog = {
    ...raw,
    id: asNonEmptyString(raw.id, `legacy-${index}`),
    date: asString(raw.date),
    time: asString(raw.time),
    site: asString(raw.site),
    place: asString(raw.place),
    work: asString(raw.work),
    description: asString(raw.description),
    leader: asString(raw.leader),
    attendees: normalizeAttendees(raw.attendees),
    ...(raw.employeeIds!==undefined ? {employeeIds:[...new Set(asArray<unknown>(raw.employeeIds).filter((id):id is string=>typeof id==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)))]} : {}),
    riskAssessment: decision === 'yes',
    riskAssessmentDecision: decision,
    hazards,
    checklist,
    topic: asString(raw.topic),
    keyPoints: asString(raw.keyPoints),
    procedureChanges: asString(raw.procedureChanges),
    incidents: asString(raw.incidents),
    comments: asString(raw.comments),
    understanding: asString(raw.understanding),
    exercise: asBoolean(raw.exercise),
    photos,
    contentSnapshots: snapshots,
    tbmContents: entries,
    selectedContentIds,
    ...(legacyProjectionVariants ? { legacyProjectionVariants } : {}),
    schemaVersion: 2,
    status,
    revision: Math.max(1, Math.floor(asNumber(raw.revision, 1))),
    createdAt: asNumber(raw.createdAt, now),
    updatedAt: asNumber(raw.updatedAt, now),
    ...(Number.isFinite(asNumber(raw.completedAt, Number.NaN))
      ? { completedAt: asNumber(raw.completedAt, 0) }
      : {}),
  };
  return { log: normalized, issues, futureVersion: false };
};

export function normalizeLog(raw: unknown, index = 0): TBMLog | null {
  return normalizeLogWithDiagnostics(raw, index).log;
}

export function migrateLog(raw: unknown, index = 0): TBMLog | null {
  return normalizeLog(raw, index);
}

export type LoadLogsResult = TBMLog[] & {
  error?: string;
  invalidCount?: number;
  migrated?: boolean;
  blocked?: boolean;
};

type ParsedLogSource = {
  records: unknown[];
  /** Source parsing failed before individual records could be inspected. */
  error?: string;
  futureVersion?: boolean;
  migrated: boolean;
};

const parseLogSource = (
  raw: string | null,
  legacyDraft = false,
): ParsedLogSource => {
  if (raw === null) return { records: [], migrated: false };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isRecord(parsed) && asNumber(parsed.schemaVersion, 0) > 2)
      return {
        records: [],
        error: '지원하지 않는 미래 버전의 TBM 기록입니다. 원본을 보존했습니다.',
        futureVersion: true,
        migrated: false,
      };
    if (Array.isArray(parsed)) return { records: parsed, migrated: true };
    if (isRecord(parsed) && Array.isArray(parsed.logs))
      return {
        records: parsed.logs,
        migrated: legacyDraft || parsed.schemaVersion !== 2,
      };
    // `tbm-daily-draft-v1` existed both as one log and as an array in prior
    // releases. Its single-object shape has no v2 envelope, so accept it only
    // for that legacy key.
    if (legacyDraft && isRecord(parsed))
      return { records: [parsed], migrated: true };
    return {
      records: [],
      error: '저장된 TBM 기록 형식이 올바르지 않습니다. 원본을 보존했습니다.',
      migrated: false,
    };
  } catch {
    return {
      records: [],
      error: 'TBM 기록을 읽지 못했습니다. 저장된 원본은 보존됩니다.',
      migrated: false,
    };
  }
};

const uniqueValues = <T>(values: T[]) => {
  const seen = new Set<string>();
  return values.filter((value) => {
    const key = stableSerialize(value);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

/** Merge duplicate legacy/v2 IDs without discarding the alternate draft. */
const mergeDuplicateLog = (primary: TBMLog, incoming: TBMLog): TBMLog => {
  if (sameStoredValue(primary, incoming)) return primary;
  const tbmContents = dedupeEntries([
    ...(primary.tbmContents ?? []),
    ...(incoming.tbmContents ?? []),
  ]);
  const contentSnapshots = tbmContents
    .filter((entry) => entry.selected)
    .map((entry) => entry.snapshot);
  const variants = [
    ...(Array.isArray(primary.legacyDraftVariants)
      ? primary.legacyDraftVariants
      : []),
  ];
  if (!variants.some((variant) => sameStoredValue(variant, incoming)))
    variants.push(incoming);
  return {
    ...incoming,
    ...primary,
    attendees: uniqueValues([
      ...(primary.attendees ?? []),
      ...(incoming.attendees ?? []),
    ]),
    hazards: uniqueValues([
      ...(primary.hazards ?? []),
      ...(incoming.hazards ?? []),
    ]),
    photos: uniqueValues([
      ...(primary.photos ?? []),
      ...(incoming.photos ?? []),
    ]),
    checklist: { ...incoming.checklist, ...primary.checklist },
    tbmContents,
    contentSnapshots,
    selectedContentIds: tbmContents
      .filter((entry) => entry.selected)
      .map((entry) => entry.contentId),
    legacyDraftVariants: variants,
  };
};

/** Read v2 logs and the legacy draft key without risking either raw source. */
export function loadLogs(): LoadLogsResult {
  const result: LoadLogsResult = [];
  if (typeof window === 'undefined') return result;
  let rawLogs: string | null = null;
  let rawDraft: string | null = null;
  try {
    rawLogs = localStorage.getItem(LOG_KEY);
    rawDraft = localStorage.getItem(LEGACY_DRAFT_KEY);
  } catch {
    result.error = 'TBM 기록을 읽지 못했습니다. 저장된 원본은 보존됩니다.';
    result.blocked = true;
    logsWriteBlocked = true;
    legacyDraftPendingMigration = false;
    return result;
  }

  const primary = parseLogSource(rawLogs);
  const legacy = parseLogSource(rawDraft, true);
  const errors: string[] = [];
  let invalid = 0;
  let futureVersion = 0;
  let nestedDiagnostics = 0;
  let migrated = primary.migrated || legacy.migrated || rawDraft !== null;
  if (primary.error) {
    errors.push(primary.error);
    invalid += 1;
    if (primary.futureVersion) futureVersion += 1;
  }
  if (legacy.error) {
    errors.push(
      legacy.futureVersion
        ? '이전 초안에 지원하지 않는 미래 버전이 있어 원본을 보존했습니다.'
        : '이전 초안 형식이 올바르지 않습니다. 원본을 보존했습니다.',
    );
    invalid += 1;
    if (legacy.futureVersion) futureVersion += 1;
  }

  const byId = new Map<string, TBMLog>();
  const addRecords = (records: unknown[], source: 'logs' | 'draft') => {
    records.forEach((record, index) => {
      const normalized = normalizeLogWithDiagnostics(
        record,
        source === 'logs' ? index : primary.records.length + index,
      );
      if (!normalized.log) {
        invalid += 1;
        if (normalized.futureVersion) futureVersion += 1;
        return;
      }
      if (normalized.issues.length) nestedDiagnostics += 1;
      const existing = byId.get(normalized.log.id);
      byId.set(
        normalized.log.id,
        existing ? mergeDuplicateLog(existing, normalized.log) : normalized.log,
      );
      if (source === 'draft') migrated = true;
    });
  };
  addRecords(primary.records, 'logs');
  addRecords(legacy.records, 'draft');
  result.push(...byId.values());

  if (futureVersion)
    errors.push(
      `${futureVersion}개의 지원하지 않는 미래 버전 기록이 있어 원본을 보존했습니다.`,
    );
  const malformedCount = invalid - futureVersion;
  if (malformedCount)
    errors.push(
      `${malformedCount}개의 손상된 기록을 건너뛰었습니다. 정상 기록은 읽을 수 있지만 초기화 전에는 저장할 수 없습니다.`,
    );
  if (nestedDiagnostics)
    errors.push(
      `${nestedDiagnostics}개 기록의 사진·콘텐츠·위험요인 중 일부가 손상되었거나 형식이 달라 원본을 보존했습니다. 정상 항목만 읽기 전용으로 표시합니다.`,
    );

  if (errors.length) {
    result.error = errors.join(' ');
    result.blocked = true;
    result.invalidCount = invalid + nestedDiagnostics;
    logsWriteBlocked = true;
    legacyDraftPendingMigration = false;
  } else {
    logsWriteBlocked = false;
    // A valid legacy key remains read-only until its content is safely written
    // to the v2 key. It is deliberately not removed merely by opening the app.
    legacyDraftPendingMigration = rawDraft !== null;
  }
  result.migrated = migrated;
  return result;
}

export function saveLogs(
  logs: TBMLog[],
): { ok: true } | { ok: false; error: unknown } {
  if (typeof window === 'undefined')
    return {
      ok: false,
      error: new Error('브라우저 저장소를 사용할 수 없습니다.'),
    };
  if (logsWriteBlocked) {
    // Re-read both keys in case another tab repaired them. A clean v2 key is
    // insufficient when a malformed legacy draft still exists alongside it.
    const recovered = loadLogs();
    if (recovered.blocked)
      return {
        ok: false,
        error: new Error(
          '손상되거나 지원하지 않는 TBM 원본을 보존 중입니다. 설정에서 기록을 초기화하세요.',
        ),
      };
  }
  let previous: string | null = null;
  try {
    previous = localStorage.getItem(LOG_KEY);
    const payload = { schemaVersion: 2, logs };
    localStorage.setItem(LOG_KEY, JSON.stringify(payload));
    logsWriteBlocked = false;
    if (legacyDraftPendingMigration) {
      try {
        localStorage.removeItem(LEGACY_DRAFT_KEY);
        legacyDraftPendingMigration = false;
      } catch {
        // The v2 save succeeded. Leave the legacy key in place and retry its
        // removal only after a later successful save; loadLogs will merge it
        // without duplicate record ids in the meantime.
      }
    }
    return { ok: true };
  } catch (error) {
    try {
      if (previous === null) localStorage.removeItem(LOG_KEY);
      else localStorage.setItem(LOG_KEY, previous);
    } catch {
      // Keep the original quota/private-mode error.
    }
    return { ok: false, error };
  }
}

/**
 * Produce the one permitted completion transition for a draft/dirty record.
 * Returning null makes a completed, unchanged record explicitly idempotent.
 */
export function completeLog(
  log: TBMLog,
  completedAt = Date.now(),
): TBMLog | null {
  if (log.status === 'completed' && log.completedAt) return null;
  return {
    ...log,
    status: 'completed',
    completedAt,
    revision: Math.max(1, log.revision || 1) + 1,
    updatedAt: completedAt,
    schemaVersion: 2,
  };
}

/** Remove only TBM records and the old daily draft; content library remains intact. */
export function resetLogs(): { ok: true } | { ok: false; error: unknown } {
  if (typeof window === 'undefined')
    return {
      ok: false,
      error: new Error('브라우저 저장소를 사용할 수 없습니다.'),
    };
  let previousLogs: string | null = null;
  let previousDraft: string | null = null;
  try {
    previousLogs = localStorage.getItem(LOG_KEY);
    previousDraft = localStorage.getItem(LEGACY_DRAFT_KEY);
    localStorage.removeItem(LOG_KEY);
    localStorage.removeItem(LEGACY_DRAFT_KEY);
    logsWriteBlocked = false;
    legacyDraftPendingMigration = false;
    return { ok: true };
  } catch (error) {
    try {
      if (previousLogs === null) localStorage.removeItem(LOG_KEY);
      else localStorage.setItem(LOG_KEY, previousLogs);
      if (previousDraft === null) localStorage.removeItem(LEGACY_DRAFT_KEY);
      else localStorage.setItem(LEGACY_DRAFT_KEY, previousDraft);
    } catch {
      // The caller still receives the original reset failure.
    }
    return { ok: false, error };
  }
}

export function estimateStorageBytes(): number {
  if (typeof window === 'undefined') return 0;
  try {
    return new Blob([
      localStorage.getItem(LOG_KEY) || '',
      localStorage.getItem(LEGACY_DRAFT_KEY) || '',
    ]).size;
  } catch {
    return 0;
  }
}

/** Utility exposed for callers creating a snapshot outside the app component. */
export function createContentSnapshot(item: ContentItem): ContentSnapshot {
  return snapshotFromContent(cloneContentItem(item));
}
export { getDefaultContentResponses };
