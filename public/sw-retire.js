// Retires the TBM app worker on an address that no longer serves the app
// (the old address once it serves the landing page; see lib/domain-move.ts). Serve this
// file as that address's /sw.js: browsers re-check /sw.js on each visit,
// install this version, and it deletes the app caches and unregisters itself.
// It has no fetch handler, so every request goes straight to the network.
self.addEventListener('install', () => self.skipWaiting());

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key.startsWith('tbm-runtime-'))
          .map((key) => caches.delete(key)),
      );
      await self.registration.unregister();
      // Open pages may show the old worker's cached app shell; reload them so
      // they get the current page from the network.
      const windows = await self.clients.matchAll({ type: 'window' });
      await Promise.all(
        windows.map((client) =>
          client.navigate(client.url).catch(() => undefined),
        ),
      );
    })(),
  );
});
