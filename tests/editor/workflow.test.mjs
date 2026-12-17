import assert from 'node:assert/strict';
import { afterEach, mock, test } from 'node:test';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'http://localhost/',
  pretendToBeVisual: true,
});
for (const key of [
  'window',
  'document',
  'navigator',
  'HTMLElement',
  'HTMLInputElement',
  'HTMLTextAreaElement',
  'HTMLSelectElement',
  'HTMLButtonElement',
  'Element',
  'Node',
  'Event',
  'MouseEvent',
  'KeyboardEvent',
  'MutationObserver',
  'DocumentFragment',
  'Document',
  'ShadowRoot',
])
  Object.defineProperty(globalThis, key, {
    configurable: true,
    value: dom.window[key],
  });
globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
globalThis.requestAnimationFrame = dom.window.requestAnimationFrame.bind(
  dom.window,
);
globalThis.cancelAnimationFrame = dom.window.cancelAnimationFrame.bind(
  dom.window,
);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
window.scrollTo = () => {};
HTMLElement.prototype.scrollIntoView = () => {};
window.matchMedia = (media) => ({
  media,
  matches: false,
  addListener() {},
  removeListener() {},
  addEventListener() {},
  removeEventListener() {},
  dispatchEvent() {
    return true;
  },
});
const exportPdf = mock.fn();
const sharePdf = mock.fn(async () => true);
mock.module(new URL('../../lib/pdf.ts', import.meta.url).href, {
  namedExports: {
    exportReport: exportPdf,
    canShareReport: () => true,
    shareReport: sharePdf,
  },
});
const { createElement, act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { default: TBMApp } = await import('../../app/tbm-app.tsx');

let root;
let host;
function validLog(patch = {}) {
  const content = {
    id: 'test-content',
    category: '교육',
    title: '시험 안전교육',
    summary: '작업 전 점검',
    fields: [],
    version: '1',
    sourceOrg: '',
    sourceTitle: '',
    sourceUrl: '',
  };
  return {
    id: 'test-log',
    date: '2026-09-08',
    time: '09:00',
    site: '테스트 현장',
    place: '작업장',
    work: '설비 점검',
    leader: '시험 리더',
    description: '',
    attendees: [],
    riskAssessment: false,
    riskAssessmentDecision: 'no',
    hazards: [],
    checklist: {},
    topic: '',
    keyPoints: '',
    procedureChanges: '',
    incidents: '',
    comments: '',
    understanding: '',
    exercise: false,
    photos: [],
    contentSnapshots: [content],
    selectedContentIds: [content.id],
    tbmContents: [
      {
        id: 'entry',
        contentId: content.id,
        selected: true,
        snapshot: content,
        responses: {},
      },
    ],
    schemaVersion: 2,
    status: 'draft',
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
    ...patch,
  };
}
function storageFor(log, save = async () => ({ ok: true })) {
  return {
    loadLogs: async () => structuredClone(Array.isArray(log) ? log : [log]),
    saveLogs: mock.fn(save),
    loadContentLibrary: async () => ({
      state: {
        schemaVersion: 1,
        customItems: [],
        overrides: {},
        hiddenDefaultIds: [],
      },
    }),
    hydrateLog: async (record) => record,
    flush: async () => {},
    estimateStorageBytes: () => 0,
  };
}
function findButton(label, scope = document) {
  const button = [...scope.querySelectorAll('button')].find(
    (node) => node.textContent.trim() === label,
  );
  assert.ok(button, `button not found: ${label}`);
  return button;
}
function stepButton(label) {
  const nav = document.querySelector('nav[aria-label="작성 단계"]');
  assert.ok(nav);
  const button = [...nav.querySelectorAll('button')].find((node) =>
    node.textContent.trim().endsWith(label),
  );
  assert.ok(button, `step not found: ${label}`);
  return button;
}
async function click(button) {
  await act(async () => {
    button.click();
  });
}
async function edit(id, value) {
  const input = document.getElementById(id);
  assert.ok(input, `input not found: ${id}`);
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    ).set.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function renderApp(log, save, props = {}) {
  const storage = storageFor(log, save);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root.render(createElement(TBMApp, { storage, ...props }));
  });
  return storage;
}
async function open(log, save, props) {
  const storage = await renderApp(log, save, props);
  await click(document.querySelector('.record-open'));
  return storage;
}
const wait = (ms) =>
  act(() => new Promise((resolve) => setTimeout(resolve, ms)));
const actions = () => document.querySelector('.completion-actions');
const notice = () => actions()?.querySelector('output')?.textContent;
afterEach(async () => {
  if (root)
    await act(async () => {
      root.unmount();
    });
  host?.remove();
  root = null;
  exportPdf.mock.resetCalls();
  sharePdf.mock.resetCalls();
});

test('new TBM recalls latest attendance, excludes inactive employees, and toggles all selection', async () => {
  const employees = [
    { id: 'a', name: '김안전', email: 'a@example.com', active: true, version: 1 },
    { id: 'b', name: '이현장', email: 'b@example.com', active: true, version: 1 },
    { id: 'c', name: '퇴사 직원', email: 'c@example.com', active: false, version: 1 },
  ];
  const logs = [
    validLog({ id: 'old', date: '2026-09-07', employeeIds: ['b'], updatedAt: 999 }),
    validLog({ id: 'latest', time: '10:00', employeeIds: ['a', 'c'], attendees: ['이전 이름', '퇴사 직원'] }),
    validLog({ id: 'earlier', time: '08:00', employeeIds: ['b'], updatedAt: 998 }),
  ];
  const storage = await renderApp(logs, undefined, { employees, signatureAccount: { id: 'owner' } });
  await click(findButton('새 TBM 기록'));
  const picker = [...document.querySelectorAll('fieldset')].find(
    (node) => node.querySelector('legend')?.textContent.includes('등록 직원'),
  );
  const [all, first, second] = picker.querySelectorAll('input[type="checkbox"]');
  assert.equal(picker.querySelectorAll('input').length, 3);
  assert.equal(all.checked, false);
  assert.equal(all.indeterminate, true);
  assert.equal(first.checked, true);
  assert.equal(second.checked, false);
  assert.equal(document.getElementById('tbm-attendees').value, '김안전');
  await click(all);
  assert.equal(all.checked, true);
  assert.equal(all.indeterminate, false);
  assert.equal(second.checked, true);
  assert.equal(document.getElementById('tbm-attendees').value, '김안전, 이현장');
  await click(all);
  assert.equal(all.checked, false);
  assert.equal(first.checked, false);
  assert.equal(second.checked, false);
  assert.equal(document.getElementById('tbm-attendees').value, '');
  const saved = storage.saveLogs.mock.calls.at(-1).arguments[0];
  assert.deepEqual(saved.find((log) => log.id === 'latest').employeeIds, ['a', 'c']);
  assert.deepEqual(saved.find((log) => !logs.some((old) => old.id === log.id)).employeeIds, []);
});

test('opening an existing TBM preserves its attendance instead of copying the latest record', async () => {
  const employees = [
    { id: 'a', name: '김안전', email: 'a@example.com', active: true, version: 1 },
    { id: 'b', name: '이현장', email: 'b@example.com', active: true, version: 1 },
  ];
  await renderApp([
    validLog({ id: 'old', date: '2026-09-07', employeeIds: ['b'], attendees: ['이현장'] }),
    validLog({ id: 'latest', employeeIds: ['a'], attendees: ['김안전'] }),
  ], undefined, { employees, signatureAccount: { id: 'owner' } });
  // The list is newest TBM date first; open the older record.
  await click(
    [...document.querySelectorAll('.record-open')].find((node) =>
      node.textContent.includes('2026-09-07'),
    ),
  );
  assert.equal(document.getElementById('tbm-attendees').value, '이현장');
  const picker = [...document.querySelectorAll('fieldset')].find(
    (node) => node.querySelector('legend')?.textContent.includes('등록 직원'),
  );
  const [, first, second] = picker.querySelectorAll('input');
  assert.equal(first.checked, false);
  assert.equal(second.checked, true);
});

test('dashboard cards filter the inline list and draft Previous returns to the same dashboard', async () => {
  const storage = await renderApp([
    validLog({ id: 'draft', site: '작성 중 현장' }),
    validLog({ id: 'complete', site: '완료 현장', status: 'completed' }),
  ]);
  const dashboard = document.querySelector('.dashboard');
  const cards = [...document.querySelectorAll('.stat-card')];
  const sites = () =>
    [...document.querySelectorAll('.record-title strong')].map(
      (node) => node.textContent,
    );
  assert.deepEqual(sites(), ['작성 중 현장', '완료 현장']);
  await click(cards[2]);
  assert.deepEqual(sites(), ['완료 현장']);
  assert.equal(cards[2].getAttribute('aria-pressed'), 'true');
  assert.equal(document.querySelector('.dashboard'), dashboard);
  await click(cards[1]);
  assert.deepEqual(sites(), ['작성 중 현장']);
  await click(document.querySelector('.record-open'));
  assert.equal(findButton('이전').disabled, false);
  await edit('tbm-work', '이전 이동 전 저장');
  await click(findButton('이전'));
  assert.ok(document.querySelector('.dashboard'));
  assert.deepEqual(sites(), ['작성 중 현장']);
  assert.match(
    document.querySelector('.record-details').textContent,
    /이전 이동 전 저장/,
  );
  await click(document.querySelectorAll('.stat-card')[0]);
  assert.deepEqual(sites(), ['작성 중 현장', '완료 현장']);
  assert.equal(storage.saveLogs.mock.calls.length, 1);
});

