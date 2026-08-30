'use client';

/* Data URLs are generated locally by lib/photo.ts, so Next/Image cannot optimise them. */
/* oxlint-disable no-img-element, react-compiler, no-useless-fallback-in-spread */

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  estimateStorageBytes,
  loadLogs,
  resetLogs,
  saveLogs,
  type ContentSnapshot,
  type Hazard,
  type Photo,
  type TBMLog,
} from '@/lib/storage';
import { CONTENT, type ContentItem } from '@/lib/content';
import { processImage } from '@/lib/photo';
import { exportReport } from '@/lib/pdf';

type View = 'home' | 'edit' | 'library' | 'settings';
type Step = 0 | 1 | 2 | 3 | 4;
type BasicField = 'date' | 'time' | 'site' | 'place' | 'work' | 'leader';
type BriefingField = 'topic' | 'keyPoints' | 'procedureChanges' | 'incidents' | 'comments' | 'understanding';
type CategoryFilter = '전체' | ContentItem['category'];

const checklistItems = ['보호구 착용', '장비·공구 상태', '작업구역 정리', '통로·비상구 확보', '비상연락망 공유'] as const;
const basicFields: Array<{ key: BasicField; label: string; type: 'date' | 'time' | 'text' }> = [
  { key: 'date', label: 'TBM 날짜', type: 'date' },
  { key: 'time', label: '시작 시간', type: 'time' },
  { key: 'site', label: '현장명', type: 'text' },
  { key: 'place', label: 'TBM 장소', type: 'text' },
  { key: 'work', label: '작업내용', type: 'text' },
  { key: 'leader', label: 'TBM 리더', type: 'text' },
];
const briefingFields: Array<{ key: BriefingField; label: string; placeholder: string }> = [
  { key: 'topic', label: '브리핑 주제', placeholder: '오늘 작업과 관련된 핵심 주제' },
  { key: 'keyPoints', label: '핵심 전달사항', placeholder: '반드시 지켜야 할 안전수칙' },
  { key: 'procedureChanges', label: '절차·변경사항', placeholder: '작업순서·공정·인원·장비의 변경 내용' },
  { key: 'incidents', label: '사고·아차사고', placeholder: '최근 사례나 오늘 공유할 위험 상황' },
  { key: 'comments', label: '의견·특이사항', placeholder: '작업자의 질문·제안·특이사항' },
  { key: 'understanding', label: '이해도 확인', placeholder: '질문 여부와 재설명한 내용을 기록' },
];
const categories: CategoryFilter[] = ['전체', '루틴점검', 'TBM 주제', '교육', '근골격계 예방체조', '비상대응'];

