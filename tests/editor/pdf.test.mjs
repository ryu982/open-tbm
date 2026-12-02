import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { JSDOM } from 'jsdom';
import { parseColor } from 'html2canvas/dist/lib/css/types/color.js';

const dom = new JSDOM('<!doctype html><html><body></body></html>');
globalThis.window = dom.window;
globalThis.document = dom.window.document;
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: dom.window.navigator,
});
const render = mock.fn();
// Dynamic PDF imports happen inside each action, after restoreAll from the
// previous test. Keep the canvas boundary mocked for every action.
beforeEach(() => {
  mock.module('html2canvas', { defaultExport: render });
  mock.method(
    dom.window.Element.prototype,
    'getBoundingClientRect',
    function () {
      const rect = this.closest('[data-pdf-paper]') && this.dataset.rect;
      return rect ? JSON.parse(rect) : emptyRect;
    },
  );
});
const {
  createReportFile,
  exportReport,
  prepareReportClone,
  canShareReport,
  shareReport,
  REPORT_PAPER_WIDTH,
} = await import('../../lib/pdf.ts');
// jsdom has no layout, so each node's box is read from its data-rect
// attribute. The export measures an offscreen copy of the report: the
// attribute survives cloning, and a node outside that copy measures as empty.
const emptyRect = { width: 0, height: 0, top: 0, bottom: 0 };
function setRect(node, rect) {
  node.dataset.rect = JSON.stringify(rect);
  return node;
}
// The copy's photos are new nodes, so their loading is stubbed on the prototype.
let decodeImage = async () => {};
let naturalWidth = 4;
Object.defineProperties(dom.window.HTMLImageElement.prototype, {
  decode: {
    configurable: true,
    value() {
      return decodeImage(this);
    },
  },
  naturalWidth: { configurable: true, get: () => naturalWidth },
});
const jpeg = `data:image/jpeg;base64,${readFileSync(new URL('../fixtures/pdf-pixel.jpg', import.meta.url)).toString('base64')}`;
const log = { site: '테스트/현장?', date: '2026-09-08', revision: 2 };
const colorProperties = [
  'color',
  'background-color',
  'border-top-color',
  'border-right-color',
  'border-bottom-color',
  'border-left-color',
  'text-decoration-color',
  '-webkit-text-stroke-color',
];
function report(rect = { width: 380, height: 1200, top: 0 }) {
  const element = setRect(document.createElement('div'), rect);
  document.body.append(element);
  return element;
}
function renderer() {
  const draws = [];
  mock.method(dom.window.HTMLCanvasElement.prototype, 'getContext', () => ({
    fillRect() {},
    drawImage(...args) {
      draws.push(args);
    },
  }));
  mock.method(dom.window.HTMLCanvasElement.prototype, 'toDataURL', () => jpeg);
  const canvas = document.createElement('canvas');
  canvas.width = 380;
  canvas.height = 1200;
  render.mock.mockImplementation(async () => canvas);
  return { canvas, draws };
}
afterEach(() => {
  mock.restoreAll();
  render.mock.resetCalls();
  document.body.replaceChildren();
  decodeImage = async () => {};
  naturalWidth = 4;
  delete navigator.share;
  delete navigator.canShare;
});

