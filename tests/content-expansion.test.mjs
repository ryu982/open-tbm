import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEFAULT_CONTENT,
  cloneContentItem,
  getDefaultContentResponses,
} from '../lib/content.ts';
import { CONTENT_EXPANSION } from '../lib/content-expansion.ts';
import {
  mergeContentLibrary,
  normalizeContentItem,
  createContentSnapshot,
} from '../lib/storage.ts';

test('expanded content is distinct, editable, attributable and starts unanswered', () => {
  assert.equal(DEFAULT_CONTENT.length, 34);
  assert.equal(
    CONTENT_EXPANSION.filter((c) => c.category === '교육').length,
    3,
  );
  assert.equal(
    CONTENT_EXPANSION.filter((c) => c.category === 'TBM 주제').length,
    12,
  );
  for (const key of ['id', 'title', 'summary']) {
    assert.equal(
      new Set(DEFAULT_CONTENT.map((c) => c[key])).size,
      DEFAULT_CONTENT.length,
      key,
    );
  }
  for (const item of CONTENT_EXPANSION) {
    assert.ok(item.sourceTitle && item.sourceOrg);
    if (item.category === '교육')
      assert.equal(new URL(item.sourceUrl).hostname, 'www.kosha.or.kr');
    else assert.match(item.sourceTitle, /제공 PDF .*인쇄면/);
    assert.equal(item.guide.length, 3);
    const normalized = normalizeContentItem(cloneContentItem(item));
    assert.ok(normalized, item.id);
    assert.equal(normalized.title, item.title);
    assert.equal(
      new Set(item.fields.map((f) => f.id)).size,
      item.fields.length,
    );
    assert.equal(item.fields.filter((f) => f.required).length, 3);
    for (const value of Object.values(getDefaultContentResponses(item)))
      assert.ok(value === null || value === '');
    assert.deepEqual(createContentSnapshot(item).guide, item.guide);
  }
});

test('upgrading defaults retains edits, hidden cards, custom collisions and historical snapshots', () => {
  const builtin = DEFAULT_CONTENT.find((c) => c.id === 'r1');
  const historical = createContentSnapshot(builtin);
  const before = JSON.stringify(historical);
  const custom = {
    ...cloneContentItem(CONTENT_EXPANSION[0]),
    title: '사업장 자체 교육',
    origin: 'custom',
  };
  const state = {
    schemaVersion: 1,
    overrides: {
      r1: {
        ...cloneContentItem(builtin),
        title: '사용자가 고친 점검',
        guide: [{ title: '현장', items: ['사용자 지침'] }],
      },
    },
    hiddenDefaultIds: ['t1', 'industry-food-cold'],
    customItems: [custom],
  };
  const stateBefore = JSON.stringify(state);
  const merged = mergeContentLibrary(DEFAULT_CONTENT, state);
  assert.equal(merged.find((c) => c.id === 'r1').title, '사용자가 고친 점검');
  assert.ok(
    !merged.some((c) => c.id === 't1' || c.id === 'industry-food-cold'),
  );
  assert.ok(merged.some((c) => c.id === 'industry-food-mixer'));
  assert.ok(merged.some((c) => c.title === custom.title && c.id !== custom.id));
  assert.equal(new Set(merged.map((c) => c.id)).size, merged.length);
  assert.equal(JSON.stringify(state), stateBefore);
  merged.find((c) => c.id === 'r1').guide[0].items.push('선택 후 편집');
  assert.equal(JSON.stringify(historical), before);
  assert.equal(JSON.stringify(state), stateBefore);
});

test('seasonal heat and cold cards cite official sources and fix no thresholds', () => {
  for (const id of ['season-heat', 'season-cold']) {
    const item = DEFAULT_CONTENT.find((c) => c.id === id);
    assert.ok(item, id);
    assert.equal(item.sourceOrg, '고용노동부');
    assert.match(new URL(item.sourceUrl).hostname, /^www\.(moel|korea)\.(go\.)?kr$/);
    const text = [item.summary, ...item.guide.flatMap((g) => g.items)].join(' ');
    assert.doesNotMatch(text, /\d+\s*(℃|도|분|시간)/, 'numbers belong to the cited source');
    assert.equal(item.fields.filter((f) => f.required).length, 3);
    assert.ok(normalizeContentItem(cloneContentItem(item)));
    for (const value of Object.values(getDefaultContentResponses(item)))
      assert.ok(value === null || value === '');
  }
});