test('an empty status filter explains the empty list and Previous preserves failed saves', async () => {
  await renderApp(validLog(), async () => ({
    ok: false,
    error: new Error('저장 실패'),
  }));
  await click(document.querySelectorAll('.stat-card')[2]);
  assert.equal(document.querySelector('.record-open'), null);
  assert.match(
    document.querySelector('#dashboard-records').textContent,
    /작성완료한 기록이 없습니다/,
  );
  await click(document.querySelectorAll('.stat-card')[1]);
  await click(document.querySelector('.record-open'));
  await edit('tbm-site', '보존할 현장');
  await click(findButton('이전'));
  assert.equal(document.querySelector('.dashboard'), null);
  assert.equal(document.getElementById('tbm-site').value, '보존할 현장');
});

test('all four metadata fields offer unique nonempty recent values in newest-first order and save only the selected field', async () => {
  const storage = await open([
    validLog(),
    validLog({
      id: 'old',
      updatedAt: 2,
      site: '이전 현장',
      place: '이전 장소',
      work: '이전 작업',
      leader: '이전 리더',
    }),
    validLog({
      id: 'new',
      updatedAt: 4,
      site: '최근 현장',
      place: '최근 장소',
      work: '최근 작업',
      leader: '최근 리더',
      status: 'completed',
    }),
    validLog({
      id: 'duplicate',
      updatedAt: 3,
      site: ' 최근 현장 ',
      place: ' 최근 장소 ',
      work: ' 최근 작업 ',
      leader: ' 최근 리더 ',
    }),
    validLog({
      id: 'empty',
      updatedAt: 5,
      site: ' ',
      place: '',
      work: '',
      leader: '',
    }),
  ]);
  for (const [field, label] of [
    ['site', '현장'],
    ['place', '장소'],
    ['work', '작업'],
    ['leader', '리더'],
  ]) {
    await click(document.getElementById(`tbm-${field}`));
    const dialog = document.querySelector('[role="dialog"]');
    assert.ok(dialog);
    const options = [...dialog.querySelectorAll('[aria-label$="목록"] button')];
    assert.deepEqual(
      options.map((node) => node.textContent),
      [`최근 ${label}`, `이전 ${label}`],
    );
    await click(options[0]);
    assert.equal(
      document.getElementById(`tbm-${field}`).value,
      `최근 ${label}`,
    );
    assert.equal(document.querySelector('[role="dialog"]'), null);
    const saved = storage.saveLogs.mock.calls.at(-1).arguments[0];
    assert.equal(
      saved.find((log) => log.id === 'test-log')[field],
      `최근 ${label}`,
    );
    assert.equal(saved.find((log) => log.id === 'new').status, 'completed');
  }
  assert.equal(storage.saveLogs.mock.calls.length, 4);
});

test('recent sheet supports empty history, direct entry, and keyboard dismissal without reopening', async () => {
  const storage = await open(validLog());
  const input = document.getElementById('tbm-site');
  await act(async () => {
    input.focus();
    input.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
    );
  });
  const dialog = document.querySelector('[role="dialog"]');
  assert.match(dialog.textContent, /최근 기록이 없습니다/);
  await act(async () => {
    const direct = dialog.querySelector('input');
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    ).set.call(direct, '직접 입력한 현장');
    direct.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await click(findButton('입력 완료', dialog));
  assert.equal(input.value, '직접 입력한 현장');
  await click(input);
  await act(async () => {
    document.activeElement.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
  });
  assert.equal(document.querySelector('[role="dialog"]'), null);
  assert.equal(storage.saveLogs.mock.calls.length, 1);
});

test('typing in the recent sheet batches keystrokes and keeps the editor stable through overlapping autosaves', async () => {
  const finish = [];
  const storage = await open(
    validLog(),
    () => new Promise((resolve) => finish.push(resolve)),
    { autosaveDelayMs: 20 },
  );
  const panel = document.querySelector('.editor-panel');
  const status = document.querySelector('.editor-status');
  const workspaceChildren = [...document.getElementById('workspace').children];
  await click(document.getElementById('tbm-work'));
  const dialog = document.querySelector('[role="dialog"]');
  const input = dialog.querySelector('input');
  input.focus();
  const assertStable = () => {
    assert.deepEqual([...document.getElementById('workspace').children], workspaceChildren);
    assert.equal(document.querySelector('.editor-panel'), panel);
    assert.equal(document.querySelector('.editor-status'), status);
    assert.equal(document.querySelector('[role="dialog"]'), dialog);
    assert.equal(document.activeElement, input);
    assert.equal(document.querySelector('#workspace > output'), null);
  };
  const type = (value) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  // Korean IME emits a change per composed syllable; a burst is one write.
  for (const value of ['한', '한글']) {
    await type(value);
    assertStable();
    assert.match(status.textContent, /입력 저장 대기/);
  }
  assert.equal(storage.saveLogs.mock.calls.length, 0);
  await wait(60);
  assertStable();
  assert.equal(storage.saveLogs.mock.calls.length, 1);
  assert.equal(storage.saveLogs.mock.calls[0].arguments[0][0].work, '한글');
  assert.match(status.textContent, /암호화 저장 중/);
  // Typing during an in-flight write queues one more write.
  await type('한글 작업내용');
  assertStable();
  await wait(60);
  assert.equal(storage.saveLogs.mock.calls.length, 2);
  assertStable();
  // The newest write may finish before an older one. Keep the same UI until
  // all pending saves finish, without losing the latest input.
  await act(async () => finish[1]({ ok: true }));
  assertStable();
  assert.match(status.textContent, /암호화 저장 중/);
  await act(async () => finish[0]({ ok: true }));
  assertStable();
  assert.match(status.textContent, /암호화된 초안/);
  assert.equal(input.value, '한글 작업내용');
  assert.equal(storage.saveLogs.mock.calls.at(-1).arguments[0][0].work, '한글 작업내용');
});

test('failed autosave retains input and exposes a working retry action', async () => {
  let fail = true;
  const storage = await open(validLog(), async () => fail
    ? { ok: false, error: new Error('검증용 저장 실패') }
    : { ok: true }, { autosaveDelayMs: 20 });
  await edit('tbm-work', '실패해도 유지할 입력');
  assert.match(document.querySelector('.editor-status').textContent, /입력 저장 대기/);
  assert.equal(document.querySelector('#workspace > output'), null, 'a queued save is not a failure banner');
  await wait(60);
  assert.equal(storage.saveLogs.mock.calls.length, 1);
  assert.match(document.querySelector('.editor-status').textContent, /미저장/);
  assert.match(document.querySelector('#workspace > .notice-message').textContent, /검증용 저장 실패/);
  assert.equal(document.getElementById('tbm-work').value, '실패해도 유지할 입력');
  fail = false;
  await click(findButton('기록 저장 다시 시도'));
  assert.equal(storage.saveLogs.mock.calls.length, 2);
  assert.equal(storage.saveLogs.mock.calls.at(-1).arguments[0][0].work, '실패해도 유지할 입력');
  assert.match(document.querySelector('.editor-status').textContent, /암호화된 초안/);
  assert.equal([...document.querySelectorAll('button')].some((button) => button.textContent.includes('기록 저장 다시 시도')), false);
});

test('TBM and completion tabs preserve edits and do not create completion versions', async () => {
  const storage = await open(validLog());
  await edit('tbm-work', '탭 이동 전 수정 내용');
  await click(stepButton('작성완료'));
  assert.match(
    document.querySelector('#tbm-editor-panel').textContent,
    /탭 이동 전 수정 내용/,
  );
  await click(stepButton('TBM일지'));
  assert.equal(
    document.getElementById('tbm-work').value,
    '탭 이동 전 수정 내용',
  );
  assert.equal(storage.saveLogs.mock.calls.length, 1);
  assert.equal(storage.saveLogs.mock.calls[0].arguments[0][0].status, 'draft');
});

test('completion redirects to the missing TBM field and focuses it', async () => {
  const storage = await open(validLog({ site: '' }));
  await click(stepButton('작성완료'));
  await click(findButton('작성완료', actions()));
  assert.equal(stepButton('TBM일지').getAttribute('aria-current'), 'step');
  assert.equal(document.activeElement.id, 'tbm-site');
  assert.equal(
    document.getElementById('tbm-site').getAttribute('aria-invalid'),
    'true',
  );
  assert.match(document.body.textContent, /현장명을\(를\) 입력해 주세요/);
  assert.equal(storage.saveLogs.mock.calls.length, 0);
});

test('required content answers are focused after returning from preview', async () => {
  const log = validLog();
  log.tbmContents[0].snapshot.fields = [
    {
      id: 'check',
      label: '교육 실시',
      type: 'boolean',
      required: true,
      order: 0,
    },
  ];
  log.tbmContents[0].responses.check = null;
  const storage = await open(log);
  await click(stepButton('작성완료'));
  await click(findButton('작성완료', actions()));
  assert.equal(document.activeElement.id, 'content-entry-check-unanswered');
  assert.equal(storage.saveLogs.mock.calls.length, 0);
  await click(document.getElementById('content-entry-check-no'));
  await click(stepButton('작성완료'));
  await click(findButton('작성완료', actions()));
  assert.equal(
    storage.saveLogs.mock.calls.at(-1).arguments[0][0].status,
    'completed',
  );
});

test('incomplete risk assessment opens and focuses the missing risk field', async () => {
  const storage = await open(
    validLog({
      riskAssessmentDecision: 'yes',
      riskAssessment: true,
      hazards: [
        {
          id: 'hazard',
          name: '협착',
          control: '',
          level: '높음',
          outcome: '',
          status: '미조치',
        },
      ],
    }),
  );
  await click(stepButton('작성완료'));
  await click(findButton('작성완료', actions()));
  assert.equal(stepButton('위험성평가').getAttribute('aria-current'), 'step');
  assert.equal(document.activeElement.id, 'risk-hazard-control');
  assert.match(document.body.textContent, /통제대책을 입력해 주세요/);
  assert.equal(storage.saveLogs.mock.calls.length, 0);
});

