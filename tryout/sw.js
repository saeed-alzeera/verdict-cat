// Offline copy of the Spin app only (scope: /tryout/). Network first, so updates show up.
const CACHE = 'tryout-spin-v1';
self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.add('/tryout/')).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', e => {
  if (e.request.mode !== 'navigate') return;
  e.respondWith(fetch(e.request).then(res => {
    if (res.ok) {
      const copy = res.clone();
      e.waitUntil(caches.open(CACHE).then(c => c.put('/tryout/', copy)));
    }
    return res;
  }).catch(() => caches.match('/tryout/')));
});
