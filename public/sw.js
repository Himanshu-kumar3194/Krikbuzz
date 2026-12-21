/* Service worker: offline app shell + last-known scorecard, and wicket push notifications. */
const VERSION = 'kb-v2';
const SHELL = ['/', '/index.html', '/styles.css', '/app.js', '/manifest.webmanifest', '/icons/icon.svg', '/icons/icon-192.png'];
const STATE_URL = '/api/matches/demo';

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;
  if (url.pathname === '/ws') return;

  // Scorecard + other read APIs: network first, fall back to the last copy so the scorecard works offline.
  if (url.pathname.startsWith('/api/')) {
    if (url.pathname !== STATE_URL && !url.pathname.endsWith('/leaderboard')) return;
    e.respondWith(fetch(req).then((res) => {
      if (res.ok) { const copy = res.clone(); caches.open(VERSION).then((c) => c.put(req, copy)); }
      return res;
    }).catch(() => caches.match(req).then((hit) => {
      if (!hit) return new Response(JSON.stringify({ error: 'offline', message: 'You are offline' }), { status: 503, headers: { 'content-type': 'application/json' } });
      const h = new Headers(hit.headers); h.set('x-kb-offline', '1');          // tell the page this is a saved copy
      return hit.blob().then((b) => new Response(b, { status: 200, headers: h }));
    })));
    return;
  }

  // App shell: stale-while-revalidate.
  e.respondWith(caches.match(req, { ignoreSearch: true }).then((hit) => {
    const net = fetch(req).then((res) => { if (res.ok) { const copy = res.clone(); caches.open(VERSION).then((c) => c.put(req, copy)); } return res; }).catch(() => hit);
    return hit || net;
  }));
});

self.addEventListener('push', (e) => {
  let data = { title: 'WICKET!', body: 'A wicket has fallen.' };
  try { data = { ...data, ...e.data.json() }; } catch { /* default */ }
  e.waitUntil(self.registration.showNotification(data.title, { body: data.body, tag: 'wicket', icon: '/icons/icon-192.png', badge: '/icons/icon-192.png', data: { url: '/' } }));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window' }).then((list) => (list.length ? list[0].focus() : self.clients.openWindow('/'))));
});