const highRisk = (patch = {}) => ({
  id: 'hazard',
  name: '추락',
  control: '난간 설치',
  level: '높음',
  outcome: '',
  status: '미조치',
  ...patch,
});
const assessed = (hazards, patch = {}) =>
  validLog({ riskAssessmentDecision: 'yes', riskAssessment: true, hazards, ...patch });

test('an uncontrolled high risk needs an owner and a due date, and the record says work is not cleared', async () => {
  const checks = {
    id: 'checks',
    category: '루틴점검',
    title: '작업 전 점검',
    summary: '',
    fields: [
      { id: 'ppe', label: '보호구 착용', type: 'boolean', order: 0, required: true },
      { id: 'area', label: '작업구역 정리', type: 'boolean', order: 1, required: true },
    ],
    version: '1',
    sourceOrg: '',
    sourceTitle: '',
    sourceUrl: '',
  };
  const storage = await open(
    assessed([highRisk(), highRisk({ id: 'mid', name: '끼임', level: '중간' })], {
      contentSnapshots: [checks],
      selectedContentIds: [checks.id],
      tbmContents: [
        { id: 'entry', contentId: checks.id, selected: true, snapshot: checks, responses: { ppe: false, area: true } },
      ],
    }),
  );
  await click(stepButton('작성완료'));
  const panel = () => document.querySelector('#tbm-editor-panel');
  const warning = () => panel().querySelector('[aria-label="조치 필요 사항"]');
  assert.match(warning().textContent, /작업 허용을 뜻하지 않습니다/, 'the draft preview already warns');
  assert.match(warning().textContent, /조치되지 않은 높은 위험 1건: 추락\(미조치\)/);
  assert.match(warning().textContent, /‘아니오’로 답한 확인 항목 1건: 보호구 착용/);
  await click(findButton('작성완료', actions()));
  assert.equal(stepButton('위험성평가').getAttribute('aria-current'), 'step');
  assert.equal(document.activeElement.id, 'risk-hazard-assignee');
  assert.match(panel().textContent, /조치 담당자를 입력해 주세요/);
  assert.match(panel().textContent, /조치 기한을 입력해 주세요/);
  assert.equal(document.getElementById('risk-mid-assignee').getAttribute('aria-invalid'), 'false', 'a medium risk needs no owner');
  assert.equal(storage.saveLogs.mock.calls.length, 0);
  await edit('risk-hazard-assignee', '김반장');
  await edit('risk-hazard-dueDate', '2026-09-10');
  assert.doesNotMatch(panel().textContent, /입력해 주세요/);
  await click(stepButton('작성완료'));
  await click(findButton('작성완료', actions()));
  assert.equal(storage.saveLogs.mock.calls.at(-1).arguments[0][0].status, 'completed');
  assert.match(notice(), /조치가 끝나지 않은 위험요인 2건은 대시보드 조치 현황에서 추적합니다/);
  assert.match(warning().textContent, /추락\(미조치 · 담당 김반장 · 기한 2026-09-10\)/, 'the completed record keeps the warning');
});

test('a record without open high risks or declined checks shows no warning', async () => {
  await open(assessed([highRisk({ status: '완료' }), highRisk({ id: 'low', level: '낮음' })]));
  await click(stepButton('작성완료'));
  assert.equal(document.querySelector('[aria-label="조치 필요 사항"]'), null);
  await click(findButton('작성완료', actions()));
  assert.equal(findButton('작성완료됨', actions()).disabled, true, 'a resolved high risk needs no owner');
});

test('editing a completed record keeps its open hazards on the dashboard', async () => {
  const storage = await open(assessed([highRisk({ assignee: '김반장', dueDate: '2030-01-01' })], { status: 'completed', completedAt: 5, revision: 2 }));
  storage.loadFollowUps = () => ({});
  storage.saveFollowUp = mock.fn(async () => ({ ok: true }));
  await click(stepButton('TBM일지'));
  await edit('tbm-work', '완료 기록 수정');
  await click(findButton('목록으로'));
  assert.equal(storage.saveLogs.mock.calls.at(-1).arguments[0][0].status, 'draft');
  const panel = document.querySelector('[aria-label="조치 현황"]');
  assert.ok(panel, 'the reopened record is still tracked');
  const [item] = panel.querySelectorAll('li');
  assert.match(item.textContent, /추락.*위험수준 높음 · 미조치 · 일지 수정 중/);
  assert.equal(item.querySelector('input'), null, 'the hazard is edited in the record while it is a draft');
  await click([...item.querySelectorAll('button')].find((node) => node.textContent === '기록 열기'));
  assert.ok(document.getElementById('tbm-editor-panel'));
});

test('a validation message clears when the input is fixed and does not follow to other screens', async () => {
  await open([
    assessed([highRisk({ control: '', assignee: '김반장', dueDate: '2030-01-01' })]),
    validLog({ id: 'other', site: '다른 현장' }),
  ]);
  const banner = () => [...document.querySelectorAll('.notice-message')].map((node) => node.textContent).join('|');
  await click(stepButton('작성완료'));
  await click(findButton('작성완료', actions()));
  assert.match(banner(), /통제대책을 입력해 주세요/);
  await edit('risk-hazard-control', '난간 설치');
  assert.doesNotMatch(document.body.textContent, /통제대책을 입력해 주세요/, 'fixing the field clears its error at once');
  await click(stepButton('작성완료'));
  assert.equal(notice(), undefined, 'the preview shows no stale validation message');

  await click(stepButton('TBM일지'));
  await edit('tbm-endTime', '08:30');
  await click(stepButton('작성완료'));
  await click(findButton('작성완료', actions()));
  assert.match(banner(), /종료 시간을 확인해 주세요/);
  await click(stepButton('위험성평가'));
  assert.doesNotMatch(banner(), /종료 시간을 확인해 주세요/, 'the hint does not follow to another step');
  await click(stepButton('TBM일지'));
  assert.equal(document.getElementById('tbm-endTime').getAttribute('aria-invalid'), 'true', 'the unfixed field stays marked');
  await click(findButton('목록으로'));
  assert.doesNotMatch(document.body.textContent, /종료 시간을 확인해 주세요/, 'the list shows no editor validation');
  await click([...document.querySelectorAll('.record-open')].find((node) => node.textContent.includes('다른 현장')));
  assert.equal(document.getElementById('tbm-endTime').getAttribute('aria-invalid'), 'false', 'another record does not inherit the error');
});

test('completion shows saving/success, prevents duplicates, and preserves a completed version during navigation', async () => {
  let resolveSave;
  const storage = await open(
    validLog(),
    () =>
      new Promise((resolve) => {
        resolveSave = resolve;
      }),
  );
  await click(stepButton('작성완료'));
  await click(findButton('작성완료', actions()));
  assert.equal(findButton('완료 저장 중…', actions()).disabled, true);
  assert.equal(stepButton('TBM일지').disabled, true);
  assert.equal(findButton('PDF 내보내기', actions()).disabled, true);
  await click(findButton('완료 저장 중…', actions()));
  assert.equal(storage.saveLogs.mock.calls.length, 1);
  await act(async () => {
    resolveSave({ ok: true });
  });
  assert.equal(findButton('작성완료됨', actions()).disabled, true);
  assert.equal(findButton('PDF 내보내기', actions()).disabled, false);
  assert.match(notice(), /작성완료로 저장했습니다/);
  const saved = storage.saveLogs.mock.calls[0].arguments[0][0];
  assert.equal(saved.status, 'completed');
  assert.equal(saved.revision, 2);
  assert.ok(saved.completedAt);
  await click(stepButton('TBM일지'));
  await click(stepButton('작성완료'));
  assert.equal(document.querySelector('[role="dialog"]'), null);
  assert.equal(findButton('작성완료됨', actions()).disabled, true);
  assert.equal(storage.saveLogs.mock.calls.length, 1);
});

test('editing a completed record returns to draft and the next completion creates one revision', async () => {
  const storage = await open(
    validLog({ status: 'completed', completedAt: 123, revision: 2 }),
  );
  await click(stepButton('TBM일지'));
  await edit('tbm-work', '완료 기록 수정');
  assert.equal(storage.saveLogs.mock.calls.length, 0, 'typing waits for a pause');
  await click(stepButton('작성완료'));
  const draft = storage.saveLogs.mock.calls.at(-1).arguments[0][0];
  assert.equal(draft.status, 'draft', 'leaving the step writes the queued edit');
  assert.equal(draft.completedAt, undefined);
  await click(findButton('작성완료', actions()));
  const saved = storage.saveLogs.mock.calls.at(-1).arguments[0][0];
  assert.equal(saved.revision, 3);
  assert.equal(saved.work, '완료 기록 수정');
  assert.equal(saved.completionHistory[0].completedAt, 123);
  await click(findButton('작성완료됨', actions()));
  assert.equal(storage.saveLogs.mock.calls.length, 2);
});

test('failed completion keeps a draft, explains the failure near the buttons, and can be retried', async () => {
  let fail = true;
  const storage = await open(validLog(), async () =>
    fail
      ? { ok: false, error: new Error('저장 공간이 부족합니다.') }
      : { ok: true },
  );
  await click(stepButton('작성완료'));
  await click(findButton('작성완료', actions()));
  assert.match(notice(), /저장 공간이 부족/);
  assert.equal(findButton('작성완료', actions()).disabled, false);
  assert.equal(findButton('PDF 내보내기', actions()).disabled, true);
  assert.match(
    document.querySelector('#tbm-editor-panel').textContent,
    /초안 미리보기/,
  );
  fail = false;
  await click(findButton('작성완료', actions()));
  assert.equal(findButton('작성완료됨', actions()).disabled, true);
  assert.equal(storage.saveLogs.mock.calls.at(-1).arguments[0][0].revision, 2);
});

