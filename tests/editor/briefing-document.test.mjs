import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { JSDOM } from 'jsdom';

const { BriefingDocument, recordDateTime } = await import(
  '../../app/briefing-document.tsx'
);
const { SignatureReport } = await import('../../app/signature-panel.tsx');
const { briefingSnapshot } = await import('../../lib/signatures.ts');

function record(patch = {}) {
  const card = {
    id: 'card',
    category: '점검',
    title: '안전보호구 점검',
    summary: '보호구를 확인합니다.',
    guide: [{ title: '시작 전', items: ['안전모를 봅니다.'] }],
    fields: [
      { id: 'note', label: '특이사항', type: 'text', required: false, order: 2 },
      { id: 'ppe', label: '보호구 착용', type: 'boolean', required: false, order: 1 },
    ],
    disclaimer: '현장에 맞게 적용하세요.',
    version: '1',
  };
  return {
    id: 'log',
    date: '2026-11-24',
    time: '08:00',
    site: '1공장',
    place: '금형 구역',
    work: '금형 교체',
    leader: '김현장',
    description: '',
    attendees: [],
    riskAssessment: true,
    riskAssessmentDecision: 'yes',
    hazards: [
      {
        id: 'h',
        name: '금형 낙하',
        level: '높음',
        outcome: '협착',
        control: '출입 금지',
        status: '진행중',
        assignee: '박신호',
        dueDate: '2026-11-25',
      },
    ],
    photos: [],
    tbmContents: [
      {
        id: 'entry',
        contentId: 'card',
        selected: true,
        snapshot: card,
        responses: { ppe: false, note: '없음' },
      },
    ],
    ...patch,
  };
}
function render(props) {
  const html = renderToStaticMarkup(createElement(BriefingDocument, props));
  return new JSDOM(html).window.document;
}
const cells = (doc, selector) =>
  [...doc.querySelectorAll(selector)].map((row) =>
    [...row.cells].map((cell) => cell.textContent),
  );

test('a snapshot shown with its record is laid out as tables that repeat its text', () => {
  const log = record();
  const doc = render({ snapshot: briefingSnapshot(log), record: log });
  assert.deepEqual(
    [...doc.querySelectorAll('.tbm-doc-info > div')].map((item) => [
      item.querySelector('dt').textContent,
      item.querySelector('dd').textContent,
    ]),
    [
      ['일시', '2026-11-24 (화) 08:00'],
      ['현장', '1공장'],
      ['장소', '금형 구역'],
      ['TBM 리더', '김현장'],
      ['작업내용', '금형 교체'],
      ['상세 설명', '-'],
    ],
  );
  assert.deepEqual(cells(doc, '.tbm-doc-hazards tbody tr'), [
    ['금형 낙하', '높음', '협착', '출입 금지', '진행중', '박신호 · 2026-11-25'],
  ]);
  assert.deepEqual(cells(doc, '.tbm-doc-guide tr'), [['시작 전', '안전모를 봅니다.']]);
  assert.deepEqual(cells(doc, '.tbm-doc-checks tbody tr'), [['보호구 착용', '아니오']]);
  assert.equal(doc.querySelector('.tbm-doc-field').textContent, '특이사항없음');
  assert.match(doc.body.textContent, /주의: 현장에 맞게 적용하세요\./);
  assert.match(doc.body.textContent, /보고서에 포함한 사진이 없습니다$/);
});

test('a section the record no longer produces stays as the text that was signed', () => {
  const log = record();
  const snapshot = briefingSnapshot(log);
  // The record was changed after this copy was made.
  log.tbmContents[0].responses.ppe = true;
  const doc = render({ snapshot, record: log });
  assert.equal(doc.querySelector('.tbm-doc-checks, .tbm-doc-guide'), null);
  assert.match(doc.body.textContent, /보호구 착용: 아니오/);
  assert.doesNotMatch(doc.body.textContent, /보호구 착용: 예/);
  // The untouched risk section still matches and keeps its table.
  assert.equal(doc.querySelectorAll('.tbm-doc-hazards tbody tr').length, 1);
});