test('export colors are normalized to html2canvas-compatible RGBA without changing the live report', () => {
  assert.throws(
    () => parseColor({}, 'oklch(0.5 0.1 140)'),
    /unsupported color function/,
  );
  const live = report();
  live.innerHTML = '<p>원본 한글</p>';
  const before = live.outerHTML;
  const clone = live.cloneNode(true);
  document.body.append(clone);
  const fills = [];
  let fillStyle;
  mock.method(dom.window.HTMLCanvasElement.prototype, 'getContext', () => ({
    clearRect() {},
    fillRect() {},
    set fillStyle(value) {
      fillStyle = value;
      fills.push(value);
    },
    getImageData() {
      return {
        data: Uint8ClampedArray.from(
          fillStyle.includes('color-mix')
            ? [12, 107, 89, 153]
            : [100, 116, 139, 255],
        ),
      };
    },
  }));
  mock.method(window, 'getComputedStyle', () => ({
    getPropertyValue: (property) =>
      property === 'background-color'
        ? 'color-mix(in oklab, #0c6b59 60%, transparent)'
        : 'oklch(0.554 0.046 257.417)',
  }));
  prepareReportClone(document, clone);
  for (const node of [
    document.documentElement,
    document.body,
    clone,
    ...clone.querySelectorAll('*'),
  ]) {
    for (const property of colorProperties) {
      const color = node.style.getPropertyValue(property);
      assert.match(color, /^rgba?\(/);
      assert.doesNotThrow(() => parseColor({}, color));
      assert.equal(node.style.getPropertyPriority(property), 'important');
    }
    assert.equal(node.style.boxShadow, 'none');
  }
  assert.equal(fills.length, 2, 'reuses converted colors');
  assert.equal(parseColor({}, clone.style.backgroundColor) & 255, 153);
  assert.equal(live.outerHTML, before);
});

test('creates an actual multipage PDF with contiguous page slices and releases canvases', async () => {
  const { canvas, draws } = renderer();
  const file = await createReportFile(report(), log);
  assert.equal(file.name, 'TBM_20260908_테스트_현장__rev2.pdf');
  assert.equal(file.type, 'application/pdf');
  const data = await file.text();
  assert.match(data, /^%PDF-/);
  assert.match(data, /\/Count 3\b/);
  assert.match(data, /TBM 2026-09-08   1 \/ 3/);
  assert.match(data, /TBM 2026-09-08   3 \/ 3/);
  assert.deepEqual(
    draws.map((args) => [args[2], args[4]]),
    [
      [0, 554],
      [554, 554],
      [1108, 92],
    ],
  );
  assert.equal(render.mock.calls[0].arguments[1].onclone, prepareReportClone);
  assert.equal(render.mock.calls[0].arguments[1].scale, 2);
  assert.equal(canvas.width, 0);
});

test('draws an offscreen copy at the paper width and leaves the live report untouched', async () => {
  const { canvas } = renderer();
  const element = report();
  element.className = 'tbm-doc tbm-doc-sheet';
  element.innerHTML = '<h1>테스트 회사 TBM 일지</h1><p>작업내용</p>';
  const before = element.outerHTML;
  let drawn;
  render.mock.mockImplementation(async (node, options) => {
    drawn = {
      inBody: node.parentElement === document.body,
      html: node.innerHTML,
      width: node.style.getPropertyValue('width'),
      priority: node.style.getPropertyPriority('width'),
      skipsLive: options.ignoreElements(element),
      skipsCopy: options.ignoreElements(node),
    };
    return canvas;
  });
  await createReportFile(element, log);
  const [paper] = render.mock.calls[0].arguments;
  assert.notEqual(paper, element);
  assert.equal(paper.className, element.className);
  assert.equal(paper.getAttribute('aria-hidden'), 'true');
  assert.equal(paper.hasAttribute('inert'), true);
  assert.deepEqual(drawn, {
    inBody: true,
    html: element.innerHTML,
    width: `${REPORT_PAPER_WIDTH}px`,
    priority: 'important',
    skipsLive: true,
    skipsCopy: false,
  });
  assert.equal(document.querySelector('[data-pdf-paper]'), null);
  assert.equal(element.outerHTML, before);
});

test('waits for included photos before rendering and rejects missing photos', async () => {
  renderer();
  const element = report();
  element.append(document.createElement('img'));
  let resolveImage;
  let decodeStarted;
  let decodedInCopy;
  const decoding = new Promise((resolve) => {
    decodeStarted = resolve;
  });
  decodeImage = (img) => {
    decodedInCopy = Boolean(img.closest('[data-pdf-paper]'));
    decodeStarted();
    return new Promise((resolve) => {
      resolveImage = resolve;
    });
  };
  const pending = createReportFile(element, log);
  // 라이브러리 동적 import 완료 시점은 환경마다 달라 한 틱 대기로는 decode 호출을 보장할 수 없다.
  await decoding;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(render.mock.calls.length, 0);
  resolveImage();
  await pending;
  assert.equal(render.mock.calls.length, 1);
  assert.equal(decodedInCopy, true, 'the drawn copy has its own photos');
  decodeImage = async () => {
    throw new Error('image unavailable');
  };
  await assert.rejects(
    createReportFile(element, log),
    /사진을 불러오지 못했습니다/,
  );
  decodeImage = async () => {};
  naturalWidth = 0;
  await assert.rejects(
    createReportFile(element, log),
    /사진을 불러오지 못했습니다/,
  );
  assert.equal(render.mock.calls.length, 1);
  assert.equal(document.querySelector('[data-pdf-paper]'), null);
});

test('keeps worker names, signature images and timestamps together across page boundaries',async()=>{
  const {draws}=renderer();const element=report({width:380,height:1200,top:100});
  const block=setRect(document.createElement('article'),{top:600,bottom:800});
  block.dataset.pdfKeep='';element.append(block);
  await createReportFile(element,log);
  assert.deepEqual(draws.map(args=>[args[2],args[4]]),[[0,500],[500,554],[1054,146]]);
});

test('moves page breaks above photos and paragraphs that would be cut', async () => {
  const { draws } = renderer();
  const element = report({ width: 380, height: 1200, top: 100 });
  const figure = setRect(document.createElement('figure'), { top: 560, bottom: 760 });
  const paragraph = setRect(document.createElement('p'), { top: 1100, bottom: 1130 });
  element.append(figure, paragraph);
  await createReportFile(element, log);
  assert.deepEqual(
    draws.map((args) => [args[2], args[4]]),
    [[0, 460], [460, 540], [1000, 200]],
  );
});

test('keeps a heading and a table header row with the content below them', async () => {
  const { draws } = renderer();
  const element = report();
  element.innerHTML =
    '<h3></h3><figure></figure><table><thead><tr></tr></thead><tbody><tr></tr></tbody></table>';
  // The photo does not fit on the first page, so its heading moves with it.
  setRect(element.querySelector('h3'), { top: 440, bottom: 460 });
  setRect(element.querySelector('figure'), { top: 468, bottom: 700 });
  // The first row does not fit on the second page, so the header row moves with it.
  setRect(element.querySelector('thead tr'), { top: 930, bottom: 960 });
  setRect(element.querySelector('tbody tr'), { top: 960, bottom: 1040 });
  await createReportFile(element, log);
  assert.deepEqual(
    draws.map((args) => [args[2], args[4]]),
    [[0, 440], [440, 490], [930, 270]],
  );
});

test('a closing note takes the block above it to the next page', async () => {
  const { draws } = renderer();
  const element = report();
  element.innerHTML =
    '<table><tbody><tr></tr><tr></tr></tbody></table><p data-pdf-keep-previous></p>';
  const [first, last] = element.querySelectorAll('tr');
  setRect(first, { top: 470, bottom: 500 });
  setRect(last, { top: 500, bottom: 530 });
  // The note is cut by the first page end (554); alone it would open page 2.
  setRect(element.querySelector('p'), { top: 536, bottom: 560 });
  await createReportFile(element, log);
  // The table is split between its rows, so page 2 starts one pixel early and
  // repeats the border the two rows share.
  assert.deepEqual(
    draws.map((args) => [args[2], args[4]]),
    [[0, 500], [499, 554], [1053, 147]],
  );
});

test('only a table split between rows repeats a border on the next page', async () => {
  const { draws } = renderer();
  const element = report();
  element.innerHTML =
    '<table><tbody><tr></tr></tbody></table><table><thead><tr></tr></thead><tbody><tr></tr><tr></tr></tbody></table>';
  const [above, head, first, second] = element.querySelectorAll('tr');
  // Page 1 ends above the second table: its header row keeps the first row.
  setRect(above, { top: 480, bottom: 520 });
  setRect(head, { top: 520, bottom: 550 });
  setRect(first, { top: 550, bottom: 600 });
  // Page 2 ends between the two body rows.
  setRect(second, { top: 1060, bottom: 1100 });
  await createReportFile(element, log);
  assert.deepEqual(
    draws.map((args) => [args[2], args[4]]),
    [[0, 520], [520, 540], [1059, 141]],
  );
});

test('a break between adjacent paragraphs does not pull the paragraphs above it along', async () => {
  const { draws } = renderer();
  const element = report();
  // Shared edges at fractional positions: only the paragraph that is really
  // cut by the first page end (554) moves.
  for (const [top, bottom] of [[470.4, 500.4], [500.4, 530.4], [530.4, 560.4]])
    element.append(setRect(document.createElement('p'), { top, bottom }));
  await createReportFile(element, log);
  assert.deepEqual(
    draws.map((args) => [args[2], args[4]]),
    [[0, 531], [531, 554], [1085, 115]],
  );
});

test('bounds raster dimensions and memory for very long reports', async () => {
  renderer();
  const element = report({ width: 1000, height: 50000, top: 0 });
  await createReportFile(element, log);
  const { scale } = render.mock.calls[0].arguments[1];
  assert.ok(50000 * scale <= 16384);
  assert.ok(1000 * 50000 * scale * scale <= 16_000_000);
});

test('PDF download does not auto-share and retains the Blob URL until the download can consume it', async () => {
  renderer();
  const clicks = mock.method(
    dom.window.HTMLAnchorElement.prototype,
    'click',
    function () {
      assert.equal(this.isConnected, true);
      assert.match(this.download, /\.pdf$/);
    },
  );
  const created = mock.method(URL, 'createObjectURL', () => 'blob:test-pdf');
  const revoked = mock.method(URL, 'revokeObjectURL', () => {});
  let cleanup;
  let delay;
  mock.method(window, 'setTimeout', (callback, ms) => {
    cleanup = callback;
    delay = ms;
    return 1;
  });
  navigator.share = mock.fn(async () => {});
  navigator.canShare = () => true;
  const file = await exportReport(report(), log);
  assert.equal(created.mock.calls[0].arguments[0], file);
  assert.equal(clicks.mock.calls.length, 1);
  assert.equal(document.querySelector('a[download]'), null);
  assert.equal(navigator.share.mock.calls.length, 0);
  assert.equal(revoked.mock.calls.length, 0);
  assert.ok(delay >= 30000);
  cleanup();
  assert.equal(revoked.mock.calls[0].arguments[0], 'blob:test-pdf');
});

test('sharing uses the prepared file immediately and cancellation never triggers a download', async () => {
  const file = new File(['%PDF-test'], 'TBM.pdf', { type: 'application/pdf' });
  navigator.canShare = () => true;
  navigator.share = mock.fn(async () => {});
  assert.equal(canShareReport(file), true);
  const shared = shareReport(file);
  assert.equal(
    navigator.share.mock.calls.length,
    1,
    'called before any asynchronous generation',
  );
  assert.equal(await shared, true);
  navigator.share = mock.fn(async () => {
    throw new DOMException('cancelled', 'AbortError');
  });
  assert.equal(await shareReport(file), false);
  navigator.share = async () => {
    throw new DOMException('not allowed', 'NotAllowedError');
  };
  await assert.rejects(shareReport(file), /not allowed/);
  navigator.canShare = () => {
    throw new Error('unsupported API');
  };
  assert.equal(canShareReport(file), false);
});

test('render failures surface a useful error and never create a download', async () => {
  render.mock.mockImplementation(async () => {
    throw new Error('canvas failed');
  });
  const created = mock.method(URL, 'createObjectURL', () => 'blob:unexpected');
  await assert.rejects(exportReport(report(), log), /PDF를 만들지 못했습니다/);
  assert.equal(created.mock.calls.length, 0);
  assert.equal(document.querySelector('[data-pdf-paper]'), null);
});