test('PDF export has a busy state, explicit sharing, and discards a stale file after edits', async () => {
  let resolveExport;
  exportPdf.mock.mockImplementation(
    () =>
      new Promise((resolve) => {
        resolveExport = resolve;
      }),
  );
  await open(validLog({ status: 'completed', completedAt: 123, revision: 2 }));
  await click(findButton('PDF 내보내기', actions()));
  assert.equal(findButton('PDF 만드는 중…', actions()).disabled, true);
  assert.equal(stepButton('TBM일지').disabled, true);
  await click(findButton('PDF 만드는 중…', actions()));
  assert.equal(exportPdf.mock.calls.length, 1);
  const file = new File(['%PDF-1.3'], 'TBM_test.pdf', {
    type: 'application/pdf',
  });
  await act(async () => {
    resolveExport(file);
  });
  assert.match(notice(), /TBM_test.pdf 다운로드를 시작/);
  assert.equal(sharePdf.mock.calls.length, 0);
  await click(findButton('PDF 공유', actions()));
  assert.equal(sharePdf.mock.calls[0].arguments[0], file);
  await click(stepButton('TBM일지'));
  await edit('tbm-work', 'PDF 생성 후 변경');
  await click(stepButton('작성완료'));
  assert.ok(!actions().textContent.includes('PDF 공유'));
});

for (const decision of ['no', 'yes', 'unanswered']) {
  test(`PDF report uses the company title, omits source metadata, and handles risk decision ${decision}`, async () => {
    const log = validLog({
      status: decision === 'unanswered' ? 'draft' : 'completed',
      riskAssessmentDecision: decision,
      riskAssessment: decision === 'yes',
      hazards: [
        {
          id: 'risk',
          name: '끼임 위험',
          level: '높음',
          outcome: '부상',
          control: '전원 차단',
          status: '조치완료',
        },
      ],
    });
    Object.assign(log.tbmContents[0].snapshot, {
      sourceOrg: '시험 출처 기관',
      sourceTitle: '시험 출처 자료',
      sourceUrl: 'https://example.test/source',
      reviewDate: '2026-09-01',
      capturedAt: 123,
    });
    exportPdf.mock.mockImplementation(
      async () => new File(['%PDF-test'], 'report.pdf'),
    );
    await open(log, undefined, { companyName: '  테스트 회사  ' });
    await click(stepButton('작성완료'));
    const report = document.querySelector('#tbm-editor-panel [data-tbm-report]');
    if (decision !== 'unanswered') {
      await click(findButton('PDF 내보내기', actions()));
      assert.equal(exportPdf.mock.calls[0].arguments[0], report);
    }
    assert.equal(
      report.querySelector('h1').textContent,
      '테스트 회사 TBM 일지',
    );
    assert.match(report.textContent, /시험 안전교육/);
    assert.doesNotMatch(
      report.textContent,
      /출처|example\.test|snapshot|스냅샷|2026-09-01|미실시|미결정/,
    );
    assert.equal(report.textContent.includes('위험성평가'), decision === 'yes');
    assert.equal(report.textContent.includes('전원 차단'), decision === 'yes');
    assert.equal(
      report.textContent.includes('초안 · 작성 미완료'),
      decision === 'unanswered',
    );
    assert.equal(log.tbmContents[0].snapshot.sourceOrg, '시험 출처 기관');
  });
}

test('failed PDF export shows an error and restores the export button', async () => {
  exportPdf.mock.mockImplementation(async () => {
    throw new Error('PDF 생성 실패');
  });
  await open(validLog({ status: 'completed', completedAt: 123, revision: 2 }));
  await click(findButton('PDF 내보내기', actions()));
  assert.match(notice(), /PDF 생성 실패/);
  assert.equal(findButton('PDF 내보내기', actions()).disabled, false);
  assert.equal(stepButton('TBM일지').disabled, false);
});

test('direct preview navigation cannot complete an unanswered risk decision', async () => {
  const storage = await open(
    validLog({ riskAssessmentDecision: 'unanswered' }),
  );
  await click(stepButton('작성완료'));
  await click(findButton('작성완료', actions()));
  assert.match(
    document.querySelector('[role="dialog"]').textContent,
    /위험성평가를 하시겠습니까/,
  );
  assert.equal(storage.saveLogs.mock.calls.length, 0);
  await click(findButton('아니오', document.querySelector('[role="dialog"]')));
  await click(findButton('작성완료', actions()));
  const saved = storage.saveLogs.mock.calls.at(-1).arguments[0][0];
  assert.equal(saved.riskAssessmentDecision, 'no');
  assert.equal(saved.status, 'completed');
});

test('new devices distinguish syncing, failed sync, and a confirmed empty vault', async () => {
  const storage = await renderApp([], undefined, { remoteState: 'loading' });
  assert.match(document.body.textContent, /서버 기록을 동기화/);
  assert.ok(!document.body.textContent.includes('첫 안전 기록을 남겨보세요'));
  for (const remoteState of ['error', 'ready']) {
    await act(async () =>
      root.render(createElement(TBMApp, { storage, remoteState })),
    );
    assert.ok(
      document.body.textContent.includes(
        remoteState === 'error'
          ? '서버 기록을 확인하지 못했습니다'
          : '첫 안전 기록을 남겨보세요',
      ),
    );
  }
});

test('remote updates defer repository baseline reads while editing and refresh once back home', async () => {
  const storage = await open(validLog());
  const reads = mock.method(storage, 'loadLogs', async () => [
    validLog({ site: '서버에서 받은 현장' }),
  ]);
  await edit('tbm-site', '화면에서 저장한 현장');
  await act(async () =>
    root.render(createElement(TBMApp, { storage, remoteVersion: 1 })),
  );
  assert.equal(
    reads.mock.calls.length,
    0,
    'even a saved editor retains its original baseline',
  );
  assert.equal(
    document.getElementById('tbm-site').value,
    '화면에서 저장한 현장',
  );
  await click(findButton('이전'));
  assert.equal(reads.mock.calls.length, 1);
  assert.match(document.body.textContent, /서버에서 받은 현장/);
});

test('remote updates never overwrite failed saves or change their optimistic-write baseline', async () => {
  const storage = await open(validLog(), async () => ({
    ok: false,
    error: new Error('저장 실패'),
  }));
  const reads = mock.method(storage, 'loadLogs');
  await edit('tbm-site', '저장하지 못한 현장');
  await act(async () =>
    root.render(createElement(TBMApp, { storage, remoteVersion: 1 })),
  );
  await click(findButton('이전'));
  assert.equal(reads.mock.calls.length, 0);
  assert.equal(document.getElementById('tbm-site').value, '저장하지 못한 현장');
});

test('a remote update during photo hydration cannot advance the editor baseline', async () => {
  const storage = await renderApp(validLog());
  let release;
  storage.hydrateLog = (log) => new Promise((resolve) => { release = () => resolve(log); });
  const reads = mock.method(storage, 'loadLogs');
  await click(document.querySelector('.record-open'));
  await act(async () => root.render(createElement(TBMApp, { storage, remoteVersion: 1 })));
  assert.equal(reads.mock.calls.length, 0);
  await act(async () => release());
  assert.ok(document.getElementById('tbm-site'));
  assert.equal(reads.mock.calls.length, 0);
});

test('PDF module load failure offers explicit reload recovery', async () => {
  exportPdf.mock.mockImplementation(async () => { throw Object.assign(new Error('PDF 도구 다운로드 실패'), { name: 'PDFToolsLoadError' }); });
  await open(validLog({ status: 'completed', completedAt: 2 }));
  await click(findButton('PDF 내보내기'));
  assert.match(notice(), /PDF 도구 다운로드 실패/);
  assert.ok(findButton('새로고침하여 PDF 도구 재시도'));
});

test('queued typing is written when the page is hidden, when the parent flushes, and on unmount', async () => {
  const storage = await open(validLog());
  await edit('tbm-work', '숨김 전 입력');
  assert.equal(storage.saveLogs.mock.calls.length, 0);
  const visibility = Object.getOwnPropertyDescriptor(document, 'visibilityState');
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  try {
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
  } finally {
    if (visibility) Object.defineProperty(document, 'visibilityState', visibility);
    else delete document.visibilityState;
  }
  assert.equal(storage.saveLogs.mock.calls.length, 1);
  assert.equal(storage.saveLogs.mock.calls[0].arguments[0][0].work, '숨김 전 입력');
  await act(async () => root.unmount());

  const flushRef = { current: null };
  const second = await open(validLog(), undefined, { flushRef });
  assert.equal(typeof flushRef.current, 'function');
  await edit('tbm-site', '잠금 전 입력');
  let flushed;
  await act(async () => {
    flushed = await flushRef.current();
  });
  assert.equal(flushed, true);
  assert.equal(second.saveLogs.mock.calls.at(-1).arguments[0][0].site, '잠금 전 입력');
  assert.match(document.querySelector('.editor-status').textContent, /암호화된 초안/);
  await edit('tbm-place', '화면 종료 전 입력');
  const before = second.saveLogs.mock.calls.length;
  await act(async () => root.unmount());
  root = null;
  assert.equal(flushRef.current, null);
  assert.equal(second.saveLogs.mock.calls.length, before + 1);
  assert.equal(second.saveLogs.mock.calls.at(-1).arguments[0][0].place, '화면 종료 전 입력');
});

test('rapid text edits become one write after the idle pause', async () => {
  const storage = await open(validLog(), undefined, { autosaveDelayMs: 20 });
  await edit('tbm-leader', '반장');
  await edit('tbm-leader', '반장 김안전');
  assert.equal(storage.saveLogs.mock.calls.length, 0);
  await wait(60);
  assert.equal(storage.saveLogs.mock.calls.length, 1, 'two keystrokes produce one write');
  assert.equal(storage.saveLogs.mock.calls[0].arguments[0][0].leader, '반장 김안전');
  await click(findButton('목록으로'));
  assert.equal(storage.saveLogs.mock.calls.length, 1, 'nothing left to flush');
  assert.ok(document.querySelector('.dashboard'));
});

