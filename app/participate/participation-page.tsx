'use client';
import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { api } from '@/lib/vault/api';
import { signatureDate, type BriefingSnapshot } from '@/lib/signatures';
import { BriefingDocument } from '../briefing-document';

type Invitation = {
  name: string;
  workplaceName: string;
  snapshot: BriefingSnapshot;
  snapshotHash: string;
  statement: string;
  statementVersion: string;
  confirmedAt: string | null;
  expiresAt: string;
};
type Point = [number, number];
/**
 * The worker's signing page. With `token` it runs inside the app for a
 * face-to-face signature on the workplace device; `onClose` hands it back.
 */
export default function ParticipationPage({
  token: initialToken,
  onClose,
}: { token?: string; onClose?: () => void } = {}) {
  const token = useRef(initialToken ?? '');
  const [data, setData] = useState<Invitation | null>(null),
    [error, setError] = useState('');
  const [agreed, setAgreed] = useState(false),
    [drawn, setDrawn] = useState(false),
    [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const canvas = useRef<HTMLCanvasElement>(null),
    strokes = useRef<Point[][]>([]),
    pointer = useRef<number | null>(null);
  const submitted = useRef(false);
  useEffect(() => {
    if (!token.current) {
      token.current = window.location.hash.slice(1);
      history.replaceState(null, '', window.location.pathname);
    }
    if (!/^[A-Za-z0-9_-]{43}$/.test(token.current)) {
      setError('이메일의 본인 전용 링크를 다시 열어 주세요.');
      return;
    }
    let active = true;
    setError('');
    api<Invitation>('/api/v1/participation/read', { token: token.current })
      .then((result) => {
        if (active) setData(result);
      })
      .catch((e) => {
        if (active)
          setError(
            (e as { status?: unknown } | null)?.status === 404
              ? '링크가 만료되었거나 새 링크로 바뀌었습니다. 사업장 담당자에게 새 요청을 받아 주세요.'
              : e instanceof Error
                ? e.message
                : '요청을 불러오지 못했습니다.',
          );
      });
    return () => {
      active = false;
    };
  }, [reload]);
  useEffect(() => {
    if (data && !data.confirmedAt)
      void api('/api/v1/participation/viewed', { token: token.current }).catch(
        () => undefined,
      );
  }, [data]);
  function point(event: PointerEvent<HTMLCanvasElement>): Point {
    const box = event.currentTarget.getBoundingClientRect();
    return [
      Math.max(
        0,
        Math.min(600, ((event.clientX - box.left) * 600) / box.width),
      ),
      Math.max(
        0,
        Math.min(200, ((event.clientY - box.top) * 200) / box.height),
      ),
    ];
  }
  function clear() {
    if (busy) return;
    canvas.current?.getContext('2d')?.clearRect(0, 0, 600, 200);
    strokes.current = [];
    pointer.current = null;
    setDrawn(false);
  }
  function start(event: PointerEvent<HTMLCanvasElement>) {
    if (
      busy ||
      event.button !== 0 ||
      pointer.current !== null ||
      strokes.current.length >= 40
    )
      return;
    pointer.current = event.pointerId;
    strokes.current.push([point(event)]);
    event.currentTarget.setPointerCapture(event.pointerId);
  }
  function move(event: PointerEvent<HTMLCanvasElement>) {
    if (busy || pointer.current !== event.pointerId) return;
    const stroke = strokes.current.at(-1);
    if (!stroke || stroke.length >= 300) return;
    const last = stroke.at(-1)!,
      next = point(event);
    if (Math.hypot(next[0] - last[0], next[1] - last[1]) < 1) return;
    stroke.push(next);
    const context = event.currentTarget.getContext('2d');
    if (context) {
      context.beginPath();
      context.strokeStyle = '#193c2d';
      context.lineWidth = 2;
      context.lineCap = 'round';
      context.moveTo(...last);
      context.lineTo(...next);
      context.stroke();
    }
    setDrawn(true);
  }
  async function submit() {
    if (submitted.current || !agreed || !drawn || !data) return;
    submitted.current = true;
    setBusy(true);
    setError('');
    try {
      const result = await api<{ confirmedAt: string }>(
        '/api/v1/participation/confirm',
        {
          token: token.current,
          confirmed: true,
          snapshotHash: data.snapshotHash,
          statementVersion: data.statementVersion,
          strokes: strokes.current.filter((stroke) => stroke.length >= 2),
        },
      );
      setData({ ...data, confirmedAt: result.confirmedAt });
      strokes.current = [];
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : '저장하지 못했습니다. 연결을 확인한 뒤 다시 제출해 주세요.',
      );
    } finally {
      submitted.current = false;
      setBusy(false);
    }
  }
  return (
    <main className="min-h-screen bg-slate-50 px-4 py-6 text-slate-900">
      <article className="mx-auto max-w-xl rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
        <header className="mb-5 flex items-center justify-between gap-3 border-b border-slate-200 pb-3 font-bold text-emerald-800">
          TBM 안전기록 · 참여 확인
          {onClose && !data?.confirmedAt && (
            <button type="button" className="action-secondary" onClick={onClose}>
              서명하지 않고 닫기
            </button>
          )}
        </header>
        {error && (
          <div
            role="alert"
            className="mb-4 rounded-lg bg-amber-50 p-3 text-sm text-amber-900"
          >
            {error}
            {!data && (
              <button
                className="ml-3 underline"
                onClick={() => setReload((v) => v + 1)}
              >
                다시 불러오기
              </button>
            )}
          </div>
        )}
        {!data && !error && <output>TBM 내용을 불러오고 있습니다.</output>}
        {data?.confirmedAt ? (
          <section aria-live="polite">
            <h1 className="text-2xl font-bold">참여 확인을 마쳤습니다</h1>
            <p className="mt-3">
              {data.name}님의 확인과 서명이 저장되었습니다.
            </p>
            <p className="my-3 rounded-lg bg-emerald-50 p-3">
              완료 시각: {signatureDate(data.confirmedAt)} (한국 시간)
            </p>
            {onClose ? (
              <button type="button" className="action-primary mt-2" onClick={onClose}>
                확인 완료 · 기기 돌려주기
              </button>
            ) : (
              <p>이제 페이지를 닫으셔도 됩니다.</p>
            )}
          </section>
        ) : (
          data && (
            <>
              <h1 className="mb-2 text-2xl font-bold">
                {data.name}님, 참여한 TBM을 확인해 주세요.
              </h1>
              <p className="mb-5 text-sm text-slate-600">
                확인 기한: {signatureDate(data.expiresAt)} (한국 시간)
              </p>
              <BriefingDocument
                snapshot={data.snapshot}
                companyName={data.workplaceName}
              />
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  void submit();
                }}
                className="mt-6 border-t border-slate-200 pt-5"
              >
                <label className="flex min-h-11 items-start gap-3 rounded-xl bg-emerald-50 p-4">
                  <input
                    className="mt-1 h-5 w-5 shrink-0"
                    type="checkbox"
                    checked={agreed}
                    disabled={busy}
                    onChange={(event) => setAgreed(event.target.checked)}
                  />
                  <span>{data.statement}</span>
                </label>
                <div className="my-3 flex items-center justify-between">
                  <h2 className="font-bold">직접 서명</h2>
                  <button
                    className="min-h-11 rounded-lg border border-slate-300 px-4"
                    disabled={busy}
                    type="button"
                    onClick={clear}
                  >
                    지우기
                  </button>
                </div>
                <canvas
                  ref={canvas}
                  width={600}
                  height={200}
                  className="w-full touch-none rounded-xl border border-slate-300 bg-white"
                  aria-label="손가락이나 펜으로 직접 서명해 주세요"
                  onPointerDown={start}
                  onPointerMove={move}
                  onPointerUp={() => {
                    pointer.current = null;
                  }}
                  onPointerCancel={() => {
                    pointer.current = null;
                  }}
                  onLostPointerCapture={() => {
                    pointer.current = null;
                  }}
                />
                <p className="mt-2 text-sm text-slate-600">
                  손가락·펜 또는 마우스로 서명해 주세요. 제출 후 수정할 수
                  없습니다.
                </p>
                <button
                  type="submit"
                  disabled={busy || !agreed || !drawn}
                  className="mt-4 min-h-12 w-full rounded-xl bg-emerald-800 p-3 font-semibold text-white disabled:opacity-40"
                >
                  {busy ? '서명 저장 중…' : '참여 확인 및 서명 제출'}
                </button>
                <p className="mt-3 text-xs text-slate-500">
                  서명과 확인 시각은 해당 TBM 일지에 기록됩니다. 본인 전용
                  링크를 다른 사람에게 전달하지 마세요.
                </p>
              </form>
            </>
          )
        )}
      </article>
    </main>
  );
}
