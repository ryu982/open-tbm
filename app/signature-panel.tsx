'use client';
/* oxlint-disable no-img-element -- signature images are local data URLs. */
import { useEffect, useRef, useState } from 'react';
import { api, type Account } from '@/lib/vault/api';
import ParticipationPage from './participate/participation-page';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import {
  shareableSnapshot,
  signatureDate,
  type SignatureEvidence,
  type SignatureBatch,
  type Employee,
} from '@/lib/signatures';
import type { TBMLog } from '@/lib/storage';
import type { TBMStoragePort } from '@/lib/vault/port';
import { BriefingDocument } from './briefing-document';

export function SignatureReport({
  batch,
  checkedAt,
  stale = false,
}: {
  batch: SignatureBatch;
  checkedAt: string;
  stale?: boolean;
}) {
  return (
    <section className="mt-5 border-t border-slate-300 pt-3">
      <h2 className="text-lg font-bold">참여 확인 및 전자서명</h2>
      <p className="text-xs text-slate-600">
        확인 {batch.members.filter((m) => m.confirmedAt).length}명 · 요청{' '}
        {batch.members.length}건 · {stale ? '마지막 동기화' : '조회'}{' '}
        {signatureDate(checkedAt)} (한국 시간)
      </p>
      <p className="break-all text-xs text-slate-500">
        확인 버전: {batch.revisionId} · 내용 해시: {batch.snapshotHash}
      </p>
      <p className="text-xs text-slate-500">
        발송 접수는 메일 서버 수락 시각입니다. 내용 표시는 자동 미리보기도
        포함할 수 있으며 참여 확인과 구분합니다.
      </p>
      {stale && (
        <p className="text-sm text-amber-700">
          최신 확인 상태를 읽지 못했습니다. 아래는 마지막 저장 자료입니다.
        </p>
      )}
      {batch.members.map((member) => (
        <article
          key={member.id}
          data-pdf-keep
          className="mt-3 break-inside-avoid rounded-lg border border-slate-200 p-3 text-sm"
        >
          <p className="break-all">
            <strong>{member.name}</strong> · {member.email || '이메일 없음'}
            {member.confirmedAt &&
              ` · ${member.channel === 'onsite' ? '현장 대면 서명' : '이메일 링크 서명'}`}
          </p>
          <p>
            최초 발송 접수:{' '}
            {signatureDate(
              member.attempts.find((a) => a.sentAt)?.sentAt ?? null,
            )}
          </p>
          {member.attempts.filter((a) => a.sentAt).length > 1 && (
            <p>
              최근 발송 접수:{' '}
              {signatureDate(
                member.attempts.filter((a) => a.sentAt).at(-1)?.sentAt ?? null,
              )}
            </p>
          )}
          <p>최초 내용 표시: {signatureDate(member.viewedAt)} (참고)</p>
          <p>참여 확인·서명: {signatureDate(member.confirmedAt)}</p>
          <p>
            상태:{' '}
            {member.confirmedAt
              ? '확인 완료'
              : member.cancelledAt
                ? '취소'
                : new Date(member.expiresAt).getTime() <
                    new Date(checkedAt).getTime()
                  ? '만료'
                  : '미확인'}
          </p>
          {member.signature && (
            <img
              className="h-20 w-60 max-w-full object-contain"
              src={member.signature}
              alt={`${member.name}의 직접 서명`}
            />
          )}
          <p className="mt-1 text-xs text-slate-600">{member.statement}</p>
          <div className="mt-2 text-xs text-slate-600">
            {member.attempts.map((a, i) => (
              <p key={a.id}>
                {i + 1}차 요청 {signatureDate(a.requestedAt)} ·{' '}
                {deliveryState(a.state)}
                {a.sentAt ? ` ${signatureDate(a.sentAt)}` : ''}
                {a.errorCode ? ` (${a.errorCode})` : ''}
              </p>
            ))}
          </div>
        </article>
      ))}
    </section>
  );
}
export type SignatureDisplay = {
  logId: string;
  updatedAt: number;
  batch: SignatureBatch | null;
  checkedAt: string;
  stale: boolean;
};
function deliveryState(state: string) {
  return (
    (
      {
        queued: '발송 대기',
        processing: '발송 처리 중',
        sent: '발송 접수',
        failed: '발송 실패',
        unknown: '발송 결과 불명확',
        cancelled: '발송 취소',
      } as Record<string, string>
    )[state] ?? state
  );
}