test('preserving a conflict copy absorbs queued typing instead of saving the stale list afterwards', async () => {
  const storage = await open(
    validLog(),
    async () => ({ ok: false, error: new Error('다른 탭과 충돌') }),
    { autosaveDelayMs: 30 },
  );
  storage.saveConflictCopies = mock.fn(async () => ({ count: 1 }));
  await edit('tbm-work', '충돌 전 입력');
  await wait(80);
  assert.equal(storage.saveLogs.mock.calls.length, 1);
  await edit('tbm-work', '충돌 후 계속 입력');
  await click(findButton('화면 변경을 새 초안으로 보존'));
  await wait(80);
  assert.equal(storage.saveConflictCopies.mock.calls.length, 1);
  assert.equal(
    storage.saveConflictCopies.mock.calls[0].arguments[0][0].work,
    '충돌 후 계속 입력',
  );
  assert.equal(storage.saveLogs.mock.calls.length, 1, 'no stale timer write after the copy');
  assert.ok(document.querySelector('.dashboard'));
});

test('a validation hint shown by Next is not cleared by the flush it starts', async () => {
  const storage = await open(validLog());
  await edit('tbm-site', '');
  await click(findButton('다음'));
  await wait(20);
  assert.equal(storage.saveLogs.mock.calls.length, 1);
  assert.match(
    document.querySelector('.notice-message').textContent,
    /현장명을\(를\) 입력해 주세요/,
  );
});

test('save notices stay accurate around queued typing and repeated navigation', async () => {
  let fail = true;
  let finish;
  const storage = await open(validLog(), async () => {
    if (fail) return { ok: false, error: new Error('저장공간 부족 실제 원인') };
    return new Promise((resolve) => (finish = resolve));
  }, { autosaveDelayMs: 20 });
  const notice = () => document.querySelector('.notice-message')?.textContent ?? '';
  // A flush that fails on Back shows its real cause, not a generic hint.
  await edit('tbm-work', '첫 입력');
  await click(findButton('목록으로'));
  assert.match(notice(), /저장공간 부족 실제 원인/);
  assert.equal(document.querySelector('.dashboard'), null);
  // A later successful flush clears that failure, and a double click waits
  // for the same write instead of refusing.
  fail = false;
  await edit('tbm-work', '두 번째 입력');
  const back = findButton('목록으로');
  await act(async () => {
    back.click();
    back.click();
  });
  await act(async () => finish({ ok: true }));
  await wait(10);
  assert.ok(document.querySelector('.dashboard'));
  assert.equal(notice(), '');
  assert.equal(storage.saveLogs.mock.calls.length, 2);
});

test('leaving the editor for another view writes queued typing at once', async () => {
  const storage = await open(validLog());
  await edit('tbm-work', '메뉴 이동 전 입력');
  const nav = document.querySelector('nav[aria-label="주 메뉴"]');
  const settings = [...nav.querySelectorAll('button')].find((node) =>
    node.textContent.includes('설정'),
  );
  assert.ok(settings);
  await click(settings);
  assert.equal(storage.saveLogs.mock.calls.length, 1);
  assert.equal(
    storage.saveLogs.mock.calls[0].arguments[0][0].work,
    '메뉴 이동 전 입력',
  );
});

test('a double tap on duplicate or delete during a write runs the action once', async () => {
  const pending = [];
  const storage = await renderApp(validLog(), () =>
    new Promise((resolve) => pending.push(resolve)),
  );
  const duplicate = document.querySelector('[aria-label="테스트 현장 오늘 날짜로 복제"]');
  assert.ok(duplicate);
  await act(async () => {
    duplicate.click();
    duplicate.click();
  });
  await act(async () => pending.shift()?.({ ok: true }));
  await wait(10);
  assert.equal(storage.saveLogs.mock.calls.length, 1);
  assert.equal(storage.saveLogs.mock.calls[0].arguments[0].length, 2, 'one copy');
  await click(findButton('목록으로'));
  const confirm = window.confirm;
  let asked = 0;
  window.confirm = () => {
    asked += 1;
    return true;
  };
  try {
    const remove = document.querySelectorAll('[aria-label="테스트 현장 삭제"]')[0];
    await act(async () => {
      remove.click();
      remove.click();
    });
    while (pending.length) await act(async () => pending.shift()({ ok: true }));
    await wait(10);
  } finally {
    window.confirm = confirm;
  }
  assert.equal(asked, 1);
});

test('the attendee field accepts a typed comma and trailing space', async () => {
  const storage = await open(validLog(), undefined, { autosaveDelayMs: 20 });
  const field = document.getElementById('tbm-attendees');
  await act(async () => field.focus());
  await edit('tbm-attendees', '홍길동,');
  assert.equal(field.value, '홍길동,');
  await edit('tbm-attendees', '홍길동, 김');
  await wait(60);
  assert.deepEqual(storage.saveLogs.mock.calls.at(-1).arguments[0][0].attendees, ['홍길동', '김']);
  await act(async () => field.blur());
  assert.equal(field.value, '홍길동, 김');
});

const pastAttendeeButtons = () => {
  const group = document.getElementById('tbm-past-attendees');
  return group ? [...group.querySelectorAll('button')] : [];
};

test('attendees from other records are offered newest first and added to the current record', async () => {
  const storage = await open([
    validLog({ attendees: ['김안전'] }),
    validLog({ id: 'old', date: '2026-09-01', updatedAt: 2, attendees: ['박작업', ' 김안전 '] }),
    validLog({ id: 'new', date: '2026-09-02', updatedAt: 4, attendees: ['이현장', ' 박작업 ', ''] }),
  ]);
  assert.deepEqual(
    pastAttendeeButtons().map((node) => node.textContent),
    ['이현장', '박작업'],
  );
  await click(findButton('박작업'));
  assert.equal(document.getElementById('tbm-attendees').value, '김안전, 박작업');
  assert.deepEqual(
    storage.saveLogs.mock.calls.at(-1).arguments[0].find((log) => log.id === 'test-log').attendees,
    ['김안전', '박작업'],
  );
  assert.deepEqual(
    pastAttendeeButtons().map((node) => node.textContent),
    ['이현장'],
  );
  await click(findButton('이현장'));
  assert.equal(document.getElementById('tbm-past-attendees'), null);
});

test('past attendee list hides registered employees and keeps a long history in one scrollable list', async () => {
  const names = Array.from({ length: 22 }, (_, index) => `직원${index + 1}`);
  await open(
    [
      validLog({ attendees: [] }),
      validLog({ id: 'past', date: '2026-09-01', updatedAt: 2, attendees: ['등록직원', ...names] }),
    ],
    undefined,
    {
      signatureAccount: { id: 'owner' },
      employees: [
        { id: 'e1', name: '등록직원', email: 'a@example.com', active: true, version: 1 },
      ],
    },
  );
  assert.deepEqual(
    pastAttendeeButtons().map((node) => node.textContent),
    names,
  );
  assert.match(
    document.querySelector('#tbm-past-attendees legend').textContent,
    /22명/,
  );
});

test('copying a record starts today without past photos, confirmations or completion', async () => {
  const source = validLog({
    id: 'yesterday',
    date: '2020-01-02',
    time: '07:00',
    status: 'completed',
    completedAt: 5,
    completionHistory: [{ completedAt: 3, revision: 1 }],
    hazards: [{ id: 'h', name: '끼임', level: '높음', outcome: '부상', control: '덮개', status: '완료', assignee: '김반장', dueDate: '2020-01-05' }],
    photos: [{ id: 'p', dataUrl: 'blob:old-photo', caption: '어제 사진', include: true, source: '카메라' }],
  });
  source.tbmContents[0].responses = { confirm: true, note: '유지할 메모' };
  const storage = await renderApp(source);
  await click(document.querySelector('[aria-label="테스트 현장 오늘 날짜로 복제"]'));
  const copy = storage.saveLogs.mock.calls[0].arguments[0][0];
  const now = new Date();
  const pad = (value) => String(value).padStart(2, '0');
  assert.notEqual(copy.id, 'yesterday');
  assert.equal(copy.date, `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`);
  assert.deepEqual(copy.photos, []);
  assert.deepEqual(copy.tbmContents[0].responses, { confirm: null, note: '유지할 메모' });
  assert.equal(copy.hazards[0].status, '미조치');
  assert.equal(copy.hazards[0].control, '덮개');
  assert.equal(copy.hazards[0].assignee, undefined, 'owners are assigned anew');
  assert.equal(copy.hazards[0].dueDate, undefined, 'a past due date is not carried over');
  assert.equal(copy.status, 'draft');
  assert.equal(copy.completedAt, undefined);
  assert.equal('completionHistory' in copy, false);
  assert.equal(copy.site, '테스트 현장');
});

test('a remote reload keeps the dashboard visible but inert until the new list arrives', async () => {
  const storage = await renderApp(validLog());
  let release;
  mock.method(storage, 'loadLogs', () =>
    new Promise((resolve) => (release = resolve)),
  );
  await act(async () =>
    root.render(createElement(TBMApp, { storage, remoteVersion: 1 })),
  );
  assert.ok(document.querySelector('.record-open'), 'the list stays on screen');
  assert.equal(document.querySelector('.app-shell').hasAttribute('inert'), true);
  assert.match(document.body.textContent, /다른 기기의 변경을 반영하는 중/);
  await act(async () => release([validLog({ site: '다른 기기 현장' })]));
  assert.equal(document.querySelector('.app-shell').hasAttribute('inert'), false);
  assert.match(document.body.textContent, /다른 기기 현장/);
});

