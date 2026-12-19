// Divinity service worker: makes the app installable. The page itself is always fetched fresh when online,
// so new versions show up right away (no stuck old copy); the cache is only the offline fallback.
const V = 'divinity-v1';
self.addEventListener('install', (e) => { self.skipWaiting(); e.waitUntil(caches.open(V).then((c) => c.addAll(['./icon-192.png', './icon-512.png'])).catch(() => {})); });
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== V).map((k) => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', (e) => {
  const r = e.request, u = new URL(r.url);
  if (r.method !== 'GET' || u.origin !== location.origin || u.pathname.startsWith('/api/')) return;
  e.respondWith(fetch(r).then((res) => { if (res.ok) { const copy = res.clone(); caches.open(V).then((c) => c.put(r, copy)).catch(() => {}); } return res; }).catch(() => caches.match(r).then((m) => m || caches.match('./'))));
});