export function SignaturePanel({
  account,
  storage,
  log,
  employees,
  disabled,
  onEvidence,
  syncVersion = 0,
}: {
  account: Account;
  storage: TBMStoragePort;
  log: TBMLog;
  employees: Employee[];
  disabled: boolean;
  onEvidence: (data: SignatureDisplay | null) => void;
  /** Increments after each completed sync. */
  syncVersion?: number;
}) {
  const [data, setData] = useState<SignatureEvidence | null>(null),
    [revision, setRevision] = useState('');
  const [busy, setBusy] = useState(false),
    [message, setMessage] = useState('');
  const [attemptId, setAttemptId] = useState(() => crypto.randomUUID());
  const [reload, setReload] = useState(0);
  // A face-to-face signature runs the worker's page over this screen.
  const [onsite, setOnsite] = useState<{ token: string; name: string } | null>(null);
  // A just-completed record is still uploading; retry only after a sync that
  // completes while waiting, so routine syncs do not re-download snapshots.
  const waitingSync = useRef(false);
  const [retryAfterSync, setRetryAfterSync] = useState(0);
  useEffect(() => {
    if (waitingSync.current) setRetryAfterSync(syncVersion);
  }, [syncVersion]);
  useEffect(() => {
    let alive = true;
    void (async () => {
      await Promise.resolve();
      if (!alive) return;
      onEvidence(null);
      setData(null);
      if (!storage.signatureSource || !storage.signatureEvidence) return;
      let source: Awaited<ReturnType<NonNullable<typeof storage.signatureSource>>>;
      try {
        source = await storage.signatureSource(log);
      } catch (e) {
        if (!(e instanceof Error) || e.name !== 'RecordNotSyncedError') throw e;
        if (alive) {
          waitingSync.current = true;
          setMessage('서버에 저장하는 중입니다. 완료되면 서명 상태를 자동으로 다시 확인합니다.');
        }
        return;
      }
      if (!alive) return;
      if (waitingSync.current) {
        waitingSync.current = false;
        setMessage('');
      }
      setRevision(source.revisionId);
      let result: SignatureEvidence | null = null,
        stale = false;
      try {
        result = await storage.signatureEvidence(source.recordId, true);
      } catch (e) {
        stale = true;
        result = await storage.signatureEvidence(source.recordId, false);
        if (alive)
          setMessage(
            e instanceof Error ? e.message : '서명 상태를 불러오지 못했습니다.',
          );
      }
      if (!alive) return;
      setData(result);
      const batch = result?.batches.find(
        (b) => b.revisionId === source.revisionId,
      );
      onEvidence(
        result
          ? {
              logId: log.id,
              updatedAt: log.updatedAt,
              batch: batch ?? null,
              checkedAt: result.checkedAt,
              stale,
            }
          : null,
      );
    })().catch((e) => {
      if (alive)
        setMessage(
          e instanceof Error ? e.message : '서명 상태를 불러오지 못했습니다.',
        );
    });
    return () => {
      alive = false;
    };
  }, [storage, log, reload, onEvidence, retryAfterSync]);
  const run = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setMessage('');
    try {
      await fn();
      setReload((v) => v + 1);
    } catch (e) {
      setMessage(
        e instanceof Error ? e.message : '요청을 처리하지 못했습니다.',
      );
    } finally {
      setBusy(false);
    }
  };
  const batch = data?.batches.find((b) => b.revisionId === revision);
  return (
    <section className="my-4 rounded-xl border border-emerald-200 bg-emerald-50 p-4">
      <h3 className="font-bold">참여 확인 요청</h3>
      <p className="my-2 text-sm">
        등록 직원 중 선택한 참석자 {log.employeeIds?.length ?? 0}명에게 요청합니다.
        이메일이 있는 직원은 본인 전용 링크로 7일 동안 확인할 수 있고, 이메일이
        없는 직원은 요청 후 &lsquo;현장 서명&rsquo;으로 이 기기에서 서명받습니다.
      </p>
      <ul className="mb-3 space-y-1 text-sm">
        {employees
          .filter((employee) => log.employeeIds?.includes(employee.id))
          .map((employee) => (
            <li className="break-all" key={employee.id}>
              {employee.name} · {employee.email || '이메일 없음 · 현장 서명'}
              {!employee.active && ' · 비활성: 참석자를 다시 선택해 주세요.'}
            </li>
          ))}
      </ul>
      <div className="flex flex-wrap gap-2">
        <button
          className="action-primary"
          disabled={
            busy ||
            disabled ||
            log.status !== 'completed' ||
            !log.employeeIds?.length
          }
          onClick={() =>
            void run(async () => {
              if (!storage.signatureSource)
                throw new Error('서명 기능을 사용할 수 없습니다.');
              const source = await storage.signatureSource(log);
              if (source.log.status !== 'completed')
                throw new Error('완료본만 보낼 수 있습니다.');
              // Adding recipients to an already-sent revision must reuse the
              // stored copy byte for byte; re-encoding photos on another
              // device would change its hash and be rejected.
              const sent = data?.batches.find(
                (item) => item.revisionId === source.revisionId,
              );
              await api(
                '/api/v1/signatures',
                {
                  recordId: source.recordId,
                  revisionId: source.revisionId,
                  snapshot: sent?.snapshot ?? (await shareableSnapshot(source.log)),
                  employeeIds: source.log.employeeIds ?? [],
                  actionId: attemptId,
                },
                'POST',
                account,
              );
              setAttemptId(crypto.randomUUID());
              setMessage('이메일 발송 대기열에 등록했습니다.');
            })
          }
        >
          참여 확인 요청 보내기
        </button>
        <button
          disabled={busy}
          className="action-secondary"
          onClick={() => setReload((v) => v + 1)}
        >
          서명 상태 새로고침
        </button>
      </div>
      {message && <output className="my-2 block text-sm">{message}</output>}
      {batch?.members.map((member) => (
        <div
          key={member.id}
          className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-emerald-200 pt-3 text-sm"
        >
          <span>
            {member.name} ·{' '}
            {member.confirmedAt
              ? member.channel === 'onsite'
                ? '현장 서명 완료'
                : '서명 완료'
              : member.cancelledAt
                ? '취소'
                : new Date(member.expiresAt).getTime() <
                    new Date(data?.checkedAt ?? 0).getTime()
                  ? '만료 · 다시 요청 필요'
                  : !member.email
                    ? '현장 서명 대기'
                    : deliveryState(member.attempts.at(-1)?.state ?? 'queued')}
          </span>
          {!member.confirmedAt && !member.cancelledAt && (
            <div className="flex flex-wrap gap-2">
              <button
                className="action-secondary"
                disabled={busy || disabled}
                onClick={() =>
                  void run(async () => {
                    if (
                      member.email &&
                      !window.confirm(
                        '현장 서명을 시작하면 이메일로 보낸 링크는 더 이상 쓸 수 없습니다. 계속할까요?',
                      )
                    )
                      return;
                    const issued = await api<{ token: string }>(
                      `/api/v1/signatures/${member.id}/onsite`,
                      undefined,
                      'POST',
                      account,
                    );
                    setOnsite({ token: issued.token, name: member.name });
                  })
                }
              >
                현장 서명
              </button>
              {(member.email
                ? (['resend', 'cancel'] as const)
                : (['cancel'] as const)
              ).map((action) => (
                <button
                  key={action}
                  className="action-secondary"
                  disabled={busy || disabled}
                  onClick={() =>
                    void run(async () => {
                      await api(
                        `/api/v1/signatures/${member.id}/action`,
                        { action, actionId: attemptId },
                        'POST',
                        account,
                      );
                      setAttemptId(crypto.randomUUID());
                    })
                  }
                >
                  {action === 'resend' ? '이메일 재발송' : '요청 취소'}
                </button>
              ))}
            </div>
          )}
        </div>
      ))}
      {onsite && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (open) return;
            setOnsite(null);
            setReload((value) => value + 1);
          }}
        >
          <DialogContent
            showCloseButton={false}
            className="top-0 left-0 block h-dvh max-w-none translate-x-0 translate-y-0 overflow-y-auto rounded-none bg-slate-50 p-0 sm:max-w-none"
          >
            <DialogTitle className="sr-only">{onsite.name} 현장 서명</DialogTitle>
            <ParticipationPage
              token={onsite.token}
              onClose={() => {
                setOnsite(null);
                setReload((value) => value + 1);
              }}
            />
          </DialogContent>
        </Dialog>
      )}
      {data?.batches
        .filter((b) => b.revisionId !== revision)
        .map((old) => (
          <details key={old.id} className="mt-3">
            <summary className="min-h-11 text-sm">
              이전 발송본과 서명 보기 · {signatureDate(old.createdAt)}
            </summary>
            <div className="rounded-lg bg-white p-3">
              <BriefingDocument snapshot={old.snapshot} />
              <SignatureReport batch={old} checkedAt={data.checkedAt} />
            </div>
          </details>
        ))}
    </section>
  );
}
