'use client';

/* oxlint-disable no-img-element, react-compiler, no-useless-fallback-in-spread */

import {
  Fragment,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
} from 'react';
import {
  ArrowLeft,
  ArrowRight,
  BookOpen,
  Camera,
  Check,
  CheckCheck,
  ChevronRight,
  ClipboardCheck,
  ClipboardList,
  Copy,
  FilePenLine,
  LayoutDashboard,
  LockKeyhole,
  LoaderCircle,
  Plus,
  Settings2,
  ShieldCheck,
  Trash2,
  Users,
} from 'lucide-react';
import {
  completeLog,
  mergeContentLibrary,
  type ContentLibraryState,
  type HazardFollowUp,
  type ContentSnapshot,
  type Hazard,
  type Photo,
  type RiskDecision,
  type TBMContentEntry,
  type TBMLog,
} from '@/lib/storage';
import {
  DEFAULT_CONTENT,
  cloneContentItem,
  getDefaultContentResponses,
  type ContentCategory,
  type ContentFieldDefinition,
  type ContentFieldType,
  type ContentFieldValue,
  type ContentGuideSection,
  type ContentItem,
} from '@/lib/content';
import { processImage } from '@/lib/photo';
import { movedAppOrigin } from '@/lib/domain-move';
import type { TBMStoragePort } from '@/lib/vault/port';
import type { Account } from '@/lib/vault/api';
import { briefingSnapshot, type Employee } from '@/lib/signatures';
import {
  declinedChecks,
  needsActionPlan,
  openHazards,
  openHighRisks,
  wasCompleted,
} from '@/lib/risk-control';
import { EmployeePicker } from './employee-manager';
import { BriefingDocument, recordDateTime } from './briefing-document';
import { SignaturePanel, SignatureReport, type SignatureDisplay } from './signature-panel';
import { canShareReport, exportReport, shareReport } from '@/lib/pdf';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';

type View = 'home' | 'edit' | 'library' | 'settings';
export type EditorStep = 'tbm' | 'risk' | 'complete';
type ModalKind =
  | 'library'
  | 'risk'
  | 'content-form'
  | 'delete-content'
  | 'recent'
  | null;
type RecentField = 'site' | 'place' | 'work' | 'leader';
type CategoryFilter = '전체' | ContentCategory;
// 'typing' edits wait for a pause; discrete choices are written immediately.
type UpdateMode = 'now' | 'typing';

// Each save seals a new revision, so keystrokes are batched. A continuous
// burst still reaches the device at least every AUTOSAVE_MAX_WAIT_MS.
const AUTOSAVE_IDLE_MS = 1000;
const AUTOSAVE_MAX_WAIT_MS = 5000;

const QUICK_PRESETS = [
  { id: 'e1', label: '안전보건교육' },
  { id: 'm1', label: '작업전스트레칭' },
  { id: 'r1', label: '안전보호구 점검' },
  { id: 'e2', label: '긴급상황 발생시 대응' },
] as const;
const QUICK_IDS = new Set<string>(QUICK_PRESETS.map((preset) => preset.id));
const CHECKLIST_ITEMS = [
  '보호구 착용',
  '장비·공구 상태',
  '작업구역 정리',
  '통로·비상구 확보',
  '비상연락망 공유',
] as const;
const META_FIELDS = [
  ['date', 'TBM 날짜', 'date'],
  ['time', '시작 시간', 'time'],
  ['site', '현장명', 'text'],
  ['place', 'TBM 장소', 'text'],
  ['work', '작업내용', 'text'],
  ['leader', 'TBM 리더', 'text'],
] as const;
const CATEGORIES: CategoryFilter[] = [
  '전체',
  '루틴점검',
  'TBM 주제',
  '교육',
  '근골격계 예방체조',
  '비상대응',
  '기타',
];