test('a snapshot shown without its record is plain text', () => {
  const doc = render({ snapshot: briefingSnapshot(record()), companyName: '테스트 회사' });
  assert.equal(doc.querySelector('table'), null);
  assert.equal(doc.querySelector('h2').textContent, '테스트 회사 TBM 일지');
  assert.match(
    doc.body.textContent,
    /금형 낙하 \(높음\) · 결과 협착 · 대책 출입 금지 · 진행중/,
  );
  assert.match(doc.body.textContent, /보호구 착용: 아니오/);
});

test('an answer is shown as the snapshot states it, whatever value was stored', () => {
  const log = record();
  log.tbmContents[0].responses = { ppe: '확인함', note: true };
  const doc = render({ snapshot: briefingSnapshot(log), record: log });
  assert.deepEqual(cells(doc, '.tbm-doc-checks tbody tr'), [['보호구 착용', '확인함']]);
  assert.equal(doc.querySelector('.tbm-doc-field').textContent, '특이사항예');
});

test('an unanswered check and a date that cannot be read are shown as entered', () => {
  const log = record({ date: '2026-13-40' });
  log.tbmContents[0].responses = {};
  const doc = render({ snapshot: briefingSnapshot(log), record: log });
  assert.equal(doc.querySelector('.tbm-doc-info dd').textContent, '2026-13-40 08:00');
  assert.deepEqual(cells(doc, '.tbm-doc-checks tbody tr'), [['보호구 착용', '-']]);
  assert.equal(doc.querySelector('.tbm-doc-checks .tbm-doc-tag'), null);
});

test('times inside the document use one format in Korean time', () => {
  // 2026-11-23T23:14:05Z is 08:14:05 the next day in Seoul.
  const instant = Date.UTC(2026, 10, 23, 23, 14, 5);
  assert.equal(recordDateTime(instant), '2026-11-24 08:14');
  assert.equal(recordDateTime(instant, true), '2026-11-24 08:14:05');
  assert.equal(recordDateTime('2026-11-23T15:00:00.000Z', true), '2026-11-24 00:00:00');
  for (const missing of [null, undefined, '', 'not a date'])
    assert.equal(recordDateTime(missing), '—');
});

test('the signature record shows its times in the document format', () => {
  const member = (patch) => ({
    id: 'm1',
    employeeId: 'e1',
    name: '이작업',
    email: 'worker@example.test',
    expiresAt: '2026-11-27T00:00:00.000Z',
    cancelledAt: null,
    viewedAt: '2026-11-23T23:20:00.000Z',
    confirmedAt: '2026-11-23T23:21:30.000Z',
    signature: null,
    signatureHash: null,
    statementVersion: '1',
    statement: '본인은 위 TBM에 참여했습니다.',
    channel: 'email',
    attempts: [
      {
        id: 'a1',
        state: 'sent',
        requestedAt: '2026-11-23T23:15:00.000Z',
        sentAt: '2026-11-23T23:15:04.000Z',
        messageId: 'm',
        errorCode: null,
      },
    ],
    ...patch,
  });
  const html = renderToStaticMarkup(
    createElement(SignatureReport, {
      batch: {
        id: 'b1',
        recordId: 'log',
        revisionId: 'log:3',
        snapshotHash: 'abc123',
        snapshot: briefingSnapshot(record()),
        createdAt: '2026-11-23T23:15:00.000Z',
        members: [
          member({}),
          member({ id: 'm2', name: '박신호', viewedAt: null, confirmedAt: null, attempts: [] }),
        ],
      },
      checkedAt: '2026-11-24T00:00:00.000Z',
      stale: true,
    }),
  );
  const text = new JSDOM(html).window.document.body.textContent;
  assert.match(text, /마지막 동기화 2026-11-24 09:00:00 \(한국 시간\)/);
  assert.match(text, /최초 발송 접수: 2026-11-24 08:15:04/);
  assert.match(text, /최초 내용 표시: 2026-11-24 08:20:00 \(참고\)/);
  assert.match(text, /참여 확인·서명: 2026-11-24 08:21:30/);
  assert.match(text, /1차 요청 2026-11-24 08:15:00/);
  // The member who was never sent a request shows dashes, not a date.
  assert.match(text, /박신호[^]*최초 발송 접수: —[^]*참여 확인·서명: —/);
  assert.doesNotMatch(text, /오전|오후/);
});
