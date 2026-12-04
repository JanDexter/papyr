/**
 * Same-origin offline Service Worker for Papyr Open Core (#3).
 *
 * Strictly same-origin, zero third-party calls, no eval:
 * - Hashed `/assets/*` bundles (JS, CSS, fonts, papyr-core WASM, pdf.worker)
 *   use cache-first so repeat visits and offline launches are instantaneous.
 * - App shell navigations (`/`, `index.html`, `/s`) use network-first with
 *   offline cache fallback so upgrades take effect immediately when online
 *   while still opening offline when the server is unreachable.
 * - `/texlive/*` is bypassed here because PackageResolver caches it in
 *   IndexedDB keyed by manifest version (avoids double storage).
 */

const CACHE_NAME = 'papyr-shell-v1';

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(['/', '/index.html']))
      .catch(() => {})
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Never intercept relay WebSockets, health/metrics, source tarballs, or
  // TeX tree files (already cached by PackageResolver in IndexedDB).
  if (
    url.pathname.startsWith('/rooms/') ||
    url.pathname.startsWith('/texlive/') ||
    url.pathname.startsWith('/source/') ||
    url.pathname === '/healthz' ||
    url.pathname === '/metrics' ||
    url.pathname === '/sw.js'
  ) {
    return;
  }

  // Immutable Vite-hashed assets: cache-first.
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const hit = await cache.match(req);
        if (hit) return hit;
        const res = await fetch(req);
        if (res.ok) cache.put(req, res.clone()).catch(() => {});
        return res;
      }),
    );
    return;
  }

  // App shell / HTML navigations: network-first, fall back to cached shell offline.
  if (req.mode === 'navigate' || url.pathname === '/' || url.pathname === '/index.html') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put('/index.html', copy)).catch(() => {});
          }
          return res;
        })
        .catch(async () => {
          const cache = await caches.open(CACHE_NAME);
          return (await cache.match('/index.html')) || (await cache.match('/')) || Response.error();
        }),
    );
  }
});