const pad2 = (value: number) => String(value).padStart(2, '0');
const makeId = () =>
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
const makeUniqueFieldId = (
  fields: Iterable<string | Pick<ContentFieldDefinition, 'id'>>,
) => {
  const used = new Set(
    Array.from(fields, (field) =>
      typeof field === 'string' ? field : field.id,
    ).filter(Boolean),
  );
  let id = `field-${makeId()}`;
  while (used.has(id)) id = `field-${makeId()}`;
  return id;
};
const cloneSnapshot = (snapshot: ContentSnapshot): ContentSnapshot => ({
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
const snapshotFor = (item: ContentItem): ContentSnapshot => ({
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
  fields: item.fields?.map((field) => ({
    ...field,
    options: field.options ? [...field.options] : undefined,
  })),
  presetLabel: item.presetLabel,
  capturedAt:
    typeof item.capturedAt === 'number' ? item.capturedAt : Date.now(),
});
const emptyLog = (): TBMLog => {
  const now = new Date();
  const timestamp = Date.now();
  return {
    id: makeId(),
    date: `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`,
    time: `${pad2(now.getHours())}:${pad2(now.getMinutes())}`,
    site: '',
    place: '',
    work: '',
    description: '',
    leader: '',
    attendees: [],
    riskAssessment: false,
    riskAssessmentDecision: 'unanswered',
    hazards: [],
    checklist: Object.fromEntries(CHECKLIST_ITEMS.map((item) => [item, false])),
    topic: '',
    keyPoints: '',
    procedureChanges: '',
    incidents: '',
    comments: '',
    understanding: '',
    exercise: false,
    photos: [],
    contentSnapshots: [],
    tbmContents: [],
    selectedContentIds: [],
    schemaVersion: 2,
    status: 'draft',
    revision: 1,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
};
const cloneLog = (log: TBMLog): TBMLog => ({
  ...log,
  attendees: [...(log.attendees ?? [])],
  hazards: (log.hazards ?? []).map((hazard) => ({ ...hazard })),
  checklist: { ...(log.checklist ?? {}) },
  photos: (log.photos ?? []).map((photo) => ({ ...photo })),
  contentSnapshots: (log.contentSnapshots ?? []).map(cloneSnapshot),
  tbmContents: (log.tbmContents ?? []).map((entry) => ({
    ...entry,
    snapshot: cloneSnapshot(entry.snapshot),
    responses: { ...entry.responses },
  })),
  selectedContentIds: [...(log.selectedContentIds ?? [])],
});
const saveFailureMessage = (error: unknown) =>
  error instanceof DOMException
    ? error.name === 'QuotaExceededError'
      ? '기기 저장공간이 부족해 저장하지 못했습니다. 사진이나 다른 앱 데이터를 정리한 뒤 「기록 저장 다시 시도」를 눌러 주세요. 입력 내용은 화면에 유지됩니다.'
      : '기기 저장소 오류로 저장하지 못했습니다. 입력 내용은 화면에 유지됩니다. 잠시 후 다시 시도해 주세요.'
    : error instanceof Error
      ? error.message
      : '기기 저장에 실패했습니다. 입력 내용을 유지하고 있습니다.';
const megabytes = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
const localDate = (date: Date) =>
  `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
// A briefing may cross midnight (23:50–00:05); longer than 4 hours is a typo.
const MAX_TBM_MINUTES = 240;
const minutesBetween = (start: string, end?: string) => {
  if (!end || !/^\d{2}:\d{2}$/.test(start) || !/^\d{2}:\d{2}$/.test(end))
    return null;
  const [startHour, startMinute] = start.split(':').map(Number);
  const [endHour, endMinute] = end.split(':').map(Number);
  const difference = endHour * 60 + endMinute - (startHour * 60 + startMinute);
  const minutes = difference > 0 ? difference : difference + 24 * 60;
  return minutes > 0 && minutes <= MAX_TBM_MINUTES ? minutes : null;
};
type CsvValue = string | number;
const csvCell = (value: CsvValue) => {
  let text = String(value);
  // A leading =, +, - or @ would run as a spreadsheet formula when opened.
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};
const downloadCsv = (name: string, rows: CsvValue[][]) => {
  // The BOM makes Excel read Korean text as UTF-8.
  const text = '\uFEFF' + rows.map((row) => row.map(csvCell).join(',')).join('\r\n');
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
};
const RECORD_PAGE = 50;
/** Rows of the printed sign-off table kept together on one PDF page. */
const ATTENDEES_PER_SHEET = 50;
const reportDateTime = (value: number) =>
  new Intl.DateTimeFormat('ko-KR', {
    timeZone: 'Asia/Seoul',
    dateStyle: 'short',
    timeStyle: 'short',
  }).format(value);
const displayDateTime = (value?: string) => {
  if (!value) return '-';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('ko-KR');
};

export function syncLegacyProjection(
  log: TBMLog,
  entries: TBMContentEntry[],
): TBMLog {
  const selected = entries.filter((entry) => entry.selected);
  // These fields are a compatibility projection only. Rebuild it from the
  // selected canonical entries every time instead of retaining the previous
  // flat values: otherwise a picker deselection can be resurrected by the
  // old projection on the next storage migration.
  const checklist = Object.fromEntries(
    CHECKLIST_ITEMS.map((item) => [item, false]),
  ) as Record<string, boolean>;
  let topic = '';
  let keyPoints = '';
  let procedureChanges = '';
  let incidents = '';
  let comments = '';
  let understanding = '';
  let exercise = false;
  for (const entry of selected) {
    const values = entry.responses;
    const id = entry.contentId;
    const snapshot = entry.snapshot;
    const fields = snapshot.fields ?? [];
    const isChecklistEntry =
      id === 'r1' ||
      id === 'legacy-checklist' ||
      snapshot.id === 'r1' ||
      snapshot.id === 'legacy-checklist' ||
      snapshot.presetLabel === '안전보호구 점검' ||
      snapshot.presetLabel === '기존 점검표' ||
      fields.some((definition) =>
        CHECKLIST_ITEMS.includes(
          definition.label as (typeof CHECKLIST_ITEMS)[number],
        ),
      );
    if (isChecklistEntry) {
      for (const definition of fields) {
        const label = definition.label;
        if (
          CHECKLIST_ITEMS.includes(label as (typeof CHECKLIST_ITEMS)[number]) &&
          typeof values[definition.id] === 'boolean'
        )
          checklist[label] = values[definition.id] === true;
      }
    }
    const isStretchingEntry =
      id === 'm1' ||
      id === 'legacy-checklist' ||
      snapshot.id === 'm1' ||
      snapshot.id === 'legacy-checklist' ||
      snapshot.presetLabel === '작업전스트레칭' ||
      snapshot.presetLabel === '기존 점검표';
    if (isStretchingEntry) {
      const stretchingField = fields.find(
        (definition) =>
          definition.id === 'stretching-completed' ||
          definition.id === 'legacy-stretching' ||
          definition.label === '스트레칭 완료' ||
          definition.label === '작업 전 스트레칭',
      );
      if (stretchingField && typeof values[stretchingField.id] === 'boolean')
        exercise = values[stretchingField.id] === true;
    }
    const isBriefingEntry =
      id === 'b1' ||
      id === 'legacy-briefing' ||
      snapshot.id === 'b1' ||
      snapshot.id === 'legacy-briefing' ||
      snapshot.presetLabel === 'TBM 점검·브리핑' ||
      snapshot.presetLabel === '기존 브리핑';
    if (isBriefingEntry) {
      if (typeof values.topic === 'string' && values.topic.trim())
        topic = values.topic;
      if (typeof values.keyPoints === 'string' && values.keyPoints.trim())
        keyPoints = values.keyPoints;
      if (
        typeof values.procedureChanges === 'string' &&
        values.procedureChanges.trim()
      )
        procedureChanges = values.procedureChanges;
      if (typeof values.incidents === 'string' && values.incidents.trim())
        incidents = values.incidents;
      if (typeof values.comments === 'string' && values.comments.trim())
        comments = values.comments;
      if (
        typeof values.understanding === 'string' &&
        values.understanding.trim()
      )
        understanding = values.understanding;
    }
    const isEducationEntry =
      id === 'e1' ||
      snapshot.id === 'e1' ||
      snapshot.presetLabel === '안전보건교육';
    if (isEducationEntry) {
      if (
        typeof values['education-topic'] === 'string' &&
        values['education-topic'].trim()
      )
        topic = values['education-topic'];
      if (
        typeof values['education-key-points'] === 'string' &&
        values['education-key-points'].trim()
      )
        keyPoints = values['education-key-points'];
      if (
        typeof values.understanding === 'string' &&
        values.understanding.trim()
      )
        understanding = values.understanding;
    }
  }
  return {
    ...log,
    tbmContents: entries,
    selectedContentIds: selected.map((entry) => entry.contentId),
    contentSnapshots: selected.map((entry) => cloneSnapshot(entry.snapshot)),
    checklist,
    topic,
    keyPoints,
    procedureChanges,
    incidents,
    comments,
    understanding,
    exercise,
  };
}

const splitList = (value: string) => [
  ...new Set(
    value
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean),
  ),
];

/**
 * A comma-separated list input. The raw text is kept while editing so a comma
 * or trailing space can be typed; the parsed list is reported on every change.
 */
function CommaListInput({
  values,
  onValuesChange,
  onBlur,
  ...props
}: Omit<ComponentProps<'input'>, 'value' | 'onChange'> & {
  values: string[];
  onValuesChange: (values: string[]) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <input
      {...props}
      value={draft ?? values.join(', ')}
      onChange={(event) => {
        setDraft(event.target.value);
        onValuesChange(splitList(event.target.value));
      }}
      onBlur={(event) => {
        setDraft(null);
        onBlur?.(event);
      }}
    />
  );
}

function ContentGuide({
  guide,
  compact = false,
  showLabel = true,
  embedded = false,
}: {
  guide?: ContentGuideSection[];
  compact?: boolean;
  showLabel?: boolean;
  embedded?: boolean;
}) {
  if (!guide?.length) return null;
  return (
    <section
      className={
        compact
          ? 'mt-2 border-l-2 border-emerald-200 pl-2 text-xs leading-5 text-slate-600'
          : embedded
            ? 'mt-3 text-sm leading-6 text-slate-700'
            : 'mt-3 rounded-lg border border-emerald-100 bg-emerald-50/60 p-3 text-sm text-slate-700'
      }
    >
      {!compact && showLabel && (
        <p className="mb-2 text-xs font-bold tracking-wide text-emerald-800">
          현장 바로쓰기
        </p>
      )}
      <div className={compact ? 'space-y-1' : 'space-y-2'}>
        {guide.map((section) => (
          <div key={section.title}>
            <p className="font-semibold text-slate-800">{section.title}</p>
            <ul className="mt-0.5 list-disc space-y-0.5 pl-4">
              {section.items.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </section>
  );
}

export default function TBMApp({
  storage,
  companyName,
  signatureAccount,
  employees = [],
  onUnsavedChange,
  onReady,
  remoteVersion = 0,
  remoteState = 'ready',
  flushRef,
  autosaveDelayMs = AUTOSAVE_IDLE_MS,
  quota,
  onRefreshQuota,
  syncVersion = 0,
}: {
  storage: TBMStoragePort;
  companyName?: string;
  signatureAccount?: Account;
  employees?: Employee[];
  onUnsavedChange?: (dirty: boolean) => void;
  onReady?: () => void;
  remoteVersion?: number;
  remoteState?: 'loading' | 'ready' | 'error';
  /** Receives a function that writes queued typing before lock or backup. */
  flushRef?: { current: (() => Promise<boolean>) | null };
  autosaveDelayMs?: number;
  /** Server storage use; the server keeps every revision, so it only grows. */
  quota?: { usedBytes: number; limitBytes: number } | null;
  onRefreshQuota?: () => void;
  /** Increments after each completed sync. */
  syncVersion?: number;
}) {
  const [signatureEvidence, setSignatureEvidence] = useState<SignatureDisplay|null>(null);
  const [saving, setSaving] = useState(0);
  const [ready, setReady] = useState(false);
  // A remote-change reload keeps the current list on screen (inert) instead of
  // blanking the app; only the first read shows the loading screen.
  const [refreshing, setRefreshing] = useState(false);
  const refreshFocus = useRef<Element | null>(null);
  const [deviceStorage, setDeviceStorage] = useState<{
    persisted: boolean | null;
    usage?: number;
    quota?: number;
  }>({ persisted: null });
  const [loadVersion, setLoadVersion] = useState(remoteVersion);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [loadError, setLoadError] = useState(false);
  const [pdfReloadRequired, setPdfReloadRequired] = useState(false);
  const readingRef = useRef(true);
  const openingRef = useRef(false);
  const [opening, setOpening] = useState(false);
  const notifyReady = useEffectEvent(() => onReady?.());
  const [unsaved, setUnsaved] = useState(false);
  const unsavedRef = useRef(false);
  // A queued save is not a failure: it must not show the retry banner, which
  // would shift the form under the user's cursor while typing.
  const scheduledSave = useRef<{
    timer: ReturnType<typeof setTimeout>;
    since: number;
  } | null>(null);
  const [queued, setQueued] = useState(false);
  const saveSequence = useRef(0);
  const pendingWrites = useRef(0);
  const completingRef = useRef(false);
  const [completing, setCompleting] = useState(false);
  const [exporting, setExporting] = useState(false);
  const exportingRef = useRef(false);
  const [sharing, setSharing] = useState(false);
  const sharingRef = useRef(false);
  const [exportedReport, setExportedReport] = useState<{
    log: TBMLog;
    file: File;
  } | null>(null);
  const libraryUnsavedRef = useRef<ContentLibraryState | null>(null);
  const formDirtyRef = useRef(false);
  const libraryWriteBusyRef = useRef(false);
  const libraryRetryFromForm = useRef(false);
  const [libraryWriting, setLibraryWriting] = useState(false);
  const hasUnsavedInput = () =>
    Boolean(
      pendingWrites.current ||
      scheduledSave.current ||
      openingRef.current ||
      exportingRef.current ||
      sharingRef.current ||
      unsavedRef.current ||
      libraryUnsavedRef.current ||
      formDirtyRef.current,
    );
  const notifyDirty = () => onUnsavedChange?.(hasUnsavedInput());
  const [logs, setLogs] = useState<TBMLog[]>([]);
  const logsRef = useRef<TBMLog[]>([]);
  const [logsStorageBlocked, setLogsStorageBlocked] = useState(false);
  const [current, setCurrent] = useState<TBMLog | null>(null);
  const currentRef = useRef<TBMLog | null>(null);
  const [step, setStep] = useState<EditorStep>('tbm');
  const [view, setView] = useState<View>('home');
  const [recordFilter, setRecordFilter] = useState<
    'all' | 'draft' | 'completed'
  >('all');
  const [followUps, setFollowUps] = useState<
    Record<string, Record<string, HazardFollowUp>>
  >({});
  const [followUpDrafts, setFollowUpDrafts] = useState<
    Record<string, Partial<HazardFollowUp>>
  >({});
  const [showAllActions, setShowAllActions] = useState(false);
  const [recordQuery, setRecordQuery] = useState('');
  const [recordPeriod, setRecordPeriod] = useState<
    'all' | 'week' | 'month' | 'custom'
  >('all');
  const [recordFrom, setRecordFrom] = useState('');
  const [recordTo, setRecordTo] = useState('');
  const [recordSite, setRecordSite] = useState('');
  const [recordLimit, setRecordLimit] = useState(RECORD_PAGE);
  const [recentField, setRecentField] = useState<RecentField>('site');
  const [modal, setModal] = useState<ModalKind>(null);
  const [message, setMessage] = useState('');
  const [libraryError, setLibraryError] = useState('');
  const [libraryStorageBlocked, setLibraryStorageBlocked] = useState(false);
  const [libraryState, setLibraryState] = useState<ContentLibraryState>({
    schemaVersion: 1,
    customItems: [],
    overrides: {},
    hiddenDefaultIds: [],
  });
  const [libraryItems, setLibraryItems] = useState<ContentItem[]>(
    DEFAULT_CONTENT.map(cloneContentItem),
  );
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<CategoryFilter>('전체');
  const [draftSelectedIds, setDraftSelectedIds] = useState<string[]>([]);
  const [draftEntries, setDraftEntries] = useState<TBMContentEntry[]>([]);
  const [validationErrors, setValidationErrors] = useState<
    Record<string, string>
  >({});
  const [contentForm, setContentForm] = useState<ContentItem | null>(null);
  const [contentFormError, setContentFormError] = useState('');
  const [editingContentId, setEditingContentId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ContentItem | null>(null);
  const libraryTriggerRef = useRef<HTMLButtonElement | null>(null);
  const reportRef = useRef<HTMLDivElement | null>(null);
  const validationFocusId = useRef<string | null>(null);
  // Mirrors validationErrors for handlers that run after an await.
  const validationErrorsRef = useRef<Record<string, string>>({});
  // The banner text a failed validation showed, so only that text is cleared.
  const validationNotice = useRef('');
  const cameraRef = useRef<HTMLInputElement>(null);
  const galleryRef = useRef<HTMLInputElement>(null);
  // Controlled dialogs do not have a trigger element for Base UI to discover.
  // Supply explicit initial/final refs so the primitive owns focus trapping,
  // Escape dismissal, inertness, and focus restoration.
  const modalFinalFocusRef = useRef<HTMLElement | null>(null);
  const libraryInitialFocusRef = useRef<HTMLInputElement | null>(null);
  const riskInitialFocusRef = useRef<HTMLButtonElement | null>(null);
  const formInitialFocusRef = useRef<HTMLInputElement | null>(null);
  const deleteInitialFocusRef = useRef<HTMLButtonElement | null>(null);
  const recentInitialFocusRef = useRef<HTMLButtonElement | null>(null);
  const openRecent = (field: RecentField, input: HTMLInputElement) => {
    modalFinalFocusRef.current = input;
    setRecentField(field);
    setModal('recent');
  };
  const captureModalInvoker = () => {
    modalFinalFocusRef.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
  };

  useEffect(() => {
    window.scrollTo({ top: 0, behavior: 'instant' });
  }, [view, step]);

  useEffect(() => {
    if (refreshing) return;
    const target = refreshFocus.current;
    refreshFocus.current = null;
    if (target instanceof HTMLElement && target.isConnected)
      target.focus({ preventScroll: true });
  }, [refreshing]);

  useEffect(() => {
    if (view === 'settings') onRefreshQuota?.();
  }, [view, onRefreshQuota]);

  useEffect(() => {
    if (view !== 'settings' || !navigator.storage) return;
    let cancelled = false;
    void Promise.all([
      navigator.storage.persisted?.().catch(() => null) ?? null,
      navigator.storage.estimate?.().catch(() => null) ?? null,
    ]).then(([persisted, estimate]) => {
      if (cancelled) return;
      setDeviceStorage({
        persisted: persisted ?? null,
        usage: estimate?.usage,
        quota: estimate?.quota,
      });
    });
    return () => {
      cancelled = true;
    };
  }, [view]);

  useEffect(() => {
    const id = validationFocusId.current;
    if (!id) return;
    const target =
      document.getElementById(`${id}-unanswered`) ||
      document.getElementById(id);
    if (target instanceof HTMLElement) {
      target.scrollIntoView({ block: 'center' });
      target.focus({ preventScroll: true });
      validationFocusId.current = null;
    }
  }, [step, validationErrors]);

  useEffect(() => {
    // Repository reads also establish optimistic-write baselines. Defer them
    // while editing, even if autosave has completed, so a remote head cannot
    // become the baseline for an older on-screen draft.
    if (
      !ready ||
      loadVersion === remoteVersion ||
      view !== 'home' ||
      modal ||
      hasUnsavedInput()
    )
      return;
    readingRef.current = true;
    // inert drops focus; return it (e.g. to the search box) afterwards.
    refreshFocus.current = document.activeElement;
    setRefreshing(true);
    setLoadVersion(remoteVersion);
  }, [
    ready,
    loadVersion,
    remoteVersion,
    view,
    modal,
    saving,
    unsaved,
    queued,
    libraryWriting,
    opening,
  ]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [loaded, library] = await Promise.all([
          storage.loadLogs(),
          storage.loadContentLibrary(),
        ]);
        if (cancelled) return;
        logsRef.current = loaded;
        setLogs([...loaded]);
        setFollowUps(storage.loadFollowUps?.() ?? {});
        setLogsStorageBlocked(Boolean(loaded.blocked));
        if (loaded.error) setMessage(loaded.error);
        setLibraryState(library.state);
        setLibraryItems(mergeContentLibrary(DEFAULT_CONTENT, library.state));
        setLibraryStorageBlocked(Boolean(library.blocked));
        if (library.error) setLibraryError(library.error);
        setReady(true);
        setRefreshing(false);
        readingRef.current = false;
        setLoadError(false);
        notifyReady();
      } catch {
        if (!cancelled) {
          // Repository baselines may already be newer than this list, so a
          // failed reload must not leave the old list editable.
          setReady(false);
          setRefreshing(false);
          setLoadError(true);
          setMessage(
            '암호화 기록을 읽지 못했습니다. 원본을 보존하고 새로 불러오세요.',
          );
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [storage, loadVersion, loadAttempt]);

  useEffect(() => {
    const guard = (event: BeforeUnloadEvent) => {
      if (scheduledSave.current) void flushQueuedSave.current();
      if (
        pendingWrites.current ||
        scheduledSave.current ||
        unsavedRef.current ||
        libraryUnsavedRef.current ||
        formDirtyRef.current
      ) {
        event.preventDefault();
      }
    };
    window.addEventListener('beforeunload', guard);
    return () => window.removeEventListener('beforeunload', guard);
  }, []);

  useEffect(() => {
    // Mobile browsers may freeze or discard a hidden page without unload.
    const flushNow = () => {
      if (scheduledSave.current) void flushQueuedSave.current();
    };
    const visibility = () => {
      if (document.visibilityState === 'hidden') flushNow();
    };
    window.addEventListener('pagehide', flushNow);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      window.removeEventListener('pagehide', flushNow);
      document.removeEventListener('visibilitychange', visibility);
      flushNow();
    };
  }, []);

  useEffect(() => {
    if (!flushRef) return;
    const flush = () => flushQueuedSave.current();
    flushRef.current = flush;
    return () => {
      if (flushRef.current === flush) flushRef.current = null;
    };
  }, [flushRef]);

  useEffect(() => {
    if (typeof window === 'undefined' || !('serviceWorker' in navigator))
      return;
    if (!window.isSecureContext && window.location.hostname !== 'localhost')
      return;
    const configureOfflineCache = async () => {
      // Vite's module URLs and connection token change between edits/restarts.
      // A production cache on a dev origin can mix old CSS with new markup and
      // replay a stale HMR client. Retire only this app's worker/cache; records
      // and photos in localStorage must remain untouched.
      // A retired app address (lib/domain-move) is retired the same way: once
      // it serves the landing page, a cached app shell would replace it on
      // slow loads.
      const retiredAddress = movedAppOrigin(window.location.hostname) !== null;
      if (process.env.NODE_ENV !== 'production' || retiredAddress) {
        const isAppWorker = (worker: ServiceWorker | null) =>
          worker && new URL(worker.scriptURL).pathname === '/sw.js';
        const wasControlled = isAppWorker(navigator.serviceWorker.controller);
        const registrations = await navigator.serviceWorker.getRegistrations();
        await Promise.all(
          registrations
            .filter((registration) =>
              isAppWorker(
                registration.active ||
                  registration.waiting ||
                  registration.installing,
              ),
            )
            .map((registration) => registration.unregister()),
        );
        if ('caches' in window) {
          const keys = await caches.keys();
          await Promise.all(
            keys
              .filter((key) => key.startsWith('tbm-runtime-'))
              .map((key) => caches.delete(key)),
          );
        }
        // Reload once to release the old controller and request fresh assets.
        // Not on a retired address: the editor may already hold input, and the
        // unregistered worker stops controlling the page at the next visit.
        if (wasControlled && !retiredAddress) window.location.reload();
        return;
      }
      await navigator.serviceWorker.register('/sw.js', {
        updateViaCache: 'none',
      });
    };
    void configureOfflineCache().catch(() => undefined);
  }, []);

  // An action that finds no queued typing still waits for a write already in
  // flight (e.g. a double click), so its unsaved check sees the outcome.
  const inflightSave = useRef<Promise<boolean> | null>(null);
  const lastSaveError = useRef('');
  const persist = (
    nextLogs: TBMLog[],
    // null keeps the message an action just showed (e.g. a validation hint).
    notice: string | null = '기기에 암호화 저장됨',
  ): Promise<boolean> => {
    const write = writeLogs(nextLogs, notice);
    inflightSave.current = write;
    void write.finally(() => {
      if (inflightSave.current === write) inflightSave.current = null;
    });
    return write;
  };
  const writeLogs = async (
    nextLogs: TBMLog[],
    notice: string | null,
  ): Promise<boolean> => {
    // Every caller derives nextLogs from logsRef, which already holds queued
    // edits, so this write supersedes the pending timer.
    cancelScheduledSave();
    if (logsStorageBlocked) {
      unsavedRef.current = true;
      setUnsaved(true);
      notifyDirty();
      setMessage(
        '암호화 기록을 확인할 수 없어 저장을 중지했습니다. 백업을 보관하고 다시 불러오세요.',
      );
      return false;
    }
    const sequence = ++saveSequence.current;
    logsRef.current = nextLogs;
    setLogs([...nextLogs]);
    pendingWrites.current += 1;
    setSaving(pendingWrites.current);
    unsavedRef.current = true;
    setUnsaved(true);
    notifyDirty();
    try {
      const result = await storage.saveLogs(nextLogs);
      if (!result.ok) throw result.error;
      if (sequence === saveSequence.current) {
        unsavedRef.current = false;
        setUnsaved(false);
        const failure = lastSaveError.current;
        lastSaveError.current = '';
        if (notice !== null) setMessage(notice);
        else if (failure)
          setMessage((shown) => (shown === failure ? '' : shown));
      }
      return true;
    } catch (error) {
      const failure = saveFailureMessage(error);
      lastSaveError.current = failure;
      setMessage(failure);
      return false;
    } finally {
      pendingWrites.current -= 1;
      setSaving(pendingWrites.current);
      notifyDirty();
    }
  };
  function cancelScheduledSave() {
    const scheduled = scheduledSave.current;
    if (!scheduled) return;
    clearTimeout(scheduled.timer);
    scheduledSave.current = null;
    setQueued(false);
  }
  // Idle autosave clears stale notices like an immediate save did; flushes
  // triggered by an action keep whatever message that action shows.
  const flushScheduledSave = async (
    notice: string | null = null,
  ): Promise<boolean> =>
    scheduledSave.current
      ? persist(logsRef.current, notice)
      : (inflightSave.current ?? true);
  // Timers and window listeners outlive a render; always call the latest
  // closure so the current storage state and blocked flags apply.
  const flushQueuedSave = useRef(flushScheduledSave);
  useEffect(() => {
    flushQueuedSave.current = flushScheduledSave;
  });
  const scheduleSave = () => {
    const now = Date.now();
    const previous = scheduledSave.current;
    if (previous) clearTimeout(previous.timer);
    const since = previous?.since ?? now;
    const deadline = since + Math.max(autosaveDelayMs, AUTOSAVE_MAX_WAIT_MS);
    scheduledSave.current = {
      since,
      timer: setTimeout(
        () => void flushQueuedSave.current(''),
        Math.max(0, Math.min(autosaveDelayMs, deadline - now)),
      ),
    };
    if (!previous) {
      setQueued(true);
      notifyDirty();
    }
  };
  const showValidation = (errors: Record<string, string>) => {
    validationErrorsRef.current = errors;
    setValidationErrors(errors);
  };
  const dismissValidationNotice = () => {
    const shown = validationNotice.current;
    if (!shown) return;
    validationNotice.current = '';
    setMessage((text) => (text === shown ? '' : text));
  };
  const showValidationNotice = (text: string) => {
    validationNotice.current = text;
    setMessage(text);
  };
  // Drop the errors an edit has resolved. New problems wait for the next
  // check so a half-typed form is not flagged.
  const pruneValidation = (next: TBMLog) => {
    const shown = validationErrorsRef.current;
    const count = Object.keys(shown).length;
    if (!count) return;
    const still = {
      ...tbmErrors(next),
      ...(next.riskAssessmentDecision === 'yes' ? riskErrors(next) : {}),
    };
    const remaining = Object.fromEntries(
      Object.entries(shown).filter(([key]) => key in still),
    );
    if (Object.keys(remaining).length === count) return;
    showValidation(remaining);
    if (!Object.values(remaining).includes(validationNotice.current))
      dismissValidationNotice();
  };
  const setActive = (next: TBMLog | null) => {
    setExportedReport(null);
    // Field errors belong to the record on screen: keys such as endTime are
    // not record-specific and would otherwise mark the next record opened.
    if (next && next.id === currentRef.current?.id) pruneValidation(next);
    else {
      if (Object.keys(validationErrorsRef.current).length) showValidation({});
      dismissValidationNotice();
    }
    currentRef.current = next;
    setCurrent(next);
  };
  const preserveConflictCopies = async () => {
    if (
      !storage.saveConflictCopies ||
      pendingWrites.current ||
      completingRef.current
    )
      return;
    if (libraryUnsavedRef.current || formDirtyRef.current) {
      setMessage(
        '콘텐츠 편집을 저장하거나 변경을 취소한 뒤 기록 사본을 보존해 주세요.',
      );
      return;
    }
    // The copy is made from logsRef, which already holds queued typing. A
    // timer firing mid-copy would save the stale list over the new baseline.
    cancelScheduledSave();
    completingRef.current = true;
    pendingWrites.current += 1;
    setSaving(pendingWrites.current);
    notifyDirty();
    let committed = false;
    try {
      const result = await storage.saveConflictCopies(logsRef.current);
      committed = true;
      unsavedRef.current = false;
      setUnsaved(false);
      const [loaded, library] = await Promise.all([
        storage.loadLogs(),
        storage.loadContentLibrary(),
      ]);
      logsRef.current = loaded;
      setLogs([...loaded]);
      setLogsStorageBlocked(Boolean(loaded.blocked));
      setLibraryState(library.state);
      setLibraryItems(mergeContentLibrary(DEFAULT_CONTENT, library.state));
      setLibraryStorageBlocked(Boolean(library.blocked));
      setActive(null);
      setView('home');
      setMessage(
        result.count
          ? `화면의 변경 ${result.count}건을 새 초안으로 보존했습니다. 원래 기록도 유지됩니다.`
          : '삭제하려던 원래 기록을 유지하고 최신 저장 상태를 불러왔습니다.',
      );
    } catch (cause) {
      if (committed) {
        setLogsStorageBlocked(true);
        setMessage(
          '변경 사본은 기기에 암호화 저장됐습니다. 목록을 읽지 못했으므로 동기화·새로 불러오기를 실행해 주세요.',
        );
      } else {
        setMessage(
          cause instanceof Error
            ? cause.message
            : '사본을 저장하지 못했습니다. 화면 입력은 유지됩니다.',
        );
      }
    } finally {
      completingRef.current = false;
      pendingWrites.current -= 1;
      setSaving(pendingWrites.current);
      notifyDirty();
    }
  };
  const sameRecordValue = (left: unknown, right: unknown) => {
    if (Object.is(left, right)) return true;
    try {
      return JSON.stringify(left) === JSON.stringify(right);
    } catch {
      return false;
    }
  };
  const prepareUpdatedLog = (base: TBMLog, patch: Partial<TBMLog>) => {
    const changed = Object.keys(patch).some(
      (key) => !sameRecordValue(base[key], patch[key as keyof TBMLog]),
    );
    if (!changed) return null;
    let next: TBMLog = { ...base, ...patch, updatedAt: Date.now() };
    if (patch.tbmContents) next = syncLegacyProjection(next, patch.tbmContents);
    if (base.status === 'completed') {
      const completionHistory = Array.isArray(base.completionHistory)
        ? [...base.completionHistory]
        : [];
      if (base.completedAt)
        completionHistory.push({
          completedAt: base.completedAt,
          revision: Math.max(1, base.revision || 1),
        });
      next = {
        ...next,
        status: 'draft',
        // The prior completion is kept in history; a subsequent completion
        // receives a new timestamp rather than reusing the old one.
        completedAt: undefined,
        completionHistory,
      };
    }
    return next;
  };
  const logListWith = (next: TBMLog) =>
    logsRef.current.some((log) => log.id === next.id)
      ? logsRef.current.map((log) => (log.id === next.id ? next : log))
      : [next, ...logsRef.current];
  const update = async (
    patch: Partial<TBMLog>,
    // Routine autosave uses the persistent toolbar status. A success banner
    // above the editor would move the form after the first keystroke.
    notice = '',
    mode: UpdateMode = 'now',
  ): Promise<boolean> => {
    const base = currentRef.current;
    if (!base || completingRef.current) return false;
    const next = prepareUpdatedLog(base, patch);
    if (!next) return true;
    if (mode === 'typing' && !notice) {
      logsRef.current = logListWith(next);
      setActive(next);
      scheduleSave();
      return true;
    }
    const saved = persist(logListWith(next), notice);
    // Preserve the user's edit locally when storage fails, but a completed
    // record is now visibly draft/dirty rather than falsely shown as saved.
    setActive(next);
    return saved;
  };
  const begin = async (log?: TBMLog) => {
    if (readingRef.current) return;
    // A failed write already shows its cause; a generic hint would hide it.
    if (!(await flushScheduledSave())) return;
    if (hasUnsavedInput()) {
      setMessage(
        '사진 처리와 저장을 마치거나 콘텐츠 편집을 종료한 뒤 기록을 열어 주세요.',
      );
      return;
    }
    let selected: TBMLog;
    openingRef.current = true;
    setOpening(true);
    notifyDirty();
    try {
      selected = log ? cloneLog(await storage.hydrateLog(log)) : emptyLog();
      if (!log && signatureAccount) {
        // Use TBM chronology, not edit time: editing an old record must not
        // replace the most recent attendance selection.
        const previous = [...logsRef.current].sort(
          (a, b) =>
            b.date.localeCompare(a.date) ||
            b.time.localeCompare(a.time) ||
            b.createdAt - a.createdAt,
        )[0];
        const previousIds = new Set(previous?.employeeIds ?? []);
        const attendees = employees.filter(
          (employee) => employee.active && previousIds.has(employee.id),
        );
        selected.employeeIds = attendees.map((employee) => employee.id);
        selected.attendees = [...new Set(attendees.map((employee) => employee.name))];
      }
    } catch {
      setMessage(
        '사진을 불러오지 못했습니다. 연결을 확인한 뒤 다시 열어 주세요.',
      );
      return;
    } finally {
      openingRef.current = false;
      setOpening(false);
      notifyDirty();
    }
    setActive(selected);
    setStep(log?.status === 'completed' ? 'complete' : 'tbm');
    setView('edit');
    setMessage('');
  };
  const goHome = async () => {
    if (!(await flushScheduledSave())) return;
    if (hasUnsavedInput()) {
      setMessage(
        '사진 처리와 저장을 마치거나 콘텐츠 편집을 종료한 뒤 이동해 주세요.',
      );
      return;
    }
    try {
      await storage.flush();
    } catch {
      setMessage(
        '저장을 완료하지 못했습니다. 입력 내용을 보존하고 다시 시도해 주세요.',
      );
      return;
    }
    if (hasUnsavedInput()) {
      setMessage(
        '아직 저장되지 않은 내용이 있습니다. 저장 재시도 후 이동해 주세요.',
      );
      return;
    }
    setActive(null);
    setStep('tbm');
    setView('home');
    setModal(null);
  };
  // Record actions wait for an in-flight write before their unsaved check, so
  // a second tap would otherwise pass once the first write finishes and
  // duplicate or re-delete. One record action runs at a time.
  const recordActionRef = useRef(false);
  const exclusiveRecordAction =
    <A extends unknown[]>(action: (...args: A) => Promise<void>) =>
    async (...args: A) => {
      if (recordActionRef.current) return;
      recordActionRef.current = true;
      try {
        await action(...args);
      } finally {
        recordActionRef.current = false;
      }
    };
  const removeLog = exclusiveRecordAction(async (id: string) => {
    if (!(await flushScheduledSave())) return;
    if (hasUnsavedInput()) {
      setMessage('사진 처리와 저장을 마친 뒤 삭제해 주세요.');
      return;
    }
    if (
      !window.confirm(
        '이 기록을 목록에서 삭제할까요? 암호화된 이전 버전은 보관됩니다.',
      )
    )
      return;
    const saved = await persist(
      logsRef.current.filter((log) => log.id !== id),
      '기록을 삭제했습니다.',
    );
    if (saved && currentRef.current?.id === id) await goHome();
  });
  const duplicateLog = exclusiveRecordAction(async (log: TBMLog) => {
    if (!(await flushScheduledSave())) return;
    if (hasUnsavedInput()) {
      setMessage('사진 처리와 저장을 마친 뒤 복제해 주세요.');
      return;
    }
    const now = Date.now();
    let copy: TBMLog;
    try {
      copy = cloneLog(await storage.hydrateLog(log));
    } catch {
      setMessage(
        '복제할 기록의 사진을 불러오지 못했습니다. 연결을 확인하고 재시도해 주세요.',
      );
      return;
    }
    // A copy starts today's TBM: yesterday's date, photos, confirmations and
    // completion history must not carry over as if they were re-checked.
    const fresh = emptyLog();
    const entries = (copy.tbmContents ?? []).map((entry) => ({
      ...entry,
      responses: Object.fromEntries(
        Object.entries(entry.responses).map(([key, value]) => [
          key,
          typeof value === 'boolean' ? null : value,
        ]),
      ),
    }));
    const { completionHistory: _completionHistory, ...rest } = copy;
    // Departed employees cannot receive signature requests or be unselected
    // in the picker, so they do not carry over.
    const inactive = employees.filter(
      (employee) =>
        !employee.active && (copy.employeeIds ?? []).includes(employee.id),
    );
    const duplicate = syncLegacyProjection(
      {
        ...rest,
        ...(copy.employeeIds && employees.length
          ? {
              employeeIds: copy.employeeIds.filter(
                (id) => !inactive.some((employee) => employee.id === id),
              ),
              attendees: (copy.attendees ?? []).filter(
                (name) => !inactive.some((employee) => employee.name === name),
              ),
            }
          : {}),
        id: fresh.id,
        date: fresh.date,
        time: fresh.time,
        endTime: undefined,
        photos: [],
        hazards: (copy.hazards ?? []).map((hazard) => ({
          ...hazard,
          status: '미조치' as const,
          assignee: undefined,
          dueDate: undefined,
        })),
        status: 'draft' as const,
        riskAssessmentDecision: 'unanswered' as RiskDecision,
        riskAssessment: false,
        revision: 1,
        completedAt: undefined,
        createdAt: now,
        updatedAt: now,
      },
      entries,
    );
    const nextLogs = [duplicate, ...logsRef.current];
    const copied = await persist(
      nextLogs,
      '오늘 날짜로 복제했습니다. 사진과 확인 항목은 새로 입력해 주세요.',
    );
    if (!copied) return;
    setActive(duplicate);
    setView('edit');
    setStep('tbm');
  });
  const updateText = (
    key: string,
    value: string,
    mode: UpdateMode = 'typing',
  ) => void update({ [key]: value } as Partial<TBMLog>, '', mode);
  const updateHazard = (
    index: number,
    patch: Partial<Hazard>,
    mode: UpdateMode = 'now',
  ) => {
    const base = currentRef.current;
    if (!base) return;
    const hazards = [...(base.hazards ?? [])];
    if (!hazards[index]) return;
    hazards[index] = { ...hazards[index], ...patch };
    void update({ hazards }, '', mode);
  };
  const updatePhoto = (
    index: number,
    patch: Partial<Photo>,
    mode: UpdateMode = 'now',
  ) => {
    const base = currentRef.current;
    if (!base) return;
    const photos = [...(base.photos ?? [])];
    if (!photos[index]) return;
    photos[index] = { ...photos[index], ...patch };
    void update({ photos }, '', mode);
  };
  const photoAdd = async (
    files: FileList | null,
    source: '카메라' | '갤러리',
  ) => {
    if (!files || !currentRef.current) return;
    const targetId = currentRef.current.id;
    pendingWrites.current += 1;
    setSaving(pendingWrites.current);
    notifyDirty();
    const processed: Photo[] = [];
    for (const file of Array.from(files)) {
      try {
        processed.push(await processImage(file, source));
      } catch (error) {
        setMessage(
          `${file.name}: ${error instanceof Error ? error.message : '사진을 처리하지 못했습니다.'}`,
        );
      }
    }
    const latest = currentRef.current;
    if (latest?.id === targetId && processed.length)
      await update({ photos: [...processed, ...(latest.photos ?? [])] });
    else for (const photo of processed) URL.revokeObjectURL(photo.dataUrl);
    pendingWrites.current -= 1;
    setSaving(pendingWrites.current);
    notifyDirty();
  };

  const openLibrary = () => {
    if (!currentRef.current) return;
    captureModalInvoker();
    const entries = (currentRef.current.tbmContents ?? []).map((entry) => ({
      ...entry,
      snapshot: cloneSnapshot(entry.snapshot),
      responses: { ...entry.responses },
    }));
    setDraftEntries(entries);
    setDraftSelectedIds(
      entries.filter((entry) => entry.selected).map((entry) => entry.contentId),
    );
    setModal('library');
  };
  const closeLibrary = () => {
    setModal(null);
  };
  const closeRiskModal = () => {
    // Dismissing the question does not make a decision. Keep the user on the
    // TBM page so a deliberate 예/아니오 choice is still required later.
    setModal(null);
    setStep('tbm');
  };
  const closeContentForm = () => {
    if (libraryWriteBusyRef.current) return;
    if (
      formDirtyRef.current &&
      !window.confirm('저장하지 않은 콘텐츠 편집을 취소할까요?')
    )
      return;
    formDirtyRef.current = false;
    if (libraryRetryFromForm.current) {
      libraryUnsavedRef.current = null;
      libraryRetryFromForm.current = false;
      if (!hasUnsavedInput()) storage.acknowledgeDiscardedWrite?.();
    }
    notifyDirty();
    setModal(null);
    setContentForm(null);
    setContentFormError('');
  };
  const closeDeleteDialog = () => {
    if (libraryWriteBusyRef.current) return;
    setDeleteTarget(null);
    setModal(null);
  };
  const toggleDraftContent = (item: ContentItem) => {
    const selected = draftSelectedIds.includes(item.id);
    setDraftSelectedIds((ids) =>
      selected ? ids.filter((id) => id !== item.id) : [...ids, item.id],
    );
    setDraftEntries((entries) => {
      const found = entries.find((entry) => entry.contentId === item.id);
      if (found)
        return entries.map((entry) =>
          entry.contentId === item.id
            ? { ...entry, selected: !selected }
            : entry,
        );
      const snapshot = snapshotFor(item);
      return [
        ...entries,
        {
          id: makeId(),
          contentId: item.id,
          selected: true,
          selectedAt: Date.now(),
          snapshot,
          responses: getDefaultContentResponses(item),
        },
      ];
    });
  };
  const applyDraftContents = () => {
    const base = currentRef.current;
    if (!base) return;
    const selectedSet = new Set(draftSelectedIds);
    const byId = new Map(draftEntries.map((entry) => [entry.contentId, entry]));
    for (const contentId of draftSelectedIds) {
      if (byId.has(contentId)) continue;
      const item = libraryItems.find((candidate) => candidate.id === contentId);
      if (!item) continue;
      byId.set(contentId, {
        id: makeId(),
        contentId,
        selected: true,
        selectedAt: Date.now(),
        snapshot: snapshotFor(item),
        responses: getDefaultContentResponses(item),
      });
    }
    const selectedEntries = draftSelectedIds
      .map((contentId) => byId.get(contentId))
      .filter((entry): entry is TBMContentEntry => Boolean(entry))
      .map((entry) => ({
        ...entry,
        selected: true,
        snapshot: cloneSnapshot(entry.snapshot),
        responses: { ...entry.responses },
      }));
    const unselectedEntries = [...byId.values()]
      .filter((entry) => !selectedSet.has(entry.contentId))
      .map((entry) => ({
        ...entry,
        selected: false,
        snapshot: cloneSnapshot(entry.snapshot),
        responses: { ...entry.responses },
      }));
    const entries = [...selectedEntries, ...unselectedEntries];
    const next = syncLegacyProjection({ ...base }, entries);
    void update(
      {
        tbmContents: next.tbmContents,
        selectedContentIds: next.selectedContentIds,
        contentSnapshots: next.contentSnapshots,
        checklist: next.checklist,
        topic: next.topic,
        keyPoints: next.keyPoints,
        procedureChanges: next.procedureChanges,
        incidents: next.incidents,
        comments: next.comments,
        understanding: next.understanding,
        exercise: next.exercise,
      },
      'TBM 수행내용을 저장했습니다.',
    );
    closeLibrary();
  };
  const updateEntryResponse = (
    entryId: string,
    fieldId: string,
    value: ContentFieldValue,
    mode: UpdateMode = 'now',
  ) => {
    const base = currentRef.current;
    if (!base) return;
    const entries = (base.tbmContents ?? []).map((entry) =>
      entry.id === entryId
        ? { ...entry, responses: { ...entry.responses, [fieldId]: value } }
        : entry,
    );
    const next = syncLegacyProjection({ ...base }, entries);
    void update(
      {
        tbmContents: next.tbmContents,
        selectedContentIds: next.selectedContentIds,
        contentSnapshots: next.contentSnapshots,
        checklist: next.checklist,
        topic: next.topic,
        keyPoints: next.keyPoints,
        procedureChanges: next.procedureChanges,
        incidents: next.incidents,
        comments: next.comments,
        understanding: next.understanding,
        exercise: next.exercise,
      },
      '',
      mode,
    );
  };

  const tbmErrors = (active: TBMLog) => {
    const errors: Record<string, string> = {};
    for (const [key, label] of META_FIELDS)
      if (!String(active[key] ?? '').trim())
        errors[key] = `${label}을(를) 입력해 주세요.`;
    if (
      typeof active.endTime === 'string' &&
      active.endTime &&
      minutesBetween(active.time, active.endTime) === null
    )
      errors.endTime =
        '종료 시간을 확인해 주세요. 시작 시간 이후 4시간 이내여야 합니다.';
    const selectedEntries = (active.tbmContents ?? []).filter(
      (entry) => entry.selected,
    );
    if (!selectedEntries.length)
      errors.contents = '오늘 TBM 수행내용을 하나 이상 선택해 주세요.';
    for (const entry of selectedEntries) {
      for (const definition of entry.snapshot.fields ?? []) {
        const value = entry.responses[definition.id];
        const missing =
          definition.required &&
          (definition.type === 'boolean'
            ? typeof value !== 'boolean'
            : !String(value ?? '').trim());
        if (missing)
          errors[`content-${entry.id}-${definition.id}`] =
            `${definition.label}을(를) 입력해 주세요.`;
      }
    }
    return errors;
  };
  const validateTBM = () => {
    const active = currentRef.current;
    if (!active) return false;
    const errors = tbmErrors(active);
    const firstKey = Object.keys(errors)[0];
    if (firstKey) {
      validationFocusId.current =
        firstKey === 'contents'
          ? 'tbm-content-picker'
          : firstKey.startsWith('content-')
            ? firstKey
            : `tbm-${firstKey}`;
    }
    showValidation(errors);
    if (firstKey) {
      showValidationNotice(errors[firstKey]);
      setStep('tbm');
      return false;
    }
    dismissValidationNotice();
    return true;
  };
  const riskErrors = (active: TBMLog) => {
    const errors: Record<string, string> = {};
    // "실시" with no hazards would print an assessment with no content.
    if (!(active.hazards ?? []).length)
      errors['risk-add'] =
        '위험성평가를 실시한 경우 위험요인을 하나 이상 입력해 주세요. 실시하지 않았다면 TBM일지에서 선택을 바꿔 주세요.';
    for (const hazard of active.hazards ?? []) {
      if (!hazard.name.trim())
        errors[`risk-${hazard.id}-name`] = '위험요인을 입력해 주세요.';
      if (!hazard.control.trim())
        errors[`risk-${hazard.id}-control`] = '통제대책을 입력해 주세요.';
      // An uncontrolled high risk may be recorded, but not left unowned.
      if (needsActionPlan(hazard)) {
        if (!String(hazard.assignee ?? '').trim())
          errors[`risk-${hazard.id}-assignee`] =
            '조치되지 않은 높은 위험은 조치 담당자를 입력해 주세요.';
        if (!String(hazard.dueDate ?? '').trim())
          errors[`risk-${hazard.id}-dueDate`] =
            '조치되지 않은 높은 위험은 조치 기한을 입력해 주세요.';
      }
    }
    return errors;
  };
  const validateRisk = () => {
    const active = currentRef.current;
    if (!active) return false;
    const errors = riskErrors(active);
    showValidation(errors);
    const firstKey = Object.keys(errors)[0];
    if (firstKey) {
      validationFocusId.current = firstKey;
      showValidationNotice(errors[firstKey]);
      setStep('risk');
      return false;
    }
    dismissValidationNotice();
    return true;
  };
  const navigateStep = (target: EditorStep) => {
    if (completingRef.current || exportingRef.current || sharingRef.current)
      return;
    void flushScheduledSave();
    // A validation hint points at a field on the step being left.
    if (target !== step) dismissValidationNotice();
    setStep(target);
  };
  const goNext = () => {
    void flushScheduledSave();
    if (step === 'tbm') {
      if (!validateTBM()) return;
      captureModalInvoker();
      setModal('risk');
      return;
    }
    if (step === 'risk') {
      if (!validateRisk()) return;
      setStep('complete');
      return;
    }
  };
  const chooseRisk = async (decision: RiskDecision) => {
    const base = currentRef.current;
    if (!base) return;
    const patch: Partial<TBMLog> =
      decision === 'yes'
        ? { riskAssessmentDecision: 'yes', riskAssessment: true }
        : { riskAssessmentDecision: 'no', riskAssessment: false };
    const next = prepareUpdatedLog(base, patch);
    if (
      next &&
      !(await persist(logListWith(next), '위험성평가 선택을 저장했습니다.'))
    )
      return;
    if (next) setActive(next);
    setModal(null);
    setStep(decision === 'yes' ? 'risk' : 'complete');
  };
  const complete = async () => {
    if (completingRef.current || exportingRef.current || sharingRef.current)
      return;
    await flushScheduledSave();
    if (pendingWrites.current) {
      setMessage('암호화 저장이 끝나면 다시 완료해 주세요.');
      return;
    }
    const active = currentRef.current;
    if (!active) return;
    if (active.status === 'completed' && active.completedAt) {
      setMessage('이미 작성완료로 저장된 기록입니다.');
      return;
    }
    if (!validateTBM()) return;
    if (active.riskAssessmentDecision === 'unanswered') {
      captureModalInvoker();
      setModal('risk');
      return;
    }
    if (active.riskAssessmentDecision === 'yes' && !validateRisk()) return;
    const now = Date.now();
    const next = completeLog(active, now);
    if (!next) return;
    const open = openHazards(next).length;
    completingRef.current = true;
    setCompleting(true);
    let completed = false;
    try {
      completed = await persist(
        logListWith(next),
        open
          ? `작성완료로 저장했습니다. 조치가 끝나지 않은 위험요인 ${open}건은 대시보드 조치 현황에서 추적합니다.`
          : '작성완료로 저장했습니다. PDF를 내보낼 수 있습니다.',
      );
    } finally {
      completingRef.current = false;
      setCompleting(false);
    }
    if (completed) {
      setActive(next);
      setStep('complete');
      return;
    }
    // Do not expose a completion state that was not written. The current
    // revision remains unchanged and the user can retry after resolving the
    // storage problem.
    logsRef.current = logListWith(active);
    setLogs([...logsRef.current]);
    setActive(
      active.status === 'draft'
        ? active
        : { ...active, status: 'draft', completedAt: undefined },
    );
  };
  const exportPdf = async () => {
    if (exportingRef.current || sharingRef.current || completingRef.current)
      return;
    if (!(await flushScheduledSave())) return;
    if (pendingWrites.current || unsavedRef.current) {
      setMessage('기록 저장을 마친 뒤 PDF를 내보내 주세요.');
      return;
    }
    const active = currentRef.current;
    if (!active || !reportRef.current) {
      setMessage('작성완료 미리보기를 먼저 열어 주세요.');
      return;
    }
    if (signatureAccount && (!signatureEvidence || signatureEvidence.logId!==active.id || signatureEvidence.updatedAt!==active.updatedAt)) {
      setMessage('서명 상태 조회와 서버 동기화를 마친 뒤 PDF를 내보내 주세요.');
      return;
    }
    exportingRef.current = true;
    setExporting(true);
    setMessage('PDF를 만들고 있습니다. 잠시 기다려 주세요.');
    notifyDirty();
    try {
      const file = await exportReport(reportRef.current, active);
      setPdfReloadRequired(false);
      setExportedReport({ log: active, file });
      setMessage(`${file.name} 다운로드를 시작했습니다.`);
    } catch (error) {
      if (error instanceof Error && error.name === 'PDFToolsLoadError')
        setPdfReloadRequired(true);
      setMessage(
        error instanceof Error ? error.message : 'PDF를 만들지 못했습니다.',
      );
    } finally {
      exportingRef.current = false;
      setExporting(false);
      notifyDirty();
    }
  };
  const sharePdf = async () => {
    if (
      !exportedReport ||
      exportedReport.log !== currentRef.current ||
      sharingRef.current
    )
      return;
    sharingRef.current = true;
    setSharing(true);
    notifyDirty();
    try {
      const shared = await shareReport(exportedReport.file);
      setMessage(shared ? 'PDF를 공유했습니다.' : 'PDF 공유를 취소했습니다.');
    } catch {
      setMessage(
        'PDF를 공유하지 못했습니다. 다운로드한 PDF 파일을 이용해 주세요.',
      );
    } finally {
      sharingRef.current = false;
      setSharing(false);
      notifyDirty();
    }
  };

  const filteredContent = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    return libraryItems.filter(
      (item) =>
        (category === '전체' || item.category === category) &&
        (!normalized ||
          `${item.title} ${item.summary} ${item.category} ${item.presetLabel ?? ''}`
            .toLowerCase()
            .includes(normalized)),
    );
  }, [category, libraryItems, query]);
  const hiddenBuiltinItems = useMemo(
    () =>
      DEFAULT_CONTENT.filter((item) =>
        libraryState.hiddenDefaultIds.includes(item.id),
      ),
    [libraryState.hiddenDefaultIds],
  );

  const persistLibrary = async (
    next: ContentLibraryState,
    notice: string,
    fromForm = false,
    asConflictCopy = false,
  ): Promise<boolean> => {
    if (libraryWriteBusyRef.current) {
      setMessage('콘텐츠 저장이 진행 중입니다. 완료 후 다시 실행해 주세요.');
      return false;
    }
    if (
      libraryUnsavedRef.current &&
      next !== libraryUnsavedRef.current &&
      !(fromForm && libraryRetryFromForm.current)
    ) {
      setMessage(
        '먼저 저장에 실패한 콘텐츠 변경을 재시도하거나 취소해 주세요.',
      );
      return false;
    }
    if (libraryStorageBlocked) {
      setLibraryError(
        '콘텐츠 라이브러리를 안전하게 읽을 수 없어 원본을 보존하고 있습니다. 백업을 보관한 뒤 관리자에게 복구를 요청해 주세요.',
      );
      return false;
    }
    libraryWriteBusyRef.current = true;
    setLibraryWriting(true);
    pendingWrites.current += 1;
    setSaving(pendingWrites.current);
    libraryUnsavedRef.current = next;
    libraryRetryFromForm.current = fromForm;
    notifyDirty();
    try {
      let savedState = next;
      if (asConflictCopy) {
        if (!storage.saveLibraryConflictCopy)
          throw new Error('콘텐츠 사본 저장을 지원하지 않습니다.');
        await storage.saveLibraryConflictCopy(next);
        savedState = (await storage.loadContentLibrary()).state;
      } else {
        const result = await storage.saveContentLibrary(next);
        if (!result.ok) throw result.error;
      }
      libraryUnsavedRef.current = null;
      libraryRetryFromForm.current = false;
      setLibraryState(savedState);
      setLibraryItems(mergeContentLibrary(DEFAULT_CONTENT, savedState));
      setLibraryError('');
      setMessage(
        asConflictCopy
          ? '콘텐츠 입력을 별도 암호화 사본으로 보존했습니다. 백업·기록 이력에서 콘텐츠 충돌 사본을 열 수 있습니다.'
          : notice,
      );
      return true;
    } catch {
      setLibraryError(
        '콘텐츠를 저장하지 못했습니다. 편집 내용을 보존하고 저장을 재시도해 주세요.',
      );
      return false;
    } finally {
      libraryWriteBusyRef.current = false;
      setLibraryWriting(false);
      pendingWrites.current -= 1;
      setSaving(pendingWrites.current);
      notifyDirty();
    }
  };
  const openContentForm = (item?: ContentItem) => {
    if (libraryUnsavedRef.current || libraryWriteBusyRef.current) {
      setMessage('진행 중인 콘텐츠 변경을 저장하거나 취소한 뒤 편집해 주세요.');
      return;
    }
    formDirtyRef.current = false;
    notifyDirty();
    captureModalInvoker();
    setEditingContentId(item?.id ?? null);
    setContentForm(
      item
        ? cloneContentItem(item)
        : {
            id: makeId(),
            category: '기타',
            title: '',
            summary: '',
            reviewDate: '',
            version: '1.0',
            sourceOrg: '',
            sourceTitle: '',
            sourceUrl: '',
            disclaimer: '',
            origin: 'custom',
            fields: [],
          },
    );
    setContentFormError('');
    setModal('content-form');
  };
  const updateForm = (patch: Partial<ContentItem>) => {
    if (libraryWriteBusyRef.current) return;
    formDirtyRef.current = true;
    notifyDirty();
    setContentForm((form) => (form ? { ...form, ...patch } : form));
  };
  const updateFormField = (
    index: number,
    patch: Partial<ContentFieldDefinition>,
  ) => {
    if (libraryWriteBusyRef.current) return;
    formDirtyRef.current = true;
    notifyDirty();
    setContentForm((form) =>
      form
        ? {
            ...form,
            fields: (form.fields ?? []).map((field, fieldIndex) =>
              fieldIndex === index ? { ...field, ...patch } : field,
            ),
          }
        : form,
    );
  };
  const saveContentFormAction = async (asConflictCopy = false) => {
    const form = contentForm;
    if (!form) return;
    const title = form.title.trim();
    const summary = form.summary.trim();
    const sourceUrl = form.sourceUrl.trim();
    if (
      title.length < 1 ||
      title.length > 120 ||
      summary.length < 1 ||
      summary.length > 1000 ||
      !form.category
    ) {
      setContentFormError('제목·요약·카테고리를 입력해 주세요.');
      return;
    }
    if (sourceUrl && !/^https?:\/\//i.test(sourceUrl)) {
      setContentFormError('공식 출처 URL은 http 또는 https로 입력해 주세요.');
      return;
    }
    if (form.reviewDate && !/^\d{4}\.\d{2}$/.test(form.reviewDate.trim())) {
      setContentFormError('검토일은 YYYY.MM 형식으로 입력해 주세요.');
      return;
    }
    const usedFieldIds = new Set<string>();
    const fields = (form.fields ?? []).map((field, index) => {
      const id = field.id.trim() || makeUniqueFieldId(usedFieldIds);
      usedFieldIds.add(id);
      return {
        ...field,
        id,
        label: field.label.trim(),
        order: index,
        options:
          field.type === 'select'
            ? (field.options ?? [])
                .map((option) => option.trim())
                .filter(Boolean)
            : undefined,
      };
    });
    if (
      fields.some((field) => !field.label || field.label.length > 80) ||
      new Set(fields.map((field) => field.label)).size !== fields.length ||
      fields.length > 20 ||
      fields.some((field) => field.type === 'select' && !field.options?.length)
    ) {
      setContentFormError(
        '필드 라벨(중복·80자 이하)과 선택지(최소 1개)를 확인해 주세요.',
      );
      return;
    }
    const now = Date.now();
    const normalized: ContentItem = {
      ...form,
      id: form.id || makeId(),
      title,
      summary,
      sourceOrg: form.sourceOrg.trim(),
      sourceTitle: form.sourceTitle.trim(),
      sourceUrl,
      reviewDate: form.reviewDate.trim(),
      version: form.version.trim() || '1.0',
      disclaimer: form.disclaimer.trim(),
      fields,
      origin: form.origin === 'builtin' ? 'builtin' : 'custom',
      createdAt: form.createdAt ?? now,
      updatedAt: now,
    };
    if (new Set(fields.map((field) => field.id)).size !== fields.length) {
      setContentFormError('필드 ID가 중복되지 않도록 확인해 주세요.');
      return;
    }
    const saved =
      editingContentId && normalized.origin === 'builtin'
        ? persistLibrary(
            {
              ...libraryState,
              overrides: {
                ...libraryState.overrides,
                [normalized.id]: normalized,
              },
            },
            '기본 콘텐츠를 수정했습니다.',
            true,
            asConflictCopy,
          )
        : editingContentId
          ? persistLibrary(
              {
                ...libraryState,
                customItems: libraryState.customItems.map((item) =>
                  item.id === normalized.id ? normalized : item,
                ),
              },
              '콘텐츠를 수정했습니다.',
              true,
              asConflictCopy,
            )
          : persistLibrary(
              {
                ...libraryState,
                customItems: [...libraryState.customItems, normalized],
              },
              '콘텐츠를 추가했습니다.',
              true,
              asConflictCopy,
            );
    if (!(await saved)) return;
    formDirtyRef.current = false;
    notifyDirty();
    setModal(null);
    setContentForm(null);
    setContentFormError('');
  };
  const deleteContent = async () => {
    const item = deleteTarget;
    if (!item) return;
    const saved =
      item.origin === 'builtin'
        ? persistLibrary(
            {
              ...libraryState,
              hiddenDefaultIds: [
                ...new Set([...libraryState.hiddenDefaultIds, item.id]),
              ],
            },
            '기본 콘텐츠를 숨겼습니다.',
          )
        : persistLibrary(
            {
              ...libraryState,
              customItems: libraryState.customItems.filter(
                (candidate) => candidate.id !== item.id,
              ),
            },
            '콘텐츠를 삭제했습니다.',
          );
    if (!(await saved)) return;
    setDeleteTarget(null);
    setModal(null);
  };
  const restoreBuiltin = (item: ContentItem) =>
    void persistLibrary(
      {
        ...libraryState,
        hiddenDefaultIds: libraryState.hiddenDefaultIds.filter(
          (id) => id !== item.id,
        ),
      },
      '기본 콘텐츠를 복구했습니다.',
    );

  const siteOptions = useMemo(
    () =>
      [...new Set(logs.map((log) => log.site.trim()).filter(Boolean))].sort(
        (a, b) => a.localeCompare(b, 'ko'),
      ),
    [logs],
  );
  // The attendee list is derived from the encrypted log vault itself, so it
  // needs no separate store and never leaves names in plaintext browser storage.
  const currentLogId = current?.id;
  const pastAttendees = useMemo(
    () => [
      ...new Set(
        [...logs]
          .filter((log) => log.id !== currentLogId)
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .flatMap((log) => (log.attendees ?? []).map((name) => name.trim()))
          .filter(Boolean),
      ),
    ],
    [logs, currentLogId],
  );
  const addAttendee = (name: string) => {
    const attendees = currentRef.current?.attendees ?? [];
    if (attendees.includes(name)) return;
    void update({ attendees: [...attendees, name] });
  };
  const filteredLogs = useMemo(() => {
    const query = recordQuery.trim().toLowerCase();
    const today = new Date();
    const from =
      recordPeriod === 'week'
        ? localDate(new Date(today.getFullYear(), today.getMonth(), today.getDate() - 6))
        : recordPeriod === 'month'
          ? `${localDate(today).slice(0, 7)}-01`
          : recordPeriod === 'custom'
            ? recordFrom
            : '';
    const to =
      recordPeriod === 'custom'
        ? recordTo
        : recordPeriod === 'all'
          ? ''
          : localDate(today);
    return logs
      .filter(
        (log) =>
          (recordFilter === 'all' ||
            (recordFilter === 'completed'
              ? log.status === 'completed'
              : log.status !== 'completed')) &&
          (!recordSite || log.site.trim() === recordSite) &&
          (!from || log.date >= from) &&
          (!to || log.date <= to) &&
          (!query ||
            [
              log.site,
              log.place,
              log.work,
              log.leader,
              log.description,
              ...(log.attendees ?? []),
              ...(log.riskAssessmentDecision === 'yes' ? (log.hazards ?? []) : []).map(
                (hazard) => hazard.name,
              ),
            ]
              .join(' ')
              .toLowerCase()
              .includes(query)),
      )
      .sort(
        (a, b) =>
          b.date.localeCompare(a.date) ||
          b.time.localeCompare(a.time) ||
          b.createdAt - a.createdAt,
      );
  }, [logs, recordFilter, recordQuery, recordPeriod, recordFrom, recordTo, recordSite]);
  const narrowed = Boolean(recordQuery.trim() || recordPeriod !== 'all' || recordSite);
  // Hazards from risk assessments with their latest follow-up applied.
  const actionItems = useMemo(() => {
    const today = localDate(new Date());
    // A new draft is still worked on in the risk step. A record that was
    // completed stays tracked while it is edited, or reopening it would hide
    // its open hazards.
    return logs
      .filter((log) => wasCompleted(log) && log.riskAssessmentDecision === 'yes')
      .flatMap((log) =>
        (log.hazards ?? []).map((hazard) => {
          const followUp = followUps[log.id]?.[hazard.id];
          const effective = {
            status: followUp?.status ?? hazard.status,
            assignee: followUp?.assignee ?? hazard.assignee ?? '',
            dueDate: followUp?.dueDate ?? hazard.dueDate ?? '',
            resolvedAt: followUp?.resolvedAt ?? '',
            note: followUp?.note ?? '',
          };
          return {
            key: `${log.id}:${hazard.id}`,
            log,
            hazard,
            ...effective,
            editing: log.status !== 'completed',
            overdue: effective.status !== '완료' && Boolean(effective.dueDate) && effective.dueDate < today,
          };
        }),
      )
      .filter((item) => item.status !== '완료')
      .sort(
        (a, b) =>
          Number(b.overdue) - Number(a.overdue) ||
          (a.dueDate || '9999').localeCompare(b.dueDate || '9999') ||
          b.log.date.localeCompare(a.log.date),
      );
  }, [logs, followUps]);
  const saveAction = async (item: (typeof actionItems)[number], patch: Partial<HazardFollowUp>) => {
    if (!storage.saveFollowUp) return;
    const draft = followUpDrafts[item.key] ?? {};
    const next: HazardFollowUp = {
      status: item.status,
      assignee: item.assignee,
      dueDate: item.dueDate,
      resolvedAt: item.resolvedAt,
      note: item.note,
      ...draft,
      ...patch,
      updatedAt: Date.now(),
    };
    if (next.status === '완료' && !next.resolvedAt) next.resolvedAt = localDate(new Date());
    const result = await storage.saveFollowUp(item.log.id, item.hazard.id, next);
    if (!result.ok) {
      setMessage('조치 현황을 저장하지 못했습니다. 잠시 후 다시 시도해 주세요.');
      return;
    }
    setFollowUps(storage.loadFollowUps?.() ?? {});
    setFollowUpDrafts(({ [item.key]: _saved, ...rest }) => rest);
    setMessage(next.status === '완료' ? '조치 완료로 기록했습니다.' : '조치 현황을 저장했습니다.');
  };
  const exportRecordsCsv = () => {
    if (!window.confirm('암호화되지 않은 CSV 파일이 기기에 저장됩니다. 내보낼까요?')) return;
    downloadCsv(`TBM_기록_${localDate(new Date()).replaceAll('-', '')}.csv`, [
      ['날짜', '시작', '종료', '소요(분)', '현장', '장소', '작업', '리더', '참석자 수', '참석자', 'TBM 내용', '위험성평가', '위험요인', '상태', '작성완료 시각', '기록번호'],
      ...filteredLogs.map((log) => [
        log.date,
        log.time,
        typeof log.endTime === 'string' ? log.endTime : '',
        minutesBetween(log.time, typeof log.endTime === 'string' ? log.endTime : undefined) ?? '',
        log.site,
        log.place,
        log.work,
        log.leader,
        (log.attendees ?? []).length,
        (log.attendees ?? []).join(', '),
        (log.tbmContents ?? [])
          .filter((entry) => entry.selected)
          .map((entry) => entry.snapshot.presetLabel || entry.snapshot.title)
          .join(', '),
        log.riskAssessmentDecision === 'yes' ? '실시' : log.riskAssessmentDecision === 'no' ? '미실시' : '',
        (log.riskAssessmentDecision === 'yes' ? (log.hazards ?? []) : [])
          .map((hazard) => {
            const followUp =
              log.status === 'completed' ? followUps[log.id]?.[hazard.id] : undefined;
            const assignee = followUp?.assignee ?? hazard.assignee;
            return `${hazard.name}(${hazard.level}) 대책:${hazard.control} 조치:${followUp?.status ?? hazard.status}${assignee ? ` 담당:${assignee}` : ''}`;
          })
          .join(' / '),
        log.status === 'completed' ? '작성완료' : '작성 중',
        log.completedAt ? reportDateTime(log.completedAt) : '',
        // The full ID keeps Excel from reading a short hex prefix as a number.
        log.id,
      ]),
    ]);
  };
  const exportAttendanceCsv = () => {
    if (!window.confirm('암호화되지 않은 CSV 파일이 기기에 저장됩니다. 내보낼까요?')) return;
    const totals = new Map<string, { count: number; minutes: number; untimed: number }>();
    for (const log of filteredLogs) {
      const minutes = minutesBetween(log.time, typeof log.endTime === 'string' ? log.endTime : undefined);
      for (const name of new Set(log.attendees ?? [])) {
        const total = totals.get(name) ?? { count: 0, minutes: 0, untimed: 0 };
        total.count += 1;
        if (minutes === null) total.untimed += 1;
        else total.minutes += minutes;
        totals.set(name, total);
      }
    }
    downloadCsv(`TBM_참석자별_${localDate(new Date()).replaceAll('-', '')}.csv`, [
      ['성명', '참석 횟수', '참석 시간(분)', '종료 시간 미기록 횟수'],
      ...[...totals.entries()]
        .sort(([a], [b]) => a.localeCompare(b, 'ko'))
        .map(([name, total]) => [name, total.count, total.minutes, total.untimed]),
    ]);
  };

  const renderHome = () => {
    const completedCount = logs.filter(
      (log) => log.status === 'completed',
    ).length;
    const visibleLogs = filteredLogs;
    const shownLogs = visibleLogs.slice(0, recordLimit);
    const quotaRatio = quota && quota.limitBytes > 0 ? quota.usedBytes / quota.limitBytes : 0;
    return (
      <section className="dashboard">
        <div className="page-heading">
          <div>
            <p className="eyebrow">WORKSPACE</p>
            <h1>안전 기록 대시보드</h1>
            <p className="page-description">
              오늘의 안전을 확인하고, 현장의 기록을 이어가세요.
            </p>
            {quotaRatio >= 0.8 && (
              <p className={`mt-2 text-sm font-semibold ${quotaRatio >= 0.95 ? 'text-red-700' : 'text-amber-800'}`}>
                서버 저장공간을 {Math.round(quotaRatio * 100)}% 사용했습니다.
                {quotaRatio >= 0.95
                  ? ' 곧 동기화가 멈춥니다. 관리자에게 용량 조정을 요청해 주세요.'
                  : ' 설정에서 사용량을 확인해 주세요.'}
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={() => begin()}
            className="action-primary"
          >
            <Plus size={19} aria-hidden="true" /> 새 TBM 기록
          </button>
        </div>
        <div className="stats-grid" aria-label="기록 현황">
          {[
            {
              label: '전체 기록',
              filter: 'all' as const,
              count: logs.length,
              Icon: ClipboardList,
              tone: 'neutral',
            },
            {
              label: '작성 중',
              filter: 'draft' as const,
              count: logs.length - completedCount,
              Icon: FilePenLine,
              tone: 'amber',
            },
            {
              label: '작성완료',
              filter: 'completed' as const,
              count: completedCount,
              Icon: ClipboardCheck,
              tone: 'teal',
            },
          ].map(({ label, filter, count, Icon, tone }) => (
            <button
              type="button"
              className={`stat-card ${tone}`}
              key={label}
              aria-pressed={recordFilter === filter}
              aria-controls="dashboard-records"
              onClick={() => {
                setRecordFilter(filter);
                setRecordLimit(RECORD_PAGE);
              }}
            >
              <div className="stat-label">
                <span>{label}</span>
                <Icon size={20} aria-hidden="true" />
              </div>
              <p className="stat-value">
                {count}
                <span>건</span>
              </p>
            </button>
          ))}
        </div>
        <div className="dashboard-columns">
          <section
            id="dashboard-records"
            className="records-panel records-slide"
            aria-label="TBM 일지 기록 목록"
          >
            <div className="section-heading">
              <h2>
                {recordFilter === 'all'
                  ? 'TBM 일지 기록'
                  : recordFilter === 'draft'
                    ? '작성 중 기록'
                    : '작성완료 기록'}{' '}
                <span className="count-badge">{visibleLogs.length}</span>
              </h2>
              <span className="local-caption">
                <LockKeyhole size={13} aria-hidden="true" /> 기기 내 저장
              </span>
            </div>
            {logs.length > 0 && (
              <div className="mb-3 flex flex-wrap items-center gap-2 text-sm">
                <input
                  type="search"
                  aria-label="기록 검색"
                  placeholder="현장·작업·리더·참석자·위험요인"
                  value={recordQuery}
                  onChange={(event) => {
                    setRecordQuery(event.target.value);
                    setRecordLimit(RECORD_PAGE);
                  }}
                  className="min-h-11 min-w-0 flex-1 rounded-lg border border-slate-200 px-3"
                />
                <select
                  aria-label="기간"
                  value={recordPeriod}
                  onChange={(event) => {
                    setRecordPeriod(event.target.value as typeof recordPeriod);
                    setRecordLimit(RECORD_PAGE);
                  }}
                  className="min-h-11 rounded-lg border border-slate-200 px-2"
                >
                  <option value="all">전체 기간</option>
                  <option value="week">최근 7일</option>
                  <option value="month">이번 달</option>
                  <option value="custom">직접 지정</option>
                </select>
                {recordPeriod === 'custom' && (
                  <>
                    <input
                      type="date"
                      aria-label="시작일"
                      value={recordFrom}
                      onChange={(event) => setRecordFrom(event.target.value)}
                      className="min-h-11 rounded-lg border border-slate-200 px-2"
                    />
                    <input
                      type="date"
                      aria-label="종료일"
                      value={recordTo}
                      onChange={(event) => setRecordTo(event.target.value)}
                      className="min-h-11 rounded-lg border border-slate-200 px-2"
                    />
                  </>
                )}
                {siteOptions.length > 1 && (
                  <select
                    aria-label="현장"
                    value={recordSite}
                    onChange={(event) => {
                      setRecordSite(event.target.value);
                      setRecordLimit(RECORD_PAGE);
                    }}
                    className="min-h-11 max-w-48 rounded-lg border border-slate-200 px-2"
                  >
                    <option value="">전체 현장</option>
                    {siteOptions.map((site) => (
                      <option key={site} value={site}>
                        {site}
                      </option>
                    ))}
                  </select>
                )}
                <button
                  type="button"
                  className="action-secondary"
                  disabled={!visibleLogs.length}
                  onClick={exportRecordsCsv}
                >
                  목록 CSV
                </button>
                <button
                  type="button"
                  className="action-secondary"
                  disabled={!visibleLogs.length}
                  onClick={exportAttendanceCsv}
                >
                  참석자별 집계 CSV
                </button>
              </div>
            )}
            {logs.length === 0 &&
            (remoteState !== 'ready' || loadVersion !== remoteVersion) ? (
              <output className="records-empty">
                <h3>
                  {remoteState === 'error'
                    ? '서버 기록을 확인하지 못했습니다'
                    : '서버 기록을 동기화하고 있습니다'}
                </h3>
                <p>
                  {remoteState === 'error'
                    ? '기록이 없는 것으로 확정하지 않았습니다. 상단의 동기화 버튼으로 다시 시도해 주세요.'
                    : '이 기기에 저장된 기록이 없어 서버 확인을 기다리고 있습니다.'}
                </p>
              </output>
            ) : logs.length === 0 ? (
              <div className="records-empty">
                <div className="empty-icon">
                  <ClipboardCheck
                    size={32}
                    strokeWidth={1.5}
                    aria-hidden="true"
                  />
                </div>
                <h3>첫 안전 기록을 남겨보세요</h3>
                <p>
                  작업 전 점검부터 현장 사진까지,
                  <br />
                  하나의 TBM일지에 담을 수 있습니다.
                </p>
                <button
                  type="button"
                  onClick={() => begin()}
                  className="action-primary"
                >
                  <Plus size={18} aria-hidden="true" /> TBM일지 작성하기
                </button>
              </div>
            ) : visibleLogs.length === 0 && narrowed ? (
              <div className="records-empty">
                <h3>조건에 맞는 기록이 없습니다</h3>
                <p>검색어, 기간, 현장을 바꿔 보세요.</p>
                <button
                  type="button"
                  className="action-secondary"
                  onClick={() => {
                    setRecordQuery('');
                    setRecordPeriod('all');
                    setRecordSite('');
                  }}
                >
                  조건 지우기
                </button>
              </div>
            ) : visibleLogs.length === 0 ? (
              <div className="records-empty">
                <h3>
                  {recordFilter === 'draft'
                    ? '작성 중인 기록이 없습니다'
                    : '작성완료한 기록이 없습니다'}
                </h3>
                <p>다른 현황 카드를 눌러 기록을 확인하세요.</p>
              </div>
            ) : (
              <div className="records-list">
                {shownLogs.map((log, index) => (
                  <Fragment key={log.id}>
                  {log.date.slice(0, 7) !== shownLogs[index - 1]?.date.slice(0, 7) && (
                    <h3 className="mt-2 text-xs font-semibold text-slate-500">
                      {log.date.slice(0, 4)}년 {Number(log.date.slice(5, 7))}월
                    </h3>
                  )}
                  <article className="record-row">
                    <button
                      type="button"
                      onClick={() => begin(log)}
                      className="record-open"
                    >
                      <div className="record-icon">
                        <ClipboardList size={22} aria-hidden="true" />
                      </div>
                      <div className="record-details">
                        <div className="record-title">
                          <strong>{log.site || '제목 없는 기록'}</strong>
                          <span
                            className={`status-badge ${log.status === 'completed' ? 'complete' : 'draft'}`}
                          >
                            {log.status === 'completed'
                              ? '작성완료'
                              : '작성 중'}
                          </span>
                        </div>
                        <p>{log.work || log.place || '내용을 입력하세요'}</p>
                        <div className="record-meta">
                          <span>
                            {log.date} · {log.time}
                          </span>
                          <span>
                            <Users size={13} aria-hidden="true" />{' '}
                            {(log.attendees ?? []).length}명 참석
                          </span>
                        </div>
                      </div>
                      <ChevronRight
                        className="record-chevron"
                        size={18}
                        aria-hidden="true"
                      />
                    </button>
                    <div className="record-actions">
                      <button
                        type="button"
                        onClick={() => duplicateLog(log)}
                        aria-label={`${log.site || '제목 없는 기록'} 오늘 날짜로 복제`}
                        title="날짜·시간은 지금으로, 사진·확인 항목·조치 상태는 비우고 복제합니다."
                      >
                        <Copy size={15} aria-hidden="true" /> 오늘로 복제
                      </button>
                      <button
                        type="button"
                        onClick={() => removeLog(log.id)}
                        className="delete-action"
                        aria-label={`${log.site || '제목 없는 기록'} 삭제`}
                      >
                        <Trash2 size={15} aria-hidden="true" /> 삭제
                      </button>
                    </div>
                  </article>
                  </Fragment>
                ))}
                {visibleLogs.length > shownLogs.length && (
                  <button
                    type="button"
                    className="action-secondary"
                    onClick={() => setRecordLimit((limit) => limit + RECORD_PAGE)}
                  >
                    더 보기 ({visibleLogs.length - shownLogs.length}건)
                  </button>
                )}
              </div>
            )}
          </section>
          <aside className="dashboard-aside">
            {actionItems.length > 0 && (
              <section className="mb-4 rounded-2xl bg-white p-4 shadow-sm ring-1 ring-slate-200" aria-label="조치 현황">
                <h2 className="text-base font-bold">
                  조치 현황 <span className="count-badge">{actionItems.length}</span>
                </h2>
                <p className="mt-1 text-xs text-slate-600">
                  작성완료한 일지의 미조치·진행 중 위험요인입니다. 완료 후 수정 중인
                  일지도 포함합니다. 기한 경과{' '}
                  {actionItems.filter((item) => item.overdue).length}건.
                  {storage.saveFollowUp
                    ? ' 여기서 바꾼 조치 결과는 작성완료한 일지를 바꾸지 않습니다.'
                    : ''}
                </p>
                <ul className="mt-3 space-y-3">
                  {(showAllActions ? actionItems : actionItems.slice(0, 5)).map((item) => {
                    const draft = followUpDrafts[item.key] ?? {};
                    const setDraft = (patch: Partial<HazardFollowUp>) =>
                      setFollowUpDrafts((drafts) => ({ ...drafts, [item.key]: { ...drafts[item.key], ...patch } }));
                    return (
                      <li key={item.key} className="rounded-xl border border-slate-200 p-3 text-sm">
                        <p className="font-semibold">
                          {item.hazard.name || '위험요인'}{' '}
                          <span className={item.overdue ? 'text-red-700' : 'text-slate-500'}>
                            {item.dueDate ? `기한 ${item.dueDate}${item.overdue ? ' · 경과' : ''}` : '기한 없음'}
                          </span>
                        </p>
                        <p className="text-xs text-slate-600">
                          {item.log.date} · {item.log.site || '현장'} · 위험수준{' '}
                          {item.hazard.level} · {item.status}
                          {item.editing && ' · 일지 수정 중'}
                        </p>
                        {/* A record under edit holds the hazard itself. */}
                        {!storage.saveFollowUp || item.editing ? (
                          <button
                            type="button"
                            className="action-secondary mt-2"
                            onClick={() => void begin(item.log)}
                          >
                            기록 열기
                          </button>
                        ) : (
                        <>
                        <div className="mt-2 grid grid-cols-2 gap-2">
                          <input
                            aria-label={`${item.hazard.name} 조치 담당자`}
                            placeholder="담당자"
                            value={draft.assignee ?? item.assignee}
                            onChange={(event) => setDraft({ assignee: event.target.value })}
                            className="min-h-11 rounded-lg border border-slate-200 px-2"
                          />
                          <input
                            type="date"
                            aria-label={`${item.hazard.name} 조치 기한`}
                            value={draft.dueDate ?? item.dueDate}
                            onChange={(event) => setDraft({ dueDate: event.target.value })}
                            className="min-h-11 rounded-lg border border-slate-200 px-2"
                          />
                        </div>
                        <div className="mt-2 flex flex-wrap gap-2">
                          <button type="button" className="action-secondary" onClick={() => void saveAction(item, { status: '진행중' })}>
                            진행중으로 저장
                          </button>
                          <button type="button" className="action-primary" onClick={() => void saveAction(item, { status: '완료' })}>
                            조치 완료
                          </button>
                        </div>
                        </>
                        )}
                      </li>
                    );
                  })}
                </ul>
                {actionItems.length > 5 && (
                  <button type="button" className="action-secondary mt-3" onClick={() => setShowAllActions((value) => !value)}>
                    {showAllActions ? '접기' : `모두 보기 (${actionItems.length}건)`}
                  </button>
                )}
              </section>
            )}
            <section className="library-promo">
              <div className="aside-icon">
                <BookOpen size={23} aria-hidden="true" />
              </div>
              <p className="eyebrow">TBM CONTENTS</p>
              <h2>
                오늘의 TBM,
                <br />
                무엇을 확인할까요?
              </h2>
              <p>
                안전점검, 교육, 비상대응까지.
                <br />
                현장에 필요한 내용을 골라보세요.
              </p>
              <button
                type="button"
                onClick={() => setView('library')}
                className="library-link"
              >
                콘텐츠 라이브러리 <ArrowRight size={18} aria-hidden="true" />
              </button>
            </section>
            <section className="local-note">
              <ShieldCheck size={21} aria-hidden="true" />
              <div>
                <h3>이 기기에 보관되는 기록</h3>
                <p>
                  기록은 기기에 암호화 저장되고 서버와 동기화됩니다. 중요한
                  일지는 PDF로 보관하세요.
                </p>
              </div>
            </section>
          </aside>
        </div>
      </section>
    );
  };

  const renderField = (
    entry: TBMContentEntry,
    definition: ContentFieldDefinition,
  ) => {
    const value = entry.responses[definition.id];
    const errorKey = `content-${entry.id}-${definition.id}`;
    const error = validationErrors[errorKey];
    const setValue = (next: ContentFieldValue, mode: UpdateMode = 'now') =>
      updateEntryResponse(entry.id, definition.id, next, mode);
    const common = {
      id: errorKey,
      'aria-invalid': Boolean(error),
      'aria-describedby': error ? `${errorKey}-error` : undefined,
    };
    return (
      <div key={definition.id} className="mb-3">
        {definition.type === 'boolean' ? (
          <fieldset
            id={errorKey}
            aria-invalid={Boolean(error)}
            aria-describedby={error ? `${errorKey}-error` : undefined}
            className="mt-1"
          >
            <legend className="block text-sm font-medium text-slate-700">
              {definition.label}
              {definition.required && (
                <span className="ml-1 text-red-600" aria-hidden="true">
                  *
                </span>
              )}
              {definition.required && <span className="sr-only"> 필수</span>}
            </legend>
            <div
              role="radiogroup"
              aria-label={`${definition.label} 응답`}
              className="mt-1 grid grid-cols-3 gap-2"
            >
              {(
                [
                  { id: 'unanswered', label: '미선택', response: null },
                  { id: 'yes', label: '예', response: true },
                  { id: 'no', label: '아니오', response: false },
                ] as const
              ).map((option) => {
                const optionId = `${errorKey}-${option.id}`;
                return (
                  <div key={option.id}>
                    <input
                      id={optionId}
                      name={errorKey}
                      type="radio"
                      value={option.id}
                      checked={value === option.response}
                      onChange={() => setValue(option.response)}
                      className="peer sr-only"
                    />
                    <label
                      htmlFor={optionId}
                      className="flex min-h-11 cursor-pointer items-center justify-center rounded-lg border border-slate-200 px-2 text-sm font-semibold text-slate-700 transition peer-focus-visible:ring-2 peer-focus-visible:ring-emerald-500 peer-checked:border-emerald-600 peer-checked:bg-emerald-50 peer-checked:text-emerald-800"
                    >
                      {option.label}
                    </label>
                  </div>
                );
              })}
            </div>
          </fieldset>
        ) : (
          <>
            <label
              htmlFor={errorKey}
              className="block text-sm font-medium text-slate-700"
            >
              {definition.label}
              {definition.required && (
                <span className="ml-1 text-red-600">*</span>
              )}
            </label>
            {definition.type === 'select' ? (
              <select
                {...common}
                value={typeof value === 'string' ? value : ''}
                onChange={(event) => setValue(event.target.value)}
                className="mt-1 min-h-11 w-full rounded-lg border border-slate-200 px-3 text-sm"
              >
                <option value="">선택하세요</option>
                {(definition.options ?? []).map((option) => (
                  <option key={option}>{option}</option>
                ))}
              </select>
            ) : definition.type === 'textarea' ? (
              <textarea
                {...common}
                value={typeof value === 'string' ? value : ''}
                onChange={(event) => setValue(event.target.value, 'typing')}
                rows={3}
                placeholder={definition.placeholder}
                className="mt-1 w-full rounded-lg border border-slate-200 p-3 text-sm"
              />
            ) : (
              <input
                {...common}
                value={typeof value === 'string' ? value : ''}
                onChange={(event) => setValue(event.target.value, 'typing')}
                placeholder={definition.placeholder}
                className="mt-1 min-h-11 w-full rounded-lg border border-slate-200 px-3 text-sm"
              />
            )}
          </>
        )}
        {error && (
          <p id={`${errorKey}-error`} className="mt-1 text-xs text-red-600">
            {error}
          </p>
        )}
      </div>
    );
  };

  const renderTBM = () => {
    if (!current) return null;
    const selectedEntries = (current.tbmContents ?? []).filter(
      (entry) => entry.selected,
    );
    // Registered employees are chosen in the picker above, which also links
    // their signature request; offering them here would add the name only.
    const pickerNames = new Set(
      signatureAccount
        ? employees.filter((employee) => employee.active).map((e) => e.name)
        : [],
    );
    const enteredAttendees = new Set(current.attendees ?? []);
    const attendeeOptions = pastAttendees.filter(
      (name) => !enteredAttendees.has(name) && !pickerNames.has(name),
    );
    return (
      <div>
        <div className="form-section-title">
          <ClipboardList size={24} aria-hidden="true" />
          <div>
            <h1 className="text-xl font-bold">TBM일지</h1>
            <p>현장 정보와 오늘의 작업 내용을 입력하세요.</p>
          </div>
        </div>
        <div className="tbm-meta-grid">
          {META_FIELDS.map(([key, label, type]) => (
            <label
              key={key}
              className="block text-sm font-medium text-slate-700"
            >
              {label}
              <input
                id={`tbm-${key}`}
                type={type}
                value={String(current[key] ?? '')}
                aria-invalid={Boolean(validationErrors[key])}
                aria-describedby={
                  validationErrors[key] ? `tbm-${key}-error` : undefined
                }
                onChange={(event) => updateText(key, event.target.value)}
                aria-haspopup={type === 'text' ? 'dialog' : undefined}
                onClick={
                  type === 'text'
                    ? (event) =>
                        openRecent(key as RecentField, event.currentTarget)
                    : undefined
                }
                onKeyDown={
                  type === 'text'
                    ? (event) => {
                        if (
                          event.key === 'Enter' ||
                          event.key === 'ArrowDown'
                        ) {
                          event.preventDefault();
                          openRecent(key as RecentField, event.currentTarget);
                        }
                      }
                    : undefined
                }
                className="mt-1 min-h-11 w-full rounded-lg border border-slate-200 px-3 text-sm outline-none focus:ring-2 focus:ring-emerald-500"
              />
              {validationErrors[key] && (
                <span
                  id={`tbm-${key}-error`}
                  className="mt-1 block text-xs text-red-600"
                >
                  {validationErrors[key]}
                </span>
              )}
            </label>
          ))}
          <label className="block text-sm font-medium text-slate-700">
            종료 시간 <span className="font-normal text-slate-400">(선택)</span>
            <input
              id="tbm-endTime"
              type="time"
              value={typeof current.endTime === 'string' ? current.endTime : ''}
              aria-invalid={Boolean(validationErrors.endTime)}
              aria-describedby={validationErrors.endTime ? 'tbm-endTime-error' : undefined}
              onChange={(event) => updateText('endTime', event.target.value)}
              className="mt-1 min-h-11 w-full rounded-lg border border-slate-200 px-3 text-sm outline-none focus:ring-2 focus:ring-emerald-500"
            />
            {validationErrors.endTime && (
              <span id="tbm-endTime-error" className="mt-1 block text-xs text-red-600">
                {validationErrors.endTime}
              </span>
            )}
          </label>
        </div>
        {signatureAccount && <EmployeePicker employees={employees} value={current.employeeIds ?? []} onChange={(ids,names)=>{const previouslySelected=employees.filter(e=>(current.employeeIds??[]).includes(e.id)).map(e=>e.name);void update({employeeIds:ids,attendees:[...new Set([...current.attendees.filter(name=>!previouslySelected.includes(name)),...names])]});}}/>}
        <label className="mt-3 block text-sm font-medium text-slate-700">
          참석자{' '}
          <span className="font-normal text-slate-400">(쉼표로 구분)</span>
          <CommaListInput
            id="tbm-attendees"
            values={current.attendees ?? []}
            onValuesChange={(attendees) =>
              void update({ attendees }, '', 'typing')
            }
            className="mt-1 min-h-11 w-full rounded-lg border border-slate-200 px-3 text-sm"
            placeholder="홍길동, 김안전"
          />
        </label>
        {attendeeOptions.length > 0 && (
          <fieldset id="tbm-past-attendees" className="mt-2">
            <legend className="text-xs font-medium text-slate-600">
              이전에 입력한 참석자 {attendeeOptions.length}명 · 눌러서 추가
            </legend>
            {/* About three rows stay visible; a cut-off fourth row signals
                that a long history scrolls inside this box. */}
            <div className="mt-1 flex max-h-44 flex-wrap gap-2 overflow-y-auto overscroll-contain p-0.5">
              {attendeeOptions.map((name) => (
                <button
                  key={name}
                  type="button"
                  onClick={() => addAttendee(name)}
                  className="min-h-11 rounded-full border border-slate-200 bg-white px-3 text-sm break-all hover:bg-emerald-50 focus-visible:ring-2 focus-visible:ring-emerald-500 focus-visible:outline-none"
                >
                  {name}
                </button>
              ))}
            </div>
          </fieldset>
        )}
        <label className="mt-3 block text-sm font-medium text-slate-700">
          상세 설명
          <textarea
            value={current.description}
            onChange={(event) =>
              void update({ description: event.target.value }, '', 'typing')
            }
            rows={3}
            className="mt-1 w-full rounded-lg border border-slate-200 p-3 text-sm"
            placeholder="오늘 작업의 범위와 특이사항"
          />
        </label>
        <div className="tbm-content-section">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h3 className="font-semibold">오늘 TBM 수행내용</h3>
              <p className="text-xs text-slate-600">
                콘텐츠 라이브러리에서 여러 항목을 선택할 수 있습니다.
              </p>
            </div>
            <button
              ref={libraryTriggerRef}
              id="tbm-content-picker"
              type="button"
              aria-describedby={
                validationErrors.contents
                  ? 'tbm-content-picker-error'
                  : undefined
              }
              onClick={openLibrary}
              className="min-h-11 rounded-lg bg-emerald-700 px-3 text-xs font-semibold text-white"
            >
              콘텐츠 선택
            </button>
          </div>
          {validationErrors.contents && (
            <p
              id="tbm-content-picker-error"
              className="mt-2 text-xs text-red-600"
            >
              {validationErrors.contents}
            </p>
          )}
          {selectedEntries.length === 0 ? (
            <p className="mt-3 rounded-lg border border-dashed border-emerald-200 bg-white p-4 text-center text-sm text-slate-500">
              선택된 수행내용이 없습니다.
            </p>
          ) : (
            selectedEntries.map((entry) => (
              <div
                key={entry.id}
                className="mt-3 rounded-xl bg-white p-3 ring-1 ring-emerald-100"
              >
                <div className="mb-3 flex items-start justify-between gap-2">
                  <div>
                    <span className="text-[11px] font-semibold text-emerald-700">
                      {entry.snapshot.category}
                    </span>
                    <h4 className="font-semibold">
                      {entry.snapshot.presetLabel || entry.snapshot.title}
                    </h4>
                    <p className="text-xs text-slate-500">
                      {entry.snapshot.summary}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      const entries = (current.tbmContents ?? []).map(
                        (candidate) =>
                          candidate.id === entry.id
                            ? { ...candidate, selected: false }
                            : candidate,
                      );
                      const next = syncLegacyProjection(
                        { ...current },
                        entries,
                      );
                      void update({
                        tbmContents: next.tbmContents,
                        selectedContentIds: next.selectedContentIds,
                        contentSnapshots: next.contentSnapshots,
                        checklist: next.checklist,
                        topic: next.topic,
                        keyPoints: next.keyPoints,
                        procedureChanges: next.procedureChanges,
                        incidents: next.incidents,
                        comments: next.comments,
                        understanding: next.understanding,
                        exercise: next.exercise,
                      });
                    }}
                    className="min-h-11 rounded-lg border border-slate-200 px-2 text-xs text-slate-600"
                  >
                    해제
                  </button>
                </div>
                <ContentGuide guide={entry.snapshot.guide} />
                {[...(entry.snapshot.fields ?? [])]
                  .sort((a, b) => a.order - b.order)
                  .map((definition) => renderField(entry, definition))}
                <p className="mt-2 text-[11px] text-slate-400">
                  기록 시점의 콘텐츠 snapshot ·{' '}
                  {entry.snapshot.sourceOrg || '출처 미상'}
                </p>
              </div>
            ))
          )}
        </div>
        <div className="tbm-photo-section">
          <h3 className="mb-2 flex items-center gap-2 font-semibold">
            <Camera size={18} aria-hidden="true" /> 현장 사진
          </h3>
          <p className="mb-3 text-xs leading-5 text-slate-500">
            카메라·갤러리 사진에 촬영/등록 시각과 워터마크 메타데이터를 함께
            보존합니다.
          </p>
          <input
            ref={cameraRef}
            type="file"
            accept="image/*"
            capture="environment"
            multiple
            className="hidden"
            onChange={(event) => {
              void photoAdd(event.target.files, '카메라');
              event.currentTarget.value = '';
            }}
          />
          <input
            ref={galleryRef}
            type="file"
            accept="image/*"
            multiple
            className="hidden"
            onChange={(event) => {
              void photoAdd(event.target.files, '갤러리');
              event.currentTarget.value = '';
            }}
          />
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => cameraRef.current?.click()}
              className="min-h-11 rounded-lg bg-slate-900 px-4 text-sm font-semibold text-white"
            >
              카메라 촬영
            </button>
            <button
              type="button"
              onClick={() => galleryRef.current?.click()}
              className="min-h-11 rounded-lg border border-slate-200 px-4 text-sm font-semibold text-slate-700"
            >
              갤러리 등록
            </button>
          </div>
          {(current.photos ?? []).length > 0 && (
            <div className="mt-4 grid gap-3 sm:grid-cols-2">
              {(current.photos ?? []).map((photo, index) => (
                <div
                  key={photo.id}
                  className="overflow-hidden rounded-xl border border-slate-200"
                >
                  <img
                    src={photo.dataUrl}
                    alt={photo.caption || `TBM 사진 ${index + 1}`}
                    className="aspect-video w-full object-cover"
                  />
                  <div className="space-y-2 p-3">
                    <input
                      aria-label="사진 설명"
                      value={photo.caption}
                      onChange={(event) =>
                        updatePhoto(
                          index,
                          { caption: event.target.value },
                          'typing',
                        )
                      }
                      className="min-h-11 w-full rounded-lg border border-slate-200 px-2 text-sm"
                    />
                    <p className="text-xs leading-5 text-slate-500">
                      출처: {photo.source}
                      <br />
                      촬영: {displayDateTime(photo.capturedAt)} (
                      {photo.captureTimeSource || '시각 출처 미상'})<br />
                      등록: {displayDateTime(photo.registeredAt)} ·{' '}
                      {photo.timeZone || '시간대 미상'}
                    </p>
                    <label className="flex min-h-11 items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        checked={photo.include}
                        onChange={(event) =>
                          updatePhoto(index, { include: event.target.checked })
                        }
                        className="h-5 w-5 accent-emerald-600"
                      />{' '}
                      보고서에 포함
                    </label>
                    <button
                      type="button"
                      onClick={() => {
                        if (!window.confirm('사진을 삭제할까요?')) return;
                        void update({
                          photos: (current.photos ?? []).filter(
                            (item) => item.id !== photo.id,
                          ),
                        });
                      }}
                      className="min-h-11 w-full rounded-lg border border-red-100 text-sm font-semibold text-red-600"
                    >
                      사진 삭제
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    );
  };

  const renderRisk = () => {
    if (!current) return null;
    return (
      <div>
        <h2 className="mb-2 text-xl font-bold">위험성평가</h2>
        <p className="mb-3 text-sm text-slate-600">
          위험요인을 찾고 결과와 통제대책을 기록합니다.
        </p>
        {(current.hazards ?? []).map((hazard, index) => (
          <div
            key={hazard.id}
            className="mb-3 rounded-xl border border-slate-200 bg-slate-50 p-3"
          >
            <div className="grid gap-2 sm:grid-cols-2">
              <label className="text-xs font-semibold text-slate-600">
                위험요인
                <input
                  id={`risk-${hazard.id}-name`}
                  aria-invalid={Boolean(
                    validationErrors[`risk-${hazard.id}-name`],
                  )}
                  aria-describedby={
                    validationErrors[`risk-${hazard.id}-name`]
                      ? `risk-${hazard.id}-name-error`
                      : undefined
                  }
                  value={hazard.name}
                  onChange={(event) =>
                    updateHazard(index, { name: event.target.value }, 'typing')
                  }
                  className="mt-1 min-h-11 w-full rounded-lg border border-slate-200 bg-white px-2 text-sm"
                  placeholder="예: 중량물 이동 중 협착"
                />
                {validationErrors[`risk-${hazard.id}-name`] && (
                  <span
                    id={`risk-${hazard.id}-name-error`}
                    className="mt-1 block text-xs text-red-600"
                  >
                    {validationErrors[`risk-${hazard.id}-name`]}
                  </span>
                )}
              </label>
              <label className="text-xs font-semibold text-slate-600">
                위험수준
                <select
                  value={hazard.level}
                  onChange={(event) =>
                    updateHazard(index, {
                      level: event.target.value as Hazard['level'],
                    })
                  }
                  className="mt-1 min-h-11 w-full rounded-lg border border-slate-200 bg-white px-2 text-sm"
                >
                  <option>낮음</option>
                  <option>중간</option>
                  <option>높음</option>
                </select>
              </label>
              <label className="text-xs font-semibold text-slate-600">
                결과·영향
                <input
                  value={hazard.outcome}
                  onChange={(event) =>
                    updateHazard(
                      index,
                      { outcome: event.target.value },
                      'typing',
                    )
                  }
                  className="mt-1 min-h-11 w-full rounded-lg border border-slate-200 bg-white px-2 text-sm"
                  placeholder="부상·설비 손상 등"
                />
              </label>
              <label className="text-xs font-semibold text-slate-600">
                통제대책
                <input
                  id={`risk-${hazard.id}-control`}
                  aria-invalid={Boolean(
                    validationErrors[`risk-${hazard.id}-control`],
                  )}
                  aria-describedby={
                    validationErrors[`risk-${hazard.id}-control`]
                      ? `risk-${hazard.id}-control-error`
                      : undefined
                  }
                  value={hazard.control}
                  onChange={(event) =>
                    updateHazard(
                      index,
                      { control: event.target.value },
                      'typing',
                    )
                  }
                  className="mt-1 min-h-11 w-full rounded-lg border border-slate-200 bg-white px-2 text-sm"
                  placeholder="유도자 배치·작업중지 등"
                />
                {validationErrors[`risk-${hazard.id}-control`] && (
                  <span
                    id={`risk-${hazard.id}-control-error`}
                    className="mt-1 block text-xs text-red-600"
                  >
                    {validationErrors[`risk-${hazard.id}-control`]}
                  </span>
                )}
              </label>
              {(['assignee', 'dueDate'] as const).map((key) => {
                const id = `risk-${hazard.id}-${key}`;
                const error = validationErrors[id];
                const required = needsActionPlan(hazard);
                return (
                  <label key={key} className="text-xs font-semibold text-slate-600">
                    {key === 'assignee' ? '조치 담당자' : '조치 기한'}
                    {required && (
                      <>
                        <span className="ml-1 text-red-600" aria-hidden="true">
                          *
                        </span>
                        <span className="sr-only"> 필수</span>
                      </>
                    )}
                    <input
                      id={id}
                      type={key === 'dueDate' ? 'date' : undefined}
                      aria-invalid={Boolean(error)}
                      aria-describedby={error ? `${id}-error` : undefined}
                      value={hazard[key] ?? ''}
                      onChange={(event) =>
                        updateHazard(
                          index,
                          { [key]: event.target.value },
                          key === 'assignee' ? 'typing' : 'now',
                        )
                      }
                      className="mt-1 min-h-11 w-full rounded-lg border border-slate-200 bg-white px-2 text-sm"
                      placeholder={
                        key === 'dueDate' ? undefined : required ? '높은 위험 미조치 시 필수' : '선택'
                      }
                    />
                    {error && (
                      <span id={`${id}-error`} className="mt-1 block text-xs text-red-600">
                        {error}
                      </span>
                    )}
                  </label>
                );
              })}
              <label className="text-xs font-semibold text-slate-600">
                조치상태
                <select
                  value={hazard.status}
                  onChange={(event) =>
                    updateHazard(index, {
                      status: event.target.value as Hazard['status'],
                    })
                  }
                  className="mt-1 min-h-11 w-full rounded-lg border border-slate-200 bg-white px-2 text-sm"
                >
                  <option>미조치</option>
                  <option>진행중</option>
                  <option>완료</option>
                </select>
              </label>
              <button
                type="button"
                onClick={() =>
                  void update({
                    hazards: (current.hazards ?? []).filter(
                      (item) => item.id !== hazard.id,
                    ),
                  })
                }
                className="min-h-11 self-end rounded-lg border border-red-100 text-sm font-semibold text-red-600"
              >
                위험요인 삭제
              </button>
            </div>
          </div>
        ))}
        <button
          id="risk-add"
          type="button"
          onClick={() =>
            void update({
              hazards: [
                ...(current.hazards ?? []),
                {
                  id: makeId(),
                  name: '',
                  level: '중간',
                  outcome: '',
                  control: '',
                  status: '미조치',
                },
              ],
            })
          }
          className="min-h-11 rounded-lg bg-slate-100 px-3 text-sm font-semibold text-slate-700"
        >
          + 위험요인 추가
        </button>
      </div>
    );
  };

  const renderComplete = () => {
    if (!current) return null;
    const signedBatch =
      signatureEvidence?.batch &&
      signatureEvidence.logId === current.id &&
      signatureEvidence.updatedAt === current.updatedAt &&
      current.status === 'completed'
        ? signatureEvidence.batch
        : null;
    const signedNames = new Set(
      signatureAccount && signedBatch
        ? signedBatch.members.filter((m) => m.confirmedAt).map((m) => m.name)
        : [],
    );
    const attendees = current.attendees ?? [];
    // Printed sign-off table: a long list is split into two columns. It is
    // also cut into groups that each fit on one PDF page, so the numbers keep
    // running in order when the list continues on the next page.
    const attendeeRows = attendees.map((name, index) => ({ name, index }));
    const attendeeSheets: Array<Array<typeof attendeeRows>> = [];
    for (let start = 0; start < attendeeRows.length; start += ATTENDEES_PER_SHEET) {
      const rows = attendeeRows.slice(start, start + ATTENDEES_PER_SHEET);
      const split = rows.length > 6 ? Math.ceil(rows.length / 2) : rows.length;
      attendeeSheets.push([rows.slice(0, split), rows.slice(split)].filter((column) => column.length));
    }
    const highRisks = openHighRisks(current);
    const declined = declinedChecks(current);
    return (
      <div>
        <h2 className="mb-3 text-xl font-bold">
          {current.status === 'completed' ? '완료 기록' : '초안 미리보기'}
        </h2>
        {current.status === 'completed' && !unsaved && (
          <p className="mb-3 flex items-center gap-2 text-sm font-semibold text-emerald-700">
            <CheckCheck size={18} aria-hidden="true" />
            작성완료로 저장되었습니다. PDF로 내보낼 수 있습니다.
          </p>
        )}
        <div ref={reportRef} data-tbm-report className="tbm-doc tbm-doc-sheet">
          <header className="tbm-doc-header" data-pdf-keep>
            <div className="tbm-doc-titles">
              {current.status !== 'completed' && (
                <p className="tbm-doc-draft">초안 · 작성 미완료</p>
              )}
              <h1 className="tbm-doc-title">
                {companyName?.trim() ? `${companyName.trim()} TBM 일지` : 'TBM 일지'}
              </h1>
              <p className="tbm-doc-meta">
                기록번호 {current.id.slice(0, 8)} · 버전 {Math.max(1, current.revision || 1)} ·{' '}
                {current.status === 'completed' && current.completedAt
                  ? `작성완료 ${recordDateTime(current.completedAt)}`
                  : `최초 작성 ${recordDateTime(current.createdAt)}`}
                {typeof current.endTime === 'string' &&
                  minutesBetween(current.time, current.endTime) !== null &&
                  ` · TBM ${current.time}–${current.endTime} (${minutesBetween(current.time, current.endTime)}분)`}
              </p>
            </div>
            {/* Printed approvals: blank cells are signed by hand after printing. */}
            <table className="tbm-doc-approval">
              <tbody>
                <tr>
                  <th scope="row" rowSpan={2}>
                    결<br />재
                  </th>
                  {['작성', '검토', '승인'].map((role) => (
                    <th key={role} scope="col">
                      {role}
                    </th>
                  ))}
                </tr>
                <tr>
                  {['작성', '검토', '승인'].map((role) => (
                    <td key={role} aria-label={`${role} 서명란`} />
                  ))}
                </tr>
              </tbody>
            </table>
          </header>
          {/* Printed with the record: completing a record files it, it does
              not clear the work to start. */}
          {(highRisks.length > 0 || declined.length > 0) && (
            <section aria-label="조치 필요 사항" className="tbm-doc-notice" data-pdf-keep>
              <h3>조치 필요 사항</h3>
              <p>
                작성완료는 기록을 확정하는 것이며 작업 허용을 뜻하지 않습니다. 아래
                사항을 조치하거나 위험을 통제한 뒤 작업을 시작하세요.
              </p>
              <ul className="tbm-doc-list">
                {highRisks.length > 0 && (
                  <li>
                    조치되지 않은 높은 위험 {highRisks.length}건:{' '}
                    {highRisks
                      .map(
                        (hazard) =>
                          `${hazard.name || '미입력'}(${[
                            hazard.status,
                            hazard.assignee && `담당 ${hazard.assignee}`,
                            hazard.dueDate && `기한 ${hazard.dueDate}`,
                          ]
                            .filter(Boolean)
                            .join(' · ')})`,
                      )
                      .join(', ')}
                  </li>
                )}
                {declined.length > 0 && (
                  <li>
                    ‘아니오’로 답한 확인 항목 {declined.length}건:{' '}
                    {declined.join(', ')}
                  </li>
                )}
              </ul>
            </section>
          )}
          <BriefingDocument
            snapshot={signedBatch ? signedBatch.snapshot : briefingSnapshot(current)}
            record={current}
            hideTitle
          />
          <h3 className="tbm-doc-h">참석자 {attendees.length}명</h3>
          {attendees.length ? (
            attendeeSheets.map((columns, sheetIndex) => (
              <div key={sheetIndex} className="tbm-doc-attendees" data-columns={columns.length} data-pdf-keep>
                {columns.map((column, columnIndex) => (
                  <table
                    key={columnIndex}
                    className={`tbm-doc-table${columnIndex ? ' tbm-doc-attendees-next' : ''}`}
                  >
                    <thead>
                      <tr>
                        <th>번호</th>
                        <th>성명</th>
                        <th>서명</th>
                      </tr>
                    </thead>
                    <tbody>
                      {column.map(({ name, index }) => (
                        <tr key={`${index}-${name}`}>
                          <td>{index + 1}</td>
                          <td>{name}</td>
                          <td>{signedNames.has(name) ? '전자서명 (아래 참조)' : ''}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                ))}
              </div>
            ))
          ) : (
            <p>없음</p>
          )}
          {signatureAccount && signedBatch && <SignatureReport batch={signedBatch} checkedAt={signatureEvidence!.checkedAt} stale={signatureEvidence!.stale}/>}
        </div>
        {signatureAccount && <SignaturePanel key={current.id} account={signatureAccount} storage={storage} log={current} employees={employees} disabled={unsaved||Boolean(saving)||completing||exporting||sharing} onEvidence={setSignatureEvidence} syncVersion={syncVersion}/>}
        <div className="completion-actions">
          {message && (
            <output className="notice-message" aria-live="polite">
              {message}
            </output>
          )}
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={complete}
              disabled={
                completing ||
                exporting ||
                sharing ||
                saving > 0 ||
                (current.status === 'completed' && !unsaved)
              }
              aria-busy={completing}
              className="inline-flex min-h-11 items-center gap-2 rounded-lg bg-emerald-600 px-4 text-sm font-semibold text-white"
            >
              {completing || saving ? (
                <LoaderCircle
                  size={17}
                  className="animate-spin"
                  aria-hidden="true"
                />
              ) : current.status === 'completed' ? (
                <CheckCheck size={17} aria-hidden="true" />
              ) : null}
              {completing
                ? '완료 저장 중…'
                : saving
                  ? '초안 저장 중…'
                  : current.status === 'completed' && !unsaved
                    ? '작성완료됨'
                    : '작성완료'}
            </button>
            <button
              type="button"
              onClick={() => {
                void exportPdf();
              }}
              disabled={
                exporting || sharing || completing || saving > 0 || unsaved
              }
              aria-busy={exporting}
              className="inline-flex min-h-11 items-center gap-2 rounded-lg bg-slate-900 px-4 text-sm font-semibold text-white"
            >
              {exporting && (
                <LoaderCircle
                  size={17}
                  className="animate-spin"
                  aria-hidden="true"
                />
              )}
              {exporting ? 'PDF 만드는 중…' : 'PDF 내보내기'}
            </button>
            {pdfReloadRequired && (
              <button type="button" className="action-secondary" disabled={exporting || sharing || completing || saving > 0 || unsaved}
                onClick={async () => {
                  if (!(await flushScheduledSave())) return;
                  if (hasUnsavedInput()) return;
                  try {
                    await storage.flush();
                    if (!hasUnsavedInput()) window.location.reload();
                  } catch {
                    setMessage('저장을 마친 뒤 새로고침해 주세요. 입력 내용은 유지됩니다.');
                  }
                }}>
                새로고침하여 PDF 도구 재시도
              </button>
            )}
            {exportedReport?.log === current &&
              canShareReport(exportedReport.file) && (
                <button
                  type="button"
                  onClick={() => void sharePdf()}
                  disabled={sharing || exporting || completing}
                  className="min-h-11 rounded-lg border border-slate-200 px-4 text-sm font-semibold text-slate-700"
                >
                  {sharing ? '공유 중…' : 'PDF 공유'}
                </button>
              )}
            <button
              type="button"
              onClick={goHome}
              disabled={completing || exporting || sharing || saving > 0}
              className="min-h-11 rounded-lg border border-slate-200 px-4 text-sm font-semibold text-slate-700"
            >
              목록으로
            </button>
          </div>
        </div>
      </div>
    );
  };

  const renderEditor = () => {
    if (!current) return null;
    const steps: EditorStep[] = [
      'tbm',
      ...(current.riskAssessmentDecision === 'yes' ? ['risk' as const] : []),
      'complete',
    ];
    return (
      <section className="editor-surface">
        <div className="editor-toolbar">
          <button type="button" onClick={goHome} className="editor-back">
            <ArrowLeft size={18} aria-hidden="true" />
            목록으로
          </button>
          <output className="editor-status">
            <CheckCheck size={16} aria-hidden="true" />
            {saving
              ? '암호화 저장 중'
              : unsaved
                ? '미저장 · 재시도 필요'
                : queued
                  ? '입력 저장 대기'
                  : current.status === 'completed'
                    ? '작성완료 기록'
                    : '암호화된 초안'}
          </output>
        </div>
        <nav className="editor-steps" aria-label="작성 단계">
          {steps.map((item, index) => (
            <button
              key={item}
              type="button"
              onClick={() => navigateStep(item)}
              disabled={completing || exporting || sharing}
              aria-controls="tbm-editor-panel"
              className={`editor-step ${step === item ? 'active' : ''}`}
              aria-current={step === item ? 'step' : undefined}
            >
              <span>
                {steps.indexOf(step) > index ? (
                  <Check size={14} aria-hidden="true" />
                ) : (
                  index + 1
                )}
              </span>
              {item === 'tbm'
                ? 'TBM일지'
                : item === 'risk'
                  ? '위험성평가'
                  : '작성완료'}
            </button>
          ))}
        </nav>
        <div id="tbm-editor-panel" className="editor-panel">
          {step === 'tbm' && renderTBM()}
          {step === 'risk' && renderRisk()}
          {step === 'complete' && renderComplete()}
        </div>
        <div className="editor-actions">
          <button
            type="button"
            disabled={completing || exporting || sharing}
            onClick={() =>
              step === 'tbm'
                ? void goHome()
                : navigateStep(
                    step === 'complete' &&
                      current.riskAssessmentDecision === 'yes'
                      ? 'risk'
                      : 'tbm',
                  )
            }
            className="min-h-11 rounded-lg border border-slate-200 px-4 text-sm font-semibold text-slate-600 disabled:opacity-40"
          >
            이전
          </button>
          {step !== 'complete' && (
            <button type="button" onClick={goNext} className="action-primary">
              다음 <ArrowRight size={17} aria-hidden="true" />
            </button>
          )}
        </div>
      </section>
    );
  };

  const renderLibrary = () => (
    <section className="library-surface space-y-5">
      <div className="flex items-center justify-between">
        <button
          type="button"
          onClick={() => void goHome()}
          className="min-h-11 rounded-lg px-2 text-sm font-semibold text-slate-600"
        >
          ← 목록
        </button>
        <button
          type="button"
          onClick={() => openContentForm()}
          className="min-h-11 rounded-lg bg-emerald-700 px-3 text-xs font-semibold text-white"
        >
          + 콘텐츠 추가
        </button>
      </div>
      <div className="rounded-2xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
        <p className="eyebrow">CONTENT LIBRARY</p>
        <h1 className="text-2xl font-bold tracking-tight">콘텐츠 라이브러리</h1>
        <p className="mt-1 text-sm text-slate-500">
          현장에 필요한 콘텐츠를 선택하세요. 적용한 내용은 해당 일지에 함께
          보관됩니다.
        </p>
        {libraryError && (
          <div className="mt-3 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">
            {libraryError}
            <button
              type="button"
              onClick={async () => {
                const loaded = await storage.loadContentLibrary();
                setLibraryState(loaded.state);
                setLibraryItems(
                  mergeContentLibrary(DEFAULT_CONTENT, loaded.state),
                );
                setLibraryStorageBlocked(Boolean(loaded.blocked));
                setLibraryError(loaded.error || '');
              }}
              className="ml-2 min-h-11 rounded border border-amber-300 px-2 text-xs font-semibold"
            >
              다시 시도
            </button>
          </div>
        )}
        <div className="mt-3 grid gap-2 sm:grid-cols-[1fr_180px]">
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="콘텐츠 검색"
            className="min-h-11 rounded-lg border border-slate-200 px-3 text-sm"
          />
          <select
            value={category}
            onChange={(event) =>
              setCategory(event.target.value as CategoryFilter)
            }
            className="min-h-11 rounded-lg border border-slate-200 px-3 text-sm"
          >
            {CATEGORIES.map((item) => (
              <option key={item}>{item}</option>
            ))}
          </select>
        </div>
      </div>
      {filteredContent.length === 0 ? (
        <div className="rounded-xl bg-white p-8 text-center text-sm text-slate-500">
          검색 결과가 없습니다.{' '}
          <button
            type="button"
            onClick={() => openContentForm()}
            className="font-semibold text-emerald-700 underline"
          >
            콘텐츠 추가
          </button>
        </div>
      ) : (
        <div className="library-grid">
          {filteredContent.map((item) => (
            <article key={item.id} className="library-item">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <span className="rounded-full bg-emerald-50 px-2 py-1 text-xs font-semibold text-emerald-700">
                    {item.category}
                  </span>
                  <h3 className="mt-2 font-bold">
                    {item.presetLabel || item.title}
                  </h3>
                </div>
                <span className="text-[11px] text-slate-400">
                  {item.origin === 'custom' ? '사용자' : '기본'}
                </span>
              </div>
              <p className="mt-1 text-sm leading-6 text-slate-600">
                {item.summary}
              </p>
              {item.guide?.length ? (
                <details className="mt-3 rounded-lg border border-emerald-100 bg-emerald-50/40 p-3">
                  <summary className="cursor-pointer text-sm font-semibold text-emerald-800">
                    현장 바로쓰기 · {item.guide.length}개 단계
                  </summary>
                  <ContentGuide guide={item.guide} showLabel={false} embedded />
                </details>
              ) : null}
              <p className="mt-2 text-xs text-slate-500">
                {item.sourceOrg} · {item.sourceTitle} · v{item.version}
                {item.reviewDate ? ` · 검토 ${item.reviewDate}` : ''}
              </p>
              <p className="mt-1 text-xs text-amber-700">{item.disclaimer}</p>
              <div className="mt-3 flex flex-wrap gap-2">
                {item.sourceUrl ? (
                  <a
                    href={item.sourceUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="min-h-11 rounded-lg border border-slate-200 px-3 py-2 text-xs font-semibold text-blue-700 underline"
                  >
                    공식 출처 열기
                  </a>
                ) : (
                  <span className="min-h-11 rounded-lg border border-slate-100 px-3 py-2 text-xs text-slate-400">
                    {item.sourceTitle ? '출처 문서 참고 (웹 링크 없음)' : '출처 미등록'}
                  </span>
                )}
                <button
                  type="button"
                  onClick={async () => {
                    let base = currentRef.current;
                    if (!base) {
                      // Starting from the library is also a valid first
                      // action. Wait for initialization before applying the card.
                      await begin();
                      base = currentRef.current;
                    }
                    if (!base) return;
                    const entries = [...(base.tbmContents ?? [])];
                    const found = entries.find(
                      (entry) => entry.contentId === item.id,
                    );
                    const nextEntries = found
                      ? entries.map((entry) =>
                          entry.contentId === item.id
                            ? { ...entry, selected: true }
                            : entry,
                        )
                      : [
                          ...entries,
                          {
                            id: makeId(),
                            contentId: item.id,
                            selected: true,
                            selectedAt: Date.now(),
                            snapshot: snapshotFor(item),
                            responses: getDefaultContentResponses(item),
                          },
                        ];
                    const next = syncLegacyProjection({ ...base }, nextEntries);
                    void update(
                      {
                        tbmContents: next.tbmContents,
                        selectedContentIds: next.selectedContentIds,
                        contentSnapshots: next.contentSnapshots,
                        checklist: next.checklist,
                        topic: next.topic,
                        keyPoints: next.keyPoints,
                        procedureChanges: next.procedureChanges,
                        incidents: next.incidents,
                        comments: next.comments,
                        understanding: next.understanding,
                        exercise: next.exercise,
                      },
                      '콘텐츠를 기록에 적용했습니다.',
                    );
                    setView('edit');
                    setStep('tbm');
                  }}
                  className="min-h-11 rounded-lg bg-slate-900 px-3 py-2 text-xs font-semibold text-white"
                >
                  현재 기록에 선택
                </button>
                <button
                  type="button"
                  onClick={() => openContentForm(item)}
                  className="min-h-11 rounded-lg border border-slate-200 px-3 py-2 text-xs font-semibold text-slate-700"
                >
                  편집
                </button>
                {item.origin === 'builtin' &&
                libraryState.hiddenDefaultIds.includes(item.id) ? (
                  <button
                    type="button"
                    onClick={() => restoreBuiltin(item)}
                    className="min-h-11 rounded-lg border border-emerald-200 px-3 py-2 text-xs font-semibold text-emerald-700"
                  >
                    복구
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      captureModalInvoker();
                      setDeleteTarget(item);
                      setModal('delete-content');
                    }}
                    className="min-h-11 rounded-lg border border-red-100 px-3 py-2 text-xs font-semibold text-red-600"
                  >
                    삭제
                  </button>
                )}

              </div>
            </article>
          ))}
        </div>
      )}
      {hiddenBuiltinItems.length > 0 && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 p-3">
          <h3 className="font-semibold text-amber-900">숨긴 기본 콘텐츠</h3>
          <p className="mt-1 text-xs text-amber-800">
            복구하면 콘텐츠 선택 목록에 다시 표시됩니다.
          </p>
          <div className="mt-2 space-y-2">
            {hiddenBuiltinItems.map((item) => (
              <div
                key={item.id}
                className="flex items-center justify-between gap-2 rounded-lg bg-white p-2"
              >
                <span className="text-sm font-medium">
                  {item.presetLabel || item.title}
                </span>
                <button
                  type="button"
                  onClick={() => restoreBuiltin(item)}
                  className="min-h-11 rounded-lg border border-emerald-200 px-3 text-xs font-semibold text-emerald-700"
                >
                  복구
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

    </section>
  );

  const renderSettings = () => (
    <section className="settings-surface space-y-5">
      <div className="flex items-center justify-between">
        <button
          type="button"
          onClick={() => void goHome()}
          className="min-h-11 rounded-lg px-2 text-sm font-semibold text-slate-600"
        >
          ← 목록
        </button>
        <span className="text-xs text-slate-500">
          사용자 전용 암호화 보관함
        </span>
      </div>
      <div className="rounded-2xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
        <p className="eyebrow">SETTINGS</p>
        <h1 className="text-2xl font-bold tracking-tight">설정·개인정보</h1>
        <p className="mt-2 text-sm leading-6 text-slate-600">
          기록과 사진은 암호화해 보관하고 사업장 계정별로 접근을 제한합니다.
          운영 화면 관리자는 다른 사업장의 기록을 열람할 수 없습니다.
        </p>
        <div className="mt-4 rounded-xl bg-slate-50 p-3 text-sm">
          <p className="font-semibold">현재 저장량</p>
          <p className="mt-1 text-slate-600">
            약 {(storage.estimateStorageBytes() / 1024).toFixed(1)} KB
          </p>
          {quota && quota.limitBytes > 0 && (
            <div className="mt-2">
              <p className="text-slate-600">
                서버 사용량 {megabytes(quota.usedBytes)} /{' '}
                {megabytes(quota.limitBytes)} (
                {Math.round((quota.usedBytes / quota.limitBytes) * 100)}%)
              </p>
              <meter
                className="mt-1 w-full"
                aria-label="서버 저장공간 사용률"
                min={0}
                max={quota.limitBytes}
                low={quota.limitBytes * 0.8}
                high={quota.limitBytes * 0.95}
                optimum={0}
                value={quota.usedBytes}
              />
              <p className="mt-1 text-xs text-slate-500">
                서버는 수정 이력을 모두 보관하므로 기록을 지워도 사용량이 줄지
                않습니다.
              </p>
            </div>
          )}
          {deviceStorage.quota ? (
            <p className="mt-1 text-slate-600">
              브라우저 사용량 {megabytes(deviceStorage.usage ?? 0)} /{' '}
              {megabytes(deviceStorage.quota)}
            </p>
          ) : null}
          {deviceStorage.persisted !== null && (
            <p className="mt-2 text-slate-600">
              기기 저장공간 보호:{' '}
              {deviceStorage.persisted ? (
                '켜짐'
              ) : (
                <>
                  꺼짐. 공간이 부족하면 브라우저가 동기화 전 기록을 지울 수
                  있습니다. 홈 화면에 앱을 설치하면 보호될 가능성이 높습니다.{' '}
                  <button
                    type="button"
                    className="underline"
                    onClick={async () => {
                      const persisted = await navigator.storage
                        .persist?.()
                        .catch(() => false);
                      setDeviceStorage((current) => ({
                        ...current,
                        persisted: Boolean(persisted),
                      }));
                    }}
                  >
                    보호 요청
                  </button>
                </>
              )}
            </p>
          )}
        </div>
        <button
          type="button"
          onClick={async () => {
            if (
              !window.confirm(
                '모든 기록을 목록에서 삭제할까요? 이전 버전과 콘텐츠는 보존됩니다.',
              )
            )
              return;
            if (!(await flushScheduledSave())) return;
            if (hasUnsavedInput()) {
              setMessage('사진 처리와 저장을 먼저 마쳐 주세요.');
              return;
            }
            const result = await storage.resetLogs();
            if (!result.ok) {
              setMessage(
                '로컬 기록을 초기화하지 못했습니다. 원본을 보존했습니다.',
              );
              return;
            }
            logsRef.current = [];
            setLogs([]);
            setLogsStorageBlocked(false);
            setActive(null);
            setView('home');
            setMessage('기록을 목록에서 삭제했습니다. 이전 버전은 보관됩니다.');
          }}
          className="mt-4 min-h-11 w-full rounded-lg border border-red-200 bg-red-50 px-4 text-sm font-semibold text-red-700"
        >
          모든 기록을 목록에서 삭제
        </button>
      </div>
    </section>
  );

  const renderModal = () => {
    if (modal === 'recent' && current) {
      const label = META_FIELDS.find(([key]) => key === recentField)![1];
      const recentValues = [
        ...new Set(
          [...logs]
            .filter((log) => log.id !== current.id)
            .sort((a, b) => b.updatedAt - a.updatedAt)
            .map((log) => log[recentField].trim())
            .filter(Boolean),
        ),
      ];
      return (
        <Dialog
          open
          onOpenChange={(open) => {
            if (open) return;
            void flushScheduledSave();
            setModal(null);
          }}
        >
          <DialogContent
            initialFocus={recentInitialFocusRef}
            finalFocus={modalFinalFocusRef}
            showCloseButton={false}
            className="recent-values-dialog top-auto bottom-0 max-h-[calc(100dvh-1rem)] max-w-none translate-y-0 rounded-b-none p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:max-w-lg"
          >
            <div className="flex items-center justify-between gap-3">
              <DialogHeader>
                <DialogTitle>최근 {label}</DialogTitle>
                <DialogDescription>
                  최근 기록에서 선택하거나 직접 입력하세요.
                </DialogDescription>
              </DialogHeader>
              <DialogClose
                render={
                  <button
                    type="button"
                    ref={recentInitialFocusRef}
                    aria-label="최근 기록 닫기"
                    className="min-h-11 min-w-11 rounded-lg text-sm font-semibold"
                  />
                }
              >
                닫기
              </DialogClose>
            </div>
            <label className="text-sm font-medium text-slate-700">
              {label} 직접 입력
              <input
                value={current[recentField]}
                onChange={(event) =>
                  updateText(recentField, event.target.value)
                }
                className="mt-1 min-h-11 w-full rounded-lg border border-slate-200 px-3 text-sm"
              />
            </label>
            <div
              className="min-h-0 overflow-y-auto"
              aria-label={`최근 ${label} 목록`}
            >
              {recentValues.length ? (
                recentValues.map((value) => (
                  <button
                    key={value}
                    type="button"
                    onClick={() => {
                      updateText(recentField, value, 'now');
                      setModal(null);
                    }}
                    className="min-h-11 w-full border-b border-slate-100 px-3 py-3 text-left break-words text-sm hover:bg-slate-50 focus-visible:bg-slate-50"
                  >
                    {value}
                  </button>
                ))
              ) : (
                <p className="py-4 text-sm text-slate-500">
                  최근 기록이 없습니다. 위 입력란에 입력해 주세요.
                </p>
              )}
            </div>
            <DialogClose
              render={
                <button
                  type="button"
                  aria-label="입력 완료"
                  className="action-primary justify-center"
                />
              }
            >
              입력 완료
            </DialogClose>
          </DialogContent>
        </Dialog>
      );
    }
    if (modal === 'risk')
      return (
        <Dialog
          open={modal === 'risk'}
          onOpenChange={(open) => {
            if (!open) closeRiskModal();
          }}
        >
          <DialogContent
            initialFocus={riskInitialFocusRef}
            finalFocus={modalFinalFocusRef}
            showCloseButton={false}
            className="top-auto bottom-0 max-h-[calc(100dvh-1rem)] max-w-none translate-y-0 rounded-b-none p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:top-1/2 sm:bottom-auto sm:max-w-sm sm:-translate-y-1/2 sm:rounded-xl"
          >
            <DialogClose
              aria-label="닫기"
              render={
                <button
                  type="button"
                  aria-label="위험성평가 선택 닫기"
                  className="absolute right-3 top-3 min-h-11 min-w-11 rounded-lg text-xl text-slate-500"
                />
              }
            >
              ×
            </DialogClose>
            <DialogHeader className="pr-10">
              <DialogTitle>위험성평가를 하시겠습니까?</DialogTitle>
              <DialogDescription>
                예를 선택하면 위험성평가 단계로 이동하고, 아니오는 바로
                작성완료로 이동합니다.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter className="mt-4 grid grid-cols-2 gap-2 bg-transparent p-0 sm:grid sm:grid-cols-2">
              <button
                type="button"
                ref={riskInitialFocusRef}
                onClick={() => chooseRisk('yes')}
                className="min-h-11 rounded-lg bg-emerald-700 px-4 text-sm font-semibold text-white"
              >
                예
              </button>
              <button
                type="button"
                onClick={() => chooseRisk('no')}
                className="min-h-11 rounded-lg border border-slate-200 px-4 text-sm font-semibold text-slate-700"
              >
                아니오
              </button>
            </DialogFooter>
            <DialogClose
              render={
                <button
                  type="button"
                  aria-label="위험성평가 선택 취소"
                  className="mt-2 min-h-11 w-full rounded-lg text-sm text-slate-500"
                />
              }
            >
              취소
            </DialogClose>
          </DialogContent>
        </Dialog>
      );
    if (modal === 'library') {
      const visible = filteredContent;
      // A quick preset is selectable only while its live library card exists
      // or the current record already carries a snapshot for it. Hidden or
      // deleted defaults must never be reintroduced by the “전체 4개” action.
      const quickSelectableIds = new Set(
        QUICK_PRESETS.filter(
          (preset) =>
            libraryItems.some((item) => item.id === preset.id) ||
            draftEntries.some((entry) => entry.contentId === preset.id),
        ).map((preset) => preset.id),
      );
      const allQuickSelected =
        quickSelectableIds.size > 0 &&
        [...quickSelectableIds].every((id) => draftSelectedIds.includes(id));
      const selectedCount = draftSelectedIds.filter(
        (id) =>
          libraryItems.some((item) => item.id === id) ||
          draftEntries.some((entry) => entry.contentId === id),
      ).length;
      return (
        <Dialog
          open={modal === 'library'}
          onOpenChange={(open) => {
            if (!open) closeLibrary();
          }}
        >
          <DialogContent
            initialFocus={libraryInitialFocusRef}
            finalFocus={modalFinalFocusRef}
            showCloseButton={false}
            className="content-picker-dialog top-auto bottom-0 max-h-[calc(100dvh-1rem)] max-w-none translate-y-0 rounded-b-none p-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:top-1/2 sm:bottom-auto sm:max-w-2xl sm:-translate-y-1/2 sm:rounded-xl"
          >
            <div className="flex items-start justify-between gap-2">
              <DialogHeader>
                <DialogTitle>오늘 TBM 수행내용 선택</DialogTitle>
                <DialogDescription>
                  여러 항목을 선택하면 TBM일지에 각 입력 필드가 생성됩니다.
                </DialogDescription>
              </DialogHeader>
              <DialogClose
                aria-label="닫기"
                render={
                  <button
                    type="button"
                    aria-label="콘텐츠 선택 닫기"
                    className="min-h-11 min-w-11 rounded-lg text-xl text-slate-500"
                  />
                }
              >
                ×
              </DialogClose>
            </div>
            <div className="content-picker-body">
              <div className="mt-3 flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() =>
                    (() => {
                      const nonQuick = draftSelectedIds.filter(
                        (id) => !QUICK_IDS.has(id),
                      );
                      const ids: string[] = allQuickSelected
                        ? nonQuick
                        : [...new Set([...nonQuick, ...quickSelectableIds])];
                      setDraftSelectedIds(ids);
                      setDraftEntries((entries) =>
                        entries.map((entry) =>
                          QUICK_PRESETS.some(
                            (preset) => preset.id === entry.contentId,
                          )
                            ? {
                                ...entry,
                                selected: ids.includes(entry.contentId),
                              }
                            : entry,
                        ),
                      );
                    })()
                  }
                  className="min-h-11 rounded-lg bg-emerald-50 px-3 text-xs font-semibold text-emerald-700"
                >
                  {allQuickSelected ? '전체 4개 해제' : '전체 4개 선택'}
                </button>
                <span
                  className="rounded-lg bg-slate-100 px-3 py-3 text-xs font-semibold text-slate-600"
                  aria-live="polite"
                >
                  선택 {selectedCount}개
                </span>
              </div>
              <div
                className="mt-3 grid gap-2 sm:grid-cols-2"
                aria-label="빠른 선택"
              >
                {QUICK_PRESETS.map((preset) => {
                  const liveItem = libraryItems.find(
                    (item) => item.id === preset.id,
                  );
                  const savedEntry = draftEntries.find(
                    (entry) => entry.contentId === preset.id,
                  );
                  const fallback =
                    liveItem ||
                    DEFAULT_CONTENT.find((item) => item.id === preset.id);
                  const disabled = !liveItem && !savedEntry;
                  return (
                    <label
                      key={`quick-${preset.id}`}
                      className={`flex min-h-11 items-center gap-2 rounded-lg border p-2 text-sm ${disabled ? 'cursor-not-allowed border-slate-100 text-slate-400' : 'cursor-pointer border-emerald-100 text-slate-700'}`}
                    >
                      <input
                        type="checkbox"
                        aria-label={`${preset.label} 빠른 선택`}
                        checked={draftSelectedIds.includes(preset.id)}
                        disabled={disabled}
                        onChange={() => {
                          if (fallback) toggleDraftContent(fallback);
                        }}
                        className="h-5 w-5 accent-emerald-600"
                      />
                      <span>{preset.label}</span>
                      {disabled && (
                        <span className="ml-auto text-[11px]">숨김</span>
                      )}
                    </label>
                  );
                })}
              </div>
              <div className="mt-3 grid gap-2 sm:grid-cols-[1fr_160px]">
                <input
                  aria-label="콘텐츠 검색"
                  ref={libraryInitialFocusRef}
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="콘텐츠 검색"
                  className="min-h-11 rounded-lg border border-slate-200 px-3 text-sm"
                />
                <select
                  value={category}
                  onChange={(event) =>
                    setCategory(event.target.value as CategoryFilter)
                  }
                  className="min-h-11 rounded-lg border border-slate-200 px-3 text-sm"
                >
                  {CATEGORIES.map((item) => (
                    <option key={item}>{item}</option>
                  ))}
                </select>
              </div>
              <div className="mt-3 space-y-2">
                {visible.length === 0 &&
                draftEntries.filter(
                  (entry) =>
                    !libraryItems.some((item) => item.id === entry.contentId),
                ).length === 0 ? (
                  <p className="rounded-lg border border-dashed border-slate-300 p-4 text-center text-sm text-slate-500">
                    검색 결과가 없습니다. 검색어·카테고리를 바꿔 보세요.
                  </p>
                ) : null}
                {visible.map((item) => {
                  const checked = draftSelectedIds.includes(item.id);
                  return (
                    <label
                      key={item.id}
                      aria-label={`${item.presetLabel || item.title} 선택`}
                      className="flex min-h-11 cursor-pointer items-start gap-3 rounded-xl border border-slate-200 p-3"
                    >
                      <input
                        aria-label={`${item.presetLabel || item.title} 선택`}
                        id={`library-content-${item.id}`}
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleDraftContent(item)}
                        className="mt-1 h-5 w-5 accent-emerald-600"
                      />
                      <span>
                        <span className="block font-semibold">
                          {item.presetLabel || item.title}
                        </span>
                        <span className="block text-xs leading-5 text-slate-500">
                          {item.summary}
                        </span>
                      </span>
                    </label>
                  );
                })}
              </div>
              {draftEntries
                .filter(
                  (entry) =>
                    !libraryItems.some((item) => item.id === entry.contentId),
                )
                .map((entry) => (
                  <label
                    key={entry.id}
                    aria-label={`${entry.snapshot.presetLabel || entry.snapshot.title} 선택`}
                    className="mt-2 flex min-h-11 cursor-pointer items-start gap-3 rounded-xl border border-amber-200 bg-amber-50 p-3"
                  >
                    <input
                      aria-label={`${entry.snapshot.presetLabel || entry.snapshot.title} 선택`}
                      type="checkbox"
                      checked={entry.selected}
                      onChange={() => {
                        const nextSelected = !entry.selected;
                        setDraftSelectedIds((ids) =>
                          nextSelected
                            ? [...new Set([...ids, entry.contentId])]
                            : ids.filter((id) => id !== entry.contentId),
                        );
                        setDraftEntries((entries) =>
                          entries.map((candidate) =>
                            candidate.id === entry.id
                              ? { ...candidate, selected: nextSelected }
                              : candidate,
                          ),
                        );
                      }}
                      className="mt-1 h-5 w-5 accent-emerald-600"
                    />
                    <span>
                      <span className="block font-semibold">
                        {entry.snapshot.presetLabel || entry.snapshot.title}
                      </span>
                      <span className="block text-xs text-amber-700">
                        현재 기록에 저장된 snapshot (라이브러리에서 삭제됨)
                      </span>
                    </span>
                  </label>
                ))}
            </div>
            <div className="content-picker-footer flex gap-2">
              <button
                type="button"
                onClick={closeLibrary}
                className="min-h-11 flex-1 rounded-lg border border-slate-200 text-sm font-semibold text-slate-700"
              >
                취소
              </button>
              <button
                type="button"
                onClick={applyDraftContents}
                className="min-h-11 flex-1 rounded-lg bg-emerald-700 text-sm font-semibold text-white"
              >
                적용
              </button>
            </div>
          </DialogContent>
        </Dialog>
      );
    }
    if (modal === 'delete-content' && deleteTarget)
      return (
        <AlertDialog
          open={modal === 'delete-content'}
          onOpenChange={(open) => {
            if (!open) closeDeleteDialog();
          }}
        >
          <AlertDialogContent
            initialFocus={deleteInitialFocusRef}
            finalFocus={modalFinalFocusRef}
            className="max-w-[calc(100%-2rem)] p-5"
          >
            <AlertDialogHeader>
              <AlertDialogTitle>콘텐츠를 삭제할까요?</AlertDialogTitle>
              <AlertDialogDescription>
                <strong className="block text-slate-900">
                  “{deleteTarget.presetLabel || deleteTarget.title}”
                </strong>
                {deleteTarget.origin === 'builtin'
                  ? '기본 콘텐츠는 숨김 처리됩니다. 이미 작성한 일지의 snapshot은 그대로 보존됩니다.'
                  : '삭제 후 복구할 수 없습니다. 이미 작성한 일지의 snapshot은 그대로 보존됩니다.'}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter className="mt-4 gap-2">
              <AlertDialogCancel
                ref={deleteInitialFocusRef}
                className="min-h-11 flex-1 text-sm sm:flex-none"
              >
                취소
              </AlertDialogCancel>
              <AlertDialogAction
                onClick={(event) => {
                  event.preventDefault();
                  void deleteContent();
                }}
                disabled={libraryWriting}
                className="min-h-11 flex-1 bg-red-600 text-sm font-semibold text-white sm:flex-none"
              >
                삭제
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      );
    if (modal === 'content-form' && contentForm)
      return (
        <Dialog
          open={modal === 'content-form'}
          onOpenChange={(open) => {
            if (!open) closeContentForm();
          }}
        >
          <DialogContent
            initialFocus={formInitialFocusRef}
            finalFocus={modalFinalFocusRef}
            showCloseButton={false}
            className="top-auto bottom-0 max-h-[calc(100dvh-1rem)] max-w-none translate-y-0 overflow-auto rounded-b-none p-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:top-1/2 sm:bottom-auto sm:max-w-2xl sm:-translate-y-1/2 sm:rounded-xl"
          >
            <fieldset disabled={libraryWriting} className="min-w-0">
              <div className="flex items-center justify-between">
                <DialogHeader>
                  <DialogTitle>
                    {editingContentId ? '콘텐츠 편집' : '콘텐츠 추가'}
                  </DialogTitle>
                  <DialogDescription className="sr-only">
                    콘텐츠 제목, 요약, 출처와 동적 입력 필드를 관리합니다.
                  </DialogDescription>
                </DialogHeader>
                <DialogClose
                  aria-label="닫기"
                  render={
                    <button
                      type="button"
                      aria-label="콘텐츠 폼 닫기"
                      className="min-h-11 min-w-11 text-xl text-slate-500"
                    />
                  }
                >
                  ×
                </DialogClose>
              </div>
              {contentFormError && (
                <p
                  role="alert"
                  aria-live="assertive"
                  className="mt-2 rounded-lg bg-red-50 p-2 text-sm text-red-700"
                >
                  {contentFormError}
                </p>
              )}
              <div className="mt-3 grid gap-3 sm:grid-cols-2">
                <label className="text-sm font-medium">
                  제목
                  <input
                    ref={formInitialFocusRef}
                    value={contentForm.title}
                    onChange={(event) =>
                      updateForm({ title: event.target.value })
                    }
                    className="mt-1 min-h-11 w-full rounded-lg border border-slate-200 px-3"
                  />
                </label>
                <label className="text-sm font-medium">
                  카테고리
                  <select
                    value={contentForm.category}
                    onChange={(event) =>
                      updateForm({
                        category: event.target.value as ContentCategory,
                      })
                    }
                    className="mt-1 min-h-11 w-full rounded-lg border border-slate-200 px-3"
                  >
                    {CATEGORIES.filter(
                      (item): item is ContentCategory => item !== '전체',
                    ).map((item) => (
                      <option key={item}>{item}</option>
                    ))}
                  </select>
                </label>
              </div>
              <label className="mt-3 block text-sm font-medium">
                요약
                <textarea
                  value={contentForm.summary}
                  onChange={(event) =>
                    updateForm({ summary: event.target.value })
                  }
                  rows={3}
                  className="mt-1 w-full rounded-lg border border-slate-200 p-3"
                />
              </label>
              <div className="mt-3 grid gap-3 sm:grid-cols-2">
                <label className="text-sm font-medium">
                  출처 기관
                  <input
                    value={contentForm.sourceOrg}
                    onChange={(event) =>
                      updateForm({ sourceOrg: event.target.value })
                    }
                    className="mt-1 min-h-11 w-full rounded-lg border border-slate-200 px-3"
                  />
                </label>
                <label className="text-sm font-medium">
                  출처 제목
                  <input
                    value={contentForm.sourceTitle}
                    onChange={(event) =>
                      updateForm({ sourceTitle: event.target.value })
                    }
                    className="mt-1 min-h-11 w-full rounded-lg border border-slate-200 px-3"
                  />
                </label>
                <label className="text-sm font-medium">
                  출처 URL
                  <input
                    value={contentForm.sourceUrl}
                    onChange={(event) =>
                      updateForm({ sourceUrl: event.target.value })
                    }
                    placeholder="https://"
                    className="mt-1 min-h-11 w-full rounded-lg border border-slate-200 px-3"
                  />
                </label>
                <label className="text-sm font-medium">
                  검토일
                  <input
                    value={contentForm.reviewDate}
                    onChange={(event) =>
                      updateForm({ reviewDate: event.target.value })
                    }
                    placeholder="YYYY.MM"
                    className="mt-1 min-h-11 w-full rounded-lg border border-slate-200 px-3"
                  />
                </label>
                <label className="text-sm font-medium">
                  버전
                  <input
                    value={contentForm.version}
                    onChange={(event) =>
                      updateForm({ version: event.target.value })
                    }
                    placeholder="예: 1.1"
                    className="mt-1 min-h-11 w-full rounded-lg border border-slate-200 px-3"
                  />
                </label>
              </div>
              <label className="mt-3 block text-sm font-medium">
                주의사항
                <textarea
                  value={contentForm.disclaimer}
                  onChange={(event) =>
                    updateForm({ disclaimer: event.target.value })
                  }
                  rows={2}
                  className="mt-1 w-full rounded-lg border border-slate-200 p-3"
                />
              </label>
              <div className="mt-4">
                <div className="flex items-center justify-between">
                  <h3 className="font-semibold">입력 필드</h3>
                  <button
                    type="button"
                    onClick={() =>
                      updateForm({
                        fields: [
                          ...(contentForm.fields ?? []),
                          {
                            id: makeUniqueFieldId(contentForm.fields ?? []),
                            label: '',
                            type: 'text',
                            required: false,
                            order: contentForm.fields?.length ?? 0,
                          },
                        ],
                      })
                    }
                    className="min-h-11 rounded-lg border border-slate-200 px-3 text-xs font-semibold"
                  >
                    + 필드 추가
                  </button>
                </div>
                {(contentForm.fields ?? []).map((field, index) => (
                  <div
                    key={`${field.id}-${index}`}
                    className="mt-2 grid gap-2 rounded-lg border border-slate-200 p-2 sm:grid-cols-[1fr_130px_auto_auto]"
                  >
                    <input
                      aria-label="필드 라벨"
                      value={field.label}
                      onChange={(event) =>
                        updateFormField(index, { label: event.target.value })
                      }
                      placeholder="필드 라벨"
                      className="min-h-11 rounded-lg border border-slate-200 px-2 text-sm"
                    />
                    <select
                      aria-label="필드 유형"
                      value={field.type}
                      onChange={(event) =>
                        updateFormField(index, {
                          type: event.target.value as ContentFieldType,
                        })
                      }
                      className="min-h-11 rounded-lg border border-slate-200 px-2 text-sm"
                    >
                      <option value="text">짧은 글</option>
                      <option value="textarea">긴 글</option>
                      <option value="boolean">확인</option>
                      <option value="select">선택</option>
                    </select>
                    <label className="flex min-h-11 items-center gap-1 text-xs">
                      <input
                        type="checkbox"
                        checked={field.required}
                        onChange={(event) =>
                          updateFormField(index, {
                            required: event.target.checked,
                          })
                        }
                      />
                      필수
                    </label>
                    <button
                      type="button"
                      onClick={() =>
                        updateForm({
                          fields: (contentForm.fields ?? []).filter(
                            (_, fieldIndex) => fieldIndex !== index,
                          ),
                        })
                      }
                      className="min-h-11 rounded-lg text-xs text-red-600"
                    >
                      삭제
                    </button>
                    {field.type === 'select' && (
                      <CommaListInput
                        aria-label="선택지"
                        values={field.options ?? []}
                        onValuesChange={(options) =>
                          updateFormField(index, { options })
                        }
                        placeholder="선택지(쉼표 구분)"
                        className="min-h-11 rounded-lg border border-slate-200 px-2 text-sm sm:col-span-4"
                      />
                    )}
                  </div>
                ))}
              </div>
              <div className="mt-4 flex gap-2">
                <DialogClose
                  render={
                    <button
                      type="button"
                      aria-label="콘텐츠 폼 취소"
                      className="min-h-11 flex-1 rounded-lg border border-slate-200 text-sm"
                    />
                  }
                >
                  취소
                </DialogClose>
                <button
                  type="button"
                  onClick={() => void saveContentFormAction()}
                  className="min-h-11 flex-1 rounded-lg bg-emerald-700 text-sm font-semibold text-white"
                >
                  저장
                </button>
              </div>
              {libraryUnsavedRef.current &&
                libraryRetryFromForm.current &&
                storage.saveLibraryConflictCopy && (
                  <button
                    type="button"
                    className="mt-3 min-h-11 w-full rounded-lg border border-amber-300 px-3 text-sm text-amber-900"
                    onClick={() => void saveContentFormAction(true)}
                  >
                    충돌한 입력을 별도 사본으로 보존
                  </button>
                )}
            </fieldset>
          </DialogContent>
        </Dialog>
      );
    return null;
  };

  const navigation = [
    { id: 'home' as const, label: '대시보드', Icon: LayoutDashboard },
    { id: 'edit' as const, label: '기록 작성', Icon: FilePenLine },
    { id: 'library' as const, label: '콘텐츠', Icon: BookOpen },
    { id: 'settings' as const, label: '설정', Icon: Settings2 },
  ];
  const navigate = (target: View) => {
    if (target === view) return;
    if (target === 'home') {
      void goHome();
      return;
    }
    if (target === 'edit') {
      if (current) setView('edit');
      else void begin();
    } else {
      // An idle timer firing on another view would clear that view's notice.
      void flushScheduledSave();
      dismissValidationNotice();
      setView(target);
    }
  };

  if (!ready)
    return (
      <output className="block p-6 text-center">
        {loadError ? message : '암호화 기록을 불러오는 중입니다.'}
        {loadError && (
          <button
            className="action-primary mt-4"
            onClick={() => {
              setLoadError(false);
              setLoadAttempt((value) => value + 1);
            }}
          >
            기기 기록 불러오기 재시도
          </button>
        )}
      </output>
    );

  return (
    <>
      {refreshing && (
        <output className="fixed top-3 left-1/2 z-50 -translate-x-1/2 rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-700 shadow">
          다른 기기의 변경을 반영하는 중입니다.
        </output>
      )}
      <div className="app-shell" inert={refreshing} aria-busy={refreshing}>
      <a className="skip-link" href="#workspace">
        본문으로 건너뛰기
      </a>
      <aside className="app-sidebar">
        <button
          className="app-brand"
          type="button"
          onClick={() => navigate('home')}
          aria-label="TBM 안전기록 대시보드"
        >
          <span className="brand-mark">
            <ShieldCheck size={25} aria-hidden="true" />
          </span>
          <span>
            <strong>
              TBM <span>안전기록</span>
            </strong>
            <small>현장 안전관리 워크스페이스</small>
          </span>
        </button>
        <p className="nav-caption">WORKSPACE</p>
        <nav className="desktop-nav" aria-label="주 메뉴">
          {navigation.map(({ id, label, Icon }) => (
            <button
              key={id}
              type="button"
              onClick={() => navigate(id)}
              className={view === id ? 'selected' : ''}
              aria-current={view === id ? 'page' : undefined}
            >
              <Icon size={20} aria-hidden="true" />
              <span>{label}</span>
              {view === id && <span className="nav-dot" />}
            </button>
          ))}
        </nav>
        <div className="sidebar-footer">
          <LockKeyhole size={17} aria-hidden="true" />
          <span>
            암호화 저장<small>본인의 키로만 기록과 사진 열람</small>
          </span>
        </div>
      </aside>
      <div className="workspace-shell">
        <header className="workspace-header">
          <button
            type="button"
            className="mobile-brand"
            onClick={() => navigate('home')}
          >
            <ShieldCheck size={25} aria-hidden="true" />
            <span>TBM 안전기록</span>
          </button>
          <div className="breadcrumb">
            <span>워크스페이스</span>
            <ChevronRight size={14} aria-hidden="true" />
            <strong>
              {navigation.find((item) => item.id === view)?.label}
            </strong>
          </div>
          <span className="storage-indicator">
            <span /> 로컬 저장
          </span>
        </header>
        <main
          id="workspace"
          className={`workspace-content view-${view}`}
          tabIndex={-1}
        >
          {/* In-progress autosave must not insert/remove a row above the form. */}
          {((!saving && unsaved) || libraryUnsavedRef.current) && (
            <output className="block border-b border-amber-300 bg-amber-50 p-3 text-sm text-amber-950">
              {saving > 0
                ? '변경 내용을 기기에 암호화 저장하고 있습니다.'
                : '아직 저장되지 않은 내용이 있습니다. 이 화면을 유지해 주세요.'}
              {!saving && unsaved && (
                <button
                  type="button"
                  className="ml-3 underline"
                  onClick={() => void persist(logsRef.current)}
                >
                  기록 저장 다시 시도
                </button>
              )}
              {!saving && unsaved && storage.saveConflictCopies && (
                <button
                  type="button"
                  className="ml-3 underline"
                  onClick={() => void preserveConflictCopies()}
                >
                  화면 변경을 새 초안으로 보존
                </button>
              )}
              {!saving && libraryUnsavedRef.current && (
                <button
                  type="button"
                  className="ml-3 underline"
                  onClick={() =>
                    void persistLibrary(
                      libraryUnsavedRef.current!,
                      '콘텐츠를 암호화 저장했습니다.',
                    )
                  }
                >
                  콘텐츠 저장 다시 시도
                </button>
              )}
              {!saving &&
                libraryUnsavedRef.current &&
                !formDirtyRef.current &&
                storage.saveLibraryConflictCopy && (
                  <button
                    type="button"
                    className="ml-3 underline"
                    onClick={() =>
                      void persistLibrary(
                        libraryUnsavedRef.current!,
                        '',
                        false,
                        true,
                      )
                    }
                  >
                    콘텐츠 변경을 별도 사본으로 보존
                  </button>
                )}
              {!saving && libraryUnsavedRef.current && (
                <button
                  type="button"
                  className="ml-3 underline"
                  onClick={() => {
                    if (
                      !confirm(
                        '저장하지 못한 콘텐츠 변경을 취소할까요? 마지막으로 저장된 콘텐츠는 유지됩니다.',
                      )
                    )
                      return;
                    libraryUnsavedRef.current = null;
                    libraryRetryFromForm.current = false;
                    if (!hasUnsavedInput())
                      storage.acknowledgeDiscardedWrite?.();
                    notifyDirty();
                    setLibraryError('');
                    setMessage('저장하지 않은 콘텐츠 변경을 취소했습니다.');
                  }}
                >
                  콘텐츠 변경 취소
                </button>
              )}
            </output>
          )}
          {message && !(view === 'edit' && step === 'complete') && (
            <output className="notice-message">{message}</output>
          )}
          {view === 'home' && renderHome()}
          {view === 'edit' && renderEditor()}
          {view === 'library' && renderLibrary()}
          {view === 'settings' && renderSettings()}
          <footer className="workspace-footer">
            <ShieldCheck size={14} aria-hidden="true" /> TBM 안전기록{' '}
            <span>작업 전 확인, 현장의 안전을 위한 기록</span>
          </footer>
        </main>
      </div>
      <nav className="mobile-nav" aria-label="모바일 주 메뉴">
        {navigation.map(({ id, label, Icon }) => (
          <button
            key={id}
            type="button"
            onClick={() => navigate(id)}
            className={view === id ? 'selected' : ''}
            aria-current={view === id ? 'page' : undefined}
          >
            <span>
              <Icon size={21} aria-hidden="true" />
            </span>
            {label}
          </button>
        ))}
      </nav>
      {renderModal()}
      </div>
    </>
  );
}
