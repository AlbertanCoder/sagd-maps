const V = 'sagd-beta-1';
const FILES = ['./', 'index.html', 'app.js', '../data.bin', 'manifest.webmanifest', '../vendor/maplibre-gl.js', '../vendor/maplibre-gl.css', '../icons/icon-180.png', '../icons/icon-192.png', '../icons/icon-512.png'];
self.addEventListener('install', e => { e.waitUntil(caches.open(V).then(c => c.addAll(FILES)).then(() => self.skipWaiting())); });
// only clear old beta caches; the main app's cache belongs to the main app
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('sagd-beta') && k !== V).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (u.origin !== location.origin || e.request.method !== 'GET') return; // satellite tiles and road downloads go straight to the network
  e.respondWith(fetch(e.request).then(r => { if (r.ok) { const c = r.clone(); caches.open(V).then(ca => ca.put(e.request, c)); } return r; })
    .catch(() => caches.match(e.request, { ignoreSearch: true }).then(r => r || caches.match('index.html'))));
});
