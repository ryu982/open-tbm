'use client';

/* oxlint-disable no-img-element, react-compiler, no-useless-fallback-in-spread */

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  completeLog,
  estimateStorageBytes,
  loadContentLibrary,
  loadLogs,
  mergeContentLibrary,
  resetContentLibrary,
  resetLogs,
  saveContentLibrary,
  saveLogs,
  type ContentLibraryState,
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
  type ContentItem,
} from '@/lib/content';
import { processImage } from '@/lib/photo';
import { exportReport } from '@/lib/pdf';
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
type ModalKind = 'library' | 'risk' | 'content-form' | 'delete-content' | null;
type CategoryFilter = '전체' | ContentCategory;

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

const fieldValueText = (value: ContentFieldValue) =>
  typeof value === 'boolean' ? (value ? '예' : '아니오') : value || '-';

export default function TBMApp() {
  const [logs, setLogs] = useState<TBMLog[]>([]);
  const logsRef = useRef<TBMLog[]>([]);
  const [logsStorageBlocked, setLogsStorageBlocked] = useState(false);
  const [current, setCurrent] = useState<TBMLog | null>(null);
  const currentRef = useRef<TBMLog | null>(null);
  const [step, setStep] = useState<EditorStep>('tbm');
  const [view, setView] = useState<View>('home');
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
  const cameraRef = useRef<HTMLInputElement>(null);
  const galleryRef = useRef<HTMLInputElement>(null);
  const firstErrorRef = useRef<
    | HTMLInputElement
    | HTMLTextAreaElement
    | HTMLSelectElement
    | HTMLButtonElement
    | null
  >(null);
  // Controlled dialogs do not have a trigger element for Base UI to discover.
  // Supply explicit initial/final refs so the primitive owns focus trapping,
  // Escape dismissal, inertness, and focus restoration.
  const modalFinalFocusRef = useRef<HTMLElement | null>(null);
  const libraryInitialFocusRef = useRef<HTMLInputElement | null>(null);
  const riskInitialFocusRef = useRef<HTMLButtonElement | null>(null);
  const formInitialFocusRef = useRef<HTMLInputElement | null>(null);
  const deleteInitialFocusRef = useRef<HTMLButtonElement | null>(null);
  const captureModalInvoker = () => {
    modalFinalFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
  };

  useEffect(() => {
    const loaded = loadLogs();
    logsRef.current = loaded;
    setLogs([...loaded]);
    if (loaded.error) {
      setMessage(loaded.error);
      // Any parse/shape warning means the original key may contain records we
      // cannot safely round-trip. Keep editing read-only until the user
      // explicitly resets records; this prevents a partial save from erasing
      // the malformed tail.
      setLogsStorageBlocked(Boolean(loaded.blocked ?? loaded.error));
    }
    const library = loadContentLibrary();
    setLibraryState(library.state);
    setLibraryItems(mergeContentLibrary(DEFAULT_CONTENT, library.state));
    setLibraryStorageBlocked(Boolean(library.blocked));
    if (library.error) setLibraryError(library.error);
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined' || !('serviceWorker' in navigator))
      return;
    if (!window.isSecureContext && window.location.hostname !== 'localhost')
      return;
    void navigator.serviceWorker.register('/sw.js').catch(() => undefined);
  }, []);

  const persist = (nextLogs: TBMLog[], notice = '자동 저장됨'): boolean => {
    if (logsStorageBlocked) {
      setMessage(
        '저장된 TBM 원본이 손상되어 자동 저장을 중지했습니다. 설정에서 기록을 초기화한 뒤 다시 시도하세요.',
      );
      return false;
    }
    const result = saveLogs(nextLogs);
    if (result.ok) {
      logsRef.current = nextLogs;
      setLogs([...nextLogs]);
      setMessage(notice);
      return true;
    }
    setMessage(
      '저장공간이 부족하거나 비공개 모드입니다. 사진을 줄이거나 PDF로 내보낸 뒤 초기화하세요.',
    );
    return false;
  };
  const setActive = (next: TBMLog | null) => {
    currentRef.current = next;
    setCurrent(next);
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
      (key) =>
        !sameRecordValue(
          base[key],
          patch[key as keyof TBMLog],
        ),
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
  const update = (patch: Partial<TBMLog>, notice?: string): boolean => {
    const base = currentRef.current;
    if (!base) return false;
    const next = prepareUpdatedLog(base, patch);
    if (!next) return true;
    const saved = persist(logListWith(next), notice);
    // Preserve the user's edit locally when storage fails, but a completed
    // record is now visibly draft/dirty rather than falsely shown as saved.
    setActive(next);
    return saved;
  };
  const begin = (log?: TBMLog) => {
    const selected = log ? cloneLog(log) : emptyLog();
    setActive(selected);
    setStep(log?.status === 'completed' ? 'complete' : 'tbm');
    setView('edit');
    setMessage('');
  };
  const goHome = () => {
    setActive(null);
    setStep('tbm');
    setView('home');
    setModal(null);
  };
  const removeLog = (id: string) => {
    if (
      !window.confirm('이 기록을 삭제할까요? 삭제 후에는 복구할 수 없습니다.')
    )
      return;
    const saved = persist(
      logsRef.current.filter((log) => log.id !== id),
      '기록을 삭제했습니다.',
    );
    if (saved && currentRef.current?.id === id) goHome();
  };
  const duplicateLog = (log: TBMLog) => {
    const now = Date.now();
    const copy = cloneLog(log);
    const duplicate = {
      ...copy,
      id: makeId(),
      status: 'draft' as const,
      riskAssessmentDecision: 'unanswered' as RiskDecision,
      riskAssessment: false,
      revision: 1,
      completedAt: undefined,
      createdAt: now,
      updatedAt: now,
    };
    const nextLogs = [duplicate, ...logsRef.current];
    persist(nextLogs, '기록을 복제했습니다.');
    setActive(duplicate);
    setView('edit');
    setStep('tbm');
  };
  const updateText = (key: string, value: string) =>
    update({ [key]: value } as Partial<TBMLog>);
  const updateHazard = (index: number, patch: Partial<Hazard>) => {
    const base = currentRef.current;
    if (!base) return;
    const hazards = [...(base.hazards ?? [])];
    if (!hazards[index]) return;
    hazards[index] = { ...hazards[index], ...patch };
    update({ hazards });
  };
  const updatePhoto = (index: number, patch: Partial<Photo>) => {
    const base = currentRef.current;
    if (!base) return;
    const photos = [...(base.photos ?? [])];
    if (!photos[index]) return;
    photos[index] = { ...photos[index], ...patch };
    update({ photos });
  };
  const photoAdd = async (
    files: FileList | null,
    source: '카메라' | '갤러리',
  ) => {
    if (!files || !currentRef.current) return;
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
    if (latest && processed.length)
      update({ photos: [...processed, ...(latest.photos ?? [])] });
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
    setModal(null);
    setContentForm(null);
    setContentFormError('');
  };
  const closeDeleteDialog = () => {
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
    update(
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
  ) => {
    const base = currentRef.current;
    if (!base) return;
    const entries = (base.tbmContents ?? []).map((entry) =>
      entry.id === entryId
        ? { ...entry, responses: { ...entry.responses, [fieldId]: value } }
        : entry,
    );
    const next = syncLegacyProjection({ ...base }, entries);
    update({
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
  };

  const validateTBM = () => {
    const active = currentRef.current;
    if (!active) return false;
    firstErrorRef.current = null;
    const errors: Record<string, string> = {};
    for (const [key, label] of META_FIELDS)
      if (!String(active[key] ?? '').trim())
        errors[key] = `${label}을(를) 입력해 주세요.`;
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
    const firstKey = Object.keys(errors)[0];
    if (firstKey) {
      const targetId =
        firstKey === 'contents'
          ? 'tbm-content-picker'
          : firstKey.startsWith('content-')
            ? firstKey
            : `tbm-${firstKey}`;
      const target = document.getElementById(targetId);
      const focusTarget =
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement ||
        target instanceof HTMLButtonElement
          ? target
          : document.getElementById(`${targetId}-unanswered`);
      if (
        focusTarget instanceof HTMLInputElement ||
        focusTarget instanceof HTMLTextAreaElement ||
        focusTarget instanceof HTMLSelectElement ||
        focusTarget instanceof HTMLButtonElement
      )
        firstErrorRef.current = focusTarget;
    }
    setValidationErrors(errors);
    if (Object.keys(errors).length) {
      setMessage(Object.values(errors)[0]);
      window.setTimeout(() => {
        firstErrorRef.current?.scrollIntoView({ block: 'center' });
        firstErrorRef.current?.focus();
      }, 0);
      return false;
    }
    return true;
  };
  const validateRisk = () => {
    const active = currentRef.current;
    if (!active) return false;
    if (
      (active.hazards ?? []).some(
        (hazard) => !hazard.name.trim() || !hazard.control.trim(),
      )
    ) {
      setMessage('위험요인과 통제대책을 입력해 주세요.');
      return false;
    }
    return true;
  };
  const goNext = () => {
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
  const chooseRisk = (decision: RiskDecision) => {
    const base = currentRef.current;
    if (!base) return;
    const patch: Partial<TBMLog> =
      decision === 'yes'
        ? { riskAssessmentDecision: 'yes', riskAssessment: true }
        : { riskAssessmentDecision: 'no', riskAssessment: false };
    const next = prepareUpdatedLog(base, patch);
    if (next && !persist(logListWith(next), '위험성평가 선택을 저장했습니다.'))
      return;
    if (next) setActive(next);
    setModal(null);
    setStep(decision === 'yes' ? 'risk' : 'complete');
  };
  const complete = () => {
    const active = currentRef.current;
    if (!active) return;
    if (active.status === 'completed' && active.completedAt) {
      setMessage('이미 작성완료로 저장된 기록입니다.');
      return;
    }
    if (!validateTBM()) return;
    if (active.riskAssessmentDecision === 'yes' && !validateRisk())
      return;
    const now = Date.now();
    const next = completeLog(active, now);
    if (!next) return;
    if (persist(logListWith(next), '작성완료 상태로 저장했습니다.')) {
      setActive(next);
      return;
    }
    // Do not expose a completion state that was not written. The current
    // revision remains unchanged and the user can retry after resolving the
    // storage problem.
    setActive(
      active.status === 'draft'
        ? active
        : { ...active, status: 'draft', completedAt: undefined },
    );
  };
  const exportPdf = async () => {
    const active = currentRef.current;
    if (!active || !reportRef.current) {
      setMessage('작성완료 미리보기를 먼저 열어 주세요.');
      return;
    }
    try {
      const filename = await exportReport(reportRef.current, active);
      setMessage(`${filename} 파일을 저장하거나 공유했습니다.`);
    } catch (error) {
      setMessage(
        error instanceof Error ? error.message : 'PDF를 만들지 못했습니다.',
      );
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

  const persistLibrary = (next: ContentLibraryState, notice: string): boolean => {
    if (libraryStorageBlocked) {
      setLibraryError(
        '손상된 콘텐츠 라이브러리 원본을 보존 중입니다. 먼저 콘텐츠를 기본값으로 복원한 뒤 다시 시도하세요.',
      );
      return false;
    }
    const result = saveContentLibrary(next);
    if (!result.ok) {
      setMessage('콘텐츠 라이브러리를 저장하지 못했습니다.');
      return false;
    }
    setLibraryState(next);
    setLibraryItems(mergeContentLibrary(DEFAULT_CONTENT, next));
    setMessage(notice);
    return true;
  };
  const openContentForm = (item?: ContentItem) => {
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
  const updateForm = (patch: Partial<ContentItem>) =>
    setContentForm((form) => (form ? { ...form, ...patch } : form));
  const updateFormField = (
    index: number,
    patch: Partial<ContentFieldDefinition>,
  ) =>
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
  const saveContentFormAction = () => {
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
            ? (field.options ?? []).map((option) => option.trim()).filter(Boolean)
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
          overrides: { ...libraryState.overrides, [normalized.id]: normalized },
        },
        '기본 콘텐츠를 수정했습니다.',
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
      )
          : persistLibrary(
        {
          ...libraryState,
          customItems: [...libraryState.customItems, normalized],
        },
        '콘텐츠를 추가했습니다.',
      );
    if (!saved) return;
    setModal(null);
    setContentForm(null);
    setContentFormError('');
  };
  const deleteContent = () => {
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
    if (!saved) return;
    setDeleteTarget(null);
    setModal(null);
  };
  const restoreBuiltin = (item: ContentItem) =>
    persistLibrary(
      {
        ...libraryState,
        hiddenDefaultIds: libraryState.hiddenDefaultIds.filter(
          (id) => id !== item.id,
        ),
      },
      '기본 콘텐츠를 복구했습니다.',
    );
  const resetBuiltinOverride = (item: ContentItem) => {
    const overrides = { ...libraryState.overrides };
    delete overrides[item.id];
    persistLibrary({ ...libraryState, overrides }, '기본값으로 되돌렸습니다.');
  };

  const renderHome = () => {
    const completedCount = logs.filter(
      (log) => log.status === 'completed',
    ).length;
    return (
      <section className="space-y-4">
        <div className="rounded-2xl bg-slate-900 p-5 text-white shadow-lg">
          <p className="text-xs font-semibold uppercase tracking-[0.2em] text-emerald-300">
            현장 기록 도구
          </p>
          <h2 className="mt-2 text-2xl font-bold">TBM 안전기록</h2>
          <p className="mt-2 text-sm text-slate-300">
            TBM 수행내용과 위험성평가를 남기고 사진 포함 보고서를 저장하세요.
          </p>
          <button
            type="button"
            onClick={() => begin()}
            className="mt-4 min-h-11 rounded-xl bg-emerald-500 px-4 text-sm font-semibold"
          >
            + 새 TBM 기록 시작
          </button>
        </div>
        <div className="grid grid-cols-3 gap-2">
          <button
            type="button"
            onClick={() => setView('library')}
            className="min-h-11 rounded-xl bg-white p-3 text-left text-sm shadow-sm ring-1 ring-slate-200"
          >
            <span className="block text-lg">▦</span>
            <b>콘텐츠</b>
            <span className="block text-xs text-slate-500">라이브러리</span>
          </button>
          <button
            type="button"
            onClick={() => setView('settings')}
            className="min-h-11 rounded-xl bg-white p-3 text-left text-sm shadow-sm ring-1 ring-slate-200"
          >
            <span className="block text-lg">⚙</span>
            <b>설정</b>
            <span className="block text-xs text-slate-500">저장·개인정보</span>
          </button>
          <button
            type="button"
            onClick={() => begin()}
            className="min-h-11 rounded-xl bg-emerald-600 p-3 text-left text-sm text-white shadow-sm"
          >
            <span className="block text-lg">＋</span>
            <b>기록 작성</b>
            <span className="block text-xs text-emerald-100">TBM일지</span>
          </button>
        </div>
        <div className="grid grid-cols-3 gap-2">
          <div className="rounded-xl bg-white p-3 ring-1 ring-slate-200">
            <p className="text-xs text-slate-500">전체 기록</p>
            <p className="text-2xl font-bold">{logs.length}</p>
          </div>
          <div className="rounded-xl bg-white p-3 ring-1 ring-slate-200">
            <p className="text-xs text-slate-500">초안</p>
            <p className="text-2xl font-bold text-amber-600">
              {logs.length - completedCount}
            </p>
          </div>
          <div className="rounded-xl bg-white p-3 ring-1 ring-slate-200">
            <p className="text-xs text-slate-500">작성완료</p>
            <p className="text-2xl font-bold text-emerald-700">
              {completedCount}
            </p>
          </div>
        </div>
        <div>
          <div className="mb-2 flex items-center justify-between">
            <h3 className="font-bold">최근 기록</h3>
            <span className="text-xs text-slate-500">기기 내 저장</span>
          </div>
          {logs.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-8 text-center text-sm text-slate-500">
              저장된 기록이 없습니다.
              <br />첫 TBM 기록을 시작해 보세요.
            </div>
          ) : (
            <div className="space-y-2">
              {logs.map((log) => (
                <article
                  key={log.id}
                  className="rounded-2xl bg-white p-3 shadow-sm ring-1 ring-slate-200"
                >
                  <button
                    type="button"
                    onClick={() => begin(log)}
                    className="w-full text-left"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <strong className="truncate">
                        {log.site || '제목 없는 기록'}
                      </strong>
                      <span
                        className={`shrink-0 rounded-full px-2 py-1 text-[11px] font-semibold ${log.status === 'completed' ? 'bg-emerald-100 text-emerald-700' : 'bg-amber-100 text-amber-700'}`}
                      >
                        {log.status === 'completed' ? '작성완료' : '초안'}
                      </span>
                    </div>
                    <p className="mt-1 text-sm text-slate-600">
                      {log.work || log.place || '내용을 입력하세요'}
                    </p>
                    <p className="mt-1 text-xs text-slate-400">
                      {log.date} {log.time} · {(log.attendees ?? []).length}명
                      참석
                    </p>
                  </button>
                  <div className="mt-2 flex gap-2 border-t border-slate-100 pt-2">
                    <button
                      type="button"
                      onClick={() => duplicateLog(log)}
                      className="min-h-11 flex-1 rounded-lg border border-slate-200 text-xs font-semibold text-slate-600"
                    >
                      복제
                    </button>
                    <button
                      type="button"
                      onClick={() => removeLog(log.id)}
                      className="min-h-11 flex-1 rounded-lg border border-red-100 text-xs font-semibold text-red-600"
                    >
                      삭제
                    </button>
                  </div>
                </article>
              ))}
            </div>
          )}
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
    const setValue = (next: ContentFieldValue) =>
      updateEntryResponse(entry.id, definition.id, next);
    const common = {
      id: errorKey,
      'aria-invalid': Boolean(error),
      'aria-describedby': error ? `${errorKey}-error` : undefined,
      ref: error
        ? (
            node:
              | HTMLInputElement
              | HTMLTextAreaElement
              | HTMLSelectElement
              | null,
          ) => {
            if (!firstErrorRef.current) firstErrorRef.current = node;
          }
        : undefined,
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
                      ref={
                        error && option.response === null
                          ? (node) => {
                              if (!firstErrorRef.current)
                                firstErrorRef.current = node;
                            }
                          : undefined
                      }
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
            onChange={(event) => setValue(event.target.value)}
            rows={3}
            placeholder={definition.placeholder}
            className="mt-1 w-full rounded-lg border border-slate-200 p-3 text-sm"
          />
            ) : (
          <input
            {...common}
            value={typeof value === 'string' ? value : ''}
            onChange={(event) => setValue(event.target.value)}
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
    return (
      <div>
        <h2 className="mb-4 text-xl font-bold">TBM일지</h2>
        <div className="grid gap-3 sm:grid-cols-2">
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
                ref={
                  validationErrors[key]
                    ? (node) => {
                        if (!firstErrorRef.current) firstErrorRef.current = node;
                      }
                    : undefined
                }
                onChange={(event) => updateText(key, event.target.value)}
                className="mt-1 min-h-11 w-full rounded-lg border border-slate-200 px-3 text-sm outline-none focus:ring-2 focus:ring-emerald-500"
              />
              {validationErrors[key] && (
                <span id={`tbm-${key}-error`} className="mt-1 block text-xs text-red-600">
                  {validationErrors[key]}
                </span>
              )}
            </label>
          ))}
        </div>
        <label className="mt-3 block text-sm font-medium text-slate-700">
          참석자{' '}
          <span className="font-normal text-slate-400">(쉼표로 구분)</span>
              <input
                id="tbm-attendees"
            value={(current.attendees ?? []).join(', ')}
            onChange={(event) =>
              update({
                attendees: event.target.value
                  .split(',')
                  .map((item) => item.trim())
                  .filter(Boolean),
              })
            }
            className="mt-1 min-h-11 w-full rounded-lg border border-slate-200 px-3 text-sm"
            placeholder="홍길동, 김안전"
          />
        </label>
        <label className="mt-3 block text-sm font-medium text-slate-700">
          상세 설명
          <textarea
            value={current.description}
            onChange={(event) => update({ description: event.target.value })}
            rows={3}
            className="mt-1 w-full rounded-lg border border-slate-200 p-3 text-sm"
            placeholder="오늘 작업의 범위와 특이사항"
          />
        </label>
        <div className="mt-5 rounded-xl border border-emerald-100 bg-emerald-50 p-3">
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
                validationErrors.contents ? 'tbm-content-picker-error' : undefined
              }
              onClick={openLibrary}
              className="min-h-11 rounded-lg bg-emerald-700 px-3 text-xs font-semibold text-white"
            >
              콘텐츠 선택
            </button>
          </div>
          {validationErrors.contents && (
            <p id="tbm-content-picker-error" className="mt-2 text-xs text-red-600">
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
                      update({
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
        <div className="mt-5">
          <h3 className="mb-2 text-sm font-semibold">사진</h3>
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
                        updatePhoto(index, { caption: event.target.value })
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
                        update({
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
                  value={hazard.name}
                  onChange={(event) =>
                    updateHazard(index, { name: event.target.value })
                  }
                  className="mt-1 min-h-11 w-full rounded-lg border border-slate-200 bg-white px-2 text-sm"
                  placeholder="예: 중량물 이동 중 협착"
                />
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
                    updateHazard(index, { outcome: event.target.value })
                  }
                  className="mt-1 min-h-11 w-full rounded-lg border border-slate-200 bg-white px-2 text-sm"
                  placeholder="부상·설비 손상 등"
                />
              </label>
              <label className="text-xs font-semibold text-slate-600">
                통제대책
                <input
                  value={hazard.control}
                  onChange={(event) =>
                    updateHazard(index, { control: event.target.value })
                  }
                  className="mt-1 min-h-11 w-full rounded-lg border border-slate-200 bg-white px-2 text-sm"
                  placeholder="유도자 배치·작업중지 등"
                />
              </label>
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
                  update({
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
          type="button"
          onClick={() =>
            update({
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
    const selectedPhotos = (current.photos ?? []).filter(
      (photo) => photo.include,
    );
    const selectedEntries = (current.tbmContents ?? []).filter(
      (entry) => entry.selected,
    );
    const legacyEntries = selectedEntries.filter(
      (entry) =>
        entry.contentId.startsWith('legacy-') ||
        entry.snapshot.version === 'legacy',
    );
    const reportEntries = selectedEntries.filter(
      (entry) => !legacyEntries.includes(entry),
    );
    return (
      <div>
        <h2 className="mb-3 text-xl font-bold">작성완료</h2>
        <div
          ref={reportRef}
          className="rounded-xl border border-slate-200 bg-white p-4 text-sm leading-6"
        >
          <h1 className="text-xl font-bold">작성완료</h1>
          <h2 className="mt-4 border-b border-emerald-600 pb-1 font-bold">
            TBM일지
          </h2>
          <p>
            {current.date} {current.time} · {current.site} · {current.place}
          </p>
          <p>
            작업: {current.work}
            <br />
            리더: {current.leader}
          </p>
          <p>
            설명: {current.description || '-'}
            <br />
            참석자: {(current.attendees ?? []).join(', ') || '없음'}
          </p>
          <h2 className="mt-4 border-b border-emerald-600 pb-1 font-bold">
            위험성평가
          </h2>
          <p>
            {current.riskAssessmentDecision === 'no'
              ? '미실시(사용자 선택)'
              : current.riskAssessmentDecision === 'yes'
                ? '실시'
                : '미결정'}
          </p>
          {current.riskAssessmentDecision === 'yes' &&
            (current.hazards ?? []).map((hazard) => (
              <p key={hazard.id}>
                • {hazard.name || '미입력'} ({hazard.level}) · 결과{' '}
                {hazard.outcome || '-'} · 대책 {hazard.control || '-'} ·{' '}
                {hazard.status}
              </p>
            ))}
          <h2 className="mt-4 border-b border-emerald-600 pb-1 font-bold">
            오늘 TBM 수행내용
          </h2>
          {reportEntries.length === 0 && legacyEntries.length === 0 ? (
            <p>선택된 수행내용이 없습니다.</p>
          ) : (
            reportEntries.map((entry) => (
              <div key={entry.id} className="mb-3 rounded-lg bg-slate-50 p-2">
                {entry.snapshot.category && (
                  <p className="text-xs font-semibold text-emerald-700">
                    {entry.snapshot.category}
                  </p>
                )}
                <p className="font-semibold">
                  {entry.snapshot.presetLabel || entry.snapshot.title}
                </p>
                <p>{entry.snapshot.summary}</p>
                {[...(entry.snapshot.fields ?? [])]
                  .sort((a, b) => a.order - b.order)
                  .map((definition) => (
                    <p key={definition.id}>
                      {definition.label}:{' '}
                      {fieldValueText(entry.responses[definition.id])}
                    </p>
                  ))}
                <p className="text-xs text-slate-500">
                  출처: {entry.snapshot.sourceOrg || '출처 미상'} ·{' '}
                  {entry.snapshot.sourceTitle || '자료 제목 미상'} · v
                  {entry.snapshot.version}
                  {entry.snapshot.reviewDate
                    ? ` · 검토 ${entry.snapshot.reviewDate}`
                    : ''}
                </p>
                {entry.snapshot.sourceUrl && (
                  <p className="break-all text-xs text-slate-400">
                    {entry.snapshot.sourceUrl}
                  </p>
                )}
                {entry.snapshot.disclaimer && (
                  <p className="text-xs text-amber-700">
                    주의: {entry.snapshot.disclaimer}
                  </p>
                )}
                {entry.snapshot.capturedAt ? (
                  <p className="text-xs text-slate-400">
                    snapshot 기록 시각:{' '}
                    {displayDateTime(
                      new Date(entry.snapshot.capturedAt).toISOString(),
                    )}
                  </p>
                ) : null}
              </div>
            ))
          )}
          {legacyEntries.length > 0 && (
            <section className="mt-4 rounded-lg border border-amber-200 bg-amber-50 p-2">
              <h3 className="font-semibold">이전 형식 기록</h3>
              {legacyEntries.map((entry) => (
                <p
                  key={`legacy-report-${entry.id}`}
                  className="text-xs text-amber-900"
                >
                  {entry.snapshot.title}:{' '}
                  {Object.entries(entry.responses)
                    .map(([key, value]) => `${key}=${fieldValueText(value)}`)
                    .join(' · ')}
                </p>
              ))}
            </section>
          )}
          <h2 className="mt-4 border-b border-emerald-600 pb-1 font-bold">
            사진
          </h2>
          {selectedPhotos.length === 0 ? (
            <p>보고서에 포함한 사진이 없습니다.</p>
          ) : (
            <div className="grid grid-cols-2 gap-2">
              {selectedPhotos.map((photo, index) => (
                <div key={photo.id}>
                  <img
                    src={photo.dataUrl}
                    alt={photo.caption || `보고서 사진 ${index + 1}`}
                    className="w-full rounded-lg"
                  />
                  <p className="mt-1 text-[11px] leading-4 text-slate-500">
                    {photo.caption || `사진 ${index + 1}`}
                    <br />
                    {photo.source} · 촬영 {displayDateTime(photo.capturedAt)} (
                    {photo.captureTimeSource || '출처 미상'})<br />
                    등록 {displayDateTime(photo.registeredAt)} ·{' '}
                    {photo.timeZone || ''}
                  </p>
                </div>
              ))}
            </div>
          )}
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          <button
            type="button"
            onClick={complete}
            className="min-h-11 rounded-lg bg-emerald-600 px-4 text-sm font-semibold text-white"
          >
            작성완료
          </button>
          <button
            type="button"
            onClick={() => {
              void exportPdf();
            }}
            className="min-h-11 rounded-lg bg-slate-900 px-4 text-sm font-semibold text-white"
          >
            PDF 내보내기·공유
          </button>
          <button
            type="button"
            onClick={goHome}
            className="min-h-11 rounded-lg border border-slate-200 px-4 text-sm font-semibold text-slate-700"
          >
            목록으로
          </button>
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
      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <button
            type="button"
            onClick={goHome}
            className="min-h-11 rounded-lg px-2 text-sm font-semibold text-slate-600"
          >
            ← 목록
          </button>
          <span className="rounded-full bg-slate-200 px-3 py-1 text-xs text-slate-600">
            {current.status === 'completed' ? '작성완료 기록' : '초안 자동저장'}
          </span>
        </div>
        <div
          className="flex gap-1 overflow-x-auto rounded-xl bg-white p-2 shadow-sm ring-1 ring-slate-200"
          aria-label="작성 단계"
        >
          {steps.map((item, index) => (
            <span
              key={item}
              className={`min-h-11 whitespace-nowrap rounded-lg px-3 py-3 text-xs font-semibold ${step === item ? 'bg-slate-900 text-white' : 'text-slate-500'}`}
            >
              {index + 1}.{' '}
              {item === 'tbm'
                ? 'TBM일지'
                : item === 'risk'
                  ? '위험성평가'
                  : '작성완료'}
            </span>
          ))}
        </div>
        <div className="rounded-2xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
          {step === 'tbm' && renderTBM()}
          {step === 'risk' && renderRisk()}
          {step === 'complete' && renderComplete()}
        </div>
        <div className="flex justify-between">
          <button
            type="button"
            disabled={step === 'tbm'}
            onClick={() =>
              setStep(
                step === 'complete' && current.riskAssessmentDecision === 'yes'
                  ? 'risk'
                  : 'tbm',
              )
            }
            className="min-h-11 rounded-lg border border-slate-200 px-4 text-sm font-semibold text-slate-600 disabled:opacity-40"
          >
            이전
          </button>
          {step !== 'complete' && (
            <button
              type="button"
              onClick={goNext}
              className="min-h-11 rounded-lg bg-slate-900 px-5 text-sm font-semibold text-white"
            >
              다음
            </button>
          )}
        </div>
      </section>
    );
  };

  const renderLibrary = () => (
    <section className="space-y-3">
      <div className="flex items-center justify-between">
        <button
          type="button"
          onClick={() => setView('home')}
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
        <h2 className="text-xl font-bold">콘텐츠 라이브러리</h2>
        <p className="mt-1 text-sm text-slate-500">
          카드를 기록에 적용하면 당시 콘텐츠가 snapshot으로 저장됩니다.
        </p>
        {libraryError && (
          <div className="mt-3 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">
            {libraryError}
            <button
              type="button"
              onClick={() => {
                const loaded = loadContentLibrary();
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
        <div className="space-y-3">
          {filteredContent.map((item) => (
            <article
              key={item.id}
              className="rounded-2xl bg-white p-4 shadow-sm ring-1 ring-slate-200"
            >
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
                    출처 미등록
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => {
                    let base = currentRef.current;
                    if (!base) {
                      // Starting from the library is also a valid first
                      // action. `begin` updates currentRef synchronously, so
                      // the selected card is persisted with this first edit.
                      begin();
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
                    const next = syncLegacyProjection(
                      { ...base },
                      nextEntries,
                    );
                    update(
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
                {item.origin === 'builtin' &&
                  libraryState.overrides[item.id] && (
                    <button
                      type="button"
                      onClick={() => resetBuiltinOverride(item)}
                      className="min-h-11 rounded-lg border border-amber-200 px-3 py-2 text-xs font-semibold text-amber-700"
                    >
                      기본값으로 되돌리기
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
      <button
        type="button"
        onClick={() => {
          if (
            !window.confirm(
              '콘텐츠를 모든 기본값으로 복원할까요? 사용자 콘텐츠와 수정사항이 삭제됩니다.',
            )
          )
            return;
          const result = resetContentLibrary();
          if (result.ok) {
            const state = {
              schemaVersion: 1 as const,
              customItems: [],
              overrides: {},
              hiddenDefaultIds: [],
            };
            setLibraryState(state);
            setLibraryItems(DEFAULT_CONTENT.map(cloneContentItem));
            setLibraryError('');
            setLibraryStorageBlocked(false);
            setMessage('콘텐츠를 기본값으로 복원했습니다.');
          } else {
            setMessage('콘텐츠 라이브러리를 초기화하지 못했습니다. 원본을 보존했습니다.');
          }
        }}
        className="min-h-11 w-full rounded-lg border border-amber-200 bg-amber-50 px-4 text-sm font-semibold text-amber-800"
      >
        콘텐츠를 기본값으로 복원
      </button>
    </section>
  );

  const renderSettings = () => (
    <section className="space-y-3">
      <div className="flex items-center justify-between">
        <button
          type="button"
          onClick={() => setView('home')}
          className="min-h-11 rounded-lg px-2 text-sm font-semibold text-slate-600"
        >
          ← 목록
        </button>
        <span className="text-xs text-slate-500">이 기기 전용</span>
      </div>
      <div className="rounded-2xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
        <h2 className="text-xl font-bold">설정·개인정보</h2>
        <p className="mt-2 text-sm leading-6 text-slate-600">
          기록과 워터마크 사진은 서버로 전송하지 않고 이 브라우저의 로컬
          저장소에만 보관합니다.
        </p>
        <div className="mt-4 rounded-xl bg-slate-50 p-3 text-sm">
          <p className="font-semibold">현재 저장량</p>
          <p className="mt-1 text-slate-600">
            약 {(estimateStorageBytes() / 1024).toFixed(1)} KB
          </p>
        </div>
        <button
          type="button"
          onClick={() => {
            if (
              !window.confirm(
                '모든 로컬 기록과 사진을 삭제할까요? 콘텐츠는 보존됩니다.',
              )
            )
              return;
            const result = resetLogs();
            if (!result.ok) {
              setMessage('로컬 기록을 초기화하지 못했습니다. 원본을 보존했습니다.');
              return;
            }
            logsRef.current = [];
            setLogs([]);
            setLogsStorageBlocked(false);
            setActive(null);
            setView('home');
            setMessage('모든 로컬 기록을 초기화했습니다.');
          }}
          className="mt-4 min-h-11 w-full rounded-lg border border-red-200 bg-red-50 px-4 text-sm font-semibold text-red-700"
        >
          로컬 기록 전체 초기화
        </button>
      </div>
    </section>
  );

  const renderModal = () => {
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
                예를 선택하면 위험성평가 단계로 이동하고, 아니오는 바로 작성완료로
                이동합니다.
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
            className="top-auto bottom-0 max-h-[calc(100dvh-1rem)] max-w-none translate-y-0 overflow-auto rounded-b-none p-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:top-1/2 sm:bottom-auto sm:max-w-2xl sm:-translate-y-1/2 sm:rounded-xl"
          >
            <div className="flex items-start justify-between gap-2">
              <DialogHeader>
                <DialogTitle>
                  오늘 TBM 수행내용 선택
                </DialogTitle>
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
              {visible.length === 0 && draftEntries.filter(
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
            <div className="mt-4 flex gap-2">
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
                onClick={deleteContent}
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
                    <input
                      aria-label="선택지"
                      value={(field.options ?? []).join(', ')}
                      onChange={(event) =>
                        updateFormField(index, {
                          options: event.target.value
                            .split(',')
                            .map((option) => option.trim())
                            .filter(Boolean),
                        })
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
                onClick={saveContentFormAction}
                className="min-h-11 flex-1 rounded-lg bg-emerald-700 text-sm font-semibold text-white"
              >
                저장
              </button>
            </div>
          </DialogContent>
        </Dialog>
      );
    return null;
  };

  return (
    <main className="min-h-screen bg-slate-100 px-3 pb-8 pt-3 text-slate-900 sm:px-5">
      <div className="mx-auto max-w-5xl space-y-3">
        <header className="flex items-center justify-between rounded-2xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
          <div>
            <p className="text-xs font-semibold tracking-wide text-emerald-700">
              TBM 안전기록 · 오프라인 우선
            </p>
            <h1 className="mt-1 text-lg font-bold sm:text-xl">TBM 안전기록</h1>
          </div>
          {view === 'home' && (
            <button
              type="button"
              onClick={() => begin()}
              className="min-h-11 rounded-xl bg-slate-900 px-3 text-sm font-semibold text-white"
            >
              + 새 기록
            </button>
          )}
        </header>
        {message && (
          <div
            aria-live="polite"
            className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800"
          >
            {message}
          </div>
        )}
        {view === 'home' && renderHome()}
        {view === 'edit' && renderEditor()}
        {view === 'library' && renderLibrary()}
        {view === 'settings' && renderSettings()}
      </div>
      {renderModal()}
    </main>
  );
}