test('the printable report has approval cells, a record number, an attendee sign-off table and a risk table', async () => {
  await open(
    validLog({
      id: 'abcdef12-3456',
      status: 'completed',
      completedAt: Date.UTC(2026, 8, 8, 0, 30),
      revision: 3,
      attendees: ['김안전', '이현장'],
      riskAssessmentDecision: 'yes',
      riskAssessment: true,
      hazards: [{ id: 'h', name: '끼임', level: '높음', outcome: '부상', control: '덮개', status: '완료' }],
    }),
  );
  await click(stepButton('작성완료'));
  const report = document.querySelector('#tbm-editor-panel [data-tbm-report]');
  const headers = [...report.querySelectorAll('th')].map((node) => node.textContent);
  for (const label of ['작성', '검토', '승인', '번호', '성명', '서명', '위험요인', '통제대책', '조치상태'])
    assert.ok(headers.includes(label), label);
  // completedAt 00:30 UTC is 09:30 in Korea; the document writes dates one way.
  assert.match(
    report.textContent,
    /기록번호 abcdef12 · 버전 3 · 작성완료 2026-09-08 09:30/,
  );
  assert.match(report.textContent, /참석자 2명/);
  const rows = [...report.querySelectorAll('tbody tr')].map((row) => row.textContent);
  assert.ok(rows.includes('1김안전'));
  assert.ok(rows.some((row) => row.includes('끼임') && row.includes('덮개')));
});

test('the printable report lays out a content card as a guide table, a check table and answers', async () => {
  const log = validLog({ status: 'completed', completedAt: 123 });
  Object.assign(log.tbmContents[0].snapshot, {
    guide: [{ title: '시작 전', items: ['보호구 상태를 봅니다.', '통로를 비웁니다.'] }],
    fields: [
      { id: 'note', label: '특이사항', type: 'text', required: false, order: 2 },
      { id: 'ppe', label: '보호구 착용', type: 'boolean', required: false, order: 1 },
      { id: 'path', label: '통로 확보', type: 'boolean', required: false, order: 3 },
    ],
    disclaimer: '현장 여건에 맞게 적용하세요.',
  });
  log.tbmContents[0].responses = { ppe: true, path: false, note: '없음' };
  await open(log);
  await click(stepButton('작성완료'));
  const report = document.querySelector('#tbm-editor-panel [data-tbm-report]');
  const cells = (selector) =>
    [...report.querySelectorAll(selector)].map((row) =>
      [...row.cells].map((cell) => cell.textContent),
    );
  assert.deepEqual(cells('.tbm-doc-guide tr'), [
    ['시작 전', '보호구 상태를 봅니다.통로를 비웁니다.'],
  ]);
  assert.deepEqual(cells('.tbm-doc-checks tbody tr'), [
    ['보호구 착용', '예'],
    ['통로 확보', '아니오'],
  ]);
  assert.equal(report.querySelector('.tbm-doc-field').textContent, '특이사항없음');
  assert.match(report.textContent, /주의: 현장 여건에 맞게 적용하세요\./);
  // The tables replace the snapshot's text lines; nothing is shown twice.
  assert.doesNotMatch(report.textContent, /보호구 착용: 예|통로 확보: 아니오/);
});

test('the printable report keeps a card saved by an old version as plain lines', async () => {
  const log = validLog({ status: 'completed', completedAt: 123 });
  log.tbmContents[0].contentId = 'legacy-1';
  log.tbmContents[0].responses = { 점검: '완료' };
  await open(log);
  await click(stepButton('작성완료'));
  const report = document.querySelector('#tbm-editor-panel [data-tbm-report]');
  assert.match(report.textContent, /시험 안전교육작업 전 점검점검=완료/);
  assert.equal(report.querySelector('.tbm-doc-checks, .tbm-doc-guide'), null);
});

test('the attendee sign-off table uses two columns and groups that fit on one PDF page', async () => {
  const names = (count) => Array.from({ length: count }, (_, i) => `작업자${i + 1}`);
  const sheets = () =>
    [...document.querySelectorAll('#tbm-editor-panel [data-tbm-report] .tbm-doc-attendees')].map(
      (sheet) => ({
        keep: sheet.hasAttribute('data-pdf-keep'),
        columns: [...sheet.querySelectorAll('table')].map((table) =>
          [...table.tBodies[0].rows].map((row) => Number(row.cells[0].textContent)),
        ),
      }),
    );
  await open(validLog({ status: 'completed', completedAt: 123, attendees: names(6) }));
  await click(stepButton('작성완료'));
  assert.deepEqual(sheets(), [{ keep: true, columns: [[1, 2, 3, 4, 5, 6]] }]);
  await act(async () => root.unmount());
  host.remove();
  root = null;
  await open(validLog({ status: 'completed', completedAt: 123, attendees: names(107) }));
  await click(stepButton('작성완료'));
  const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
  assert.deepEqual(sheets(), [
    { keep: true, columns: [range(1, 25), range(26, 50)] },
    { keep: true, columns: [range(51, 75), range(76, 100)] },
    { keep: true, columns: [range(101, 104), range(105, 107)] },
  ]);
});

test('a full device shows a Korean storage message instead of the browser error', async () => {
  await open(validLog(), async () => ({
    ok: false,
    error: new DOMException('The quota has been exceeded.', 'QuotaExceededError'),
  }));
  await edit('tbm-work', '공간 부족');
  await click(stepButton('작성완료'));
  assert.match(document.body.textContent, /기기 저장공간이 부족해 저장하지 못했습니다/);
  assert.doesNotMatch(document.body.textContent, /quota has been exceeded/);
});

test('records can be searched, filtered by period and site, sorted by TBM date, and paged', async () => {
  const logs = [
    validLog({ id: 'a', date: '2026-08-30', site: '북문 현장', work: '배관 교체' }),
    validLog({ id: 'b', date: '2026-09-02', site: '남문 현장', work: '도장', riskAssessmentDecision: 'yes', riskAssessment: true, hazards: [{ id: 'h', name: '추락', level: '높음', outcome: '', control: '난간', status: '미조치' }] }),
    validLog({ id: 'c', date: '2026-09-05', site: '북문 현장', work: '용접' }),
    ...Array.from({ length: 55 }, (_, index) =>
      validLog({ id: `bulk-${index}`, date: '2026-07-01', time: `0${index % 10}:00`, site: '창고', work: `정리 ${index}` }),
    ),
  ];
  await renderApp(logs);
  const rows = () => [...document.querySelectorAll('.record-row')];
  const works = () => rows().map((row) => row.querySelector('.record-details p').textContent);
  assert.equal(rows().length, 50, 'first page only');
  assert.deepEqual(works().slice(0, 3), ['용접', '도장', '배관 교체'], 'newest TBM date first');
  assert.ok([...document.querySelectorAll('.records-list h3')].some((node) => node.textContent === '2026년 9월'));
  await click(findButton('더 보기 (8건)'));
  assert.equal(rows().length, 58);
  const search = document.querySelector('[aria-label="기록 검색"]');
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(search, '추락');
    search.dispatchEvent(new Event('input', { bubbles: true }));
  });
  assert.deepEqual(works(), ['도장'], 'hazard names are searchable');
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(search, '');
    search.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const site = document.querySelector('[aria-label="현장"]');
  await act(async () => {
    site.value = '북문 현장';
    site.dispatchEvent(new Event('change', { bubbles: true }));
  });
  assert.deepEqual(works(), ['용접', '배관 교체']);
  const period = document.querySelector('[aria-label="기간"]');
  await act(async () => {
    period.value = 'custom';
    period.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const from = document.querySelector('[aria-label="시작일"]');
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(from, '2026-09-01');
    from.dispatchEvent(new Event('input', { bubbles: true }));
  });
  assert.deepEqual(works(), ['용접']);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(from, '2026-10-01');
    from.dispatchEvent(new Event('input', { bubbles: true }));
  });
  assert.match(document.querySelector('#dashboard-records').textContent, /조건에 맞는 기록이 없습니다/);
});

test('CSV exports escape formulas and total attendance minutes per person', async () => {
  const blobs = [];
  const createObjectURL = URL.createObjectURL;
  const revokeObjectURL = URL.revokeObjectURL;
  const anchorClick = window.HTMLAnchorElement.prototype.click;
  const confirm = window.confirm;
  URL.createObjectURL = (blob) => {
    blobs.push(blob);
    return 'blob:csv';
  };
  URL.revokeObjectURL = () => {};
  window.HTMLAnchorElement.prototype.click = () => {};
  window.confirm = () => true;
  try {
    await renderApp([
      validLog({ id: 'x1', site: '=HYPERLINK("evil")', time: '08:00', endTime: '08:20', attendees: ['김안전', '이현장'] }),
      validLog({ id: 'x2', date: '2026-09-09', time: '08:00', endTime: '08:15', attendees: ['김안전'] }),
      validLog({ id: 'x3', date: '2026-09-10', attendees: ['김안전'] }),
    ]);
    await click(findButton('목록 CSV'));
    const records = await blobs[0].text();
    assert.deepEqual([...new Uint8Array(await blobs[0].arrayBuffer()).slice(0, 3)], [0xef, 0xbb, 0xbf], 'UTF-8 BOM for Excel');
    assert.ok(records.startsWith('날짜,시작,종료,소요(분)'));
    assert.match(records, /"'=HYPERLINK\(""evil""\)"/, 'a leading = is neutralized');
    assert.match(records, /08:00,08:20,20,/);
    await click(findButton('참석자별 집계 CSV'));
    const totals = (await blobs[1].text()).split('\r\n');
    assert.deepEqual(totals.slice(1), ['김안전,3,35,1', '이현장,1,20,0']);
  } finally {
    URL.createObjectURL = createObjectURL;
    URL.revokeObjectURL = revokeObjectURL;
    window.HTMLAnchorElement.prototype.click = anchorClick;
    window.confirm = confirm;
  }
});

