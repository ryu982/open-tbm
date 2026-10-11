import { ArrowRight } from 'lucide-react';
import type { MoveReadiness } from '@/lib/domain-move';

const MESSAGES: Record<MoveReadiness, (pending: number) => string> = {
  'signed-out': () =>
    '이 주소는 곧 소개 페이지로 바뀝니다. 이 기기에서 작성한 기록이 있으면 먼저 여기서 로그인해 서버 저장을 마친 뒤 새 주소로 이동하세요.',
  checking: () =>
    '서버 저장 상태를 확인하고 있습니다. 확인이 끝나면 새 주소로 이동할 수 있습니다.',
  pending: (pending) =>
    (pending > 0
      ? `이 기기에 서버로 보내지 않은 기록 변경이 ${pending}건 있습니다. `
      : '서버 저장을 확인하지 못했습니다. ') +
    '‘동기화·새로 불러오기’로 저장을 마친 뒤 이동하세요. 보내지 않은 기록은 새 주소에서 보이지 않습니다.',
  'offline-vault': () =>
    '오프라인 보관함 자료는 서버에 저장되지 않습니다. ‘백업·기록 이력’에서 백업 파일을 내려받은 뒤 새 주소에서 복원하세요.',
  ready: () =>
    '이 기기의 기록이 모두 서버에 저장되었습니다. 새 주소에서 같은 이메일로 다시 로그인하면 그대로 이어집니다. 홈 화면에 설치했다면 새 주소에서 다시 설치하세요.',
};

export function DomainMoveNotice({
  target,
  readiness,
  pending,
}: {
  target: string;
  readiness: MoveReadiness;
  pending: number;
}) {
  const host = new URL(target).host;
  // Moving is the main action only when nothing can be left behind.
  const safe = readiness === 'ready' || readiness === 'signed-out';
  return (
    <section
      aria-label="주소 변경 안내"
      className="mx-auto max-w-6xl px-4 pt-3"
    >
      <div className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-950">
        <p className="font-semibold">
          TBM 안전기록 주소가 {host}로 바뀝니다
        </p>
        <output className="mt-1 block">{MESSAGES[readiness](pending)}</output>
        <div className="mt-2 flex flex-wrap items-center gap-3">
          {safe ? (
            <a
              className="inline-flex items-center gap-1 rounded-lg border border-amber-400 bg-amber-100 px-3 py-1.5 font-semibold text-amber-950"
              href={target + '/'}
            >
              {host}로 이동
              <ArrowRight size={15} />
            </a>
          ) : (
            <a className="text-amber-900 underline" href={target + '/'}>
              저장을 마치지 않고 이동(보내지 않은 기록은 이 주소에만 남습니다)
            </a>
          )}
        </div>
      </div>
    </section>
  );
}
