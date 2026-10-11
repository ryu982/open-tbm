'use client';
import { useRef, useState } from 'react';
import type { VaultRepository } from '@/lib/vault/repository';
import type { SignatureEvidence } from '@/lib/signatures';
import { signatureDate } from '@/lib/signatures';
import { BriefingDocument } from './briefing-document';
import { SignatureReport } from './signature-panel';

export function SignatureArchive({
  repository,
}: {
  repository: VaultRepository;
}) {
  const [items, setItems] = useState<
    { source: string; evidence: SignatureEvidence }[] | null
  >(null);
  const [selected, setSelected] = useState(-1),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const report = useRef<HTMLDivElement>(null);
  const item = items?.[selected],
    batch = item?.evidence.batches[0];
  return (
    <section className="mx-auto mb-4 max-w-6xl rounded-2xl border border-slate-200 bg-white p-5">
      <h2 className="font-bold">보관된 참여 확인 자료</h2>
      <p className="my-2 text-sm text-slate-600">
        가져온 백업과 마지막으로 조회한 자료입니다. 과거 발송본과 서명을
        확인하고 PDF로 저장할 수 있습니다. 현재 서버의 확인 상태를 변경하지
        않습니다.
      </p>
      <button
        className="action-secondary"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          setError('');
          void Promise.all([
            repository.readSignatureArchive(),
            repository.readCachedSignatureEvidence(),
          ])
            .then(([archive, cache]) => {
              setItems([
                ...archive.map((evidence) => ({
                  source: '가져온 백업',
                  evidence,
                })),
                ...cache.map((evidence) => ({
                  source: '마지막 조회 자료',
                  evidence,
                })),
              ]);
              setSelected(-1);
            })
            .catch((e) =>
              setError(
                e instanceof Error ? e.message : '자료를 불러오지 못했습니다.',
              ),
            )
            .finally(() => setBusy(false));
        }}
      >
        보관 자료 불러오기
      </button>
      {items?.length === 0 && (
        <p className="my-2 text-sm">보관된 참여 확인 자료가 없습니다.</p>
      )}
      {!!items?.length && (
        <label className="my-3 block text-sm">
          확인할 발송본
          <select
            className="mt-1 w-full rounded-lg border border-slate-300 p-3"
            value={selected}
            onChange={(event) => setSelected(Number(event.target.value))}
          >
            <option value={-1}>발송본을 선택하세요</option>
            {items.map((entry, index) => (
              <option key={index} value={index}>
                {entry.source} · {entry.evidence.batches[0]?.snapshot.date}{' '}
                {entry.evidence.batches[0]?.snapshot.site} · 조회{' '}
                {signatureDate(entry.evidence.checkedAt)}
              </option>
            ))}
          </select>
        </label>
      )}
      {item && batch && (
        <>
          <div
            ref={report}
            className="my-3 rounded-lg border border-slate-200 bg-white p-4"
          >
            <p className="mb-3 font-bold text-amber-800">
              {item.source} · 보관 사본
            </p>
            <BriefingDocument snapshot={batch.snapshot} />
            <SignatureReport
              batch={batch}
              checkedAt={item.evidence.checkedAt}
              stale
            />
          </div>
          <button
            className="action-secondary"
            disabled={busy}
            onClick={() => {
              if (!report.current) return;
              const element = report.current;
              setBusy(true);
              setError('');
              void import('@/lib/pdf')
                .then((pdf) =>
                  pdf.exportReport(element, {
                    site: batch.snapshot.site,
                    date: batch.snapshot.date,
                    revision: 1,
                  }),
                )
                .catch((e) =>
                  setError(
                    e instanceof Error
                      ? e.message
                      : 'PDF를 저장하지 못했습니다.',
                  ),
                )
                .finally(() => setBusy(false));
            }}
          >
            보관 사본 PDF 저장
          </button>
        </>
      )}
      {error && (
        <p role="alert" className="mt-2 text-sm text-red-700">
          {error}
        </p>
      )}
    </section>
  );
}