test('an end time before the start time blocks completion and a valid one shows the duration', async () => {
  const storage = await open(validLog({ time: '09:00' }));
  await edit('tbm-endTime', '08:30');
  await click(stepButton('작성완료'));
  await click(findButton('작성완료', actions()));
  assert.match(document.body.textContent, /종료 시간을 확인해 주세요/);
  assert.equal(storage.saveLogs.mock.calls.at(-1)?.arguments[0][0].status ?? 'draft', 'draft');
  await edit('tbm-endTime', '09:25');
  await click(stepButton('작성완료'));
  assert.match(document.querySelector('#tbm-editor-panel').textContent, /TBM 09:00–09:25 \(25분\)/);
  await click(stepButton('TBM일지'));
  await edit('tbm-time', '23:50');
  await edit('tbm-endTime', '00:05');
  await click(stepButton('작성완료'));
  assert.match(document.querySelector('#tbm-editor-panel').textContent, /TBM 23:50–00:05 \(15분\)/, 'a briefing may cross midnight');
});

test('server storage use is shown in settings and warned about on the dashboard', async () => {
  const refreshed = mock.fn();
  await renderApp(validLog(), undefined, {
    quota: { usedBytes: 85 * 1024 * 1024, limitBytes: 100 * 1024 * 1024 },
    onRefreshQuota: refreshed,
  });
  assert.match(document.querySelector('.dashboard').textContent, /서버 저장공간을 85% 사용했습니다/);
  const nav = document.querySelector('nav[aria-label="주 메뉴"]');
  await click([...nav.querySelectorAll('button')].find((node) => node.textContent.includes('설정')));
  assert.equal(refreshed.mock.calls.length, 1);
  assert.match(document.body.textContent, /서버 사용량 85.0 MB \/ 100.0 MB \(85%\)/);
  assert.ok(document.querySelector('meter[aria-label="서버 저장공간 사용률"]'));
});

test('the signature panel waits for the first upload and retries after the next sync', async () => {
  let synced = false;
  const props = { signatureAccount: { id: 'owner' }, employees: [] };
  const storage = await renderApp(validLog({ status: 'completed', completedAt: 5 }), undefined, props);
  storage.signatureSource = mock.fn(async (log) => {
    if (!synced)
      throw Object.assign(new Error('기록의 서버 동기화를 먼저 완료해 주세요.'), { name: 'RecordNotSyncedError' });
    return { recordId: 'record', revisionId: 'revision', log };
  });
  storage.signatureEvidence = mock.fn(async () => ({ version: 1, checkedAt: new Date().toISOString(), batches: [] }));
  await click(document.querySelector('.record-open'));
  await wait(10);
  assert.match(document.body.textContent, /완료되면 서명 상태를 자동으로 다시 확인합니다/);
  // A sync that has not uploaded this record yet: still waiting.
  await act(async () => root.render(createElement(TBMApp, { storage, ...props, syncVersion: 1 })));
  await wait(10);
  assert.equal(storage.signatureSource.mock.calls.length, 2);
  assert.match(document.body.textContent, /자동으로 다시 확인합니다/);
  synced = true;
  await act(async () => root.render(createElement(TBMApp, { storage, ...props, syncVersion: 2 })));
  await wait(10);
  assert.equal(storage.signatureSource.mock.calls.length, 3);
  assert.equal(storage.signatureEvidence.mock.calls.length, 1);
  assert.doesNotMatch(document.body.textContent, /자동으로 다시 확인합니다/);
  await act(async () => root.render(createElement(TBMApp, { storage, ...props, syncVersion: 3 })));
  await wait(10);
  assert.equal(storage.signatureEvidence.mock.calls.length, 1, 'routine syncs do not refetch evidence');
});

test('worker copies carry reduced photos and a resend reuses the stored copy', async () => {
  const { shareableSnapshot } = await import('../../lib/signatures.ts');
  const drawn = [];
  const createImageBitmap = globalThis.createImageBitmap;
  const createElement = document.createElement.bind(document);
  const serverFetch = globalThis.fetch;
  const createObjectURL = URL.createObjectURL;
  globalThis.FileReader = window.FileReader;
  globalThis.createImageBitmap = async () => ({ width: 4000, height: 3000, close() {} });
  document.createElement = (tag, ...rest) =>
    tag === 'canvas'
      ? {
          width: 0,
          height: 0,
          getContext: () => ({ drawImage: (...args) => drawn.push(args) }),
          toBlob(callback, type) {
            drawn.push([this.width, this.height, type]);
            callback(new window.Blob(['small'], { type }));
          },
        }
      : createElement(tag, ...rest);
  const posted = [];
  globalThis.fetch = async (input, init = {}) => {
    if (String(input).startsWith('blob:'))
      return new Response(new Blob([new Uint8Array(600_000)], { type: 'image/webp' }));
    if (String(input) === '/api/v1/signatures' && init.method === 'POST') {
      posted.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ batchId: 'b' }), { status: 201, headers: { 'content-type': 'application/json' } });
    }
    return serverFetch(input, init);
  };
  try {
    const log = validLog({ photos: [{ id: 'p', dataUrl: 'blob:photo', caption: '현장', include: true, source: '카메라' }] });
    const snapshot = await shareableSnapshot(log);
    assert.match(snapshot.photos[0].dataUrl, /^data:image\/jpeg;base64,/);
    assert.deepEqual(drawn.at(-1), [1280, 960, 'image/jpeg'], 'long edge reduced to 1280 px');

    const stored = { ...snapshot, description: '서버에 저장된 사본' };
    const props = {
      signatureAccount: { id: 'owner', vaultId: 'vault' },
      employees: [{ id: 'e1', name: '김안전', email: 'a@example.com', active: true, version: 1 }],
    };
    const storage = await renderApp(validLog({ status: 'completed', completedAt: 5, employeeIds: ['e1'], attendees: ['김안전'] }), undefined, props);
    storage.signatureSource = async (record) => ({ recordId: 'record', revisionId: 'revision', log: record });
    storage.signatureEvidence = async () => ({
      version: 1,
      checkedAt: new Date().toISOString(),
      batches: [{ id: 'b', recordId: 'record', revisionId: 'revision', snapshotHash: 'h', snapshot: stored, createdAt: new Date().toISOString(), members: [] }],
    });
    await click(document.querySelector('.record-open'));
    await wait(10);
    await click(findButton('참여 확인 요청 보내기'));
    await wait(10);
    assert.equal(posted.length, 1);
    assert.deepEqual(posted[0].snapshot, stored, 'the already-sent copy is resent unchanged');
  } finally {
    globalThis.createImageBitmap = createImageBitmap;
    document.createElement = createElement;
    globalThis.fetch = serverFetch;
    URL.createObjectURL = createObjectURL;
  }
});

test('a risk assessment marked as done needs at least one hazard before completion', async () => {
  const storage = await open(validLog({ riskAssessmentDecision: 'yes', riskAssessment: true, hazards: [] }));
  await click(stepButton('작성완료'));
  await click(findButton('작성완료', actions()));
  assert.match(document.body.textContent, /위험요인을 하나 이상 입력해 주세요/);
  assert.equal(stepButton('위험성평가').getAttribute('aria-current'), 'step');
  assert.equal(storage.saveLogs.mock.calls.length, 0);
});

test('copying to today drops departed employees from the attendance', async () => {
  const employees = [
    { id: 'a', name: '김안전', email: 'a@example.com', active: true, version: 1 },
    { id: 'c', name: '퇴사 직원', email: 'c@example.com', active: false, version: 1 },
  ];
  const storage = await renderApp(
    validLog({ employeeIds: ['a', 'c'], attendees: ['김안전', '퇴사 직원', '외부 인원'] }),
    undefined,
    { employees, signatureAccount: { id: 'owner' } },
  );
  await click(document.querySelector('[aria-label="테스트 현장 오늘 날짜로 복제"]'));
  const copy = storage.saveLogs.mock.calls[0].arguments[0][0];
  assert.deepEqual(copy.employeeIds, ['a']);
  assert.deepEqual(copy.attendees, ['김안전', '외부 인원']);
});

test('pasted spreadsheet rows and CSV become employee rows with optional email', async () => {
  const { parseEmployeeRows } = await import('../../app/employee-manager.tsx');
  assert.deepEqual(parseEmployeeRows('이름\t이메일\n홍길동\thong@example.com\n김현장\t\n\n'), [
    { name: '홍길동', email: 'hong@example.com' },
    { name: '김현장', email: '' },
  ]);
  assert.deepEqual(parseEmployeeRows('"이현장","lee@example.com"\r\n박작업'), [
    { name: '이현장', email: 'lee@example.com' },
    { name: '박작업', email: '' },
  ]);
});

test('bulk employee import shows rejected rows and registers a clean list', async () => {
  const { EmployeeManager } = await import('../../app/employee-manager.tsx');
  const serverFetch = globalThis.fetch;
  const posted = [];
  let employees = [];
  const reply = (body) =>
    new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  globalThis.fetch = async (input, init = {}) => {
    if (String(input) === '/api/v1/employees') return reply({ employees });
    if (String(input) === '/api/v1/employees/import') {
      const body = JSON.parse(init.body);
      posted.push(body);
      if (body.employees.some((row) => row.email === 'bad'))
        return reply({ created: 0, errors: [{ row: 2, message: '이메일 형식이 올바르지 않습니다.' }] });
      employees = body.employees.map((row, index) => ({ id: `e${index}`, ...row, active: true, version: 1 }));
      return reply({ created: body.employees.length, errors: [] });
    }
    return serverFetch(input, init);
  };
  const changed = mock.fn();
  try {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root.render(createElement(EmployeeManager, { account: { id: 'owner', vaultId: 'v' }, onChange: changed })));
    const box = document.querySelector('[aria-label="일괄 등록할 직원 목록"]');
    const type = (value) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(box, value);
        box.dispatchEvent(new Event('input', { bubbles: true }));
      });
    await type('홍길동,hong@example.com\n김현장,bad');
    await click(findButton('2명 등록'));
    assert.match(document.body.textContent, /2행 \(김현장\): 이메일 형식이 올바르지 않습니다/);
    assert.equal(changed.mock.calls.length, 0);
    await type('홍길동,hong@example.com\n김현장');
    await click(findButton('2명 등록'));
    assert.deepEqual(posted.at(-1).employees, [
      { name: '홍길동', email: 'hong@example.com' },
      { name: '김현장', email: '' },
    ]);
    assert.match(document.body.textContent, /2명을 등록했습니다/);
    assert.match(document.body.textContent, /김현장 · 이메일 없음/);
    assert.equal(changed.mock.calls.length, 1);
  } finally {
    globalThis.fetch = serverFetch;
  }
});

