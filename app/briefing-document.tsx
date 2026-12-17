/* oxlint-disable no-img-element -- local encrypted image URLs must not enter a remote optimizer. */
import { briefingSnapshot, type BriefingSnapshot } from '@/lib/signatures';
import type { Hazard, TBMContentEntry, TBMLog } from '@/lib/storage';

const WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토'];

/** "2026-11-24 (화) 08:00". An unreadable date is shown as entered. */
function dateLabel(date: string, time: string) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  let weekday = '';
  if (match) {
    const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
    const parsed = new Date(year, month - 1, day);
    if (parsed.getMonth() === month - 1 && parsed.getDate() === day)
      weekday = `(${WEEKDAYS[parsed.getDay()]})`;
  }
  return [date, weekday, time].filter(Boolean).join(' ');
}

const seoulClock = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Seoul',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

/** "2026-11-24 08:14" in Korean time: the one date and time format used
 * inside the document, so it reads the same as the dates the record holds.
 * A missing or unreadable time is shown as a dash. */
export function recordDateTime(
  value: number | string | null | undefined,
  seconds = false,
) {
  const date = value == null || value === '' ? null : new Date(value);
  if (!date || Number.isNaN(date.getTime())) return '—';
  const part: Record<string, string> = {};
  for (const { type, value: text } of seoulClock.formatToParts(date)) part[type] = text;
  const clock = seconds
    ? `${part.hour}:${part.minute}:${part.second}`
    : `${part.hour}:${part.minute}`;
  return `${part.year}-${part.month}-${part.day} ${clock}`;
}

const levelTone = (level: Hazard['level']) =>
  level === '높음' ? 'warn' : level === '중간' ? 'mid' : undefined;

