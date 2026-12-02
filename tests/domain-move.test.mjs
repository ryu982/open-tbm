import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import {
  movedAppOrigin,
  moveReadiness,
  parseMovedAppHosts,
} from '../lib/domain-move.ts';

test('only a configured retired address points to its new origin', () => {
  const hosts = parseMovedAppHosts(
    ' TBM.example = https://app.tbm.example , old.example=https://new.example',
  );
  assert.equal(movedAppOrigin('tbm.example', hosts), 'https://app.tbm.example');
  assert.equal(movedAppOrigin('TBM.EXAMPLE', hosts), 'https://app.tbm.example');
  assert.equal(movedAppOrigin('old.example', hosts), 'https://new.example');
  for (const host of ['app.tbm.example', 'legacy.example.test', 'www.tbm.example', 'localhost'])
    assert.equal(movedAppOrigin(host, hosts), null, host);
});

test('no address is retired unless the build sets one', () => {
  assert.equal(parseMovedAppHosts(undefined).size, 0);
  assert.equal(parseMovedAppHosts('').size, 0);
  assert.equal(movedAppOrigin('tbm.example'), null);
});

test('a retired address accepts only a bare HTTPS origin as its target', () => {
  for (const target of [
    'http://app.tbm.example',
    'https://app.tbm.example/',
    'https://app.tbm.example/path',
    'https://user:pass@app.tbm.example',
    'javascript:alert(1)',
    'app.tbm.example',
    '',
  ])
    assert.equal(parseMovedAppHosts(`tbm.example=${target}`).size, 0, target);
  assert.equal(parseMovedAppHosts('=https://app.tbm.example').size, 0);
  assert.equal(parseMovedAppHosts('tbm.example').size, 0);
});

test('moving is ready only after a sync with nothing left to send', () => {
  const readiness = (state, pending = 0, extra = {}) =>
    moveReadiness({
      signedIn: true,
      offlineVault: false,
      status: { state, pending },
      ...extra,
    });
  assert.equal(readiness('synced'), 'ready');
  assert.equal(readiness('synced', 2), 'pending');
  for (const state of ['error', 'conflict', 'offline'])
    assert.equal(readiness(state), 'pending', state);
  for (const state of ['idle', 'saving', 'syncing'])
    assert.equal(readiness(state), 'checking', state);
  assert.equal(readiness('synced', 0, { signedIn: false }), 'signed-out');
  assert.equal(readiness('synced', 0, { offlineVault: true }), 'offline-vault');
});

test('the retire worker removes app caches, unregisters and reloads open pages', async () => {
  const listeners = new Map();
  const deleted = [];
  const navigated = [];
  let skipped = false;
  let unregistered = false;
  runInNewContext(
    readFileSync(new URL('../public/sw-retire.js', import.meta.url), 'utf8'),
    {
      self: {
        addEventListener: (type, listener) => listeners.set(type, listener),
        skipWaiting: async () => {
          skipped = true;
        },
        registration: {
          unregister: async () => {
            unregistered = true;
            return true;
          },
        },
        clients: {
          matchAll: async () => [
            { url: 'https://tbm.example/', navigate: async (url) => navigated.push(url) },
            { url: 'https://tbm.example/about', navigate: async () => { throw new Error('gone'); } },
          ],
        },
      },
      caches: {
        keys: async () => ['tbm-runtime-v6', 'tbm-runtime-v7', 'landing-cache'],
        delete: async (key) => deleted.push(key),
      },
    },
  );
  assert.deepEqual([...listeners.keys()].sort(), ['activate', 'install']);
  listeners.get('install')();
  assert.ok(skipped);
  let work;
  listeners.get('activate')({ waitUntil: (promise) => (work = promise) });
  await work;
  assert.deepEqual(deleted, ['tbm-runtime-v6', 'tbm-runtime-v7']);
  assert.ok(unregistered);
  assert.deepEqual(navigated, ['https://tbm.example/']);
});