test('a worker without email signs face to face in an overlay that hands the device back', async () => {
  const serverFetch = globalThis.fetch;
  const calls = [];
  const reply = (body) =>
    new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  globalThis.fetch = async (input, init = {}) => {
    calls.push(String(input));
    if (String(input) === '/api/v1/signatures/m1/onsite') return reply({ token: 'A'.repeat(43), expiresAt: new Date().toISOString() });
    if (String(input) === '/api/v1/participation/read')
      return reply({
        name: '일용직 갑',
        workplaceName: '테스트 사업장',
        snapshot: { version: 1, date: '2026-09-08', time: '09:00', site: '현장', place: '', work: '', leader: '', description: '', sections: [], photos: [] },
        snapshotHash: 'h',
        statement: '참여 확인 문구',
        statementVersion: 'v',
        confirmedAt: null,
        expiresAt: new Date(Date.now() + 1800_000).toISOString(),
      });
    if (String(input) === '/api/v1/participation/viewed') return new Response(null, { status: 204 });
    return serverFetch(input, init);
  };
  try {
    const props = {
      signatureAccount: { id: 'owner', vaultId: 'v' },
      employees: [{ id: 'e1', name: '일용직 갑', email: '', active: true, version: 1 }],
    };
    const storage = await renderApp(validLog({ status: 'completed', completedAt: 5, employeeIds: ['e1'], attendees: ['일용직 갑'] }), undefined, props);
    storage.signatureSource = async (record) => ({ recordId: 'record', revisionId: 'revision', log: record });
    storage.signatureEvidence = mock.fn(async () => ({
      version: 1,
      checkedAt: new Date().toISOString(),
      batches: [{
        id: 'b', recordId: 'record', revisionId: 'revision', snapshotHash: 'h', createdAt: new Date().toISOString(),
        snapshot: { version: 1, date: '2026-09-08', time: '09:00', site: '현장', place: '', work: '', leader: '', description: '', sections: [], photos: [] },
        members: [{ id: 'm1', employeeId: 'e1', name: '일용직 갑', email: '', expiresAt: new Date(Date.now() + 86400_000).toISOString(), cancelledAt: null, viewedAt: null, confirmedAt: null, signature: null, signatureHash: null, statementVersion: null, statement: null, channel: null, attempts: [] }],
      }],
    }));
    await click(document.querySelector('.record-open'));
    await wait(10);
    assert.match(document.body.textContent, /일용직 갑 · 현장 서명 대기/);
    assert.equal(
      [...document.querySelectorAll('button')].some((node) => node.textContent.trim() === '이메일 재발송'),
      false,
      'no email resend for a worker without email',
    );
    await click(findButton('현장 서명'));
    await wait(20);
    assert.ok(calls.includes('/api/v1/participation/read'));
    assert.match(document.body.textContent, /일용직 갑님, 참여한 TBM을 확인해 주세요/);
    const before = storage.signatureEvidence.mock.calls.length;
    await click(findButton('서명하지 않고 닫기'));
    await wait(10);
    assert.doesNotMatch(document.body.textContent, /참여한 TBM을 확인해 주세요/);
    assert.equal(storage.signatureEvidence.mock.calls.length, before + 1, 'status reloads after the overlay closes');
  } finally {
    globalThis.fetch = serverFetch;
  }
});

test('open hazard actions are tracked on the dashboard without editing the completed record', async () => {
  const followUps = {};
  const hazards = [
    { id: 'late', name: '추락', level: '높음', outcome: '', control: '난간', status: '미조치', assignee: '김반장', dueDate: '2020-01-01' },
    { id: 'next', name: '끼임', level: '중간', outcome: '', control: '덮개', status: '진행중' },
    { id: 'done', name: '감전', level: '낮음', outcome: '', control: '차단', status: '완료' },
  ];
  const storage = await renderApp(validLog({ status: 'completed', completedAt: 5, riskAssessmentDecision: 'yes', riskAssessment: true, hazards }));
  storage.loadFollowUps = () => structuredClone(followUps);
  storage.saveFollowUp = mock.fn(async (logId, hazardId, entry) => {
    followUps[logId] = { ...followUps[logId], [hazardId]: entry };
    return { ok: true };
  });
  await act(async () => root.render(createElement(TBMApp, { storage })));
  const panel = () => document.querySelector('[aria-label="조치 현황"]');
  assert.ok(panel(), 'the widget shows when the storage supports follow-ups');
  const items = () => [...panel().querySelectorAll('li')].map((node) => node.textContent);
  assert.equal(items().length, 2, 'completed hazards are not listed');
  assert.match(items()[0], /추락.*기한 2020-01-01 · 경과/, 'overdue first');
  const due = panel().querySelector('[aria-label="끼임 조치 기한"]');
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(due, '2030-05-01');
    due.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await click([...panel().querySelectorAll('button')].filter((node) => node.textContent === '조치 완료')[0]);
  const [logId, hazardId, entry] = storage.saveFollowUp.mock.calls[0].arguments;
  assert.equal(logId, 'test-log');
  assert.equal(hazardId, 'late');
  assert.equal(entry.status, '완료');
  assert.match(entry.resolvedAt, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(entry.assignee, '김반장');
  assert.equal(items().length, 1);
  await click([...panel().querySelectorAll('button')].find((node) => node.textContent === '진행중으로 저장'));
  assert.equal(storage.saveFollowUp.mock.calls[1].arguments[2].dueDate, '2030-05-01', 'the edited due date is saved');
  assert.equal(storage.saveLogs.mock.calls.length, 0, 'the completed record is untouched');
});

test('without follow-up writes the action list is read-only and opens the record', async () => {
  const storage = await renderApp([
    validLog({ id: 'done', status: 'completed', completedAt: 5, riskAssessmentDecision: 'yes', riskAssessment: true, hazards: [{ id: 'h', name: '추락', level: '높음', outcome: '', control: '난간', status: '미조치' }] }),
    validLog({ id: 'draft', site: '작성 중 현장', riskAssessmentDecision: 'yes', riskAssessment: true, hazards: [{ id: 'd', name: '초안 위험', level: '높음', outcome: '', control: '덮개', status: '미조치' }] }),
  ]);
  const panel = document.querySelector('[aria-label="조치 현황"]');
  assert.ok(panel);
  assert.equal(panel.querySelectorAll('li').length, 1, 'drafts are tracked in the editor, not here');
  assert.equal(panel.querySelector('input'), null);
  await click([...panel.querySelectorAll('button')].find((node) => node.textContent === '기록 열기'));
  assert.ok(document.getElementById('tbm-editor-panel'));
  assert.equal(storage.saveLogs.mock.calls.length, 0);
});

test('bulk import explains the 500-row limit instead of sending', async () => {
  const { EmployeeManager } = await import('../../app/employee-manager.tsx');
  const serverFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) =>
    String(input) === '/api/v1/employees'
      ? new Response(JSON.stringify({ employees: [] }), { headers: { 'content-type': 'application/json' } })
      : serverFetch(input, init);
  try {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root.render(createElement(EmployeeManager, { account: { id: 'owner', vaultId: 'v' }, onChange() {} })));
    const box = document.querySelector('[aria-label="일괄 등록할 직원 목록"]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(
        box,
        Array.from({ length: 501 }, (_, index) => `직원${index}`).join('\n'),
      );
      box.dispatchEvent(new Event('input', { bubbles: true }));
    });
    assert.match(document.body.textContent, /한 번에 500명까지 등록할 수 있습니다/);
    assert.equal(findButton('501명 등록').disabled, true);
  } finally {
    globalThis.fetch = serverFetch;
  }
});

test('library exposes new cards without default-reset controls and retains edited/hidden cards', async () => {
  const { DEFAULT_CONTENT, cloneContentItem } = await import('../../lib/content.ts');
  const state = {
    schemaVersion: 1,
    customItems: [],
    overrides: { r1: { ...cloneContentItem(DEFAULT_CONTENT.find(c => c.id === 'r1')), title: '사용자 점검 제목', presetLabel: '사용자 점검 제목' } },
    hiddenDefaultIds: ['t1'],
  };
  const storage = storageFor(validLog(), async () => ({ ok: true }));
  storage.loadContentLibrary = async () => ({ state });
  storage.saveContentLibrary = async (next) => { Object.assign(state, next); return { ok: true }; };
  await renderApp(validLog(), async () => ({ ok: true }), { storage });
  await click(findButton('콘텐츠 라이브러리'));
  assert.ok(document.body.textContent.includes('사용자 점검 제목'));
  assert.ok(document.body.textContent.includes('화학물질 MSDS와 취급수칙 교육'));
  assert.ok(document.body.textContent.includes('식료품 제조: 냉동고 갇힘·한랭 노출 예방'));
  assert.ok(!document.body.textContent.includes('기본값으로'));
  const restore = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === '복구');
  assert.ok(restore, 'hidden card recovery remains available');
  await click(restore);
  assert.deepEqual(state.hiddenDefaultIds, []);
  assert.equal(state.overrides.r1.title, '사용자 점검 제목');
});
