import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { JSDOM } from 'jsdom';
const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'https://tbm.example/',
  pretendToBeVisual: true,
});
for (const name of ['window', 'document', 'navigator', 'HTMLElement'])
  Object.defineProperty(globalThis, name, {
    configurable: true,
    value: dom.window[name],
  });
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
const { DomainMoveNotice } = await import('../../app/domain-move-notice.tsx');

let root;
let host;
afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
});
async function render(readiness, pending = 0) {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root.render(
      createElement(DomainMoveNotice, {
        target: 'https://app.tbm.example',
        readiness,
        pending,
      }),
    ),
  );
  const link = host.querySelector('a');
  return { text: host.textContent, link: link.textContent, href: link.href };
}

test('a synced device gets the move button to the new address', async () => {
  const view = await render('ready');
  assert.match(view.text, /주소가 app\.tbm\.example로 바뀝니다/);
  assert.match(view.text, /모두 서버에 저장되었습니다/);
  assert.equal(view.link, 'app.tbm.example로 이동');
  assert.equal(view.href, 'https://app.tbm.example/');
});

test('unsent changes are counted and moving is shown as leaving them behind', async () => {
  const view = await render('pending', 3);
  assert.match(view.text, /서버로 보내지 않은 기록 변경이 3건/);
  assert.match(view.link, /저장을 마치지 않고 이동/);
  assert.equal(view.href, 'https://app.tbm.example/');
});

test('an offline vault is told to carry a backup file over', async () => {
  const view = await render('offline-vault');
  assert.match(view.text, /백업 파일을 내려받은 뒤 새 주소에서 복원/);
  assert.match(view.link, /저장을 마치지 않고 이동/);
});

test('before login the notice asks to sync here first', async () => {
  const view = await render('signed-out');
  assert.match(view.text, /먼저 여기서 로그인해 서버 저장을 마친 뒤/);
  assert.equal(view.link, 'app.tbm.example로 이동');
});
