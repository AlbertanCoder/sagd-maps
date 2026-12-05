const V = 'sagd-beta-13';
const FILES = ['./', 'index.html', 'app.js', 'fonts/ns/0-255.pbf', '../data.bin', 'manifest.webmanifest', '../vendor/maplibre-gl.js', '../vendor/maplibre-gl.css', '../icons/icon-180.png', '../icons/icon-192.png', '../icons/icon-512.png'];
const WAIT_MS = 2500; // how long to give the network before using the saved copy (a weak signal can hang for a minute)
let slowUntil = 0;
// GitHub Pages tells phones to reuse a file for 10 minutes. Always ask the server (cheap when nothing changed),
// so an update is never installed from, or shown as, the previous version's leftovers.
const fresh = r => fetch(r && r.mode === 'navigate' ? r.url : r, { cache: 'no-cache' });
self.addEventListener('install', e => { e.waitUntil(caches.open(V).then(c => Promise.all(FILES.map(f => fresh(f).then(r => { if (!r.ok) throw new Error(f + ' ' + r.status); return c.put(f, r); })))).then(() => self.skipWaiting())); });
// only clear old beta caches; the main app's cache belongs to the main app
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('sagd-beta') && k !== V).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
// a reply is only worth keeping if it is OK and, for the map file, really is the map file (starts with SGD1)
async function good(req, r) {
  if (!r || !r.ok) return false;
  if (!/\/data\.bin$/.test(new URL(req.url).pathname)) return true;
  try { const b = new Uint8Array(await r.clone().arrayBuffer()); return b.length > 64 && b[0] === 83 && b[1] === 71 && b[2] === 68 && b[3] === 49; } catch (x) { return false; }
}
async function answer(e) {
  const req = e.request;
  const cached = await caches.match(req, { ignoreSearch: true });
  const net = fresh(req).then(async r => {
    if (!(await good(req, r))) return cached ? null : r;          // bad reply: prefer the saved copy if there is one
    const c = r.clone(); caches.open(V).then(ca => ca.put(req, c)).catch(() => {});
    return r;
  }).catch(() => null);
  if (!cached) {                                                  // nothing saved yet: the network is the only option
    const r = await net; if (r) return r;
    if (req.mode === 'navigate') { const page = await caches.match('index.html'); if (page) return page; }
    return Response.error();
  }
  e.waitUntil(net);                                               // let a slow download finish and refresh the saved copy
  if (Date.now() < slowUntil) return cached;                      // the signal just proved slow: don't make every file wait again
  const first = await Promise.race([net, new Promise(res => setTimeout(() => res('slow'), WAIT_MS))]);
  if (first === 'slow') slowUntil = Date.now() + 30000;
  return first && first !== 'slow' ? first : cached;
}
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (u.origin !== location.origin || e.request.method !== 'GET') return; // satellite tiles and road downloads go straight to the network
  e.respondWith(answer(e));
});
