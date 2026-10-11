import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const source = readFileSync(
  new URL('../public/sw.js', import.meta.url),
  'utf8',
);
function worker({
  offline = false,
  cached,
  pendingCache = false,
  unavailableCache = false,
  responseHeaders = {},
  networkDelay = 0,
} = {}) {
  const listeners = new Map();
  const writes = [];
  const deleted = [];
  const background = [];
  let fetches = 0;
  runInNewContext(source, {
    URL,
    Response,
    // Scale the worker's timers down so timeout paths run quickly.
    setTimeout: (callback, ms) => setTimeout(callback, ms / 100),
    clearTimeout,
    self: {
      location: new URL('https://tbm.example/sw.js'),
      addEventListener: (type, listener) => listeners.set(type, listener),
      skipWaiting: async () => {},
      clients: { claim: async () => {} },
    },
    fetch: async () => {
      fetches++;
      if (networkDelay)
        await new Promise((resolve) => setTimeout(resolve, networkDelay));
      if (offline) throw new Error('offline');
      return new Response('current asset', { headers: responseHeaders });
    },
    caches: {
      keys: async () => ['tbm-runtime-v4', 'tbm-runtime-v5', 'tbm-runtime-v6', 'unrelated-cache'],
      delete: async (key) => {
        deleted.push(key);
        return true;
      },
      open: async () => {
        if (pendingCache) return new Promise(() => {});
        if (unavailableCache) throw new Error('Cache unavailable');
        return {
          put: async (request, response) => writes.push(await response.text()),
          addAll: async () => {},
        };
      },
      match: async () => (cached ? new Response(cached) : undefined),
    },
  });
  return {
    deleted,
    writes,
    flush: () => Promise.all(background),
    get fetches() {
      return fetches;
    },
    activate: async () => {
      let promise = Promise.resolve();
      listeners.get('activate')({
        waitUntil: (p) => {
          promise = p;
        },
      });
      await promise;
    },
    request: async (path, destination = 'script') => {
      let response;
      listeners.get('fetch')({
        request: {
          method: 'GET',
          url: new URL(path, 'https://tbm.example').href,
          destination,
          mode: destination === 'document' ? 'navigate' : 'cors',
          headers: new Headers(),
        },
        respondWith: (p) => {
          response = p;
        },
        waitUntil: (p) => background.push(p),
      });
      return response;
    },
  };
}

test('online CSS uses the current response even when older CSS is cached', async () => {
  const sw = worker({ cached: 'old stylesheet' });
  assert.equal(
    await (await sw.request('/assets/styles.css', 'style')).text(),
    'current asset',
  );
  assert.equal(sw.fetches, 1);
  await sw.flush();
  assert.deepEqual(sw.writes, ['current asset']);
});
test(
  'slow cache storage does not block a successful page or script load',
  { timeout: 1000 },
  async () => {
    const sw = worker({ pendingCache: true });
    assert.equal(
      await (await sw.request('/assets/app.js')).text(),
      'current asset',
    );
    assert.equal(
      await (await sw.request('/', 'document')).text(),
      'current asset',
    );
  },
);
test('unavailable cache storage does not replace fresh assets with stale ones', async () => {
  const sw = worker({ unavailableCache: true, cached: 'stale asset' });
  assert.equal(
    await (await sw.request('/assets/app.js')).text(),
    'current asset',
  );
  await sw.flush();
});
test('offline runtime assets remain available', async () => {
  const sw = worker({ offline: true, cached: 'offline bundle' });
  assert.equal(
    await (await sw.request('/assets/app.js')).text(),
    'offline bundle',
  );
});
test('uncached offline assets return 503 instead of the app HTML', async () => {
  const sw = worker({ offline: true });
  const response = await sw.request('/assets/app.js');
  assert.equal(response.status, 503);
  assert.equal(await response.text(), '');
});
test('offline navigation can fall back to cached HTML', async () => {
  const sw = worker({ offline: true, cached: '<main>TBM</main>' });
  assert.equal(
    await (await sw.request('/', 'document')).text(),
    '<main>TBM</main>',
  );
});
test('a slow cold start opens from cached HTML and refreshes it in the background', async () => {
  const sw = worker({ cached: '<main>지난 방문</main>', networkDelay: 200 });
  const started = Date.now();
  assert.equal(
    await (await sw.request('/', 'document')).text(),
    '<main>지난 방문</main>',
  );
  assert.ok(Date.now() - started < 150, 'did not wait for the slow network');
  await sw.flush();
  assert.deepEqual(sw.writes, ['current asset']);
});

test('a slow network with no cached HTML still waits for the page', async () => {
  const sw = worker({ networkDelay: 60 });
  assert.equal(await (await sw.request('/', 'document')).text(), 'current asset');
});

test('Vite clients, source CSS and dependency modules bypass runtime caching', async () => {
  const sw = worker({ cached: 'stale dev file' });
  for (const path of [
    '/@vite/client',
    '/@id/react',
    '/@fs/tmp/app.tsx',
    '/app/globals.css',
    '/node_modules/.vite/deps/react.js',
    '/@react-refresh',
  ]) {
    assert.equal(await sw.request(path), undefined, path);
  }
  assert.equal(sw.fetches, 0);
});
test('cache migration preserves unrelated application caches', async () => {
  const sw = worker();
  await sw.activate();
  assert.deepEqual(sw.deleted, ['tbm-runtime-v4', 'tbm-runtime-v5', 'tbm-runtime-v6']);
});

test('authentication and record API requests never use runtime caching', async () => {
  const sw = worker({ cached: 'stale private data' });
  for (const path of ['/api', '/api/v1/me', '/api/v1/objects/file.js', '/api/v1/auth/otp/request']) {
    assert.equal(await sw.request(path, 'document'), undefined, path);
    assert.equal(await sw.request(path, 'script'), undefined, path);
  }
  assert.equal(sw.fetches, 0);
  assert.deepEqual(sw.writes, []);
});

test('private and no-store responses never enter runtime cache', async () => {
  for (const directive of ['no-store', 'private, max-age=0']) {
    const sw = worker({ responseHeaders: { 'cache-control': directive } });
    assert.equal(await (await sw.request('/assets/private.js')).text(), 'current asset');
    await sw.flush();
    assert.deepEqual(sw.writes, []);
  }
});

test('worker participation pages bypass cached HTML even when offline',async()=>{
  const sw=worker({offline:true,cached:'private participation content'});
  for(const path of ['/participate','/participate/','/participate/expired'])assert.equal(await sw.request(path,'document'),undefined);
  assert.equal(sw.fetches,0);assert.deepEqual(sw.writes,[]);
});
