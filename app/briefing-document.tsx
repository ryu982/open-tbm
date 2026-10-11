/* oxlint-disable no-img-element -- local encrypted image URLs must not enter a remote optimizer. */
import type { BriefingSnapshot } from '@/lib/signatures';
import type { Hazard } from '@/lib/storage';

const cell = 'border border-slate-300 px-2 py-1 align-top';
const head = `${cell} bg-emerald-50 text-left font-semibold text-slate-800`;

function HazardTable({ hazards }: { hazards: Hazard[] }) {
  const tracked = hazards.some((hazard) => hazard.assignee || hazard.dueDate);
  return (
    <table className="mt-1 w-full border-collapse text-sm">
      <thead>
        <tr>
          <th className={head}>위험요인</th>
          <th className={head}>위험수준</th>
          <th className={head}>예상 결과</th>
          <th className={head}>통제대책</th>
          <th className={head}>조치상태</th>
          {tracked && <th className={head}>담당·기한</th>}
        </tr>
      </thead>
      <tbody>
        {hazards.map((hazard) => (
          <tr key={hazard.id}>
            <td className={cell}>{hazard.name || '미입력'}</td>
            <td className={cell}>{hazard.level}</td>
            <td className={cell}>{hazard.outcome || '-'}</td>
            <td className={cell}>{hazard.control || '-'}</td>
            <td className={cell}>{hazard.status}</td>
            {tracked && (
              <td className={cell}>
                {[hazard.assignee, hazard.dueDate].filter(Boolean).join(' · ') || '-'}
              </td>
            )}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function BriefingDocument({
  snapshot,
  companyName,
  hideTitle = false,
  hazards,
}: {
  snapshot: BriefingSnapshot;
  companyName?: string;
  hideTitle?: boolean;
  /** The record's structured hazards; shown as a table instead of the
   * snapshot's text lines, which carry the same values. */
  hazards?: Hazard[];
}) {
  return (
    <section className="space-y-3 break-words">
      {!hideTitle && (
        <h2 className="text-xl font-bold">
          {companyName ? `${companyName} TBM 일지` : 'TBM 일지'}
        </h2>
      )}
      <p>
        {snapshot.date} {snapshot.time} · {snapshot.site} · {snapshot.place}
      </p>
      <p>
        작업: {snapshot.work}
        <br />
        리더: {snapshot.leader}
        <br />
        설명: {snapshot.description || '-'}
      </p>
      {snapshot.sections.map((section, index) => (
        <section key={index}>
          <h3 className="mt-4 border-b border-emerald-600 pb-1 font-bold">
            {section.title}
          </h3>
          {/* briefingSnapshot puts the risk assessment first; a content card
              may carry the same title. */}
          {index === 0 && section.title === '위험성평가' && hazards ? (
            <>
              <p>{section.lines[0]}</p>
              {hazards.length > 0 && <HazardTable hazards={hazards} />}
            </>
          ) : (
            section.lines.map((line, i) => (
              <p className="whitespace-pre-wrap" key={i}>
                {line}
              </p>
            ))
          )}
        </section>
      ))}
      <h3 className="mt-4 border-b border-emerald-600 pb-1 font-bold">사진</h3>
      {!snapshot.photos.length && <p>보고서에 포함한 사진이 없습니다.</p>}
      {snapshot.photos.map((photo, i) => (
        <figure key={i} className="break-inside-avoid">
          {/* PDF rendering ignores object-fit, so size by max bounds only. */}
          <img
            className="mx-auto block h-auto max-h-96 w-auto max-w-full rounded-lg"
            src={photo.dataUrl}
            alt={photo.caption || `보고서 사진 ${i + 1}`}
          />
          <figcaption className="text-xs text-slate-600">
            {photo.caption || `사진 ${i + 1}`}
          </figcaption>
        </figure>
      ))}
    </section>
  );
}