function HazardTable({ hazards }: { hazards: Hazard[] }) {
  const tracked = hazards.some((hazard) => hazard.assignee || hazard.dueDate);
  return (
    <table className="tbm-doc-table tbm-doc-hazards">
      <thead>
        <tr>
          <th>위험요인</th>
          <th className="is-center is-nowrap">위험수준</th>
          <th>예상 결과</th>
          <th>통제대책</th>
          <th className="is-center is-nowrap">조치상태</th>
          {tracked && <th>담당·기한</th>}
        </tr>
      </thead>
      <tbody>
        {hazards.map((hazard) => (
          <tr key={hazard.id}>
            <td data-label="위험요인">{hazard.name || '미입력'}</td>
            <td data-label="위험수준" className="is-center">
              <span className="tbm-doc-tag" data-tone={levelTone(hazard.level)}>
                {hazard.level}
              </span>
            </td>
            <td data-label="예상 결과">{hazard.outcome || '-'}</td>
            <td data-label="통제대책">{hazard.control || '-'}</td>
            <td data-label="조치상태" className="is-center is-nowrap">
              {hazard.status}
            </td>
            {tracked && (
              <td data-label="담당·기한">
                {/* Wraps between the name and the date, never inside the date. */}
                {hazard.assignee && <span className="is-nowrap">{hazard.assignee}</span>}
                {hazard.assignee && hazard.dueDate && ' · '}
                {hazard.dueDate && <span className="is-nowrap">{hazard.dueDate}</span>}
                {!hazard.assignee && !hazard.dueDate && '-'}
              </td>
            )}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

const isLegacy = (entry: TBMContentEntry) =>
  entry.contentId.startsWith('legacy-') || entry.snapshot.version === 'legacy';

/** One selected content card with its guide and answers laid out as tables.
 * `lines` is the card's snapshot text (summary, guide, one "label: answer"
 * line per field, note); every answer shown is cut from that text. */
function ContentCard({ entry, lines }: { entry: TBMContentEntry; lines: string[] }) {
  const card = entry.snapshot;
  const guide = card.guide ?? [];
  const firstAnswer = 1 + guide.reduce((count, group) => count + 1 + group.items.length, 0);
  const fields = [...(card.fields ?? [])]
    .sort((a, b) => a.order - b.order)
    .map((field, index) => ({
      ...field,
      answer: lines[firstAnswer + index].slice(field.label.length + 2),
    }));
  const checks = fields.filter((field) => field.type === 'boolean');
  const answers = fields.filter((field) => field.type !== 'boolean');
  return (
    <>
      <p>{card.summary}</p>
      {guide.length > 0 && (
        <table className="tbm-doc-table tbm-doc-guide">
          <tbody>
            {guide.map((group, index) => (
              <tr key={index}>
                <th scope="row">{group.title}</th>
                <td>
                  <ul className="tbm-doc-list">
                    {group.items.map((item, i) => (
                      <li key={i}>{item}</li>
                    ))}
                  </ul>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {checks.length > 0 && (
        <table className="tbm-doc-table tbm-doc-checks">
          <thead>
            <tr>
              <th>확인 항목</th>
              <th className="is-center">확인</th>
            </tr>
          </thead>
          <tbody>
            {checks.map((field) => (
              <tr key={field.id}>
                <td>{field.label}</td>
                <td className="is-center">
                  {field.answer === '-' ? (
                    '-'
                  ) : (
                    <span
                      className="tbm-doc-tag"
                      data-tone={field.answer === '아니오' ? 'warn' : undefined}
                    >
                      {field.answer}
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {answers.map((field) => (
        <p className="tbm-doc-field tbm-doc-line" key={field.id}>
          <b>{field.label}</b>
          {field.answer}
        </p>
      ))}
      {card.disclaimer && (
        <p className="tbm-doc-note" data-pdf-keep-previous>
          주의: {card.disclaimer}
        </p>
      )}
    </>
  );
}

export function BriefingDocument({
  snapshot,
  companyName,
  hideTitle = false,
  record,
}: {
  snapshot: BriefingSnapshot;
  companyName?: string;
  hideTitle?: boolean;
  /** The record the snapshot was made from. A section whose text the record
   * still produces is laid out as tables from the record's structured data,
   * so the tables repeat the snapshot's text. (The hazard table adds the
   * record's assignee and due date, which that text does not carry.) Other
   * sections, and a snapshot shown without its record, stay as text lines. */
  record?: TBMLog;
}) {
  const live = record ? briefingSnapshot(record) : undefined;
  // briefingSnapshot puts the risk assessment first, then one section per
  // selected content card.
  const riskFirst = record?.riskAssessmentDecision === 'yes';
  const entries = (record?.tbmContents ?? []).filter((entry) => entry.selected);
  const tablesFor = (
    index: number,
  ): { hazards: Hazard[] } | { card: TBMContentEntry } | undefined => {
    const shown = snapshot.sections[index];
    const current = live?.sections[index];
    if (
      !record ||
      !current ||
      current.title !== shown.title ||
      current.lines.length !== shown.lines.length ||
      current.lines.some((line, i) => line !== shown.lines[i])
    )
      return undefined;
    if (riskFirst && index === 0) return { hazards: record.hazards };
    const entry = entries[index - (riskFirst ? 1 : 0)];
    return entry && !isLegacy(entry) ? { card: entry } : undefined;
  };
  return (
    <section className="tbm-doc break-words">
      {!hideTitle && (
        <h2 className="tbm-doc-title">
          {companyName ? `${companyName} TBM 일지` : 'TBM 일지'}
        </h2>
      )}
      <dl className="tbm-doc-info" data-pdf-keep>
        <div>
          <dt>일시</dt>
          <dd>{dateLabel(snapshot.date, snapshot.time)}</dd>
        </div>
        <div>
          <dt>현장</dt>
          <dd>{snapshot.site}</dd>
        </div>
        <div>
          <dt>장소</dt>
          <dd>{snapshot.place}</dd>
        </div>
        <div>
          <dt>TBM 리더</dt>
          <dd>{snapshot.leader}</dd>
        </div>
        <div className="is-wide">
          <dt>작업내용</dt>
          <dd>{snapshot.work}</dd>
        </div>
        <div className="is-wide">
          <dt>상세 설명</dt>
          <dd className="tbm-doc-line">{snapshot.description || '-'}</dd>
        </div>
      </dl>
      {snapshot.sections.map((section, index) => {
        const tables = tablesFor(index);
        return (
          <section key={index}>
            <h3 className="tbm-doc-h">{section.title}</h3>
            {tables && 'hazards' in tables ? (
              <>
                <p>{section.lines[0]}</p>
                {tables.hazards.length > 0 && <HazardTable hazards={tables.hazards} />}
              </>
            ) : tables ? (
              <ContentCard entry={tables.card} lines={section.lines} />
            ) : (
              section.lines.map((line, i) =>
                line.startsWith('주의: ') ? (
                  <p className="tbm-doc-note" data-pdf-keep-previous key={i}>
                    {line}
                  </p>
                ) : (
                  <p className="tbm-doc-line" key={i}>
                    {line}
                  </p>
                ),
              )
            )}
          </section>
        );
      })}
      <h3 className="tbm-doc-h">사진</h3>
      {!snapshot.photos.length && <p>보고서에 포함한 사진이 없습니다</p>}
      {snapshot.photos.length > 0 && (
        <div className="tbm-doc-photos">
          {snapshot.photos.map((photo, i) => (
            <figure key={i} className="tbm-doc-photo">
              {/* PDF rendering ignores object-fit, so size by max bounds only. */}
              <div className="tbm-doc-photo-frame">
                <img src={photo.dataUrl} alt={photo.caption || `보고서 사진 ${i + 1}`} />
              </div>
              <figcaption>
                <b>사진 {i + 1}</b>
                {photo.caption}
              </figcaption>
            </figure>
          ))}
        </div>
      )}
    </section>
  );
}
