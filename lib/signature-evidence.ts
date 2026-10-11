import type { SignatureEvidence } from './signatures';

const uuid = (v: unknown) =>
  typeof v === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
    v,
  );
const hash = (v: unknown) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
const record = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown, max = 20000) =>
  typeof v === 'string' && v.length <= max;
const date = (v: unknown) =>
  typeof v === 'string' && Number.isFinite(Date.parse(v));
const nullableDate = (v: unknown) => v === null || date(v);
const image = (v: unknown) =>
  typeof v === 'string' &&
  v.length <= 3_000_000 &&
  /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/.test(v);

/** Treat imported evidence as untrusted offline data, never as active receipts. */
export function validateSignatureEvidence(value: unknown): SignatureEvidence {
  const bad = () => {
    throw new Error('서명 증빙의 형식이 올바르지 않습니다.');
  };
  if (
    !record(value) ||
    value.version !== 1 ||
    !date(value.checkedAt) ||
    !Array.isArray(value.batches) ||
    value.batches.length > 10000
  )
    return bad();
  for (const batch of value.batches) {
    if (
      !record(batch) ||
      !uuid(batch.id) ||
      !uuid(batch.recordId) ||
      !uuid(batch.revisionId) ||
      !hash(batch.snapshotHash) ||
      !date(batch.createdAt) ||
      !Array.isArray(batch.members) ||
      batch.members.length > 10000 ||
      !record(batch.snapshot)
    )
      return bad();
    const s = batch.snapshot;
    if (
      s.version !== 1 ||
      !date(s.date) ||
      !['date', 'time', 'site', 'place', 'work', 'leader', 'description'].every(
        (k) => text(s[k]),
      ) ||
      !Array.isArray(s.sections) ||
      s.sections.length > 100 ||
      !Array.isArray(s.photos) ||
      s.photos.length > 30
    )
      return bad();
    for (const section of s.sections)
      if (
        !record(section) ||
        !text(section.title, 500) ||
        !Array.isArray(section.lines) ||
        section.lines.length > 300 ||
        !section.lines.every((line) => text(line))
      )
        return bad();
    for (const photo of s.photos)
      if (!record(photo) || !image(photo.dataUrl) || !text(photo.caption, 2000))
        return bad();
    for (const m of batch.members) {
      if (
        !record(m) ||
        !uuid(m.id) ||
        !uuid(m.employeeId) ||
        !text(m.name, 120) ||
        !text(m.email, 254) ||
        !date(m.expiresAt) ||
        ![m.cancelledAt, m.viewedAt, m.confirmedAt].every(nullableDate) ||
        !(m.signature === null || image(m.signature)) ||
        !(m.signatureHash === null || hash(m.signatureHash)) ||
        !(m.statementVersion === null || text(m.statementVersion, 100)) ||
        !(m.statement === null || text(m.statement, 1000)) ||
        !Array.isArray(m.attempts) ||
        m.attempts.length > 100
      )
        return bad();
      if (
        Boolean(m.confirmedAt) !== Boolean(m.signature) ||
        Boolean(m.signature) !== Boolean(m.signatureHash)
      )
        return bad();
      for (const a of m.attempts)
        if (
          !record(a) ||
          !uuid(a.id) ||
          ![
            'queued',
            'processing',
            'sent',
            'failed',
            'unknown',
            'cancelled',
          ].includes(String(a.state)) ||
          !date(a.requestedAt) ||
          !nullableDate(a.sentAt) ||
          !(a.messageId === null || text(a.messageId, 500)) ||
          !(a.errorCode === null || text(a.errorCode, 100))
        )
          return bad();
    }
  }
  return value as SignatureEvidence;
}

/** One bounded copy per batch, retaining the latest observation on re-import. */
export function mergeSignatureEvidence(
  items: SignatureEvidence[],
): SignatureEvidence[] {
  const byBatch = new Map<string, SignatureEvidence>();
  for (const item of items)
    for (const batch of item.batches) {
      const previous = byBatch.get(batch.id);
      if (
        !previous ||
        Date.parse(previous.checkedAt) <= Date.parse(item.checkedAt)
      )
        byBatch.set(batch.id, {
          version: 1,
          checkedAt: item.checkedAt,
          batches: [batch],
        });
    }
  return [...byBatch.values()];
}

/** Fetch bounded individual copies so photos never exceed proxy response limits. */
export async function fetchSignatureEvidence(
  request: (path: string) => Promise<unknown>,
  recordId?: string,
): Promise<SignatureEvidence> {
  const index = (await request(
    '/api/v1/signatures/index' + (recordId ? '?recordId=' + recordId : ''),
  )) as { batchIds: string[]; checkedAt: string };
  if (
    !Array.isArray(index.batchIds) ||
    !index.batchIds.every(uuid) ||
    !date(index.checkedAt)
  )
    throw new Error('서명 목록을 확인하지 못했습니다.');
  const batches: SignatureEvidence['batches'] = [];
  for (const id of index.batchIds) {
    const evidence = validateSignatureEvidence(
      await request('/api/v1/signatures?batchId=' + id),
    );
    batches.push(...evidence.batches);
  }
  return { version: 1, checkedAt: index.checkedAt, batches };
}
