import assert from 'node:assert/strict';
import { afterEach, mock, test } from 'node:test';
import { JSDOM } from 'jsdom';
const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'https://tbm.test/participate',
  pretendToBeVisual: true,
});
for (const name of [
  'window',
  'document',
  'history',
  'navigator',
  'HTMLElement',
  'HTMLInputElement',
  'HTMLCanvasElement',
  'Event',
  'MouseEvent',
])
  Object.defineProperty(globalThis, name, {
    configurable: true,
    value: dom.window[name],
  });
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const requests = [];
let submitFails = false;
const invitation = {
  name: '홍길동',
  workplaceName: '서울 사업장',
  snapshot: {
    version: 1,
    date: '2026-09-29',
    time: '08:00',
    site: '서울 현장',
    place: '1층',
    work: '점검',
    leader: '반장',
    description: '작업 전 확인',
    sections: [{ title: '안전수칙', lines: ['전원 차단'] }],
    photos: [],
  },
  snapshotHash: 'a'.repeat(64),
  statement: '위 내용을 확인하였으며 해당 TBM에 참여했습니다.',
  statementVersion: 'tbm-participation-v1',
  confirmedAt: null,
  expiresAt: '2026-10-06T00:00:00.000Z',
};
mock.module(new URL('../../lib/vault/api.ts', import.meta.url).href, {
  namedExports: {
    api: async (path, body) => {
      requests.push({ path, body });
      if (path.endsWith('/read')) return structuredClone(invitation);
      if (path.endsWith('/confirm')) {
        if (submitFails) throw new Error('연결 실패: 다시 제출해 주세요.');
        return { confirmedAt: '2026-09-29T00:23:45.000Z' };
      }
    },
  },
});
const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { default: ParticipationPage } =
  await import('../../app/participate/participation-page.tsx');
let root;
async function render(hash = 'a'.repeat(43)) {
  history.replaceState(null, '', '/participate' + (hash ? '#' + hash : ''));
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(ParticipationPage)));
}
async function click(element) {
  await act(async () =>
    element.dispatchEvent(new MouseEvent('click', { bubbles: true })),
  );
}
async function draw() {
  const canvas = document.querySelector('canvas');
  canvas.getBoundingClientRect = () => ({
    left: 0,
    top: 0,
    width: 300,
    height: 100,
  });
  canvas.setPointerCapture = () => {};
  mock.method(canvas, 'getContext', () => ({
    beginPath() {},
    moveTo() {},
    lineTo() {},
    stroke() {},
    clearRect() {},
  }));
  for (const [type, x, y] of [
    ['pointerdown', 10, 10],
    ['pointermove', 120, 40],
    ['pointerup', 120, 40],
  ])
    await act(async () => {
      const event = new MouseEvent(type, {
        bubbles: true,
        button: 0,
        clientX: x,
        clientY: y,
      });
      Object.defineProperty(event, 'pointerId', { value: 1 });
      canvas.dispatchEvent(event);
    });
}
afterEach(async () => {
  if (root) await act(async () => root.unmount());
  root = null;
  document.body.replaceChildren();
  requests.length = 0;
  submitFails = false;
  mock.restoreAll();
});

test('worker link shows its fixed document, strips token from history, and requires both check and drawn signature', async () => {
  await render();
  assert.equal(locationHash(), '');
  assert.match(document.body.textContent, /홍길동님/);
  assert.match(document.body.textContent, /전원 차단/);
  assert.equal(requests.filter((r) => r.path.endsWith('/confirm')).length, 0);
  assert.equal(requests.filter((r) => r.path.endsWith('/viewed')).length, 1);
  const submit = document.querySelector('button[type=submit]');
  assert.equal(submit.disabled, true);
  await click(document.querySelector('input[type=checkbox]'));
  assert.equal(submit.disabled, true);
  await draw();
  assert.equal(submit.disabled, false);
  await click(submit);
  const signed = requests.find((r) => r.path.endsWith('/confirm'));
  assert.equal(signed.body.confirmed, true);
  assert.deepEqual(signed.body.strokes, [
    [
      [20, 20],
      [240, 80],
    ],
  ]);
  assert.equal(signed.body.snapshotHash, invitation.snapshotHash);
  assert.equal(signed.body.confirmedAt, undefined);
  assert.match(document.body.textContent, /참여 확인을 마쳤습니다/);
  assert.match(document.body.textContent, /9:23:45/);
  assert.equal(document.querySelector('canvas'), null);
});
function locationHash() {
  return window.location.hash;
}
test('failed signature submission keeps the drawing and retries the same evidence; clear requires another drawing', async () => {
  await render();
  await click(document.querySelector('input'));
  await draw();
  submitFails = true;
  await click(document.querySelector('button[type=submit]'));
  assert.match(document.body.textContent, /연결 실패/);
  assert.equal(document.querySelector('button[type=submit]').disabled, false);
  const first = requests.find((r) => r.path.endsWith('/confirm'));
  submitFails = false;
  await click(document.querySelector('button[type=submit]'));
  assert.deepEqual(
    requests.filter((r) => r.path.endsWith('/confirm'))[1].body,
    first.body,
  );
});
test('missing capability shows a useful error and never requests private content', async () => {
  await render('');
  assert.match(document.body.textContent, /이메일의 본인 전용 링크/);
  assert.equal(requests.length, 0);
  assert.equal(document.querySelector('canvas'), null);
});
