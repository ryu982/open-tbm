import type { TBMLog } from './storage';

export type Employee = {
  id: string;
  name: string;
  email: string;
  active: boolean;
  version: number;
};
export type BriefingSnapshot = {
  version: 1;
  date: string;
  time: string;
  site: string;
  place: string;
  work: string;
  leader: string;
  description: string;
  sections: { title: string; lines: string[] }[];
  photos: { dataUrl: string; caption: string }[];
};
export type SignatureMember = {
  id: string;
  employeeId: string;
  name: string;
  email: string;
  expiresAt: string;
  cancelledAt: string | null;
  viewedAt: string | null;
  confirmedAt: string | null;
  signature: string | null;
  signatureHash: string | null;
  statementVersion: string | null;
  statement: string | null;
  /** How the confirmed signature was given; null until confirmed. */
  channel?: 'email' | 'onsite' | null;
  attempts: {
    id: string;
    state: string;
    requestedAt: string;
    sentAt: string | null;
    messageId: string | null;
    errorCode: string | null;
  }[];
};
export type SignatureBatch = {
  id: string;
  recordId: string;
  revisionId: string;
  snapshotHash: string;
  snapshot: BriefingSnapshot;
  createdAt: string;
  members: SignatureMember[];
};
export type SignatureEvidence = {
  version: 1;
  checkedAt: string;
  batches: SignatureBatch[];
};
export type SignatureSource = {
  recordId: string;
  revisionId: string;
  log: TBMLog;
};
export const signatureDate = (value: string | null) =>
  value
    ? new Intl.DateTimeFormat('ko-KR', {
        timeZone: 'Asia/Seoul',
        dateStyle: 'short',
        timeStyle: 'medium',
      }).format(new Date(value))
    : '—';
const valueText = (value: unknown) =>
  typeof value === 'boolean'
    ? value
      ? '예'
      : '아니오'
    : value == null || value === ''
      ? '-'
      : typeof value === 'string' || typeof value === 'number'
        ? String(value)
        : JSON.stringify(value);

/** Shared projection used in the report and in the immutable worker copy. */
export function briefingSnapshot(log: TBMLog): BriefingSnapshot {
  const sections: BriefingSnapshot['sections'] = [];
  if (log.riskAssessmentDecision === 'yes')
    sections.push({
      title: '위험성평가',
      lines: [
        '실시',
        ...log.hazards.map(
          (h) =>
            `${h.name || '미입력'} (${h.level}) · 결과 ${h.outcome || '-'} · 대책 ${h.control || '-'} · ${h.status}`,
        ),
      ],
    });
  const entries = (log.tbmContents ?? []).filter((e) => e.selected);
  for (const entry of entries) {
    const s = entry.snapshot;
    const lines = [
      s.summary,
      ...(s.guide ?? []).flatMap((g) => [g.title, ...g.items]),
    ];
    if (entry.contentId.startsWith('legacy-') || s.version === 'legacy')
      lines.push(
        ...Object.entries(entry.responses).map(
          ([key, value]) => `${key}=${valueText(value)}`,
        ),
      );
    else
      lines.push(
        ...[...(s.fields ?? [])]
          .sort((a, b) => a.order - b.order)
          .map((f) => `${f.label}: ${valueText(entry.responses[f.id])}`),
      );
    if (s.disclaimer) lines.push(`주의: ${s.disclaimer}`);
    sections.push({ title: s.presetLabel || s.title, lines });
  }
  if (!entries.length)
    sections.push({
      title: '오늘 TBM 수행내용',
      lines: [
        log.topic,
        log.keyPoints,
        log.procedureChanges,
        log.incidents,
        log.comments,
        log.understanding,
      ].filter(Boolean),
    });
  return {
    version: 1,
    date: log.date,
    time: log.time,
    site: log.site,
    place: log.place,
    work: log.work,
    leader: log.leader,
    description: log.description,
    sections,
    photos: (log.photos ?? [])
      .filter((p) => p.include)
      .map((p) => ({
        dataUrl: p.dataUrl,
        caption: [
          p.caption,
          p.source,
          p.capturedAt ? `촬영 ${p.capturedAt}` : '',
          p.registeredAt ? `등록 ${p.registeredAt}` : '',
          p.captureTimeSource,
          p.timeZone,
        ]
          .filter(Boolean)
          .join(' · '),
      })),
  };
}
// Worker copies are stored per workplace under a 128 MiB server limit, so
// photos are reduced for on-screen review; the full photo stays in the record.
const SHARE_PHOTO_EDGE = 1280;
const SHARE_PHOTO_BYTES = 200 * 1024;

async function reduceForSharing(blob: Blob): Promise<Blob> {
  if (typeof createImageBitmap !== 'function' || typeof document === 'undefined')
    return blob;
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(blob);
  } catch {
    return blob;
  }
  try {
    const scale = Math.min(1, SHARE_PHOTO_EDGE / Math.max(bitmap.width, bitmap.height));
    if (scale === 1 && blob.size <= SHARE_PHOTO_BYTES) return blob;
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext('2d');
    if (!context) return blob;
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const reduced = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, 'image/jpeg', 0.72),
    );
    canvas.width = canvas.height = 0;
    return reduced && reduced.size < blob.size ? reduced : blob;
  } finally {
    bitmap.close();
  }
}

export async function shareableSnapshot(
  log: TBMLog,
): Promise<BriefingSnapshot> {
  const snapshot = briefingSnapshot(log);
  snapshot.photos = await Promise.all(
    snapshot.photos.map(async (photo) => {
      if (photo.dataUrl.startsWith('data:image/')) return photo;
      if (!photo.dataUrl.startsWith('blob:'))
        throw new Error('사진을 먼저 불러와 주세요.');
      const response = await fetch(photo.dataUrl);
      if (!response.ok) throw new Error('사진을 읽지 못했습니다.');
      const blob = await reduceForSharing(await response.blob());
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () =>
          typeof reader.result === 'string'
            ? resolve(reader.result)
            : reject(new Error('사진 형식이 올바르지 않습니다.'));
        reader.onerror = () => reject(new Error('사진을 읽지 못했습니다.'));
        reader.readAsDataURL(blob);
      });
      return { ...photo, dataUrl };
    }),
  );
  return snapshot;
}