const pad2 = (value: number) => String(value).padStart(2, '0');
const makeId = () => (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`);
const emptyLog = (): TBMLog => {
  const now = new Date();
  return {
    id: makeId(),
    date: `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`,
    time: `${pad2(now.getHours())}:${pad2(now.getMinutes())}`,
    site: '', place: '', work: '', description: '', leader: '', attendees: [], riskAssessment: false,
    hazards: [], checklist: Object.fromEntries(checklistItems.map((item) => [item, false])), topic: '', keyPoints: '',
    procedureChanges: '', incidents: '', comments: '', understanding: '', exercise: false, photos: [], contentSnapshots: [],
    status: 'draft', revision: 1, createdAt: Date.now(), updatedAt: Date.now(),
  };
};
const cloneLog = (log: TBMLog): TBMLog => ({
  ...log,
  attendees: [...(log.attendees ?? [])],
  hazards: (log.hazards ?? []).map((item) => ({ ...item })),
  checklist: { ...(log.checklist ?? {}) },
  photos: (log.photos ?? []).map((item) => ({ ...item })),
  contentSnapshots: (log.contentSnapshots ?? []).map((item) => ({ ...item })),
});
const displayDateTime = (value?: string) => {
  if (!value) return '-';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('ko-KR');
};
const snapshotFor = (content: ContentItem): ContentSnapshot => ({
  id: content.id, category: content.category, title: content.title, summary: content.summary,
  reviewDate: content.reviewDate, sourceOrg: content.sourceOrg, sourceTitle: content.sourceTitle,
  sourceUrl: content.sourceUrl, version: content.version, disclaimer: content.disclaimer,
});

export default function TBMApp() {
  const [logs, setLogs] = useState<TBMLog[]>([]);
  const logsRef = useRef<TBMLog[]>([]);
  const [current, setCurrent] = useState<TBMLog | null>(null);
  const currentRef = useRef<TBMLog | null>(null);
  const [step, setStep] = useState<Step>(0);
  const [view, setView] = useState<View>('home');
  const [message, setMessage] = useState('');
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<CategoryFilter>('전체');
  const reportRef = useRef<HTMLDivElement | null>(null);
  const cameraRef = useRef<HTMLInputElement>(null);
  const galleryRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      const initial = loadLogs();
      logsRef.current = initial;
      setLogs(initial);
    }, 0);
    return () => window.clearTimeout(timer);
  }, []);
  useEffect(() => {
    if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return;
    if (!window.isSecureContext && window.location.hostname !== 'localhost') return;
    void navigator.serviceWorker.register('/sw.js').catch(() => undefined);
  }, []);

  const persist = (next: TBMLog[], notice = '자동 저장됨') => {
    logsRef.current = next;
    setLogs(next);
    const result = saveLogs(next);
    setMessage(result.ok ? notice : '저장공간이 부족하거나 비공개 모드입니다. 사진을 줄이거나 PDF로 내보낸 뒤 초기화하세요.');
  };
  const setActive = (next: TBMLog | null) => { currentRef.current = next; setCurrent(next); };
  const update = (patch: Partial<TBMLog>, notice?: string) => {
    const base = currentRef.current;
    if (!base) return;
    const next = { ...base, ...patch, updatedAt: Date.now() };
    setActive(next);
    const nextLogs = logsRef.current.some((log) => log.id === next.id) ? logsRef.current.map((log) => (log.id === next.id ? next : log)) : [next, ...logsRef.current];
    persist(nextLogs, notice);
  };
  const begin = (log?: TBMLog) => { setActive(log ? cloneLog(log) : emptyLog()); setStep(0); setView('edit'); setMessage(''); };
  const goHome = () => { setActive(null); setStep(0); setView('home'); };
  const removeLog = (id: string) => {
    if (!window.confirm('이 기록을 삭제할까요? 삭제 후에는 복구할 수 없습니다.')) return;
    persist(logsRef.current.filter((log) => log.id !== id), '기록을 삭제했습니다.');
    if (currentRef.current?.id === id) goHome();
  };
  const duplicateLog = (log: TBMLog) => {
    const copy = cloneLog(log);
    const now = Date.now();
    const duplicate: TBMLog = { ...copy, id: makeId(), status: 'draft', revision: 1, completedAt: undefined, createdAt: now, updatedAt: now };
    persist([duplicate, ...logsRef.current], '기록을 복제했습니다.');
    setActive(duplicate); setView('edit'); setStep(0);
  };
  const updateText = <K extends BasicField | BriefingField>(key: K, value: string) => update({ [key]: value } as Partial<TBMLog>);
  const updateHazard = (index: number, patch: Partial<Hazard>) => {
    const base = currentRef.current; if (!base) return;
    const hazards = [...(base.hazards ?? [])]; if (!hazards[index]) return;
    hazards[index] = { ...hazards[index], ...patch }; update({ hazards });
  };
  const updatePhoto = (index: number, patch: Partial<Photo>) => {
    const base = currentRef.current; if (!base) return;
    const photos = [...(base.photos ?? [])]; if (!photos[index]) return;
    photos[index] = { ...photos[index], ...patch }; update({ photos });
  };
  const photoAdd = async (files: FileList | null, source: '카메라' | '갤러리') => {
    if (!files || !currentRef.current) return;
    const processed: Photo[] = [];
    for (const file of Array.from(files)) {
      try { processed.push(await processImage(file, source)); }
      catch (error) { setMessage(error instanceof Error ? error.message : '사진을 처리하지 못했습니다.'); }
    }
    const latest = currentRef.current;
    if (latest && processed.length) update({ photos: [...processed, ...(latest.photos ?? [])] });
  };
  const filteredContent = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    return CONTENT.filter((content) => (category === '전체' || content.category === category) && (!normalized || `${content.title} ${content.summary} ${content.category}`.toLowerCase().includes(normalized)));
  }, [category, query]);
  const applyContent = (content: ContentItem) => {
    const base = currentRef.current ?? emptyLog();
    const next: TBMLog = { ...base, topic: base.topic || content.title, keyPoints: base.keyPoints ? `${base.keyPoints}\n${content.summary}` : content.summary, contentSnapshots: [...(base.contentSnapshots ?? []).filter((item) => item.id !== content.id), snapshotFor(content)], updatedAt: Date.now() };
    setActive(next);
    persist(logsRef.current.some((log) => log.id === next.id) ? logsRef.current.map((log) => (log.id === next.id ? next : log)) : [next, ...logsRef.current], '콘텐츠를 기록에 적용했습니다.');
    setView('edit'); setStep(2);
  };
  const validateStep = (target: Step) => {
    const active = currentRef.current; if (!active) return false;
    if (target === 0) {
      const required: Array<[BasicField, string]> = [['date', 'TBM 날짜'], ['time', '시작 시간'], ['site', '현장명'], ['place', 'TBM 장소'], ['work', '작업내용'], ['leader', 'TBM 리더']];
      const missing = required.filter(([key]) => !active[key].trim());
      if (missing.length) { setMessage(`${missing.map(([, label]) => label).join('·')}을(를) 입력해 주세요.`); return false; }
    }
    if (target === 1 && active.riskAssessment && (active.hazards ?? []).some((hazard) => !hazard.name.trim() || !hazard.control.trim())) { setMessage('위험성평가를 실시한 경우 위험요인과 통제대책을 입력해 주세요.'); return false; }
    if (target === 2 && !active.topic.trim() && !active.keyPoints.trim()) { setMessage('브리핑 주제 또는 핵심 전달사항을 입력해 주세요.'); return false; }
    return true;
  };
  const goNext = () => { if (!validateStep(step)) return; setMessage(''); setStep((value) => Math.min(4, value + 1) as Step); };
  const complete = () => {
    for (const target of [0, 1, 2] as Step[]) {
      if (!validateStep(target)) return;
    }
    const active = currentRef.current; if (!active) return;
    const next: TBMLog = { ...active, status: 'completed', completedAt: Date.now(), revision: Math.max(1, active.revision) + 1, updatedAt: Date.now() };
    setActive(next); persist(logsRef.current.some((log) => log.id === next.id) ? logsRef.current.map((log) => (log.id === next.id ? next : log)) : [next, ...logsRef.current], '완료 상태로 저장했습니다.');
  };
  const exportPdf = async () => {
    const active = currentRef.current;
    if (!active || !reportRef.current) { setMessage('보고서 미리보기를 먼저 열어 주세요.'); return; }
    try { const filename = await exportReport(reportRef.current, active); setMessage(`${filename} 파일을 저장하거나 공유했습니다.`); }
    catch (error) { setMessage(error instanceof Error ? error.message : 'PDF를 만들지 못했습니다.'); }
  };

  const renderHome = () => {
    const completed = logs.filter((log) => log.status === 'completed').length;
    return <section className="space-y-4"><div className="rounded-2xl bg-slate-900 p-5 text-white shadow-lg"><p className="text-xs font-semibold uppercase tracking-[0.2em] text-emerald-300">현장 기록 도구</p><h2 className="mt-2 text-2xl font-bold">작업 전 안전보건점검회의</h2><p className="mt-2 text-sm text-slate-300">위험요인과 브리핑을 남기고 사진 포함 보고서를 PDF로 저장하세요.</p><button type="button" onClick={() => begin()} className="mt-4 min-h-11 rounded-xl bg-emerald-500 px-4 text-sm font-semibold">+ 새 TBM 기록 시작</button></div><div className="grid grid-cols-3 gap-2"><button type="button" onClick={() => setView('library')} className="min-h-11 rounded-xl bg-white p-3 text-left text-sm shadow-sm ring-1 ring-slate-200"><span className="block text-lg">▦</span><b>콘텐츠</b><span className="block text-xs text-slate-500">루틴·교육</span></button><button type="button" onClick={() => setView('settings')} className="min-h-11 rounded-xl bg-white p-3 text-left text-sm shadow-sm ring-1 ring-slate-200"><span className="block text-lg">⚙</span><b>설정</b><span className="block text-xs text-slate-500">저장·개인정보</span></button><button type="button" onClick={() => begin()} className="min-h-11 rounded-xl bg-emerald-600 p-3 text-left text-sm text-white shadow-sm"><span className="block text-lg">＋</span><b>기록 작성</b><span className="block text-xs text-emerald-100">5단계 안내</span></button></div><div className="grid grid-cols-3 gap-2"><div className="rounded-xl bg-white p-3 ring-1 ring-slate-200"><p className="text-xs text-slate-500">전체 기록</p><p className="text-2xl font-bold">{logs.length}</p></div><div className="rounded-xl bg-white p-3 ring-1 ring-slate-200"><p className="text-xs text-slate-500">초안</p><p className="text-2xl font-bold text-amber-600">{logs.length - completed}</p></div><div className="rounded-xl bg-white p-3 ring-1 ring-slate-200"><p className="text-xs text-slate-500">완료</p><p className="text-2xl font-bold text-emerald-700">{completed}</p></div></div><div><div className="mb-2 flex items-center justify-between"><h3 className="font-bold">최근 기록</h3><span className="text-xs text-slate-500">기기 내 저장</span></div>{logs.length === 0 ? <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-8 text-center text-sm text-slate-500">저장된 기록이 없습니다.<br />첫 TBM 기록을 시작해 보세요.</div> : <div className="space-y-2">{logs.map((log) => <article key={log.id} className="rounded-2xl bg-white p-3 shadow-sm ring-1 ring-slate-200"><button type="button" onClick={() => { setActive(cloneLog(log)); setView('edit'); setStep(4); }} className="w-full text-left"><div className="flex items-start justify-between gap-2"><strong className="truncate">{log.site || '제목 없는 기록'}</strong><span className={`shrink-0 rounded-full px-2 py-1 text-[11px] font-semibold ${log.status === 'completed' ? 'bg-emerald-100 text-emerald-700' : 'bg-amber-100 text-amber-700'}`}>{log.status === 'completed' ? '완료' : '초안'}</span></div><p className="mt-1 text-sm text-slate-600">{log.work || log.place || '내용을 입력하세요'}</p><p className="mt-1 text-xs text-slate-400">{log.date} {log.time} · {(log.attendees ?? []).length}명 참석</p></button><div className="mt-2 flex gap-2 border-t border-slate-100 pt-2"><button type="button" onClick={() => duplicateLog(log)} className="min-h-11 flex-1 rounded-lg border border-slate-200 text-xs font-semibold text-slate-600">복제</button><button type="button" onClick={() => removeLog(log.id)} className="min-h-11 flex-1 rounded-lg border border-red-100 text-xs font-semibold text-red-600">삭제</button></div></article>)}</div>}</div></section>;
  };

  const renderEditor = () => {
    if (!current) return null;
    const selectedPhotos = (current.photos ?? []).filter((photo) => photo.include);
    const tabs = ['기본정보', '위험성평가', '점검·브리핑', '사진·확인', '검토·완료'];
    return <section className="space-y-3"><div className="flex items-center justify-between"><button type="button" onClick={goHome} className="min-h-11 rounded-lg px-2 text-sm font-semibold text-slate-600">← 목록</button><span className="rounded-full bg-slate-200 px-3 py-1 text-xs text-slate-600">{current.status === 'completed' ? '완료 기록' : '초안 자동저장'}</span></div><div className="flex gap-1 overflow-x-auto rounded-xl bg-white p-2 shadow-sm ring-1 ring-slate-200">{tabs.map((tab, index) => <button type="button" key={tab} onClick={() => setStep(index as Step)} className={`min-h-11 whitespace-nowrap rounded-lg px-3 text-xs font-semibold ${step === index ? 'bg-slate-900 text-white' : 'text-slate-500 hover:bg-slate-100'}`}>{index + 1}. {tab}</button>)}</div><div className="rounded-2xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
      {step === 0 && <div><h2 className="mb-4 text-lg font-bold">기본정보</h2><div className="grid gap-3 sm:grid-cols-2">{basicFields.map(({ key, label, type }) => <label key={key} className="block text-sm font-medium text-slate-700">{label}<input id={`tbm-${key}`} type={type} value={current[key]} onChange={(event) => updateText(key, event.target.value)} className="mt-1 min-h-11 w-full rounded-lg border border-slate-200 px-3 text-sm outline-none focus:ring-2 focus:ring-emerald-500" /></label>)}</div><label className="mt-3 block text-sm font-medium text-slate-700">참석자 <span className="font-normal text-slate-400">(쉼표로 구분)</span><input id="tbm-attendees" value={(current.attendees ?? []).join(', ')} onChange={(event) => update({ attendees: event.target.value.split(',').map((item) => item.trim()).filter(Boolean) })} className="mt-1 min-h-11 w-full rounded-lg border border-slate-200 px-3 text-sm" placeholder="홍길동, 김안전" /></label><label className="mt-3 block text-sm font-medium text-slate-700">상세 설명<textarea value={current.description} onChange={(event) => update({ description: event.target.value })} rows={3} className="mt-1 w-full rounded-lg border border-slate-200 p-3 text-sm" placeholder="오늘 작업의 범위와 특이사항" /></label></div>}
      {step === 1 && <div><h2 className="mb-2 text-lg font-bold">위험성평가</h2><label className="flex min-h-11 items-center gap-2 text-sm"><input type="checkbox" checked={current.riskAssessment} onChange={(event) => update({ riskAssessment: event.target.checked })} className="h-5 w-5 accent-emerald-600" /> 위험성평가 실시</label><p className="mb-3 text-xs text-slate-500">위험요인을 찾고 결과와 통제대책을 함께 기록합니다.</p>{(current.hazards ?? []).map((hazard, index) => <div key={hazard.id} className="mb-3 rounded-xl border border-slate-200 bg-slate-50 p-3"><div className="grid gap-2 sm:grid-cols-2"><label className="text-xs font-semibold text-slate-600">위험요인<input value={hazard.name} onChange={(event) => updateHazard(index, { name: event.target.value })} className="mt-1 min-h-11 w-full rounded-lg border border-slate-200 bg-white px-2 text-sm" placeholder="예: 중량물 이동 중 협착" /></label><label className="text-xs font-semibold text-slate-600">위험수준<select value={hazard.level} onChange={(event) => updateHazard(index, { level: event.target.value as Hazard['level'] })} className="mt-1 min-h-11 w-full rounded-lg border border-slate-200 bg-white px-2 text-sm"><option>낮음</option><option>중간</option><option>높음</option></select></label><label className="text-xs font-semibold text-slate-600">결과·영향<input value={hazard.outcome} onChange={(event) => updateHazard(index, { outcome: event.target.value })} className="mt-1 min-h-11 w-full rounded-lg border border-slate-200 bg-white px-2 text-sm" placeholder="부상·설비 손상 등" /></label><label className="text-xs font-semibold text-slate-600">통제대책<input value={hazard.control} onChange={(event) => updateHazard(index, { control: event.target.value })} className="mt-1 min-h-11 w-full rounded-lg border border-slate-200 bg-white px-2 text-sm" placeholder="유도자 배치·작업중지 등" /></label><label className="text-xs font-semibold text-slate-600">조치상태<select value={hazard.status} onChange={(event) => updateHazard(index, { status: event.target.value as Hazard['status'] })} className="mt-1 min-h-11 w-full rounded-lg border border-slate-200 bg-white px-2 text-sm"><option>미조치</option><option>진행중</option><option>완료</option></select></label><button type="button" onClick={() => update({ hazards: (current.hazards ?? []).filter((item) => item.id !== hazard.id) })} className="min-h-11 self-end rounded-lg border border-red-100 text-sm font-semibold text-red-600">위험요인 삭제</button></div></div>)}<button type="button" onClick={() => update({ hazards: [...(current.hazards ?? []), { id: makeId(), name: '', level: '중간', outcome: '', control: '', status: '미조치' }] })} className="min-h-11 rounded-lg bg-slate-100 px-3 text-sm font-semibold text-slate-700">+ 위험요인 추가</button></div>}
      {step === 2 && <div><h2 className="mb-4 text-lg font-bold">점검·브리핑</h2><h3 className="mb-2 text-sm font-semibold">작업 전 점검표</h3><div className="grid gap-2 sm:grid-cols-2">{checklistItems.map((item) => <label key={item} className="flex min-h-11 items-center gap-2 rounded-lg border border-slate-200 px-3 text-sm"><input type="checkbox" checked={Boolean(current.checklist?.[item])} onChange={(event) => update({ checklist: { ...(current.checklist ?? {}), [item]: event.target.checked } })} className="h-5 w-5 accent-emerald-600" />{item}</label>)}</div><h3 className="mb-2 mt-5 text-sm font-semibold">TBM 브리핑 내용</h3>{briefingFields.map(({ key, label, placeholder }) => <label key={key} className="mb-3 block text-sm font-medium text-slate-700">{label}<textarea value={current[key]} onChange={(event) => updateText(key, event.target.value)} rows={2} placeholder={placeholder} className="mt-1 w-full rounded-lg border border-slate-200 p-3 text-sm" /></label>)}<label className="flex min-h-11 items-center gap-2 text-sm"><input type="checkbox" checked={current.exercise} onChange={(event) => update({ exercise: event.target.checked })} className="h-5 w-5 accent-emerald-600" /> 스트레칭·비상훈련 실시</label></div>}
      {step === 3 && <div><h2 className="mb-2 text-lg font-bold">사진·확인</h2><p className="mb-3 text-xs leading-5 text-slate-500">카메라 촬영 사진은 촬영 시각, 갤러리 사진은 파일 시각(대체)을 포함해 한국어 요일 워터마크를 영구 삽입합니다.</p><input ref={cameraRef} type="file" accept="image/*" capture="environment" multiple className="hidden" onChange={(event) => { void photoAdd(event.target.files, '카메라'); event.currentTarget.value = ''; }} /><input ref={galleryRef} type="file" accept="image/*" multiple className="hidden" onChange={(event) => { void photoAdd(event.target.files, '갤러리'); event.currentTarget.value = ''; }} /><div className="flex flex-wrap gap-2"><button type="button" onClick={() => cameraRef.current?.click()} className="min-h-11 rounded-lg bg-slate-900 px-4 text-sm font-semibold text-white">카메라 촬영</button><button type="button" onClick={() => galleryRef.current?.click()} className="min-h-11 rounded-lg border border-slate-200 px-4 text-sm font-semibold text-slate-700">갤러리 등록</button></div>{(current.photos ?? []).length === 0 ? <div className="mt-4 rounded-xl border border-dashed border-slate-300 p-8 text-center text-sm text-slate-500">등록된 사진이 없습니다.</div> : <div className="mt-4 grid gap-3 sm:grid-cols-2">{(current.photos ?? []).map((photo, index) => <div key={photo.id} className="overflow-hidden rounded-xl border border-slate-200"><img src={photo.dataUrl} alt={photo.caption || `TBM 사진 ${index + 1}`} className="aspect-video w-full object-cover" /><div className="space-y-2 p-3"><input aria-label="사진 설명" value={photo.caption} onChange={(event) => updatePhoto(index, { caption: event.target.value })} className="min-h-11 w-full rounded-lg border border-slate-200 px-2 text-sm" /><p className="text-xs leading-5 text-slate-500">출처: {photo.source}<br />촬영: {displayDateTime(photo.capturedAt)} ({photo.captureTimeSource || '시각 출처 미상'})<br />등록: {displayDateTime(photo.registeredAt)} · {photo.timeZone || '시간대 미상'}</p><label className="flex min-h-11 items-center gap-2 text-sm"><input type="checkbox" checked={photo.include} onChange={(event) => updatePhoto(index, { include: event.target.checked })} className="h-5 w-5 accent-emerald-600" /> 보고서에 포함</label><button type="button" onClick={() => update({ photos: (current.photos ?? []).filter((item) => item.id !== photo.id) })} className="min-h-11 w-full rounded-lg border border-red-100 text-sm font-semibold text-red-600">사진 삭제</button></div></div>)}</div>}</div>}
      {step === 4 && <div><h2 className="mb-3 text-lg font-bold">검토·완료</h2><div ref={reportRef} className="rounded-xl border border-slate-200 bg-white p-4 text-sm leading-6"><div className="flex items-start justify-between gap-3 border-b border-slate-200 pb-3"><div><p className="text-xs font-semibold uppercase tracking-wider text-emerald-700">TBM 안전기록</p><h3 className="text-xl font-bold">작업 전 안전보건점검회의</h3></div><span className={`rounded-full px-2 py-1 text-xs font-semibold ${current.status === 'completed' ? 'bg-emerald-100 text-emerald-700' : 'bg-amber-100 text-amber-700'}`}>{current.status === 'completed' ? '완료' : '초안'}</span></div><p className="mt-3 text-slate-600">{current.date} {current.time} · {current.site} · {current.place}</p><p>작업: {current.work}<br />리더: {current.leader}</p><p>설명: {current.description || '-'}</p><p>참석자: {(current.attendees ?? []).join(', ') || '없음'}</p><h4 className="mt-4 border-b border-emerald-600 pb-1 font-bold">위험성평가</h4><p>실시 여부: {current.riskAssessment ? '실시' : '미실시'}</p>{(current.hazards ?? []).length === 0 ? <p>기록된 위험요인이 없습니다.</p> : (current.hazards ?? []).map((hazard) => <p key={hazard.id}>• {hazard.name || '미입력'} ({hazard.level}) · 결과 {hazard.outcome || '-'} · 대책 {hazard.control || '-'} · {hazard.status}</p>)}<h4 className="mt-4 border-b border-emerald-600 pb-1 font-bold">점검표</h4>{checklistItems.map((item) => <p key={item}>□ {item}: {current.checklist?.[item] ? '확인' : '미확인'}</p>)}<h4 className="mt-4 border-b border-emerald-600 pb-1 font-bold">선택 콘텐츠·출처</h4>{(current.contentSnapshots ?? []).length === 0 ? <p>선택된 콘텐츠가 없습니다.</p> : (current.contentSnapshots ?? []).map((content) => <div key={content.id} className="mb-2 rounded-lg bg-slate-50 p-2"><p className="font-semibold">{content.category ? `[${content.category}] ` : ''}{content.title}</p><p>{content.summary}</p><p className="text-xs text-slate-500">{content.sourceOrg} · {content.sourceTitle} · v{content.version}{content.reviewDate ? ` · 검토 ${content.reviewDate}` : ''}</p><p className="break-all text-xs text-slate-400">{content.sourceUrl}</p><p className="text-xs text-amber-700">주의: {content.disclaimer}</p></div>)}<h4 className="mt-4 border-b border-emerald-600 pb-1 font-bold">브리핑·교육</h4><p>주제: {current.topic || '-'}<br />핵심: {current.keyPoints || '-'}<br />절차 변경: {current.procedureChanges || '-'}<br />사고·아차사고: {current.incidents || '-'}<br />의견: {current.comments || '-'}<br />이해도: {current.understanding || '-'}<br />스트레칭·비상훈련: {current.exercise ? '실시' : '미실시'}</p><h4 className="mt-4 border-b border-emerald-600 pb-1 font-bold">사진 ({selectedPhotos.length}장)</h4>{selectedPhotos.length === 0 ? <p>보고서에 포함한 사진이 없습니다.</p> : <div className="grid grid-cols-2 gap-2">{selectedPhotos.map((photo, index) => <div key={photo.id}><img src={photo.dataUrl} alt={photo.caption || `보고서 사진 ${index + 1}`} className="w-full rounded-lg" /><p className="mt-1 text-[11px] leading-4 text-slate-500">{photo.caption || `사진 ${index + 1}`}<br />{photo.source} · 촬영 {displayDateTime(photo.capturedAt)} ({photo.captureTimeSource || '출처 미상'})<br />등록 {displayDateTime(photo.registeredAt)} · {photo.timeZone || ''}</p></div>)}</div>}<footer className="mt-4 border-t border-slate-200 pt-2 text-xs text-slate-400">개인 기기 로컬 저장 · 생성 시각 {new Date().toLocaleString('ko-KR')} · 현장 책임자 최종 확인 필요</footer></div><div className="mt-3 flex flex-wrap gap-2"><button type="button" onClick={complete} className="min-h-11 rounded-lg bg-emerald-600 px-4 text-sm font-semibold text-white">완료 저장</button><button type="button" onClick={() => { void exportPdf(); }} className="min-h-11 rounded-lg bg-slate-900 px-4 text-sm font-semibold text-white">PDF 내보내기·공유</button><button type="button" onClick={goHome} className="min-h-11 rounded-lg border border-slate-200 px-4 text-sm font-semibold text-slate-700">목록으로</button></div></div>}
    </div><div className="flex justify-between"><button type="button" disabled={step === 0} onClick={() => setStep((value) => Math.max(0, value - 1) as Step)} className="min-h-11 rounded-lg border border-slate-200 px-4 text-sm font-semibold text-slate-600 disabled:opacity-40">이전</button>{step < 4 && <button type="button" onClick={goNext} className="min-h-11 rounded-lg bg-slate-900 px-5 text-sm font-semibold text-white">다음</button>}</div></section>;
  };

  const renderLibrary = () => <section className="space-y-3"><div className="flex items-center justify-between"><button type="button" onClick={() => setView('home')} className="min-h-11 rounded-lg px-2 text-sm font-semibold text-slate-600">← 목록</button><span className="text-xs text-slate-500">공식 자료 기반 요약</span></div><div className="rounded-2xl bg-white p-4 shadow-sm ring-1 ring-slate-200"><h2 className="text-xl font-bold">콘텐츠 라이브러리</h2><p className="mt-1 text-sm text-slate-500">카드를 기록에 적용하면 출처·버전도 함께 저장됩니다.</p><div className="mt-3 grid gap-2 sm:grid-cols-[1fr_180px]"><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="콘텐츠 검색" className="min-h-11 rounded-lg border border-slate-200 px-3 text-sm" /><select value={category} onChange={(event) => setCategory(event.target.value as CategoryFilter)} className="min-h-11 rounded-lg border border-slate-200 px-3 text-sm">{categories.map((item) => <option key={item}>{item}</option>)}</select></div></div>{filteredContent.length === 0 ? <div className="rounded-xl bg-white p-8 text-center text-sm text-slate-500">검색 결과가 없습니다.</div> : <div className="space-y-3">{filteredContent.map((content) => <article key={content.id} className="rounded-2xl bg-white p-4 shadow-sm ring-1 ring-slate-200"><span className="rounded-full bg-emerald-50 px-2 py-1 text-xs font-semibold text-emerald-700">{content.category}</span><h3 className="mt-2 font-bold">{content.title}</h3><p className="mt-1 text-sm leading-6 text-slate-600">{content.summary}</p><p className="mt-2 text-xs text-slate-500">{content.sourceOrg} · {content.sourceTitle} · v{content.version} · 검토 {content.reviewDate}</p><p className="mt-1 text-xs text-amber-700">{content.disclaimer}</p><div className="mt-3 flex flex-wrap gap-2"><a href={content.sourceUrl} target="_blank" rel="noreferrer" className="min-h-11 rounded-lg border border-slate-200 px-3 py-2 text-xs font-semibold text-blue-700 underline">공식 출처 열기</a><button type="button" onClick={() => applyContent(content)} className="min-h-11 rounded-lg bg-slate-900 px-3 py-2 text-xs font-semibold text-white">현재 기록에 적용</button></div></article>)}</div>}</section>;
  const renderSettings = () => <section className="space-y-3"><div className="flex items-center justify-between"><button type="button" onClick={() => setView('home')} className="min-h-11 rounded-lg px-2 text-sm font-semibold text-slate-600">← 목록</button><span className="text-xs text-slate-500">이 기기 전용</span></div><div className="rounded-2xl bg-white p-4 shadow-sm ring-1 ring-slate-200"><h2 className="text-xl font-bold">설정·개인정보</h2><p className="mt-2 text-sm leading-6 text-slate-600">기록과 재인코딩된 사진은 서버로 전송하지 않고 이 브라우저의 로컬 저장소에만 보관합니다. 브라우저 데이터 삭제·비공개 모드·기기 변경 시 사라질 수 있습니다.</p><div className="mt-4 rounded-xl bg-slate-50 p-3 text-sm"><p className="font-semibold">현재 저장량</p><p className="mt-1 text-slate-600">약 {(estimateStorageBytes() / 1024).toFixed(1)} KB</p><p className="mt-1 text-xs text-slate-500">사진은 용량을 많이 사용하므로 PDF 저장 후 오래된 기록을 정리하세요.</p></div><button type="button" onClick={() => { if (!window.confirm('모든 로컬 기록과 사진을 삭제할까요? 삭제 후에는 복구할 수 없습니다.')) return; resetLogs(); logsRef.current = []; setLogs([]); setActive(null); setView('home'); setStep(0); setMessage('모든 로컬 기록을 초기화했습니다.'); }} className="mt-4 min-h-11 w-full rounded-lg border border-red-200 bg-red-50 px-4 text-sm font-semibold text-red-700">로컬 기록 전체 초기화</button></div><div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs leading-5 text-amber-800">콘텐츠는 현장 참고용 요약입니다. 작업 전 현장 책임자가 최신 법령·사업장 절차·작업조건을 확인하고 최종 판단하세요.</div></section>;

  return <main className="min-h-screen bg-slate-100 px-3 pb-8 pt-3 text-slate-900 sm:px-5"><div className="mx-auto max-w-5xl space-y-3"><header className="flex items-center justify-between rounded-2xl bg-white p-4 shadow-sm ring-1 ring-slate-200"><div><p className="text-xs font-semibold tracking-wide text-emerald-700">TBM 안전기록 · 오프라인 우선</p><h1 className="mt-1 text-lg font-bold sm:text-xl">작업 전 안전보건점검회의</h1></div>{view === 'home' && <button type="button" onClick={() => begin()} className="min-h-11 rounded-xl bg-slate-900 px-3 text-sm font-semibold text-white">+ 새 기록</button>}</header>{message && <div aria-live="polite" className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">{message}</div>}{view === 'home' && renderHome()}{view === 'edit' && renderEditor()}{view === 'library' && renderLibrary()}{view === 'settings' && renderSettings()}</div></main>;
}
