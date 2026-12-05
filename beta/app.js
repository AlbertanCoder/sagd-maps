/* SAGD Maps (beta) — personal GPS map. All map data is encrypted in ../data.bin and unlocked on the phone.
   Beta adds: real roads from OpenStreetMap (downloaded on the phone), roads learned from your drives,
   and turn-by-turn directions at real junctions. Road data stays on the phone (IndexedDB). */
(() => {
'use strict';
const $ = id => document.getElementById(id);
const LS = {
  get(k, d) { try { const v = localStorage.getItem('sagd.' + k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem('sagd.' + k, JSON.stringify(v)); } catch (e) {} },
  del(k) { try { localStorage.removeItem('sagd.' + k); } catch (e) {} }
};
const TEST = /^(localhost|127\.0\.0\.1)$/.test(location.hostname) || LS.get('test', false);   // test hooks stay off on the real site
/* bigger on-phone storage for road data (IndexedDB); falls back to nothing if the browser blocks it */
const IDB = (() => {
  let dbp = null;
  const open = () => dbp || (dbp = new Promise((res, rej) => { try { const r = indexedDB.open('sagd', 1); r.onupgradeneeded = () => r.result.createObjectStore('kv'); r.onsuccess = () => { const db = r.result; db.onclose = db.onversionchange = () => { dbp = null; try { db.close(); } catch (e) {} }; res(db); }; r.onerror = () => rej(r.error); r.onblocked = () => rej(new Error('blocked')); } catch (e) { rej(e); } }));
  const once = (mode, fn) => open().then(db => new Promise((res, rej) => { const t = db.transaction('kv', mode), q = fn(t.objectStore('kv')); t.oncomplete = () => res(q.result); t.onerror = () => rej(t.error || new Error('storage error')); t.onabort = () => rej(t.error || new Error('storage full or save rolled back')); }));
  // iOS can drop the database connection while the app is in the background: open a fresh one and try once more
  const run = (mode, fn) => once(mode, fn).catch(() => { dbp = null; return once(mode, fn); });
  return {
    get: k => run('readonly', s => s.get(k)).catch(() => undefined),
    set: (k, v) => run('readwrite', s => s.put(v, k)).catch(e => { dbp = null; noteErr('save', e); }),
    del: k => run('readwrite', s => s.delete(k)).catch(() => {})
  };
})();
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const TYPE = { eaa: 'Assembly area', mp: 'Muster point', pad: 'Well pad', hub: 'Hub', fac: 'Facility', other: 'Site', saved: 'Saved spot', pin: 'Dropped pin' };

/* ---------- stop iOS page zoom (map pinch still works) ---------- */
['gesturestart', 'gesturechange', 'gestureend'].forEach(n => document.addEventListener(n, e => e.preventDefault(), { passive: false }));
document.addEventListener('touchmove', e => { if (e.touches.length > 1 && !e.target.closest('#map')) e.preventDefault(); }, { passive: false });

/* ---------- service worker ---------- */
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});

/* ---------- theme ---------- */
function applyTheme() {
  const t = LS.get('theme', 'auto'), h = new Date().getHours();
  const dark = t === 'dark' || (t === 'auto' && ((window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches) || h >= 17 || h < 8));
  const was = document.documentElement.classList.contains('dark');
  document.documentElement.classList.toggle('dark', dark);
  if (was !== dark && onTheme) onTheme();          // the drawn map follows the theme (night map)
}
let onTheme = null;
applyTheme(); setInterval(applyTheme, 60000);

/* ---------- unlock / decrypt ---------- */
const b64 = { enc: u8 => btoa(String.fromCharCode(...u8)), dec: s => Uint8Array.from(atob(s), c => c.charCodeAt(0)) };
const norm = s => s.toLowerCase().replace(/[^a-z0-9]/g, '');
async function fetchBin() {
  const r = await fetch('../data.bin', { cache: 'no-cache' }).catch(() => fetch('../data.bin'));
  if (!r.ok) throw new Error('data');
  return new Uint8Array(await r.arrayBuffer());
}
async function deriveRaw(pass, salt, iters) {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(norm(pass)), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: iters }, base, 256));
}
async function decrypt(buf, raw) {
  const iv = buf.slice(24, 36), ct = buf.slice(36);
  const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
  const pt = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct));
  const n = new DataView(pt.buffer).getUint32(0);
  const gz = pt.slice(4, 4 + n), img = pt.slice(4 + n);
  const ds = new Blob([gz]).stream().pipeThrough(new DecompressionStream('gzip'));
  const data = JSON.parse(await new Response(ds).text());
  return { data, img: URL.createObjectURL(new Blob([img], { type: 'image/jpeg' })) };
}
function header(buf) {
  const magic = String.fromCharCode(...buf.slice(0, 4));
  if (magic !== 'SGD1') throw new Error('bad file');
  return { iters: new DataView(buf.buffer, buf.byteOffset).getUint32(4), salt: buf.slice(8, 24) };
}
async function unlock() {
  let buf, h, damaged = false;
  try { buf = await fetchBin(); h = header(buf); } catch (e) { $('lockE').textContent = 'Could not load map data. Open once with signal or wifi.'; return; }
  const saved = LS.get('key', null), salt = b64.enc(h.salt);
  if (saved) {
    try { const res = await decrypt(buf, b64.dec(saved)); LS.set('keySalt', salt); return boot(res); }
    catch (e) {
      // same map file as the key was made for, but it won't open: the download is damaged. Keep the key and say so.
      if (LS.get('keySalt', null) === salt) damaged = true;
      else { LS.del('key'); LS.del('keySalt'); }   // a new map file: the old key no longer fits
    }
  }
  $('lock').classList.remove('hide'); $('pass').focus();
  if (damaged) $('lockE').textContent = "The map file didn't download properly. Close the app and try again with signal.";
  $('lockF').onsubmit = async ev => {
    ev.preventDefault();
    const p = $('pass').value; if (!norm(p)) return;
    $('lockGo').textContent = 'Unlocking…'; $('lockE').textContent = '';
    try {
      const raw = await deriveRaw(p, h.salt, h.iters);
      const res = await decrypt(buf, raw);
      LS.set('key', b64.enc(raw)); LS.set('keySalt', salt); boot(res);
    } catch (e) { $('lockE').textContent = "That passcode didn't work. Check the words and try again."; }
    $('lockGo').textContent = 'Unlock';
  };
}

/* ---------- geometry helpers ---------- */
let LAT0 = 0, KX = 111320, KY = 110540, LNG0 = 0;
const P = (lat, lng) => [(lng - LNG0) * KX, (lat - LAT0) * KY];
const UNP = (x, y) => [LAT0 + y / KY, LNG0 + x / KX];
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
function bearing(lat1, lng1, lat2, lng2) {
  const r = Math.PI / 180, y = Math.sin((lng2 - lng1) * r) * Math.cos(lat2 * r);
  const x = Math.cos(lat1 * r) * Math.sin(lat2 * r) - Math.sin(lat1 * r) * Math.cos(lat2 * r) * Math.cos((lng2 - lng1) * r);
  return (Math.atan2(y, x) / r + 360) % 360;
}
const CARD = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
const card = b => CARD[Math.round(b / 45) % 8];
const fmtD = m => m == null || !isFinite(m) ? '—' : m < 1000 ? (Math.round(m / 10) * 10) + ' m' : (m / 1000).toFixed(m < 10000 ? 1 : 0) + ' km';
const fmtT = m => { const min = m / (LS.get('speed', 30) * 1000 / 60); return min < 1 ? '<1 min' : Math.ceil(min) + ' min'; };
const fmtS = sec => { const min = sec / 60; return min < 1 ? '<1 min' : min < 60 ? Math.ceil(min) + ' min' : `${Math.floor(min / 60)} h ${Math.round(min % 60)} min`; };
const arrow = b => `<svg class="dir" viewBox="0 0 24 24" style="transform:rotate(${Math.round(b)}deg)"><path d="M12 2l6 18-6-4-6 4z" fill="currentColor"/></svg>`;

/* ---------- road graph + routing ---------- */
let RG, RG_OLD = null, RG_REAL = null, roadMode = 'old';
/* segment grid: cells of C metres holding [owner, segment] pairs; used for the routing graph and for matching drives */
function gridAdd(grid, C, p, q, code) {
  const x0 = Math.floor(Math.min(p[0], q[0]) / C), x1 = Math.floor(Math.max(p[0], q[0]) / C);
  const y0 = Math.floor(Math.min(p[1], q[1]) / C), y1 = Math.floor(Math.max(p[1], q[1]) / C);
  for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) { const k = x + ',' + y; let a = grid.get(k); if (!a) grid.set(k, a = []); a.push(code); }
}
function projSeg(xy, p, q) {
  const dx = q[0] - p[0], dy = q[1] - p[1], L2 = dx * dx + dy * dy;
  let t = L2 ? ((xy[0] - p[0]) * dx + (xy[1] - p[1]) * dy) / L2 : 0; t = Math.max(0, Math.min(1, t));
  const pt = [p[0] + t * dx, p[1] + t * dy]; return { t, pt, d: dist(xy, pt) };
}
/* nearest segment in a grid. segXY(code) -> [p, q]; skip(code) -> true to ignore */
function gridNear(grid, C, xy, maxR, segXY, skip) {
  const cx = Math.floor(xy[0] / C), cy = Math.floor(xy[1] / C);
  let best = null;
  for (let r = 0; r * C <= maxR + C; r++) {
    for (let x = cx - r; x <= cx + r; x++) for (let y = cy - r; y <= cy + r; y++) {
      if (Math.max(Math.abs(x - cx), Math.abs(y - cy)) !== r) continue;
      const a = grid.get(x + ',' + y); if (!a) continue;
      for (const code of a) {
        if (skip && skip(code)) continue;
        const [p, q] = segXY(code), h = projSeg(xy, p, q);
        if (h.d <= maxR && (!best || h.d < best.d)) best = { code, t: h.t, pt: h.pt, d: h.d };
      }
    }
    if (best && best.d < r * C) break;
  }
  return best;
}
/* routing graph from nodes [[lat,lng]] and edges {a, b, ll, f, src, name, drv} */
function buildRG(nodes, edges) {
  const N = nodes.length, nodeXY = nodes.map(p => P(p[0], p[1]));
  const E = edges.map(e => {
    const xy = e.ll.map(p => P(p[0], p[1]));
    const cum = [0]; for (let i = 1; i < xy.length; i++) cum.push(cum[i - 1] + dist(xy[i - 1], xy[i]));
    return { a: e.a, b: e.b, ll: e.ll, xy, cum, len: cum[cum.length - 1] || 0.01, f: e.f || 1, src: e.src, name: e.name || '', hc: e.hc || 'rd', drv: !!e.drv, ow: e.ow || 0, sp: e.sp || 0 };
  });
  const adj = Array.from({ length: N }, () => []);
  E.forEach((e, i) => { adj[e.a].push(i); if (e.b !== e.a) adj[e.b].push(i); });
  const C = 250, grid = new Map();
  E.forEach((e, ei) => { for (let s = 0; s < e.xy.length - 1; s++) gridAdd(grid, C, e.xy[s], e.xy[s + 1], ei * 65536 + s); });
  let km = 0; E.forEach(e => km += e.len / 1000);
  return { N, nodeXY, E, adj, grid, C, km };
}
/* the original hand-traced roads that ship inside data.bin */
function buildGraph(roads) {
  RG_OLD = buildRG(roads.nodes, roads.edges.map(([a, b, L, w, mid]) => ({ a, b, ll: [roads.nodes[a], ...mid, roads.nodes[b]], f: L > 0 ? Math.max(1, w / L) : 1, src: 'old' })));
  RG = RG_OLD;
}
function snap(xy, maxR = 6000, G = RG) {
  const { grid, C, E } = G;
  const h = gridNear(grid, C, xy, maxR, code => { const e = E[Math.floor(code / 65536)], s = code % 65536; return [e.xy[s], e.xy[s + 1]]; });
  if (!h) return null;
  const ei = Math.floor(h.code / 65536), s = h.code % 65536, e = E[ei];
  return { ei, s, t: h.t, d: h.d, pt: h.pt, along: e.cum[s] + h.t * (e.cum[s + 1] - e.cum[s]) };
}

/* ---------- real roads: OpenStreetMap + roads learned from your drives ---------- */
let osm = null, tracks = [], roadErr = '';
const HWF = { motorway: 1, trunk: 1, primary: 1, secondary: 1, tertiary: 1, unclassified: 1, residential: 1.05, service: 1.15, track: 1.25 };
/* A "track" in OpenStreetMap can be a real lease road or a bush cutline. Until you have driven it, it costs 4x its length,
   so it is only used when there is no proper road, and the directions warn you. */
const TRACK_PEN = 4;
/* speeds (km/h) for roads OUTSIDE the site that carry no posted speed in OpenStreetMap; roads on site use your site speed setting */
const OFFSITE = { unclassified: 70, road: 60, residential: 40, living_street: 20, service: 30, track: 25 };
/* never driven on: closed to vehicles, or only there in winter (ice and winter roads), or a river ford */
const noGo = w => w.a === 'no' || !!w.x || SKIP_HW.test(w.h);
const hcOf = h => /^(motorway|trunk|primary|secondary)(_link)?$/.test(h) ? 'hw' : /^(tertiary|unclassified|residential|road|living_street)(_link)?$/.test(h) ? 'rd' : h === 'service' ? 'sv' : 'tk';   // how a road is drawn
const SPD = { motorway: 100, trunk: 90, primary: 80, secondary: 70, tertiary: 60, motorway_link: 60, trunk_link: 60, primary_link: 50, secondary_link: 50, tertiary_link: 40 };   // km/h for the ETA; other roads use your speed setting
const keyLL = p => p[0].toFixed(7) + ',' + p[1].toFixed(7);
function simplify(xy, tol) {
  if (xy.length < 3) return xy.slice();
  const keep = new Uint8Array(xy.length); keep[0] = keep[xy.length - 1] = 1;
  const stack = [[0, xy.length - 1]];
  while (stack.length) {
    const [i, j] = stack.pop(); let md = 0, mi = -1;
    for (let k = i + 1; k < j; k++) { const d = projSeg(xy[k], xy[i], xy[j]).d; if (d > md) { md = d; mi = k; } }
    if (mi > 0 && md > tol) { keep[mi] = 1; stack.push([i, mi], [mi, j]); }
  }
  return xy.filter((_, k) => keep[k]);
}
const MATCH_M = 22, NEWROAD_M = 60, JOIN_M = 10, GAP_M = 150;
function buildRealGraph() {
  // tidy the downloaded roads first: no repeated points, no zero-length roads, no exact duplicates
  const polys = [], seenWay = new Set(), sb = D0 ? siteBox() : null;
  for (const w of (osm ? osm.ways : [])) {
    if (noGo(w)) continue;
    const ll = []; for (const q of w.p) { const l = ll[ll.length - 1]; if (!l || l[0] !== q[0] || l[1] !== q[1]) ll.push(q); }
    if (ll.length < 2) continue;
    const mid = ll[ll.length >> 1], off = !!sb && !inBox(sb, mid[0], mid[1]), trk = hcOf(w.h) === 'tk';
    const ks = ll.map(keyLL), k1 = ks.join(';'); if (seenWay.has(k1) || seenWay.has(ks.reverse().join(';'))) continue; seenWay.add(k1);
    polys.push({ ll, src: 'osm', name: w.n, hc: hcOf(w.h), ow: w.o || 0, sp: w.ms >= 10 && w.ms <= 130 ? w.ms : SPD[w.h] || (off ? OFFSITE[w.h] || 0 : 0), f0: HWF[w.h] || 1.2, f: (HWF[w.h] || 1.2) * (trk ? TRACK_PEN : 1) * (w.tt === 'grade5' ? 2 : w.tt === 'grade4' ? 1.5 : 1), iv: [], ins: [], pre: null, post: null });
  }
  const C = 100, grid = new Map();
  const index = pi => { const pl = polys[pi]; pl.xy = pl.ll.map(q => P(q[0], q[1])); pl.cum = [0]; for (let s = 0; s < pl.xy.length - 1; s++) { pl.cum.push(pl.cum[s] + dist(pl.xy[s], pl.xy[s + 1])); gridAdd(grid, C, pl.xy[s], pl.xy[s + 1], pi * 65536 + s); } };
  polys.forEach((_, i) => index(i));
  const segXY = code => { const pl = polys[Math.floor(code / 65536)], s = code % 65536; return [pl.xy[s], pl.xy[s + 1]]; };
  const near = (xy, maxR, skipPi) => { const h = gridNear(grid, C, xy, maxR, segXY, skipPi == null ? null : code => Math.floor(code / 65536) === skipPi); if (!h) return null; return { pi: Math.floor(h.code / 65536), s: h.code % 65536, t: h.t, pt: h.pt, d: h.d }; };
  // 1. OSM roads that stop just short of another road ("almost junctions") get joined to it, once
  const cnt = new Map(); polys.forEach(pl => pl.ll.forEach(q => { const k = keyLL(q); cnt.set(k, (cnt.get(k) || 0) + 1); }));
  const linked = new Set();
  polys.forEach((pl, pi) => {
    for (const end of [0, 1]) {
      const q = end ? pl.ll[pl.ll.length - 1] : pl.ll[0]; if (cnt.get(keyLL(q)) > 1) continue;
      const h = near(end ? pl.xy[pl.xy.length - 1] : pl.xy[0], JOIN_M, pi); if (!h) continue;
      const o = polys[h.pi], L = o.cum[h.s + 1] - o.cum[h.s]; let tgt;
      if (h.t * L < 0.5) tgt = o.ll[h.s]; else if ((1 - h.t) * L < 0.5) tgt = o.ll[h.s + 1];      // lands on a corner of the other road: use that corner
      else { tgt = h.d < 0.05 ? q : UNP(h.pt[0], h.pt[1]); o.ins.push([h.s, h.t, tgt]); }             // lands mid-way: add a point there
      const ka = keyLL(q), kb = keyLL(tgt); if (ka === kb) continue;
      const lk = ka < kb ? ka + '|' + kb : kb + '|' + ka; if (linked.has(lk)) continue; linked.add(lk);   // two ends facing each other: one link, not two
      if (end) pl.post = tgt; else pl.pre = tgt;
    }
  });
  // 2. drives: the stretch between GPS points on a known road is marked driven; runs off every known road become new roads
  const cover = (pl, a, b) => {      // mark metres a..b along a road as driven; returns how many of them are newly covered
    if (pl.src !== 'osm') return 0;
    a = Math.max(0, a); b = Math.min(pl.cum[pl.cum.length - 1], b); if (b <= a) return 0;
    let ov = 0, na = a, nb = b; const keep = [];
    for (const [x, y] of pl.iv) { ov += Math.max(0, Math.min(b, y) - Math.max(a, x)); if (y < a - 1 || x > b + 1) keep.push([x, y]); else { na = Math.min(na, x); nb = Math.max(nb, y); } }
    keep.push([na, nb]); pl.iv = keep; return Math.max(0, b - a - ov);
  };
  const alongOf = h => { const pl = polys[h.pi]; return pl.cum[h.s] + h.t * (pl.cum[h.s + 1] - pl.cum[h.s]); };
  let drvNewKm = 0;
  const learn = xy => {
    const hit = xy.map(q => near(q, MATCH_M)); let gain = 0;
    hit.forEach((h, i) => {
      if (!h) return; const a = alongOf(h), n = hit[i + 1];
      if (n && n.pi === h.pi) { const b = alongOf(n); if (Math.abs(b - a) <= 3 * dist(xy[i], xy[i + 1]) + 30) { gain += cover(polys[h.pi], Math.min(a, b) - 8, Math.max(a, b) + 8); return; } }
      gain += cover(polys[h.pi], a - 8, a + 8);
    });
    let i = 0;
    while (i < xy.length) {
      if (hit[i]) { i++; continue; }
      let j = i; while (j < xy.length && !hit[j]) j++;
      const a = i > 0 ? hit[i - 1] : null; let z = j < xy.length ? hit[j] : null;
      let line = xy.slice(i, j); if (a) line.unshift(a.pt); if (z) line.push(z.pt);
      // in and back out the same way (a pad road): keep one copy, ending at the far point
      let m = 0, md = 0; line.forEach((q, k) => { const dd = dist(q, line[0]); if (dd > md) { md = dd; m = k; } });
      if (m > 0 && m < line.length - 1) {
        const first = line.slice(0, m + 1), back = line.slice(m + 1);
        let close = 0; for (const q of back) { let b = Infinity; for (let k = 0; k < first.length - 1; k++) b = Math.min(b, projSeg(q, first[k], first[k + 1]).d); if (b <= MATCH_M) close++; }
        if (close >= 0.7 * back.length) { line = first; z = null; }
      }
      let L = 0; for (let k = 1; k < line.length; k++) L += dist(line[k - 1], line[k]);
      if (L >= NEWROAD_M && line.length >= 2) {
        const ll = simplify(line, 4).map(q => UNP(q[0], q[1]));
        if (a) polys[a.pi].ins.push([a.s, a.t, ll[0]]);
        if (z) polys[z.pi].ins.push([z.s, z.t, ll[ll.length - 1]]);
        polys.push({ ll, src: 'drv', name: '', hc: 'rd', ow: 0, f: 1.05, iv: [], ins: [], pre: null, post: null }); index(polys.length - 1);
        drvNewKm += L / 1000; gain += L;
      }
      i = j;
    }
    return gain;
  };
  // newest drive first, so an older drive only counts if it still adds something (the rest get pruned)
  const order = tracks.map((_, i) => i).sort((u, v) => (tracks[v].t || 0) - (tracks[u].t || 0));
  for (const ti of order) {
    const tr = tracks[ti]; let gain = 0;
    if (tr.p && tr.p.length >= 2) {
      const all = tr.p.map(q => P(q[0], q[1]));
      // never join across a jump: a GPS gap must not become a straight-line road
      let st = 0; for (let i = 1; i <= all.length; i++) if (i === all.length || dist(all[i - 1], all[i]) > GAP_M) { if (i - st >= 2) gain += learn(all.slice(st, i)); st = i; }
    }
    tr.u = gain >= 30;
  }
  // 3. put join points into the roads they join, and split each road where "driven" starts and stops
  const brk = new Set();
  const fin = polys.map(pl => {
    const tot = pl.cum[pl.cum.length - 1], ins = pl.ins.slice(); let iv = [];
    if (pl.src === 'osm' && pl.iv.length) {
      pl.iv.sort((u, v) => u[0] - v[0]);
      for (const [x0, y0] of pl.iv) { const x = x0 < 40 ? 0 : x0, y = y0 > tot - 40 ? tot : y0, l = iv[iv.length - 1]; if (l && x - l[1] < 40) l[1] = Math.max(l[1], y); else iv.push([x, y]); }
      iv = iv.filter(([x, y]) => y - x >= 25);
      for (const [x, y] of iv) for (const v of [x, y]) {
        if (v <= 0 || v >= tot) continue;
        let sg = 0; while (sg < pl.cum.length - 2 && pl.cum[sg + 1] <= v) sg++;
        const L = pl.cum[sg + 1] - pl.cum[sg], t = L ? (v - pl.cum[sg]) / L : 0;
        if (t * L < 1 || (1 - t) * L < 1) { brk.add(keyLL(pl.ll[t * L < 1 ? sg : sg + 1])); continue; }
        const q = UNP(pl.xy[sg][0] + (pl.xy[sg + 1][0] - pl.xy[sg][0]) * t, pl.xy[sg][1] + (pl.xy[sg + 1][1] - pl.xy[sg][1]) * t);
        ins.push([sg, t, q]); brk.add(keyLL(q));
      }
    }
    ins.sort((u, v) => u[0] - v[0] || u[1] - v[1]);
    const out = [], al = []; let k = 0;            // al = metres along the original road for each output point
    if (pl.pre) { out.push(pl.pre); al.push(-1); }
    for (let sg = 0; sg < pl.ll.length; sg++) {
      out.push(pl.ll[sg]); al.push(pl.cum[sg]);
      while (k < ins.length && ins[k][0] === sg) { out.push(ins[k][2]); al.push(pl.cum[sg] + ins[k][1] * (pl.cum[sg + 1] - pl.cum[sg])); k++; }
    }
    if (pl.post) { out.push(pl.post); al.push(tot + 1); }
    const sd = []; for (let i = 0; i < out.length - 1; i++) { const m = (al[i] + al[i + 1]) / 2; sd.push(pl.src === 'drv' || iv.some(([x, y]) => m >= x && m <= y) ? 1 : 0); }
    return { ll: out, sd, src: pl.src, name: pl.name, hc: pl.hc, f: pl.f, f0: pl.f0, ow: pl.ow, sp: pl.sp || 0 };
  });
  // 4. junctions = points shared by roads; split every road at them
  const c2 = new Map(); fin.forEach(pl => { let pk = null; pl.ll.forEach(q => { const k = keyLL(q); if (k === pk) return; pk = k; c2.set(k, (c2.get(k) || 0) + 1); }); });
  const nodeId = new Map(), nodes = [], edges = [];
  const nid = q => { const k = keyLL(q); let id = nodeId.get(k); if (id === undefined) { id = nodes.length; nodes.push(q); nodeId.set(k, id); } return id; };
  let drvKm = 0;
  for (const pl of fin) {
    let st = 0;
    for (let i = 1; i < pl.ll.length; i++) {
      const k = keyLL(pl.ll[i]);
      if (i < pl.ll.length - 1 && c2.get(k) < 2 && !brk.has(k)) continue;
      let tl = 0, dl = 0;
      for (let sg = st; sg < i; sg++) { const l = dist(P(pl.ll[sg][0], pl.ll[sg][1]), P(pl.ll[sg + 1][0], pl.ll[sg + 1][1])); tl += l; if (pl.sd[sg]) dl += l; }
      const a = nid(pl.ll[st]), b = nid(pl.ll[i]);
      if (a === b && tl < 0.5) { st = i; continue; }   // zero-length scrap
      const drv = pl.src === 'drv' || (tl > 0 && dl / tl >= 0.5);
      if (drv && pl.src === 'osm') drvKm += tl / 1000;
      edges.push({ a, b, ll: pl.ll.slice(st, i + 1), f: drv && pl.src === 'osm' ? (pl.f0 || pl.f) * 0.85 : pl.f, src: pl.src, name: pl.name, hc: pl.hc, drv, ow: pl.ow, sp: pl.sp });
      st = i;
    }
  }
  const g = buildRG(nodes, edges);
  g.osmWays = osm ? osm.ways.length : 0; g.drvKm = drvKm; g.newKm = drvNewKm; g.osmKm = 0; g.E.forEach(e => { if (e.src === 'osm') g.osmKm += e.len / 1000; });
  return g;
}
/* drop saved drives that no longer add anything (the same road driven again), so storage and rebuild time stay small */
function pruneTracks() {
  const keep = tracks.filter(t => t.u !== false); if (keep.length === tracks.length) return;
  tracks = keep; saveTracks();
}
const saveTracks = () => IDB.set('tracks', tracks.map(({ t, p }) => ({ t, p })));
function chooseMode() {
  const pref = LS.get('roadSrc', 'auto');
  if (!RG_REAL || !RG_REAL.E.length) return 'old';
  if (pref === 'real' || pref === 'old') return pref;
  return RG_REAL.km >= 0.4 * (RG_OLD ? RG_OLD.km : 0) ? 'real' : 'old';
}
/* real roads are in true GPS coordinates; the alignment correction only moves the dot on the old site-map photo */
const meXY = f => roadMode === 'real' && f.txy ? f.txy : f.xy;
function rebuildRoads() {
  try { RG_REAL = buildRealGraph(); } catch (e) { noteErr('roads', e); RG_REAL = null; }
  roadMode = chooseMode(); RG = roadMode === 'real' ? RG_REAL : RG_OLD;
  pts.forEach(p => { p.sn = snap(p.xy); });
  [sel, navTarget].forEach(p => { if (p && !pts.includes(p)) p.sn = snap(p.xy); });   // a dropped pin is not in the list
  if (me) { try { me.sn = snap(meXY(me), me.inside ? 6000 : 1500); lastD = me.sn ? dijkstra(me.sn) : null; } catch (e) { noteErr('route', e); } }
  drawRoads(); renderNear(); if (sel) renderCard(); if (navTarget) updateNav(); renderRoadPanel();
}
function drawRoads() {
  if (!ready) return;
  const f = [];
  if (RG_REAL) for (const e of RG_REAL.E) f.push({ type: 'Feature', properties: { k: e.drv ? 'drv' : 'osm', c: e.hc || 'rd' }, geometry: { type: 'LineString', coordinates: e.ll.map(p => [p[1], p[0]]) } });
  src('roads').setData(fc(f));
  // road names are written along the whole road as OpenStreetMap has it (not the short pieces between junctions)
  const stamp = osm ? osm.t : 0;
  if (drawRoads.names !== stamp) {
    drawRoads.names = stamp; const nm = [];
    for (const w of (osm ? osm.ways : [])) { const n = cleanName(w.n); if (n) nm.push({ type: 'Feature', properties: { n, c: hcOf(w.h) }, geometry: { type: 'LineString', coordinates: w.p.map(q => [q[1], q[0]]) } }); }
    src('rnames').setData(fc(nm));
  }
  applyLayer();
}
const cleanName = n => String(n || '').replace(/[^\x20-\xff]/g, '').trim().slice(0, 40);   // the label font that ships with the app covers these letters

/* map detail for the drawn map (pad outlines, water, buildings, runway): public OpenStreetMap data.
   Best effort: it comes after the roads, in its own download, and a failure here never touches the roads. */
let osmx = null;
function drawAreas() {
  if (!ready) return;
  src('areas').setData(fc((osmx ? osmx.f : []).map(a => ({ type: 'Feature', properties: { k: a.k }, geometry: a.k === 'rwy' ? { type: 'LineString', coordinates: a.p.map(q => [q[1], q[0]]) } : { type: 'Polygon', coordinates: [a.p.map(q => [q[1], q[0]])] } }))));
}
async function downloadDetail() {
  if (downloadDetail.busy || !navigator.onLine || !D0) return; downloadDetail.busy = true;
  const b = roundBox(siteBox()), bx = `(${b.s.toFixed(2)},${b.w.toFixed(2)},${b.n.toFixed(2)},${b.e.toFixed(2)})`;
  const q = `[out:json][timeout:60];(way["natural"="water"]${bx};way["landuse"~"^(industrial|quarry|basin|reservoir)$"]${bx};way["man_made"~"^(wellsite|works)$"]${bx};way["building"]${bx};way["aeroway"~"^(runway|taxiway)$"]${bx};);out tags geom;`;
  try {
    for (const url of OVERPASS) {
      try {
        const ac = new AbortController(), to = setTimeout(() => ac.abort(), 50000);
        const r = await fetch(url, { method: 'POST', body: 'data=' + encodeURIComponent(q), headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: ac.signal });
        clearTimeout(to); if (!r.ok) continue;
        const j = await r.json(), f = []; if (j.remark && /error|timed out|timeout|out of memory/i.test(j.remark)) continue;
        for (const el of j.elements || []) {
          if (el.type !== 'way' || !Array.isArray(el.geometry) || f.length >= 4000) continue;
          const t = el.tags || {}, k = t.aeroway ? 'rwy' : (t.natural === 'water' || /^(basin|reservoir)$/.test(t.landuse || '')) ? 'water' : t.building ? 'bld' : (t.landuse || t.man_made) ? 'ind' : '';
          if (!k) continue;
          const p = el.geometry.filter(g => g && isFinite(g.lat) && isFinite(g.lon)).slice(0, 600).map(g => [+g.lat.toFixed(5), +g.lon.toFixed(5)]);
          if (k === 'rwy' ? p.length < 2 : (p.length < 4 || p[0][0] !== p[p.length - 1][0] || p[0][1] !== p[p.length - 1][1])) continue;   // areas must be closed shapes
          f.push({ k, p });
        }
        osmx = { v: 1, t: Date.now(), f }; drawAreas(); IDB.set('osmx', osmx);
        return true;
      } catch (e) { /* try the next server */ }
    }
    return false;
  } finally { downloadDetail.busy = false; }
}

/* download roads from OpenStreetMap (public data) straight to this phone */
const OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter', 'https://overpass.private.coffee/api/interpreter'];
const SKIP_HW = /^(footway|path|cycleway|steps|bridleway|pedestrian|corridor|proposed|abandoned|disused|razed|platform|elevator|raceway|bus_stop|via_ferrata|construction|services|rest_area|busway|bus_guideway|escape|emergency_bay)$/;
function siteBox() {
  const o = D0.meta.overlay, xs = o.map(c => c[0]), ys = o.map(c => c[1]);
  return { w: Math.min(...xs) - 0.03, e: Math.max(...xs) + 0.03, s: Math.min(...ys) - 0.02, n: Math.max(...ys) + 0.02 };
}
/* the site box widened to take in places saved outside it (camp, the gate). Places over 150 km away are ignored. */
let AREA = null;
function areaBox() {
  if (AREA) return AREA;
  const b = siteBox(); b.wide = false;
  for (const q of pts) {
    if (q.type !== 'saved' || !isFinite(q.lat) || !isFinite(q.lng) || Math.hypot(q.xy[0], q.xy[1]) > 150000) continue;
    if (q.lng - 0.02 < b.w) { b.w = q.lng - 0.02; b.wide = true; } if (q.lng + 0.02 > b.e) { b.e = q.lng + 0.02; b.wide = true; }
    if (q.lat - 0.015 < b.s) { b.s = q.lat - 0.015; b.wide = true; } if (q.lat + 0.015 > b.n) { b.n = q.lat + 0.015; b.wide = true; }
  }
  // roads between the site and a far place swing well outside a tight box around the two ends (a highway can dip 10 km south).
  // Take a margin of a quarter of the span, at least about 11 km, so the connecting road is downloaded too.
  if (b.wide) { const py = Math.max(0.1, 0.25 * (b.n - b.s)), px = Math.max(0.18, 0.25 * (b.e - b.w)); b.s -= py; b.n += py; b.w -= px; b.e += px; }
  return AREA = b;
}
const inBox = (b, lat, lng) => lng > b.w && lng < b.e && lat > b.s && lat < b.n;
const covers = (big, b) => !!big && big.w <= b.w && big.e >= b.e && big.s <= b.s && big.n >= b.n;
/* roads need (re)downloading when there are none, they are in the old format, or a saved place lies outside what was downloaded */
const roadsStale = () => !osm || osm.v !== 3 || !covers(osm.box, roundBox(areaBox()));
function areaChanged() {
  AREA = null; if (!D0) return;
  try { if (map) map.setMaxBounds(mapBounds()); } catch (e) {}
  if (roadsStale()) { if (navigator.onLine) downloadRoads(false); else toast('Roads to that place will download next time you have signal.', 4000); }
}
function mapBounds() {
  const m = D0.meta.bounds, a = areaBox();
  // room to zoom right out and see the region (about 1.5 degrees each way), still fenced so you cannot get lost on the other side of the world
  return [[Math.max(-180, Math.min(m[0][0], a.w) - 2.6), Math.max(-85, Math.min(m[0][1], a.s) - 1.5)], [Math.min(180, Math.max(m[1][0], a.e) + 2.6), Math.min(85, Math.max(m[1][1], a.n) + 1.5)]];
}
/* what goes to the road server: the box rounded outward to 0.01° (about 1 km), so the exact map extent is not sent */
const roundBox = b => ({ w: Math.floor(b.w * 100) / 100, s: Math.floor(b.s * 100) / 100, e: Math.ceil(b.e * 100) / 100, n: Math.ceil(b.n * 100) / 100 });
const oneWay = t => t.oneway === 'no' ? 0 : (t.oneway === '-1' || t.oneway === 'reverse') ? -1 : (t.oneway === 'yes' || t.oneway === 'true' || t.oneway === '1' || t.junction === 'roundabout' || t.highway === 'motorway') ? 1 : 0;
async function downloadRoads(manual) {
  if (downloadRoads.busy) return; downloadRoads.busy = true; renderRoadPanel();
  // every road inside the site; outside it (the way to camp) only real roads, not bush tracks and trails
  const bx = b => `(${b.s.toFixed(2)},${b.w.toFixed(2)},${b.n.toFixed(2)},${b.e.toFixed(2)})`;
  const b = roundBox(siteBox()), a = roundBox(areaBox()), wide = areaBox().wide;
  const q = wide ? `[out:json][timeout:120];(way["highway"]${bx(b)};way["highway"~"^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|service|road|living_street)(_link)?$"]${bx(a)};);out tags geom;`
    : `[out:json][timeout:90];way["highway"]${bx(b)};out tags geom;`;
  let err = '';
  try {
    for (const url of OVERPASS) {
      try {
        const ac = new AbortController(), to = setTimeout(() => ac.abort(), wide ? 110000 : 75000);
        const r = await fetch(url, { method: 'POST', body: 'data=' + encodeURIComponent(q), headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: ac.signal });
        clearTimeout(to);
        if (!r.ok) { err = 'server said ' + r.status; continue; }
        const j = await r.json(), ways = [];
        // the server reports its own timeouts as a normal reply with a "remark": that is a failure, not "no roads"
        if (j.remark && /error|timed out|timeout|out of memory/i.test(j.remark)) { err = 'server too busy'; continue; }
        for (const el of j.elements || []) {
          if (el.type !== 'way' || !Array.isArray(el.geometry)) continue;
          const t = el.tags || {}; if (!t.highway || SKIP_HW.test(t.highway) || t.area === 'yes') continue;
          const p = el.geometry.filter(g => g && isFinite(g.lat) && isFinite(g.lon)).map(g => [+g.lat.toFixed(6), +g.lon.toFixed(6)]);
          if (p.length >= 2) ways.push({ h: t.highway, n: t.name || t.ref || '', a: (t.motor_vehicle || t.vehicle || t.access) === 'no' ? 'no' : (t.access || ''), x: (t.winter_road === 'yes' || t.ice_road === 'yes' || t.seasonal === 'winter' || t.ford === 'yes') ? 1 : 0, tt: t.tracktype || '', o: oneWay(t), ms: /^\d+$/.test(t.maxspeed || '') ? +t.maxspeed : 0, p });
        }
        if (!ways.length) {     // nothing came back: never replace roads already on the phone with nothing, and try again next time
          roadErr = osm && osm.ways.length ? 'server returned no roads; kept the ones on this phone' : '';
          toast(osm && osm.ways.length ? 'The server returned no roads. Kept the roads already on this phone.' : 'OpenStreetMap returned no roads here. Will try again next time. Your drives will fill them in.', 4000);
          return false;
        }
        osm = { v: 3, t: Date.now(), box: a, ways }; roadErr = '';
        rebuildRoads();           // use the roads right away, even if saving them fails
        IDB.set('osm', osm);
        toast(`Real roads downloaded: ${ways.length} roads from OpenStreetMap`, 4000);
        setTimeout(downloadDetail, 1500);
        return true;
      } catch (e) { err = e.name === 'AbortError' ? 'timed out' : (e.message || 'failed'); }
    }
    roadErr = err || 'failed';
    if (manual) toast('Road download failed (' + roadErr + '). Try again with better signal.', 4000);
    return false;
  } finally { downloadRoads.busy = false; renderRoadPanel(); }
}

/* record roads while driving: GPS trail kept on this phone only */
let rec = null; const recBuf = [];
function recFix(f) {
  if (!LS.get('rec', true) || !f.inside) return;
  const now = f.t;
  recBuf.push({ t: now, xy: f.txy }); while (recBuf.length > 2 && now - recBuf[1].t >= 5000) recBuf.shift();
  let v = (f.speed != null && f.speed >= 0) ? f.speed : null;
  const o = recBuf[0]; if (v == null && now - o.t >= 3000) v = dist(f.txy, o.xy) / ((now - o.t) / 1000);
  if (rec && now - rec.tMove > 90000) endTrack();
  if (rec && now - rec.tFix > 20000) endTrack();       // GPS went quiet (screen locked, no fix): close this piece, never bridge the gap
  if (rec) rec.tFix = now;
  const moving = v != null && v >= 2.5 && f.acc <= 30;
  if (!moving) return;
  const pt = [+f.tlat.toFixed(6), +f.tlng.toFixed(6)];
  if (rec) {
    const last = rec.p[rec.p.length - 1], d = dist(P(last[0], last[1]), f.txy);
    if (d > GAP_M) endTrack();                         // position jumped: same rule
    else { rec.tMove = now; if (d >= 12) { rec.p.push(pt); rec.len += d; } }
  }
  if (!rec) { rec = { p: [pt], t0: now, tMove: now, tFix: now, len: 0, saved: now }; showRec(); return; }
  if (now - rec.saved > 30000) saveCur();
  showRec();
}
function saveCur() { if (rec && rec.p.length > 1) { rec.saved = rec.tFix; IDB.set('cur', { t: rec.t0, p: rec.p }); } }
/* a real drive covers ground: at least 100 m of path and 120 m from corner to corner (GPS wander while parked does neither) */
function trackOK(p) {
  let len = 0, x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, prev = null;
  for (const q of p) { const xy = P(q[0], q[1]); if (prev) len += dist(prev, xy); prev = xy; x0 = Math.min(x0, xy[0]); x1 = Math.max(x1, xy[0]); y0 = Math.min(y0, xy[1]); y1 = Math.max(y1, xy[1]); }
  return len >= 100 && Math.hypot(x1 - x0, y1 - y0) >= 120;
}
function endTrack() {
  const r = rec; rec = null; showRec(); IDB.del('cur');
  if (r && trackOK(r.p)) { tracks.push({ t: r.t0, p: r.p }); rebuildRoads(); pruneTracks(); saveTracks(); }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') saveCur(); });
window.addEventListener('pagehide', saveCur);
function showRec() {
  const el = $('recPill'); if (!el) return;
  el.classList.toggle('hide', !rec);
  if (rec) $('recT').textContent = `Recording road · ${fmtD(rec.len)}`;
}
async function loadRoads() {
  try {
    const [o, t, cur, x] = await Promise.all([IDB.get('osm'), IDB.get('tracks'), IDB.get('cur'), IDB.get('osmx')]);
    if (o && Array.isArray(o.ways)) osm = o;
    if (x && Array.isArray(x.f)) { osmx = x; drawAreas(); }
    if (osm && (!osmx || Date.now() - osmx.t > 30 * 864e5)) setTimeout(downloadDetail, 4000);   // roads already on the phone from an older build: fetch the map detail once
    if (Array.isArray(t)) tracks = t;
    if (cur && cur.p && cur.p.length > 1) { if (trackOK(cur.p)) { tracks.push({ t: cur.t, p: cur.p }); saveTracks(); } IDB.del('cur'); }   // a drive cut off by the app closing
  } catch (e) { noteErr('load roads', e); }
  rebuildRoads(); pruneTracks();
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});   // ask the phone not to clear roads and drives
  if (roadsStale() && navigator.onLine) downloadRoads(false);
}
class Heap { constructor() { this.a = []; } push(k, v) { const a = this.a; a.push([k, v]); let i = a.length - 1; while (i) { const p = (i - 1) >> 1; if (a[p][0] <= a[i][0]) break; [a[p], a[i]] = [a[i], a[p]]; i = p; } }
  pop() { const a = this.a, top = a[0], last = a.pop(); if (a.length) { a[0] = last; let i = 0; for (;;) { const l = 2 * i + 1, r = l + 1; let m = i; if (l < a.length && a[l][0] < a[m][0]) m = l; if (r < a.length && a[r][0] < a[m][0]) m = r; if (m === i) break; [a[m], a[i]] = [a[i], a[m]]; i = m; } } return top; } get size() { return this.a.length; } }
function dijkstra(sn, G = RG) {
  const { N, E, adj } = G, cost = new Float64Array(N).fill(Infinity), real = new Float64Array(N).fill(Infinity), secs = new Float64Array(N), prev = new Int32Array(N).fill(-1);
  const e0 = E[sn.ei], h = new Heap(), U = (+LS.get('speed', 30) || 30) / 3.6;     // your speed setting, m/s
  const tOf = (e, m) => m / (e.sp ? e.sp / 3.6 : U);                              // seconds to drive m metres of this road
  const init = (n, c, r) => { if (c < cost[n]) { cost[n] = c; real[n] = r; secs[n] = tOf(e0, r); prev[n] = -2; h.push(c, n); } };
  // ow: 1 = one-way from a to b, -1 = one-way from b to a, 0 = both ways
  const toA = sn.along, toB = e0.len - sn.along;
  if (e0.ow !== 1) init(e0.a, toA * e0.f, toA);
  if (e0.ow !== -1) init(e0.b, toB * e0.f, toB);
  while (h.size) {
    const [c, u] = h.pop(); if (c > cost[u]) continue;
    for (const ei of adj[u]) {
      const e = E[ei]; if (e.ow && e.a !== e.b && (e.ow === 1 ? e.a !== u : e.b !== u)) continue;   // wrong way down a one-way
      const v = e.a === u ? e.b : e.a, nc = c + e.len * e.f;
      if (nc < cost[v]) { cost[v] = nc; real[v] = real[u] + e.len; secs[v] = secs[u] + tOf(e, e.len); prev[v] = ei; h.push(nc, v); }
    }
  }
  // a loop road starts and ends at the same junction: remember which way round was shorter from here
  return { sn, cost, real, secs, tOf, U, prev, G, loopToB: e0.a === e0.b ? (e0.ow === 1 || (e0.ow !== -1 && toB <= toA)) : null };
}
function routeTo(D, tsn) {
  const { E } = D.G, e = E[tsn.ei], sn = D.sn;
  let best = null;
  if (tsn.ei === sn.ei) { const fwd = tsn.along >= sn.along; if (!e.ow || (e.ow === 1) === fwd) best = { c: Math.abs(tsn.along - sn.along) * e.f, real: Math.abs(tsn.along - sn.along), secs: D.tOf(e, Math.abs(tsn.along - sn.along)), same: true }; }
  // reach the target along its own road from either end (viaB = arriving from the b end), respecting one-way
  for (const [n, part, viaB, ok] of [[e.a, tsn.along, false, e.ow !== -1], [e.b, e.len - tsn.along, true, e.ow !== 1]]) {
    if (!ok) continue;
    const c = D.cost[n] + part * e.f;
    if (isFinite(c) && (!best || c < best.c)) best = { c, real: D.real[n] + part, secs: D.secs[n] + D.tOf(e, part), node: n, same: false, viaB };
  }
  if (!best) return null;
  best.off = sn.d + tsn.d;            // metres of the trip that are not on any road (you to the road + road to the target)
  best.total = best.real + best.off; best.secs += best.off / D.U;
  return best;
}
function partial(e, s, pt, toB) {
  const out = [UNP(pt[0], pt[1])];
  if (toB) for (let i = s + 1; i < e.ll.length; i++) out.push(e.ll[i]);
  else for (let i = s; i >= 0; i--) out.push(e.ll[i]);
  return out;
}
function routeGeom(D, tsn, r, userLL, targetLL, withNodes) {
  const { E } = D.G, sn = D.sn, se = E[sn.ei], te = E[tsn.ei];
  let line; const nodes = [];
  if (r.same) {
    const a = sn.along <= tsn.along;
    line = [UNP(sn.pt[0], sn.pt[1])];
    const lo = Math.min(sn.s, tsn.s), hi = Math.max(sn.s, tsn.s);
    const mid = []; for (let i = lo + 1; i <= hi; i++) mid.push(se.ll[i]);
    line.push(...(a ? mid : mid.reverse())); line.push(UNP(tsn.pt[0], tsn.pt[1]));
  } else {
    // walk back from the target side to the start; each link remembers the edge it came along
    const chain = []; let n = r.node;
    while (D.prev[n] >= 0) { const ei = D.prev[n], e = E[ei], from = e.a === n ? e.b : e.a; chain.push([e.a === from ? e.ll : [...e.ll].reverse(), n, ei]); n = from; }
    line = [...partial(se, sn.s, sn.pt, se.a === se.b ? D.loopToB : n === se.b)];
    const seq = []; for (let i = chain.length - 1; i >= 0; i--) seq.push(chain[i]);
    // node entries: [index in line, node, edge in, edge out]
    nodes.push([line.length - 1, n, sn.ei, seq.length ? seq[0][2] : tsn.ei]);
    seq.forEach((c, k) => { line.push(...c[0].slice(1)); nodes.push([line.length - 1, c[1], c[2], k + 1 < seq.length ? seq[k + 1][2] : tsn.ei]); });
    const endPart = partial(te, tsn.s, tsn.pt, r.viaB).reverse();
    line.push(...endPart.slice(1));
  }
  const coords = [userLL, ...line, targetLL].map(p => [p[1], p[0]]);
  if (!withNodes) return coords;
  const xy0 = P(userLL[0], userLL[1]), xyT = P(targetLL[0], targetLL[1]);
  return { G: D.G, ei0: sn.ei, ei1: tsn.ei, coords, main: coords.slice(1, -1), c0: dist(xy0, P(line[0][0], line[0][1])), c1: dist(P(line[line.length - 1][0], line[line.length - 1][1]), xyT), nodes: nodes.map(([i, n, a, b]) => [i + 1, n, a, b]) };
}
/* ---------- turn-by-turn steps ---------- */
const brgXY = (p, q) => (Math.atan2(q[0] - p[0], q[1] - p[1]) * 180 / Math.PI + 360) % 360;
const wrap = a => ((a % 360) + 540) % 360 - 180;
const CARDW = { N: 'north', NE: 'northeast', E: 'east', SE: 'southeast', S: 'south', SW: 'southwest', W: 'west', NW: 'northwest' };
/* bearing leaving node n along edge ei, measured 25 m out */
function edgeBrg(ei, n, G) {
  const e = G.E[ei], xy = e.a === n ? e.xy : e.xy.slice().reverse();
  let acc = 0, k = 1;
  while (k < xy.length - 1 && acc + dist(xy[k - 1], xy[k]) < 25) { acc += dist(xy[k - 1], xy[k]); k++; }
  return brgXY(xy[0], xy[k]);
}
const shortName = p => p.name.replace(/^Well /, '');
function buildSteps(g, target) {
  const RG = g.G;   // the graph this route was found on (real roads, or the old map as a fallback)
  const xy = g.coords.map(c => P(c[1], c[0])), cum = [0];
  for (let i = 1; i < xy.length; i++) cum.push(cum[i - 1] + dist(xy[i - 1], xy[i]));
  const total = cum[cum.length - 1], roadA = g.c0, roadZ = total - g.c1;
  const at = d => { let i = 1; while (i < cum.length - 1 && cum[i] < d) i++; const s = cum[i] - cum[i - 1] || 1, k = Math.max(0, Math.min(1, (d - cum[i - 1]) / s)); return [xy[i - 1][0] + (xy[i][0] - xy[i - 1][0]) * k, xy[i - 1][1] + (xy[i][1] - xy[i - 1][1]) * k]; };
  const pads = pts.filter(p => p.type === 'pad' || p.type === 'hub' || p.type === 'fac' || p === target);
  // "toward Pad 122": a place the road passes after the turn, not one sitting at the junction itself
  const toward = d => { const here = at(d); for (let s = d + 150; s <= Math.min(roadZ, d + 2500); s += 60) { const q = at(s); for (const p of pads) if (dist(q, p.xy) < 120 && dist(here, p.xy) > 250) return shortName(p); } return ''; };
  const steps = [];
  if (g.c0 > 60) steps.push({ d: 0, icon: 'walk', off: true, len0: g.c0, text: `Get to the road, ${fmtD(g.c0)} ${CARDW[card(brgXY(xy[0], xy[1]))]}` });
  const first = g.nodes.length ? RG.E[g.nodes[0][2]] : null;
  // driving the other way (missed a turn): say so, instead of calling a turn that is now behind you
  const hb = brgXY(at(roadA), at(Math.min(roadZ, roadA + 40))), hb0 = brgXY(at(roadA), at(Math.min(roadZ, roadA + 12)));
  const back = !!me && me.course != null && me.speed > 3 && g.c0 < 40 && roadZ - roadA > 15 && Math.abs(wrap(hb0 - me.course)) > 100;
  steps.push({ d: roadA, icon: back ? 'uturn' : 'straight', head: true, back, text: back ? "Turn around when it's safe" : 'Head ' + CARDW[card(hb)] + (first && first.name ? ` on ${first.name}` : '') });
  for (const [ci, n, inE, outE] of g.nodes) {
    const adj = RG.adj[n]; if (adj.length < 3) continue;
    const d = cum[ci]; if (d < roadA + 5 || d > roadZ - 5) continue;
    const bIn = brgXY(at(Math.max(0, d - 25)), xy[ci]), bOut = brgXY(xy[ci], at(Math.min(total, d + 25))), delta = wrap(bOut - bIn);
    const others = adj.filter(ei => ei !== inE && ei !== outE).map(ei => wrap(edgeBrg(ei, n, RG) - bIn));
    const a = Math.abs(delta); let word = null, side = delta > 0 ? 'right' : 'left';
    // a Y where another branch also carries on roughly ahead: "Keep left/right".
    // Not a fork: my road runs straight on and the other peels off (say nothing), or the other runs straight on and I peel off (say "Slight/Turn").
    const ahead = a <= 55 ? others.filter(o => Math.abs(o) <= 55) : [];
    const passing = a <= 15 && ahead.every(o => Math.abs(o) >= 30), leaving = a >= 30 && ahead.some(o => Math.abs(o) <= 15);
    const fork = passing || leaving ? undefined : ahead.sort((u, v) => Math.abs(u - delta) - Math.abs(v - delta))[0];
    if (a >= 150) word = 'Make a U-turn';
    else if (fork != null) { side = delta < fork ? 'left' : 'right'; word = 'Keep ' + side; }
    else if (a >= 30) word = (a < 55 ? 'Slight ' : a < 140 ? 'Turn ' : 'Sharp ') + side;
    if (!word) continue;
    const nm = RG.E[outE] ? RG.E[outE].name : '', tw = nm ? '' : toward(d);
    steps.push({ d, icon: a >= 150 ? 'uturn' : side, at: RG.nodeXY[n], text: word + (nm ? ` onto ${nm}` : tw ? ` toward ${tw}` : '') });
  }
  if (g.c1 > 60) steps.push({ d: roadZ, icon: 'walk', off: true, text: `Road ends. Last ${fmtD(g.c1)} off the road, ${CARDW[card(brgXY(xy[xy.length - 2], xy[xy.length - 1]))]}` });
  steps.push({ d: total, icon: 'arrive', arrive: true, text: `Arrive at ${target.name}` });
  // any stretch on a bush track you have not driven yet: say so up front
  const onTrack = [g.ei0, g.ei1, ...g.nodes.map(x => x[3])].some(ei => { const e = RG.E[ei]; return e && e.hc === 'tk' && !e.drv; });
  if (onTrack) { const h = steps.find(s => s.head); if (h) h.note = 'Part of this route is a bush track you have not driven. Check it is drivable before you take it.'; }
  steps.forEach((s, i) => { s.len = i + 1 < steps.length ? steps[i + 1].d - s.d : 0; });
  return { steps, total, track: onTrack, startBrg: brgXY(xy[0], at(Math.min(total, 40))) };
}
/* ---------- state ---------- */
let ready = false, D0, map, pts = [], me = null, meMarker, heading = null, follow = 'off', sel = null, navTarget = null, lastD = null, wake = null;
let saved = LS.get('saved', []), assigned = LS.get('assigned', null), offset = LS.get('offset', [0, 0]);
const markers = [];

function toast(msg, ms = 2600) { const t = $('toast'); t.textContent = msg; t.classList.remove('hide'); clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.add('hide'), ms); }
function ask(title, msg, withInput, val = '') {
  return new Promise(res => {
    $('pT').textContent = title; $('pM').textContent = msg; $('pIn').classList.toggle('hide', !withInput); $('pIn').value = val;
    $('prompt').classList.remove('hide'); if (withInput) setTimeout(() => $('pIn').focus(), 50);
    $('pOk').onclick = () => { $('prompt').classList.add('hide'); res(withInput ? $('pIn').value.trim() : true); };
    $('pNo').onclick = () => { $('prompt').classList.add('hide'); res(null); };
  });
}

/* ---------- boot ---------- */
function boot({ data, img }) {
  D0 = data; $('lock').classList.add('hide');
  const c = data.meta.center; LAT0 = c[1]; LNG0 = c[0]; KX = 111320 * Math.cos(LAT0 * Math.PI / 180);
  buildGraph(data.roads);
  pts = data.points.map(p => ({ ...p }));
  saved.forEach(s => pts.push({ ...s, type: 'saved' }));
  pts.forEach(p => { p.xy = P(p.lat, p.lng); p.sn = snap(p.xy); });
  $('callN').textContent = data.meta.emergency; $('callA').href = 'tel:' + data.meta.emergency.replace(/\D/g, '');
  $('mapInfo').innerHTML = `${esc(data.meta.site)} · ${esc(data.meta.mapNote)}.<br>Satellite imagery © Esri, Maxar, Earthstar Geographics. Map tiles: MapLibre.`;
  ['top', 'layb', 'mapT', 'locb', 'sheet'].forEach(id => $(id).classList.remove('hide'));
  initMap(img);
  if (!LS.get('disc', false)) $('disc').classList.remove('hide');
  $('discOk').onclick = () => { LS.set('disc', true); $('disc').classList.add('hide'); startGPS(); if (!startCompass.done) startCompass(); };
  if (LS.get('disc', false)) startGPS();
  renderNear();
  loadRoads();
}

const BG_MAP = '#e8ece3', BG_SAT = '#26302a';
/* road width on the drawn map by zoom and kind (hw highway, rd road, sv service road, tk track); extra = 1 gives the outline */
const RW = extra => { const at = (hw, rd, sv, tk, o) => ['match', ['get', 'c'], 'hw', hw + extra * o, 'rd', rd + extra * o, 'sv', sv + extra * o, tk + extra * o]; return ['interpolate', ['exponential', 1.5], ['zoom'], 9, at(1.8, 0.9, 0.4, 0.4, 1), 13, at(6.5, 4.6, 2.8, 2.2, 2.2), 17, at(20, 15, 10, 8, 3)]; };
function initMap(img) {
  const m = D0.meta, b = m.bounds;
  map = new maplibregl.Map({
    container: 'map', attributionControl: { compact: true },
    style: {
      version: 8, glyphs: location.origin + location.pathname.replace(/[^/]*$/, '') + 'fonts/{fontstack}/{range}.pbf',
      sources: {
        areas: { type: 'geojson', data: fc([]) }, rnames: { type: 'geojson', data: fc([]) },
        sat: { type: 'raster', tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'], tileSize: 256, maxzoom: 18, attribution: 'Imagery © Esri, Maxar, Earthstar Geographics' },
        site: { type: 'image', url: img, coordinates: m.overlay },
        acc: { type: 'geojson', data: fc([]) }, route: { type: 'geojson', data: fc([]) }, routeX: { type: 'geojson', data: fc([]) }, near: { type: 'geojson', data: fc([]) }, roads: { type: 'geojson', data: fc([]) }
      },
      layers: [
        { id: 'bg', type: 'background', paint: { 'background-color': BG_MAP } },
        { id: 'sat', type: 'raster', source: 'sat', layout: { visibility: 'none' } },
        { id: 'site', type: 'raster', source: 'site', paint: { 'raster-fade-duration': 0 } },
        // the drawn map: areas first, then roads (thin outline under a solid fill), highways on top
        { id: 'ar-ind', type: 'fill', source: 'areas', filter: ['==', ['get', 'k'], 'ind'], paint: { 'fill-color': '#e7dfcd', 'fill-outline-color': '#cbbf9f' } },
        { id: 'ar-water', type: 'fill', source: 'areas', filter: ['==', ['get', 'k'], 'water'], paint: { 'fill-color': '#a8d2ee', 'fill-outline-color': '#8fbfe0' } },
        { id: 'ar-bld', type: 'fill', source: 'areas', minzoom: 13, filter: ['==', ['get', 'k'], 'bld'], paint: { 'fill-color': '#cfc9bd', 'fill-outline-color': '#b5ae9f' } },
        { id: 'ar-rwy', type: 'line', source: 'areas', filter: ['==', ['get', 'k'], 'rwy'], layout: { 'line-cap': 'butt' }, paint: { 'line-color': '#c3c5cf', 'line-width': ['interpolate', ['exponential', 1.7], ['zoom'], 10, 1.5, 14, 8, 17, 40] } },
        { id: 'm-case', type: 'line', source: 'roads', filter: ['!=', ['get', 'c'], 'hw'], layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': ['case', ['==', ['get', 'k'], 'drv'], '#5fb3a3', '#a4a9b1'], 'line-width': RW(1) } },
        { id: 'm-hw-case', type: 'line', source: 'roads', filter: ['==', ['get', 'c'], 'hw'], layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#e0a030', 'line-width': RW(1) } },
        { id: 'm-rd', type: 'line', source: 'roads', filter: ['!=', ['get', 'c'], 'hw'], layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#ffffff', 'line-width': RW(0) } },
        { id: 'm-hw', type: 'line', source: 'roads', filter: ['==', ['get', 'c'], 'hw'], layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#fbdc7c', 'line-width': RW(0) } },
        { id: 'acc-f', type: 'fill', source: 'acc', paint: { 'fill-color': '#1a73e8', 'fill-opacity': 0.14 } },
        { id: 'acc-l', type: 'line', source: 'acc', paint: { 'line-color': '#1a73e8', 'line-opacity': 0.5, 'line-width': 1 } },
        { id: 'roads-oc', type: 'line', source: 'roads', filter: ['==', ['get', 'k'], 'osm'], layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#3c4043', 'line-opacity': 0.6, 'line-width': ['interpolate', ['linear'], ['zoom'], 11, 2.4, 16, 5.5] } },
        { id: 'roads-o', type: 'line', source: 'roads', filter: ['==', ['get', 'k'], 'osm'], layout: { 'line-cap': 'butt', 'line-join': 'round' }, paint: { 'line-color': '#ffffff', 'line-opacity': 0.85, 'line-width': ['interpolate', ['linear'], ['zoom'], 11, 1, 16, 3], 'line-dasharray': [2, 1.5] } },
        { id: 'roads-dc', type: 'line', source: 'roads', filter: ['==', ['get', 'k'], 'drv'], layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#0b3d3a', 'line-width': ['interpolate', ['linear'], ['zoom'], 11, 2.6, 16, 7] } },
        { id: 'roads-d', type: 'line', source: 'roads', filter: ['==', ['get', 'k'], 'drv'], layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#19c3a6', 'line-width': ['interpolate', ['linear'], ['zoom'], 11, 1.4, 16, 4] } },
        { id: 'm-name', type: 'symbol', source: 'rnames', minzoom: 11.5, layout: { 'symbol-placement': 'line', 'text-field': ['get', 'n'], 'text-font': ['ns'], 'text-size': ['interpolate', ['linear'], ['zoom'], 12, 11, 16, 14], 'symbol-spacing': 320, 'text-max-angle': 35, 'text-padding': 6, 'text-letter-spacing': 0.02 }, paint: { 'text-color': '#4d5156', 'text-halo-color': '#ffffff', 'text-halo-width': 1.6 } },
        { id: 'near-l', type: 'line', source: 'near', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': ['get', 'c'], 'line-width': 4, 'line-dasharray': [1, 1.6], 'line-opacity': 0.95 } },
        { id: 'route-c', type: 'line', source: 'route', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#fff', 'line-width': 11 } },
        { id: 'route-l', type: 'line', source: 'route', filter: ['!=', ['get', 'k'], 'old'], layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#1a73e8', 'line-width': 7 } },
        { id: 'route-u', type: 'line', source: 'route', filter: ['==', ['get', 'k'], 'old'], layout: { 'line-cap': 'butt', 'line-join': 'round' }, paint: { 'line-color': '#1a73e8', 'line-width': 7, 'line-dasharray': [1.6, 1] } },
        { id: 'routeX-l', type: 'line', source: 'routeX', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#1a73e8', 'line-width': 6, 'line-dasharray': [0.1, 1.8] } }
      ]
    },
    bounds: [[m.overlay[0][0], m.overlay[2][1]], [m.overlay[1][0], m.overlay[0][1]]],
    fitBoundsOptions: { padding: 20 }, maxBounds: mapBounds(), minZoom: 6, maxZoom: SAT_MAXZ,
    pitchWithRotate: false, touchPitch: false, dragRotate: true
  });
  map.touchZoomRotate.enableRotation();
  makeMarkers();
  map.on('zoom', zoomClass); zoomClass();
  map.on('rotate', () => { const br = map.getBearing(); $('cmpb').classList.toggle('hide', Math.abs(br) < 1 && follow !== 'heading'); $('cmpi').style.transform = `rotate(${-br}deg)`; rotateCone(); });
  map.on('dragstart', e => { if (!e.originalEvent) return; updateNav.touched = true; if (follow !== 'off') setFollow('off'); });
  map.on('click', e => { if (aligning) return alignTap(e.lngLat); if (!e.originalEvent || e.originalEvent.target.closest('.maplibregl-marker')) return; closeCard(); });
  // long-press to drop a pin
  let lp = null; const cvs = map.getCanvasContainer();
  cvs.addEventListener('touchstart', ev => { if (ev.touches.length !== 1) return clearTimeout(lp); const t = ev.touches[0], r = cvs.getBoundingClientRect(), x = t.clientX - r.left, y = t.clientY - r.top; lp = setTimeout(() => dropPin(map.unproject([x, y])), 650); }, { passive: true });
  ['touchmove', 'touchend', 'touchcancel'].forEach(n => cvs.addEventListener(n, () => clearTimeout(lp), { passive: true }));
  map.on('contextmenu', e => dropPin(e.lngLat));
  map.on('error', e => { if (e && e.sourceId === 'sat') satFailed(e); });
  map.on('data', e => { if (e && e.sourceId === 'sat' && e.tile) satOK++; });
  setInterval(() => { if (satDown && navigator.onLine) { satDown = false; satFails = 0; applyLayer(); } }, 60000);
  let mvT = 0; map.on('move', () => { const t = Date.now(); if (t - mvT > 90) { mvT = t; declutter(); } }); map.on('moveend', declSoon);
  map.on('load', () => { ready = true; setLayer(LS.get('layer', 'map')); drawMe(); drawRoads(); drawAreas(); renderNear(); if (navTarget) updateNav(true); });
  if (TEST) window.__map = map;
}
const fc = f => ({ type: 'FeatureCollection', features: f });
const src = id => (ready && map && map.getSource(id)) || { setData() {} };
let satFails = 0, satDown = false, satOK = 0, satErr = '';
if (LS.get('layerV', 0) < 3) { LS.set('layer', 'map'); LS.set('layerV', 3); }     // build 7: the drawn map is the main screen
/* what is on screen: the drawn map, satellite pictures, or the site-map photo. Satellite needs signal; without it the drawn map shows instead. */
function effLayer() { const l = LS.get('layer', 'map'); if (l === 'sat') return (navigator.onLine && !satDown) ? 'sat' : 'map'; return l === 'site' ? 'site' : 'map'; }
const SITE_MAXZ = 15.5, SAT_MAXZ = 18.4;
function zoomClass() {
  const z = map.getZoom(), el = map.getContainer();
  el.classList.toggle('z-lo', z < 12.6); el.classList.toggle('z-far', z < 11.3);
  const e = effLayer();
  el.classList.toggle('lbl-off', !(e !== 'site' && LS.get('tLbl', true) && z >= (e === 'map' ? 11.3 : 13)));
  declSoon();
}
/* labels never sit on top of each other: the more important one stays, the others wait until you zoom in.
   Order: the place you tapped, where you are being guided, your assigned point, the nearest assembly area and muster point, saved places, pad names, then the rest. */
function declutter() {
  if (!map || !ready) return;
  const W = innerWidth, H = innerHeight, items = [], nearIds = declutter.near || [];
  for (const p of pts) {
    const el = p.el; if (!el) continue;
    let w = el.offsetWidth; if (!w) continue;                 // hidden by a switch or by zoom
    const pt = map.project([p.lng, p.lat]); if (pt.x < -80 || pt.y < -80 || pt.x > W + 80 || pt.y > H + 80) continue;
    let h = el.offsetHeight, x = pt.x - w / 2, y = pt.y - h / 2;
    if (p.type === 'mp') { y = pt.y; const lb = el.lastChild, lw = lb ? lb.offsetWidth : 0; if (lw) { w = Math.max(w, lw); x = pt.x - w / 2; h = 14 + lb.offsetHeight; } }
    else if (p.type === 'saved') y = pt.y - h;
    const pr = p === sel ? 100 : p === navTarget ? 95 : p.id === assigned ? 90 : nearIds.includes(p.id) ? 80 : p.type === 'saved' ? 70 : p.type === 'mp' ? 40 : p.type === 'eaa' ? 30 : 50;
    items.push({ el, x: x - 2, y: y - 2, w: w + 4, h: h + 4, pr });
  }
  items.sort((a, b) => b.pr - a.pr);
  const kept = [];
  for (const it of items) {
    const hit = kept.some(k => it.x < k.x + k.w && k.x < it.x + it.w && it.y < k.y + k.h && k.y < it.y + it.h);
    if (!hit) kept.push(it); it.el.classList.toggle('clash', hit);
  }
}
function declSoon() { if (declSoon.q) return; declSoon.q = setTimeout(() => { declSoon.q = 0; declutter(); }, 60); }

/* ---------- markers ---------- */
function makeMarkers() {
  markers.forEach(m => m.remove()); markers.length = 0;
  for (const p of pts) {
    let el = document.createElement('div');
    if (p.type === 'eaa') { el.className = 'm-eaa'; el.textContent = p.code; }
    else if (p.type === 'mp') { el.className = 'm-mp'; el.innerHTML = `<div class="tri"></div><div class="lb">${esc(p.code)}</div>`; }
    else if (p.type === 'saved') { el.className = 'm-saved'; el.innerHTML = '<div class="shape"></div>'; }
    else if (p.type === 'pad' && /^Well Pad \S/.test(p.name)) { el.className = 'm-lbl m-pad'; el.innerHTML = `<span class="pfx">Pad </span>${esc(p.name.slice(9))}`; }   // zoomed out, only the number shows
    else { el.className = 'm-lbl' + (p.type === 'pad' ? ' m-pad' : ''); el.textContent = p.name; }
    if (assigned === p.id) el.classList.add('star');
    el.addEventListener('click', ev => { ev.stopPropagation(); select(p); });
    const mk = new maplibregl.Marker({ element: el, anchor: p.type === 'mp' ? 'top' : p.type === 'saved' ? 'bottom' : 'center' }).setLngLat([p.lng, p.lat]).addTo(map);
    p.el = el; markers.push(mk);
  }
  applyToggles();
}
function applyToggles() {
  const el = map.getContainer();
  el.classList.toggle('off-eaa', !LS.get('tEaa', true)); el.classList.toggle('off-mp', !LS.get('tMp', true)); el.classList.toggle('off-saved', !LS.get('tSaved', true));
  zoomClass();
}

/* ---------- layers ---------- */
function setLayer(l, tapped) {
  if (l !== 'sat' && l !== 'site') l = 'map';
  LS.set('layer', l);
  document.querySelectorAll('#laySeg button').forEach(b => b.classList.toggle('on', b.dataset.l === l));
  $('mapTt').textContent = l === 'map' ? 'Satellite' : 'Map';
  applyLayer();
  if (tapped && l === 'sat' && effLayer() !== 'sat') toast('No signal for satellite pictures. Showing the drawn map until it comes back.', 4000);
}
const MAP_LAYERS = ['ar-ind', 'ar-water', 'ar-bld', 'ar-rwy', 'm-case', 'm-hw-case', 'm-rd', 'm-hw'];
/* drawn-map colours, day and night: [layer, paint property, day, night] */
const PAL = [
  ['ar-ind', 'fill-color', '#e7dfcd', '#2e3542'], ['ar-ind', 'fill-outline-color', '#cbbf9f', '#434d5e'],
  ['ar-water', 'fill-color', '#a8d2ee', '#16263b'], ['ar-water', 'fill-outline-color', '#8fbfe0', '#1d3350'],
  ['ar-bld', 'fill-color', '#cfc9bd', '#3a4352'], ['ar-bld', 'fill-outline-color', '#b5ae9f', '#4a5466'],
  ['ar-rwy', 'line-color', '#c3c5cf', '#4a5364'],
  ['m-case', 'line-color', ['case', ['==', ['get', 'k'], 'drv'], '#5fb3a3', '#a4a9b1'], ['case', ['==', ['get', 'k'], 'drv'], '#2f8f80', '#161c25']],
  ['m-rd', 'line-color', '#ffffff', '#566173'], ['m-hw-case', 'line-color', '#e0a030', '#3d3524'], ['m-hw', 'line-color', '#fbdc7c', '#8a7648']
];
const BG_NIGHT = '#222a35';
function applyLayer() {
  if (!ready) return;
  const e = effLayer(), noRoads = !(RG_REAL && RG_REAL.E.length), show = (id, on) => map.getLayer(id) && map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none');
  show('sat', e === 'sat');
  show('site', e === 'site' || (e === 'map' && noRoads));          // no roads on the phone yet: the photo keeps the screen from being empty
  map.setPaintProperty('site', 'raster-opacity', e === 'map' ? 0.7 : 1);
  const night = document.documentElement.classList.contains('dark');
  map.setPaintProperty('bg', 'background-color', e === 'sat' ? BG_SAT : night ? BG_NIGHT : BG_MAP);
  if (e === 'map' && applyLayer.pal !== night) { applyLayer.pal = night; PAL.forEach(([id, prop, day, nt]) => map.setPaintProperty(id, prop, night ? nt : day)); }
  MAP_LAYERS.forEach(id => show(id, e === 'map'));
  const old = e !== 'map' && LS.get('tRoads', true); ['roads-oc', 'roads-o', 'roads-dc', 'roads-d'].forEach(id => show(id, old));
  show('m-name', e !== 'site');
  map.setPaintProperty('m-name', 'text-color', e === 'sat' ? '#ffffff' : night ? '#d5dbe6' : '#4d5156'); map.setPaintProperty('m-name', 'text-halo-color', e === 'sat' ? 'rgba(0,0,0,.75)' : night ? '#1a212b' : '#ffffff');
  const c = map.getContainer(); c.classList.toggle('lay-map', e === 'map'); c.classList.toggle('lay-sat', e === 'sat');
  const mz = e === 'site' ? SITE_MAXZ : SAT_MAXZ; map.setMaxZoom(mz); if (map.getZoom() > mz) map.easeTo({ zoom: mz });
  zoomClass();
}
onTheme = () => applyLayer();
function satFailed(e) {
  satErr = (e && e.error && (e.error.status || e.error.message)) || 'tile error'; satFails++; clearTimeout(satFailed.t); satFailed.t = setTimeout(() => { satFails = 0; }, 15000);
  if (satFails >= 6 && satOK === 0 && !satDown) { satDown = true; if (LS.get('layer', 'map') === 'sat') { applyLayer(); if (!satFailed.told) { satFailed.told = true; toast('No satellite signal. Showing the drawn map until it comes back.', 4000); } } }
}
window.addEventListener('online', () => { satDown = false; satFails = 0; applyLayer(); if (D0 && roadsStale()) downloadRoads(false); });
window.addEventListener('offline', () => applyLayer());
/* ---------- GPS ---------- */
let gpsWatch = null, lastFixT = 0;
function startGPS() {
  if (!('geolocation' in navigator)) return banner('This browser has no GPS access.');
  if (gpsWatch !== null) return;
  gpsWatch = navigator.geolocation.watchPosition(onFix, onGpsErr, { enableHighAccuracy: true, maximumAge: 1000, timeout: 20000 });
}
function onGpsErr(e) {
  lastErr = 'GPS: ' + (e.message || e.code); updDbg();
  if (e.code === 1) banner('Location is off for SAGD Maps. iPhone: Settings › Privacy & Security › Location Services › Safari Websites › While Using, then reopen.');
  else if (!me) banner('Waiting for GPS… step outside or away from steel if it takes long.');
}
let bannerMsg = '';
function banner(msg) { bannerMsg = msg; const b = $('banner'); b.textContent = msg; b.classList.toggle('hide', !msg || !$('nav').classList.contains('hide')); }
let lastErr = '';
function noteErr(where, e) { lastErr = `${where}: ${e && e.message || e}`; try { console.error(lastErr); } catch (x) {} }
function onFix(pos) {
  const c = pos.coords;
  const f = { lat: c.latitude, lng: c.longitude, acc: c.accuracy, course: (c.heading != null && !isNaN(c.heading) && c.speed > 1) ? c.heading : null, speed: c.speed, t: pos.timestamp || Date.now() };
  f.mlat = f.lat + offset[0]; f.mlng = f.lng + offset[1];
  if (me && (f.t - me.t) < 20000) {
    const moved = dist(P(f.mlat, f.mlng), P(me.mlat, me.mlng)), slow = !(f.speed > 1.5);
    if (f.acc > 2 * me.acc && f.acc > 40 && moved < 3 * f.acc) { f.mlat = me.mlat; f.mlng = me.mlng; f.acc = Math.min(f.acc, me.acc * 1.5); }   // ignore a worse fix
    else if (slow && moved < 2 * Math.max(f.acc, 8)) { const k = Math.max(0.25, Math.min(1, me.acc * me.acc / (me.acc * me.acc + f.acc * f.acc))); f.mlat = me.mlat + (f.mlat - me.mlat) * k; f.mlng = me.mlng + (f.mlng - me.mlng) * k; }   // standing still: damp jitter
  }
  f.xy = P(f.mlat, f.mlng);
  f.tlat = f.mlat - offset[0]; f.tlng = f.mlng - offset[1]; f.txy = P(f.tlat, f.tlng);   // true GPS (smoothed), without the alignment shift
  const ext = D0.meta.overlay;
  f.inSite = f.mlng > ext[0][0] - 0.03 && f.mlng < ext[1][0] + 0.03 && f.mlat > ext[2][1] - 0.02 && f.mlat < ext[0][1] + 0.02;   // on the site map
  f.inside = f.inSite || inBox(areaBox(), f.mlat, f.mlng);   // on the site, or on the way to a place you saved (camp)
  let D = null;
  try { f.sn = snap(meXY(f), f.inside ? 6000 : 1500); D = f.sn ? dijkstra(f.sn) : null; } catch (e) { noteErr('route', e); f.sn = null; }
  me = f; lastD = D; lastFixT = Date.now(); fixCount++;
  try { recFix(f); } catch (e) { noteErr('record', e); }
  if (headingFromCourse || heading == null) { if (me.course != null) { heading = me.course; headingFromCourse = true; } }
  banner(me.acc > 50 ? `GPS accuracy is ±${Math.round(me.acc)} m, so your dot may be off. Move into the open if you can.` : '');
  try { drawMe(true); } catch (e) { noteErr('dot', e); }
  try { renderNear(); } catch (e) { noteErr('nearest', e); }
  try { if (sel) renderCard(); if (navTarget) updateNav(); if (!$('sos').classList.contains('hide')) renderSOS(); } catch (e) { noteErr('card', e); }
  try { if (follow !== 'off') followCam(); else if (!onFix.first) { onFix.first = true; if (me.inside) setFollow('follow'); } } catch (e) { noteErr('camera', e); }
  updDbg();
}
let fixCount = 0;
function updDbg() {
  const el = $('gpsDbg'); if (!el) return;
  const lay = `Map: ${LS.get('layer', 'map')} → ${ready ? effLayer() : '?'} · satellite tiles ok ${satOK}, failed ${satFails}${satErr ? ' (' + satErr + ')' : ''}. `;
  el.textContent = lay + (me ? `GPS fixes: ${fixCount} · last ${new Date(me.t).toLocaleTimeString()} · ${me.lat.toFixed(5)}, ${me.lng.toFixed(5)} ±${Math.round(me.acc)} m · speed ${me.speed == null || me.speed < 0 ? 'not reported' : me.speed.toFixed(1) + ' m/s'}${rec ? ' · recording' : ''}${lastErr ? ' · error: ' + lastErr : ''}` : `No GPS fix yet${lastErr ? ' · error: ' + lastErr : ''}`);
}
let headingFromCourse = false, hvx = 0, hvy = 1;
function startCompass() {
  const add = () => {
    window.addEventListener('deviceorientation', e => {
      let h = e.webkitCompassHeading != null ? e.webkitCompassHeading : (e.absolute && e.alpha != null ? 360 - e.alpha : null);
      if (h == null) return;
      h = (h + (screen.orientation ? screen.orientation.angle || 0 : (window.orientation || 0)) + 360) % 360;
      const r = h * Math.PI / 180; hvx = hvx * 0.85 + Math.sin(r) * 0.15; hvy = hvy * 0.85 + Math.cos(r) * 0.15;
      headingFromCourse = false; heading = (Math.atan2(hvx, hvy) * 180 / Math.PI + 360) % 360; rotateCone();
      if (follow === 'heading' && Math.abs(((heading - map.getBearing() + 540) % 360) - 180) > 4) { const now = Date.now(); if (now - (startCompass.t || 0) > 250) { startCompass.t = now; map.easeTo({ bearing: h, duration: 240 }); } }
    }, true);
  };
  if (window.DeviceOrientationEvent && typeof DeviceOrientationEvent.requestPermission === 'function') {
    DeviceOrientationEvent.requestPermission().then(s => { if (s === 'granted') add(); }).catch(() => {});
  } else add();
  startCompass.done = true;
}
function circlePoly(lat, lng, r) {
  const c = P(lat, lng), ring = [];
  for (let i = 0; i <= 48; i++) { const a = i / 48 * 2 * Math.PI, q = UNP(c[0] + r * Math.cos(a), c[1] + r * Math.sin(a)); ring.push([q[1], q[0]]); }
  return { type: 'Feature', geometry: { type: 'Polygon', coordinates: [ring] }, properties: {} };
}
function moveDot(lng, lat) {
  cancelAnimationFrame(moveDot.raf);
  const from = meMarker.getLngLat();
  if (dist(P(from.lat, from.lng), P(lat, lng)) > 400) { meMarker.setLngLat([lng, lat]); return; }
  const t0 = performance.now();
  const step = t => { const k = Math.min(1, (t - t0) / 800), e = k * (2 - k); meMarker.setLngLat([from.lng + (lng - from.lng) * e, from.lat + (lat - from.lat) * e]); if (k < 1) moveDot.raf = requestAnimationFrame(step); };
  moveDot.raf = requestAnimationFrame(step);
}
function rotateCone() {
  if (!meMarker || !map) return;
  const cone = meMarker.getElement().querySelector('.cone');
  cone.style.display = heading == null ? 'none' : '';
  if (heading != null) cone.style.transform = `rotate(${heading - map.getBearing()}deg)`;
}
function drawMe(withAcc) {
  if (!me || !map) return;
  if (!meMarker) {
    const el = document.createElement('div'); el.id = 'me';
    el.innerHTML = '<div class="pulse"></div><svg class="cone" viewBox="0 0 80 80"><defs><radialGradient id="cg" cx="50%" cy="50%" r="50%"><stop offset="20%" stop-color="#1a73e8" stop-opacity=".55"/><stop offset="100%" stop-color="#1a73e8" stop-opacity="0"/></radialGradient></defs><path d="M40 40 L22 4 A40 40 0 0 1 58 4 Z" fill="url(#cg)"/></svg><div class="dot"></div>';
    meMarker = new maplibregl.Marker({ element: el, anchor: 'center' }).setLngLat([me.mlng, me.mlat]).addTo(map);
  }
  moveDot(me.mlng, me.mlat);
  const cone = meMarker.getElement().querySelector('.cone');
  cone.style.display = heading == null ? 'none' : '';
  if (heading != null) cone.style.transform = `rotate(${heading - map.getBearing()}deg)`;
  meMarker.getElement().classList.toggle('stale', Date.now() - lastFixT > 30000);
  if (withAcc !== false) src('acc').setData(fc([circlePoly(me.mlat, me.mlng, Math.max(me.acc || 0, 3))]));
}
function setFollow(f) {
  follow = f; $('locb').classList.toggle('on', f !== 'off');
  if (f === 'off' && Math.abs(map.getBearing()) < 1) $('cmpb').classList.add('hide');
  if (f === 'heading' || f === 'nav') $('cmpb').classList.remove('hide');
  if (f !== 'off') followCam(true);
}
function followCam(jump) {
  if (!me) return;
  if (follow === 'nav') {
    const b = (me.course != null && me.speed > 2) ? me.course : navBrg;
    const nz = effLayer() === 'site' ? 14.5 : 16.5;
    map.easeTo({ center: [me.mlng, me.mlat], zoom: jump ? nz : Math.max(map.getZoom(), nz - 1), bearing: b != null ? b : map.getBearing(), padding: { top: Math.round(innerHeight * 0.45), bottom: navBarH() + 30, left: 0, right: 0 }, duration: jump ? 900 : 700 });
    return;
  }
  const o = { center: [me.mlng, me.mlat], duration: jump ? 600 : 400, padding: camPad() };
  if (jump && map.getZoom() < 13.5) o.zoom = effLayer() === 'site' ? 14 : 15.5;
  if (follow === 'heading' && heading != null) o.bearing = heading;
  map.easeTo(o);
}
const sheetH = () => navTarget ? (navBarH() || 90) : ($('sheet').offsetHeight || 150);
const landscape = () => innerWidth > innerHeight && innerHeight <= 560;
function sizeSheet() { const st = document.documentElement.style; st.setProperty('--sheet-h', (landscape() && !navTarget ? 0 : sheetH()) + 'px'); if (navTarget) st.setProperty('--nav-h', $('nav').offsetHeight + 'px'); }
const camPad = () => landscape() ? { top: 60, bottom: 20, left: Math.min(400, innerWidth * 0.46) + 20, right: 70 } : { top: 60, bottom: sheetH() * 0.6, left: 0, right: 0 };

/* ---------- distances ---------- */
/* route on the old hand-traced map, worked out only when the real roads can't get close */
function oldRoute(p) {
  if (!RG_OLD || !me) return null;
  if (me.DO === undefined) { const sn = snap(me.xy, me.inside ? 6000 : 1500, RG_OLD); me.DO = sn ? dijkstra(sn, RG_OLD) : null; }
  if (!me.DO) return null;
  if (p.snO === undefined) p.snO = snap(p.xy, 6000, RG_OLD);
  const r = p.snO ? routeTo(me.DO, p.snO) : null; return r && { r, D: me.DO, tsn: p.snO };
}
const OFF_OK = 150, OFF_FALLBACK = 400;   // up to 150 m off the road still counts as "by road"; over 400 m, the old map is tried
function roadInfo(p) {
  if (!me) return null;
  const straight = dist(me.xy, p.xy), b = bearing(me.mlat, me.mlng, p.lat, p.lng);
  let r = null, D = lastD, tsn = p.sn, src = roadMode;
  if (lastD && p.sn && me.inside) r = routeTo(lastD, p.sn);
  // the hand-traced map can send you on wild detours, so an old-map route far longer than the straight line is dropped.
  // Real roads are trusted: a long way round by road is still the way.
  const sane = x => x && x.total <= Math.max(2.5 * straight, straight + 1500);
  if (roadMode === 'old') { if (!sane(r)) r = null; }
  else if (me.inside && (!r || r.off > OFF_FALLBACK)) {     // real roads stop well short: see if the old map gets closer
    const o = oldRoute(p);
    if (o && sane(o.r) && (!r || o.r.off < r.off - 200)) { r = o.r; D = o.D; tsn = o.tsn; src = 'old'; }
  }
  return { straight, road: r ? r.total : null, b, r, D, tsn, src };
}
const etaOf = i => i.r && isFinite(i.r.secs) ? fmtS(i.r.secs) : fmtT(i.road ?? i.straight);
/* how a distance is described: only "by road" when it really is on confirmed roads */
function roadWords(i) {
  if (i.road == null) return '';
  if (i.src === 'old' && roadMode !== 'old') return `${fmtD(i.road)} by old-map road (unconfirmed)`;
  if (i.r.off > OFF_OK) return `${fmtD(i.road)}, ${fmtD(i.r.off)} of it off road`;
  return `${fmtD(i.road)} by road`;
}
/* the same, short enough for one line of the nearest list */
const rowWords = i => i.src === 'old' && roadMode !== 'old' ? 'by old-map road' : i.r.off > OFF_OK ? `+ ${fmtD(i.r.off)} off road` : 'by road';
function ranked(type, n = 3) {
  return pts.filter(p => p.type === type).map(p => ({ p, i: roadInfo(p) })).filter(x => x.i)
    .sort((a, b) => a.i.straight - b.i.straight).slice(0, n);
}

/* ---------- nearest sheet ---------- */
let nearOpen = false;
function rowHTML(p, i, extra = '') {
  const d = i ? fmtD(i.straight) : '';
  const sub = i ? `${card(i.b)} ${arrow(i.b - (map ? map.getBearing() : 0))}${i.road != null ? ` · ${etaOf(i)} ${rowWords(i)}` : ''}` : (p.near ? 'by ' + esc(p.near) : '');
  return `<div class="row" data-id="${esc(p.id)}"><div class="ic ${p.type}">${p.type === 'eaa' ? esc(p.code) : p.type === 'mp' ? 'MP' : p.type === 'saved' ? '★' : p.type === 'pad' ? 'PAD' : p.type === 'pin' ? '•' : esc(String(p.code || p.name || '?').slice(0, 3))}</div><div class="tx"><div class="t1">${extra}${esc(p.type === 'mp' ? p.code : p.type === 'eaa' ? 'Area ' + p.code : p.name)}${p.near ? ` <span style="font-weight:400;color:var(--sub)">· ${esc(p.near.replace('Well ', ''))}</span>` : ''}</div><div class="t2">${sub}</div></div><div class="rt"><b style="color:var(--ink)">${d}</b></div></div>`;
}
function renderNear() {
  const el = $('near');
  if (!$('card').classList.contains('hide')) { el.classList.add('hide'); sizeSheet(); return; }
  el.classList.remove('hide');
  let h = '';
  if (!me) h = `<div class="sh-h">Nearest assembly areas and muster points appear here once GPS finds you.</div><div class="cbtns"><button class="btn pri" id="gpsGo">Turn on location</button></div>`;
  else if (!me.inSite) {
    h = `<div class="sh-h">You're outside the site map (${fmtD(dist(me.xy, P(D0.meta.center[1], D0.meta.center[0])))} from the site centre).${me.inside ? ' Search a pad or pick a saved place for directions.' : ''}</div>`;
    pts.filter(q => q.type === 'saved').slice(0, 4).forEach(q => { h += rowHTML(q, roadInfo(q)); });
  }
  else {
    const e = ranked('eaa', nearOpen ? 3 : 1), m = ranked('mp', nearOpen ? 3 : 1);
    const ids = [e[0], m[0]].filter(Boolean).map(x => x.p.id); if (ids.join() !== (declutter.near || []).join()) { declutter.near = ids; declSoon(); }
    if (!nearOpen) {
      h += `<div class="sh-h">Nearest to you · tap for more</div>`;
      if (assigned) { const a = pts.find(p => p.id === assigned); if (a) h += rowHTML(a, roadInfo(a), '★ '); }
      if (e[0]) h += rowHTML(e[0].p, e[0].i); if (m[0]) h += rowHTML(m[0].p, m[0].i);
    } else {
      if (assigned) { const a = pts.find(p => p.id === assigned); if (a) h += `<div class="sec">My assigned point</div>` + rowHTML(a, roadInfo(a), '★ '); }
      h += `<div class="sec">Assembly areas</div>` + e.map(x => rowHTML(x.p, x.i)).join('');
      h += `<div class="sec">Muster points</div>` + m.map(x => rowHTML(x.p, x.i)).join('');
      h += `<div class="note">Gas release? Go <b>upwind or crosswind</b>. Check the windsock and pick the point in that direction, not just the nearest. Follow your ERP and radio calls.</div>`;
    }
  }
  h += `<div class="foot">Personal aid · follow site ERP, supervisor & radio</div>`;
  el.innerHTML = h;
  el.querySelectorAll('.row').forEach(r => r.onclick = ev => { ev.stopPropagation(); const p = pts.find(q => q.id === r.dataset.id); if (p) { select(p, true); } });
  const g = $('gpsGo'); if (g) g.onclick = () => { startGPS(); if (!startCompass.done) startCompass(); };
  sizeSheet();
}
$('sheet').addEventListener('click', ev => { if (ev.target.closest('.row,button,input')) return; if (!$('card').classList.contains('hide')) return; nearOpen = !nearOpen; renderNear(); });

const gmaps = p => `https://www.google.com/maps/dir/?api=1&destination=${p.lat.toFixed(6)},${p.lng.toFixed(6)}&travelmode=driving`;
/* ---------- place card ---------- */
function select(p, fly) {
  if (sel && sel.el) sel.el.classList.remove('sel');
  sel = p; if (p.el) p.el.classList.add('sel'); declSoon();
  $('results').classList.add('hide'); $('q').blur();
  renderCard();
  if (fly) { setFollow('off'); map.easeTo({ center: [p.lng, p.lat], zoom: Math.max(map.getZoom(), 14.5), padding: { bottom: sheetH() } }); }
}
function closeCard() {
  if (sel && sel.el) sel.el.classList.remove('sel');
  if (sel && sel.type === 'pin' && sel.mk) sel.mk.remove();
  sel = null; $('card').classList.add('hide'); renderNear(); declSoon();
}
function renderCard() {
  const p = sel; if (!p) return;
  const c = $('card'), i = roadInfo(p);
  let sub = TYPE[p.type] || '';
  if (p.near) sub += ' · by ' + p.near;
  if (p.type === 'eaa' || p.type === 'mp') sub += ' · position ±50–150 m';
  let dline = me ? (i.road != null ? `<b>${roadWords(i)}</b> · about ${etaOf(i)}<br><span style="color:var(--sub)">${fmtD(i.straight)} straight line, ${card(i.b)}</span>` : `<b>${fmtD(i.straight)}</b> straight line, ${card(i.b)}`) : '<span style="color:var(--sub)">Turn on location to see distance.</span>';
  let btns = `<button class="btn pri" id="cDir">➤ Directions</button>`;
  // hand the exact spot to Google Maps, which knows the roads; opens the Google Maps app if it is installed
  btns += `<a class="btn" id="cG" target="_blank" rel="noopener" href="${gmaps(p)}">Google Maps</a>`;
  if (p.type === 'eaa' || p.type === 'mp') btns += `<button class="btn" id="cAs">${assigned === p.id ? '★ Unpin assigned' : '☆ My assigned point'}</button>`;
  if (p.type === 'pin') btns += `<button class="btn" id="cSave">Save spot</button>`;
  if (p.type === 'saved') btns += `<button class="btn" id="cRen">Rename</button><button class="btn warn" id="cDel">Delete</button>`;
  c.innerHTML = `<button class="cx" id="cX" aria-label="Close">✕</button><div class="ctitle">${esc(p.name)}</div><div class="csub">${esc(sub)}</div><div class="cdist">${dline}</div><div class="cbtns">${btns}</div><div class="foot">${p.lat.toFixed(5)}, ${p.lng.toFixed(5)}</div>`;
  c.classList.remove('hide'); $('near').classList.add('hide'); sizeSheet();
  $('cX').onclick = ev => { ev.stopPropagation(); closeCard(); };
  $('cDir').onclick = ev => { ev.stopPropagation(); startNav(p); };
  if ($('cAs')) $('cAs').onclick = ev => { ev.stopPropagation(); setAssigned(assigned === p.id ? null : p.id); renderCard(); };
  if ($('cSave')) $('cSave').onclick = async ev => { ev.stopPropagation(); const n = await ask('Save spot', 'Name this spot', true, ''); if (n) saveSpot(p, n); };
  if ($('cRen')) $('cRen').onclick = async ev => { ev.stopPropagation(); const n = await ask('Rename', '', true, p.name); if (n) { p.name = n; persistSaved(); renderCard(); } };
  if ($('cDel')) $('cDel').onclick = async ev => { ev.stopPropagation(); if (await ask('Delete spot?', `Remove "${p.name}" from your saved spots?`, false)) { pts = pts.filter(q => q !== p); persistSaved(); closeCard(); makeMarkers(); } };
}
function setAssigned(id) {
  assigned = id; LS.set('assigned', id);
  pts.forEach(p => p.el && p.el.classList.toggle('star', p.id === id));
  toast(id ? 'Pinned as your assigned point' : 'Assigned point cleared'); renderNear();
}
function dropPin(ll) {
  closeCard();
  const el = document.createElement('div'); el.className = 'm-pin'; el.innerHTML = '<div class="shape"></div>';
  const mk = new maplibregl.Marker({ element: el, anchor: 'bottom' }).setLngLat(ll).addTo(map);
  const p = { id: 'pin', type: 'pin', name: 'Dropped pin', lat: ll.lat, lng: ll.lng, mk };
  p.xy = P(p.lat, p.lng); p.sn = snap(p.xy); select(p);
}
function saveSpot(p, name) {
  if (p.mk) p.mk.remove();
  const s = { id: 'S' + Date.now(), type: 'saved', name, lat: p.lat, lng: p.lng };
  s.xy = P(s.lat, s.lng); s.sn = snap(s.xy); pts.push(s); persistSaved(); makeMarkers();
  sel = null; select(pts[pts.length - 1]); toast('Saved');
}
function persistSaved() { LS.set('saved', pts.filter(p => p.type === 'saved').map(({ id, name, lat, lng }) => ({ id, name, lat, lng }))); areaChanged(); }

/* ---------- voice directions (the phone's own speech, nothing is sent anywhere) ---------- */
const VOICE = 'speechSynthesis' in window && typeof SpeechSynthesisUtterance !== 'undefined';
let spoke = { key: '', stage: 0 };
function say(text, now) {
  if (!VOICE || !LS.get('voice', true) || !text) return;
  text = text.replace(/(\d) m\b/g, '$1 metres').replace(/(\d) km\b/g, '$1 kilometres');
  try { if (now) speechSynthesis.cancel(); const u = new SpeechSynthesisUtterance(text); u.lang = 'en-CA'; speechSynthesis.speak(u); } catch (e) {}
}
/* iPhone only lets a page speak after a tap: say a silent word inside the tap that starts directions */
function primeVoice() { if (!VOICE || !LS.get('voice', true)) return; try { const u = new SpeechSynthesisUtterance(' '); u.volume = 0; speechSynthesis.speak(u); } catch (e) {} }
const sayD = m => m >= 950 ? `${String(Math.round(m / 100) / 10).replace(/\.0$/, '')} kilometres` : `${Math.max(50, Math.round(m / 50) * 50)} metres`;
/* each turn is spoken up to three times: when it first comes up (if far), at about 300 m, and at the turn */
function speakNav(S, d, p, fresh) {
  if (!VOICE || !LS.get('voice', true)) return;
  if (d < 40) { if (spoke.key !== 'arrived') { spoke = { key: 'arrived', stage: 3 }; say(`You have arrived at ${p.name}`, true); } return; }
  if (!S) { if (fresh) say(`No road found to ${p.name}. It is ${sayD(d)} away in a straight line.`); return; }
  if (fresh) { const hd = S.steps.find(x => x.head); say(`Directions to ${p.name}, ${sayD(d)}. ${hd ? hd.text + '.' : ''}`, true); }
  const cur = S.steps[curStep(S)];
  const key = !cur || cur.arrive ? 'dest' : cur.off ? 'off' + (cur.arrive ? '' : cur.icon + (cur.len0 ? 'a' : 'z')) : cur.text + '|' + (cur.at ? Math.round(cur.at[0] / 30) + ',' + Math.round(cur.at[1] / 30) : '');
  if (key !== spoke.key) spoke = { key, stage: 0 };
  if (key === 'dest') { if (d <= 300 && spoke.stage < 2) { spoke.stage = 2; say(`In ${sayD(d)}, you will arrive at ${p.name}`); } return; }
  const dd = cur.off && cur.len0 ? cur.len0 : cur.d, stage = dd <= 45 ? 3 : dd <= 320 ? 2 : 1;
  if (stage <= spoke.stage) return;
  spoke.stage = stage;
  if (cur.off && cur.len0) { spoke.stage = 3; say(cur.text); return; }                                   // getting to the road: said once
  if (cur.off) { if (stage >= 2) say(stage === 3 ? cur.text : `In ${sayD(dd)}, the ${lc(cur.text)}`); return; }   // the road ends before the target
  say(stage === 3 ? cur.text : `In ${sayD(dd)}, ${lc(cur.text)}`, stage === 3);
}
function voiceBtn() { const b = $('voiceB'); if (!b) return; const on = VOICE && LS.get('voice', true); b.classList.toggle('off', !on); b.setAttribute('aria-pressed', on ? 'true' : 'false'); b.setAttribute('aria-label', on ? 'Voice on. Tap to mute' : 'Voice off. Tap to turn on'); b.classList.toggle('hide', !VOICE); }

/* ---------- directions ---------- */
async function startNav(p) {
  if (!me) { toast('Turn on location first'); startGPS(); return; }
  primeVoice(); spoke = { key: '', stage: 0 }; voiceBtn();
  navTarget = p; $('nav').classList.remove('hide'); $('navBar').classList.remove('hide'); $('navSos').classList.remove('hide'); document.documentElement.classList.add('navving'); $('banner').classList.add('hide'); $('top').classList.add('hide'); $('results').classList.add('hide');
  closeCard(); $('sheet').classList.add('hide'); sizeSheet(); setFollow('off');
  try { if ('wakeLock' in navigator) wake = await navigator.wakeLock.request('screen'); } catch (e) { wake = null; }
  updateNav(true);
}
let navBrg = null, navSteps = null;
const TURN_PATHS = { left: 'M10 4l-7 7 7 7v-4h5a3 3 0 0 1 3 3v4h3v-4a6 6 0 0 0-6-6h-5V4z', right: 'M14 4l7 7-7 7v-4H9a3 3 0 0 0-3 3v4H3v-4a6 6 0 0 1 6-6h5V4z', straight: 'M12 3l6 7h-4v11h-4V10H6z', uturn: 'M7 21V9a5 5 0 0 1 10 0v4h3l-4.5 5L11 13h3V9a2 2 0 0 0-4 0v12z', arrive: 'M12 2a7 7 0 0 0-7 7c0 5 7 13 7 13s7-8 7-13a7 7 0 0 0-7-7zm0 9.5a2.5 2.5 0 1 1 0-5 2.5 2.5 0 0 1 0 5z', walk: 'M13 4a2 2 0 1 1-4 0 2 2 0 0 1 4 0zM9.5 7h3l2.5 5-1.8.9-1.2-2.4V15l2 6h-2.2L10 15.5 8.5 21H6.3l2.2-6.5V10L7 12.5l-1.7-1z' };
const icoSVG = (k, c) => `<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path d="${TURN_PATHS[k] || TURN_PATHS.straight}" fill="${c}"/></svg>`;
const line = c => ({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: c } });
const lc = s => s.charAt(0).toLowerCase() + s.slice(1);
function updateNav(fit) {
  const p = navTarget; if (!p || !me) return;
  const i = roadInfo(p);
  // last stretch: you have left the road and the place is closer in a straight line than going back to the road. Count that down; never send you back.
  const fin = !!i.r && i.road != null && i.straight < i.road - 30 && i.straight <= Math.max(60, i.r.off + 40);
  let g = null;
  if (i.r && !fin) { try { g = routeGeom(i.D, i.tsn, i.r, [me.mlat, me.mlng], [p.lat, p.lng], true); } catch (e) { noteErr('route', e); } }
  const unconf = g && g.G === RG_OLD;   // hand-traced roads: never confirmed, drawn dashed
  const coords = g ? g.coords : [[me.mlng, me.mlat], [p.lng, p.lat]];
  // on-road part solid; getting to the road and the off-road last bit dotted
  const off = [];
  if (g) { if (g.c0 > 5) off.push(line(coords.slice(0, 2))); if (g.c1 > 5) off.push(line(coords.slice(-2))); }
  else off.push(line(coords));
  src('route').setData(fc(g ? [{ type: 'Feature', properties: { k: unconf ? 'old' : 'real' }, geometry: { type: 'LineString', coordinates: g.main } }] : [])); src('routeX').setData(fc(off));
  if (TEST) window.__route = coords;
  src('near').setData(fc([]));
  const d = fin ? i.straight : (i.road ?? i.straight);
  const S = g ? buildSteps(g, p) : null; navSteps = S;
  navBrg = S ? S.startBrg : bearing(me.mlat, me.mlng, p.lat, p.lng);
  let icon = 'straight', big, small, then = null;
  if (d < 40) { icon = 'arrive'; big = 'Arrived'; small = p.name; }
  else if (fin) { icon = 'walk'; big = fmtD(d); small = `${p.name} is ${fmtD(d)} ${CARDW[card(i.b)]} of you, off the road`; }
  else if (!S) { big = fmtD(d); small = `No road route to ${p.name} in this app yet. Straight-line distance shown. Try Google Maps.`; }
  else {
    const k = curStep(S), cur = S.steps[k];
    if (!cur || cur.arrive) { big = fmtD(d); small = `Continue to ${p.name}`; icon = 'straight'; }
    else {
      icon = cur.icon; big = cur.back ? 'Turn around' : cur.off && cur.len0 ? fmtD(cur.len0) : cur.d < 25 ? 'Now' : fmtD(cur.d); small = cur.text;
      const nx = S.steps[k + 1]; if (nx && nx.d - cur.d < 400) then = nx;
    }
  }
  $('navd').textContent = big; $('navs').textContent = small; $('navArrP').setAttribute('d', TURN_PATHS[icon]);
  const th = $('navThen');
  if (then) { th.innerHTML = `Then ${icoSVG(then.icon, '#fff')} <span>${esc(lc(then.text))}</span>`; th.classList.remove('hide'); } else th.classList.add('hide');
  const sec = i.r && isFinite(i.r.secs) ? i.r.secs : d / ((+LS.get('speed', 30) || 30) / 3.6), arr = new Date(Date.now() + sec * 1000);
  $('navEta').textContent = d < 40 ? 'Arrived' : S ? fmtS(sec) : fmtD(d);
  $('navG').href = gmaps(p); $('navG').classList.toggle('hide', fin || (!!S && !(i.r && i.r.off > OFF_FALLBACK))); $('stepsB').classList.toggle('hide', !S);
  $('navSub').textContent = S ? `${fmtD(d)}${unconf ? ' · old map, unconfirmed' : S.track ? ' · uses a bush track' : ''} · ${arr.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : fin ? 'straight line · last stretch off the road' : 'straight line · no road route';
  if (!$('steps').classList.contains('hide')) renderSteps();
  sizeSheet();
  try { speakNav(S, d, p, fit === true); } catch (e) { noteErr('voice', e); }
  if (fit) {
    const bb = coords.reduce((b, c) => [[Math.min(b[0][0], c[0]), Math.min(b[0][1], c[1])], [Math.max(b[1][0], c[0]), Math.max(b[1][1], c[1])]], [[180, 90], [-180, -90]]);
    map.fitBounds(bb, { padding: { top: $('nav').offsetHeight + 20, bottom: navBarH() + 30, left: 40, right: 40 }, maxZoom: 16, bearing: 0, duration: 600 });
    clearTimeout(updateNav.t); updateNav.t = setTimeout(() => { if (navTarget && follow === 'off' && !updateNav.touched) setFollow('nav'); }, 2500);
    updateNav.touched = false;
  }
}
const navBarH = () => (navTarget && $('navBar').offsetHeight) || 0;
/* the step to show now: getting to the road comes first when you are well off it, otherwise the next turn */
const curStep = S => { if (S.steps[0].off && S.steps[0].len0 > 60) return 0; const b = S.steps.findIndex(s => s.back); return b >= 0 ? b : S.steps.findIndex(s => !s.head && s.d > 8); };
function renderSteps() {
  const S = navSteps, p = navTarget; if (!p) return;
  $('stepsT').textContent = `Steps to ${p.name}`;
  if (!S) { $('stepsL').innerHTML = `<div class="row"><div class="tx"><div class="t1">No known road. Straight line ${fmtD(roadInfo(p).straight)}</div></div></div>`; return; }
  const k = curStep(S);
  $('stepsL').innerHTML = S.steps.map((s, j) => `<div class="row step${j === k ? ' cur' : ''}${j < k - 1 || (j === k - 1 && !s.head) ? ' done' : ''}"><div class="sic">${icoSVG(s.icon, s.arrive ? 'var(--red)' : 'currentColor')}</div><div class="tx"><div class="t1" style="white-space:normal">${esc(s.text)}</div>${s.off ? '<div class="t2">No road. Dotted line on the map.</div>' : ''}${s.note ? `<div class="t2" style="white-space:normal;color:var(--red)">${esc(s.note)}</div>` : ''}</div><div class="rt">${s.len > 0 ? fmtD(s.len) : ''}</div></div>`).join('');
}
$('stepsB').onclick = () => { renderSteps(); $('steps').classList.remove('hide'); };
$('stepsX').onclick = () => $('steps').classList.add('hide');
$('steps').onclick = e => { if (e.target.id === 'steps') $('steps').classList.add('hide'); };
function endNav() {
  navTarget = null; navSteps = null; $('nav').classList.add('hide'); $('navBar').classList.add('hide'); $('navSos').classList.add('hide'); document.documentElement.classList.remove('navving'); $('steps').classList.add('hide'); $('top').classList.remove('hide'); $('sheet').classList.remove('hide'); banner(bannerMsg);
  if (follow === 'nav') setFollow('follow');
  map.easeTo({ padding: { top: 0, bottom: 0, left: 0, right: 0 }, bearing: 0, duration: 500 });
  try { if (VOICE) speechSynthesis.cancel(); } catch (e) {}
  src('route').setData(fc([])); src('routeX').setData(fc([])); if (wake) { wake.release().catch(() => {}); wake = null; }
  sizeSheet(); renderNear();
}
$('navx').onclick = endNav;
$('voiceB').onclick = () => { const on = !LS.get('voice', true); LS.set('voice', on); voiceBtn(); if (on) { spoke = { key: '', stage: 0 }; say('Voice directions on', true); } else { try { speechSynthesis.cancel(); } catch (e) {} } toast(on ? 'Voice on' : 'Voice off'); };
document.addEventListener('visibilitychange', async () => { if (navTarget && document.visibilityState === 'visible' && 'wakeLock' in navigator) { try { wake = await navigator.wakeLock.request('screen'); } catch (e) {} } });

/* nearest lines (dashed, along roads) */
function drawNearLines() {
  if (!map || !me || !me.inSite || navTarget) { src('near').setData(fc([])); return; }
  const f = [];
  for (const [type, col] of [['eaa', '#f29900'], ['mp', '#d93025']]) {
    const top = ranked(type, 1)[0]; if (!top) continue;
    f.push({ type: 'Feature', properties: { c: col }, geometry: { type: 'LineString', coordinates: [[me.mlng, me.mlat], [top.p.lng, top.p.lat]] } });
  }
  src('near').setData(fc(f));
}
const _rn = renderNear; renderNear = function () { _rn(); try { drawNearLines(); } catch (e) {} };

/* ---------- search ---------- */
$('q').addEventListener('input', () => {
  const q = $('q').value.trim().toLowerCase(); $('qx').classList.toggle('hide', !q);
  if (!q) return $('results').classList.add('hide');
  const qn = q.replace(/^(well\s*)?pad\s*/, '').replace(/^mp-?/, 'mp-');
  const sc = p => {
    const n = p.name.toLowerCase(), c = String(p.code || '').toLowerCase();
    if (c === q || c === qn || n === q) return 0;
    if (c.startsWith(qn) || n.startsWith(q)) return 1;
    if (n.includes(q) || c.includes(qn) || (p.near || '').toLowerCase().includes(q)) return 2;
    return 9;
  };
  const r = pts.filter(p => p.type !== 'pin').map(p => [sc(p), p]).filter(x => x[0] < 9).sort((a, b) => a[0] - b[0] || a[1].name.localeCompare(b[1].name, undefined, { numeric: true })).slice(0, 12);
  const el = $('results');
  el.innerHTML = r.length ? r.map(([, p]) => rowHTML(p, roadInfo(p))).join('') : '<div class="row"><div class="tx"><div class="t2">No matches. Try a pad number, a letter like AJ, or MP-110.</div></div></div>';
  el.classList.remove('hide');
  el.querySelectorAll('.row[data-id]').forEach(rw => rw.onclick = () => { const p = pts.find(x => x.id === rw.dataset.id); $('q').value = ''; $('qx').classList.add('hide'); select(p, true); });
});
$('q').addEventListener('keydown', e => { if (e.key === 'Enter') { const f = $('results').querySelector('.row[data-id]'); if (f) f.click(); } });
$('qx').onclick = () => { $('q').value = ''; $('qx').classList.add('hide'); $('results').classList.add('hide'); };

/* ---------- buttons ---------- */
$('locb').onclick = () => {
  if (!startCompass.done) startCompass();
  if (!me) { startGPS(); toast('Finding you…'); return; }
  if (navTarget) { setFollow('nav'); return; }
  if (!me.inside) { toast("You're outside the map area"); map.easeTo({ center: [me.mlng, me.mlat] }); return; }
  if (follow === 'follow') { setFollow('heading'); toast('Compass mode: map turns with you. Tap again for north-up.'); }
  else { setFollow('follow'); map.easeTo({ bearing: 0, duration: 400 }); }
  if (follow === 'heading' && heading == null) toast('Compass not available yet. Move a little or allow motion access.');
};
$('cmpb').onclick = () => { if (follow === 'heading' || follow === 'nav') setFollow('follow'); map.easeTo({ bearing: 0, duration: 400 }); };
$('layb').onclick = () => {
  $('speed').value = LS.get('speed', 30); $('theme').value = LS.get('theme', 'auto');
  ['tEaa', 'tMp', 'tLbl', 'tSaved'].forEach(k => $(k).checked = LS.get(k, true));
  setLayer(LS.get('layer', 'map')); updDbg(); renderRoadPanel(); $('layers').classList.remove('hide');
};
$('layers').onclick = e => { if (e.target.id === 'layers') $('layers').classList.add('hide'); };
document.querySelectorAll('#laySeg button').forEach(b => b.onclick = () => setLayer(b.dataset.l, true));
$('mapT').onclick = () => setLayer(LS.get('layer', 'map') === 'map' ? 'sat' : 'map', true);
['tEaa', 'tMp', 'tLbl', 'tSaved'].forEach(k => $(k).onchange = e => { LS.set(k, e.target.checked); applyToggles(); });
$('speed').onchange = e => { const v = Math.max(5, Math.min(100, +e.target.value || 30)); LS.set('speed', v); renderNear(); };
$('theme').onchange = e => { LS.set('theme', e.target.value); applyTheme(); };
$('layX2').onclick = () => $('layers').classList.add('hide');
/* iPhone: after the keyboard closes the whole page can stay slid up, hiding the top of the screen. Put it back. */
const snapBack = () => setTimeout(() => { const a = document.activeElement; if (!a || !/^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)) window.scrollTo(0, 0); }, 120);
document.addEventListener('focusout', snapBack);
if (window.visualViewport) window.visualViewport.addEventListener('resize', snapBack);
$('lockB').onclick = async () => { if (await ask('Lock app?', 'This phone will need the passcode again. Your saved spots stay.', false)) { LS.del('key'); location.reload(); } };
$('sosb').onclick = $('navSos').onclick = () => { $('sos').classList.remove('hide'); renderSOS(); if (!me) startGPS(); };
$('sosX').onclick = () => $('sos').classList.add('hide');
$('sosCopy').onclick = () => { const t = $('sosRead').innerText; (navigator.clipboard ? navigator.clipboard.writeText(t) : Promise.reject()).then(() => toast('Location copied'), () => toast('Copy failed. Read it out instead.')); };

/* ---------- roads panel ---------- */
/* trust check: how many site places can the real roads actually reach? A place counts when a real road passes within
   OFF_FALLBACK of it and that road joins the main road network. The rest fall back to the old map or a straight line. */
function reachStats() {
  const G = RG_REAL; if (!G || !G.E.length) return null;
  if (reachStats.g === G && reachStats.n === pts.length) return reachStats.v;
  const par = Array.from({ length: G.N }, (_, i) => i), find = x => { while (par[x] !== x) x = par[x] = par[par[x]]; return x; };
  G.E.forEach(e => { par[find(e.a)] = find(e.b); });
  const km = new Map(); G.E.forEach(e => { const c = find(e.a); km.set(c, (km.get(c) || 0) + e.len); });
  let main = -1, best = -1; km.forEach((v, c) => { if (v > best) { best = v; main = c; } });
  const site = pts.filter(q => q.type !== 'saved' && q.type !== 'pin'), miss = [];
  for (const q of site) { const sn = snap(q.xy, OFF_FALLBACK, G); if (!sn || find(G.E[sn.ei].a) !== main) miss.push(q.name); }
  reachStats.g = G; reachStats.n = pts.length;
  return reachStats.v = { of: site.length, n: site.length - miss.length, miss };
}
function renderRoadPanel() {
  const el = $('roadInfo'); if (!el || !D0) return;
  const pref = LS.get('roadSrc', 'auto');
  document.querySelectorAll('#roadSeg button').forEach(b => b.classList.toggle('on', b.dataset.r === pref));
  const R = RG_REAL, dt = osm ? new Date(osm.t).toLocaleDateString([], { month: 'short', day: 'numeric' }) : '';
  let h = `<b>Directions use: ${roadMode === 'real' ? 'real roads (OpenStreetMap + your drives)' : 'the old hand-traced map'}</b><br>`;
  h += osm ? `OpenStreetMap: ${osm.ways.length} roads, ${R ? Math.round(R.osmKm) : 0} km · downloaded ${esc(dt)}<br>` : `OpenStreetMap roads: not downloaded yet${downloadRoads.busy ? ' (downloading…)' : ''}<br>`;
  h += `Your drives: ${tracks.length} saved${rec ? ' + 1 recording now' : ''} · ${R ? R.drvKm.toFixed(1) : 0} km of road confirmed, ${R ? R.newKm.toFixed(1) : 0} km of new road<br>`;
  h += `Old traced map: ${RG_OLD ? Math.round(RG_OLD.km) : 0} km`;
  { const rs = reachStats(), sm = $('roadSum'); if (sm) sm.innerHTML = rs ? `<b>Real roads reach ${rs.n} of ${rs.of} places</b>${osm ? ' · updated ' + esc(dt) : ''}${rs.n < rs.of ? `<br><span style="color:var(--sub)">The other ${rs.of - rs.n} use the old map or a straight line. The app says so when it does.</span>` : ''}` : (osm ? 'Real roads downloaded ' + esc(dt) : 'Real roads not downloaded yet. Needs signal once.'); }
  if (pref === 'auto' && roadMode === 'old' && R && R.E.length) h += `<br>Auto picks the old map because real roads only cover ${Math.round(R.km)} km so far. Tap "Real roads" to use them anyway.`;
  if (roadErr) h += `<br><span style="color:var(--red)">Last download failed: ${esc(roadErr)}</span>`;
  el.innerHTML = h;
  $('roadDl').textContent = downloadRoads.busy ? 'Downloading roads…' : osm ? 'Update real roads (needs signal)' : 'Download real roads (needs signal)';
  $('tRoads').checked = LS.get('tRoads', true); $('tRec').checked = LS.get('rec', true);
}
document.querySelectorAll('#roadSeg button').forEach(b => b.onclick = () => { LS.set('roadSrc', b.dataset.r); rebuildRoads(); toast(roadMode === 'real' ? 'Directions now use real roads' : 'Directions now use the old traced map'); });
$('saveHere').onclick = async () => {
  if (!me) return toast('Need a GPS fix first');
  const n = await ask('Save this place', 'Name it (for example Camp). It stays on this phone.', true, ''); if (!n) return;
  $('layers').classList.add('hide');
  saveSpot(me.inSite ? { lat: me.mlat, lng: me.mlng } : { lat: me.tlat, lng: me.tlng }, n);
};
/* read coordinates someone pasted: "53.5461, -113.4937", "53.5461 N 113.4937 W", or degrees-minutes-seconds */
function parseLL(t) {
  t = String(t || '').trim().toUpperCase().replace(/[()]/g, '');
  const dms = [...t.matchAll(/(\d+(?:\.\d+)?)\s*°\s*(?:(\d+(?:\.\d+)?)\s*['′]\s*)?(?:(\d+(?:\.\d+)?)\s*["″]\s*)?([NSEW])/g)];
  let lat, lng;
  if (dms.length === 2) {
    for (const m of dms) { const v = (+m[1] + (+m[2] || 0) / 60 + (+m[3] || 0) / 3600) * (/[SW]/.test(m[4]) ? -1 : 1); if (/[NS]/.test(m[4])) lat = v; else lng = v; }
  } else {
    const n = t.match(/-?\d+(?:\.\d+)?/g); if (!n || n.length !== 2) return null;
    lat = +n[0]; lng = +n[1]; if (/S/.test(t)) lat = -Math.abs(lat); if (/W/.test(t)) lng = -Math.abs(lng);
  }
  if (!isFinite(lat) || !isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  return { lat, lng };
}
$('addLL').onclick = async () => {
  const t = await ask('Add a place', 'Paste or type its coordinates, like 53.5461, -113.4937. It stays on this phone.', true, ''); if (!t) return;
  let ll = parseLL(t); if (!ll) return toast("Couldn't read those coordinates. They look like 53.5461, -113.4937", 4000);
  const km = q => Math.hypot(...P(q.lat, q.lng)) / 1000;
  if (km(ll) > 150 && km({ lat: ll.lat, lng: -ll.lng }) <= 150) ll = { lat: ll.lat, lng: -ll.lng };   // a missing minus sign on the longitude
  if (km(ll) > 150) return toast(`That is ${Math.round(km(ll))} km from the site. Check the numbers.`, 4000);
  const n = await ask('Name this place', 'For example Camp.', true, ''); if (!n) return;
  $('layers').classList.add('hide'); setFollow('off');
  saveSpot(ll, n);
  map.easeTo({ center: [ll.lng, ll.lat], zoom: 12, duration: 600 });
};
const BUILD = 'beta build 12';
function roadReport() {
  const G = RG_REAL, L = [`SAGD Maps ${BUILD} · ${new Date().toISOString().slice(0, 16)}`, `mode ${roadMode} (setting ${LS.get('roadSrc', 'auto')})`];
  if (!osm) L.push('OpenStreetMap roads: none downloaded' + (roadErr ? ` (last error: ${roadErr})` : ''));
  else { const h = {}; let ow = 0, no = 0, np = 0, sea = 0; osm.ways.forEach(w => { h[w.h] = (h[w.h] || 0) + 1; if (w.o) ow++; if (w.a === "no") no++; if (w.x) sea++; np += w.p.length; }); L.push(`left out of routing: ${no} closed to vehicles, ${sea} winter/ice/ford, ${osm.ways.filter(w => SKIP_HW.test(w.h)).length} not roads · tracks ${h.track || 0} (last resort)`);
    L.push(`OSM: ${osm.ways.length} ways, ${np} points, v${osm.v || 1}, downloaded ${new Date(osm.t).toISOString().slice(0, 16)}`, `box ${osm.box ? [osm.box.s, osm.box.w, osm.box.n, osm.box.e].join(',') : 'site only'}`, 'types ' + Object.entries(h).sort((a, b) => b[1] - a[1]).map(([k, v]) => k + ':' + v).join(' '), `one-way ${ow}, no-access ${no}`); }
  L.push(`old map ${RG_OLD ? Math.round(RG_OLD.km) : 0} km · drives ${tracks.length}`);
  { const h = {}; (osmx ? osmx.f : []).forEach(a => { h[a.k] = (h[a.k] || 0) + 1; }); L.push(`screen ${LS.get('layer', 'map')} -> ${ready ? effLayer() : '?'} · map detail ${osmx ? JSON.stringify(h) : 'none'} · places ${pts.length}`); }
  if (G && G.E.length) {
    // groups of roads that join up; two places in different groups have no road route between them
    const par = Array.from({ length: G.N }, (_, i) => i), find = x => { while (par[x] !== x) x = par[x] = par[par[x]]; return x; };
    G.E.forEach(e => { par[find(e.a)] = find(e.b); });
    const km = new Map(); G.E.forEach(e => { const c = find(e.a); km.set(c, (km.get(c) || 0) + e.len / 1000); });
    const top = [...km.entries()].sort((a, b) => b[1] - a[1]), rank = new Map(top.map(([c], i) => [c, i + 1]));
    L.push(`real graph: ${G.N} nodes, ${G.E.length} edges, ${Math.round(G.km)} km (${G.drvKm.toFixed(1)} driven, ${G.newKm.toFixed(1)} new)`, `groups ${top.length}: ` + top.slice(0, 6).map(([, v], i) => `#${i + 1} ${Math.round(v)} km`).join(', '));
    const where = (label, xy, lat, lng) => { const sn = snap(xy, 20000, G); if (!sn) return L.push(`${label}: no road within 20 km`), null; const c = rank.get(find(G.E[sn.ei].a)); L.push(`${label}: ${lat.toFixed(4)},${lng.toFixed(4)} · nearest road ${Math.round(sn.d)} m (${G.E[sn.ei].src}${G.E[sn.ei].name ? ' "' + G.E[sn.ei].name + '"' : ''}) · group #${c}`); return sn; };
    let D = null; if (me) { const sn = where(`me ±${Math.round(me.acc)}m`, me.txy, me.tlat, me.tlng); if (sn) D = dijkstra(sn, G); } else L.push('me: no GPS fix');
    pts.filter(q => q.type === 'saved').forEach((q, i) => { const sn = where(`saved ${i + 1}`, q.xy, q.lat, q.lng); if (sn && D) { const r = routeTo(D, sn); L.push(`  route from me: ${r ? (r.real / 1000).toFixed(1) + ' km, ' + fmtS(r.secs) : 'NONE'}`); } });
    const c = pts.filter(q => q.type !== 'saved' && q.type !== 'pin'), far = c.filter(q => { const sn = snap(q.xy, 6000, G); return !sn || sn.d > 150; }).length;
    L.push(`site points ${c.length}: ${far} are more than 150 m from any real road`);
    { const rs = reachStats(); if (rs) { L.push(`real road routes reach ${rs.n} of ${rs.of} places`); if (rs.miss.length) L.push('not reached: ' + rs.miss.slice(0, 40).join(', ') + (rs.miss.length > 40 ? ` … +${rs.miss.length - 40} more` : '')); } }
  } else L.push('real graph: empty');
  return L.join('\n');
}
$('roadRep').onclick = async () => { const t = roadReport(); try { await navigator.clipboard.writeText(t); toast('Road report copied. Paste it into your chat with Claude.', 4000); } catch (e) { $('layers').classList.add('hide'); ask('Road report', t, false); } };
/* the downloaded road data is public OpenStreetMap data: share it as a file so problems can be reproduced exactly */
$('roadShare').onclick = async () => {
  if (!osm) return toast('No roads downloaded yet.');
  try {
    const raw = new Blob([JSON.stringify({ build: BUILD, box: osm.box || null, t: osm.t, ways: osm.ways })]);
    const gz = 'CompressionStream' in window ? await new Response(raw.stream().pipeThrough(new CompressionStream('gzip'))).blob() : raw;
    const f = new File([gz], gz === raw ? 'sagd-roads.json' : 'sagd-roads.json.gz', { type: 'application/octet-stream' });
    if (navigator.canShare && navigator.canShare({ files: [f] })) await navigator.share({ files: [f], title: 'SAGD Maps road data' });
    else { const a = document.createElement('a'); a.href = URL.createObjectURL(f); a.download = f.name; a.click(); }
  } catch (e) { if (e && e.name !== 'AbortError') toast('Could not share the file: ' + (e.message || e), 4000); }
};
$('roadDl').onclick = () => { if (!navigator.onLine) return toast('No signal. Roads download needs LTE or wifi.'); downloadRoads(true); };
$('tRoads').onchange = e => { LS.set('tRoads', e.target.checked); drawRoads(); };
$('tRec').onchange = e => { LS.set('rec', e.target.checked); if (!e.target.checked && rec) endTrack(); };
$('recClr').onclick = async () => { if (await ask('Clear recorded drives?', `This deletes the ${tracks.length} drive${tracks.length === 1 ? '' : 's'} saved on this phone. OpenStreetMap roads stay.`, false)) { tracks = []; rec = null; showRec(); saveTracks(); IDB.del('cur'); rebuildRoads(); toast('Recorded drives cleared'); } };

/* ---------- SOS read-out ---------- */
function renderSOS() {
  const el = $('sosRead');
  if (!me) { el.innerHTML = 'Getting your GPS location…<br><span style="font-size:15px">If this takes long, tell dispatch the nearest pad or muster point sign you can see.</span>'; return; }
  let h = '';
  if (me.inSite) {
    const pads = pts.filter(p => p.type === 'pad' || p.type === 'hub' || p.type === 'fac');
    let np = null, nd = Infinity; pads.forEach(p => { const d = dist(me.xy, p.xy); if (d < nd) { nd = d; np = p; } });
    if (np) { const b = bearing(np.lat, np.lng, me.mlat, me.mlng); h += nd < 60 ? `<b>At ${esc(np.name)}</b>` : `<b>About ${fmtD(nd)} ${card(b)} of ${esc(np.name)}</b>`; }
    if (me.sn && me.sn.d < 30) h += '<br>On the lease road';
    const e = ranked('eaa', 1)[0], m = ranked('mp', 1)[0];
    if (m) h += `<br>Nearest muster point: ${esc(m.p.code)} (${fmtD(m.i.road ?? m.i.straight)})`;
    if (e) h += `<br>Nearest assembly area: ${esc(e.p.code)}${e.p.near ? ' by ' + esc(e.p.near) : ''}`;
  }
  h += `<br>GPS: ${me.lat.toFixed(5)}, ${me.lng.toFixed(5)} (±${Math.round(me.acc)} m)`;
  h += `<br><span style="font-size:14px;color:var(--sub)">Updated ${new Date(me.t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</span>`;
  el.innerHTML = h;
}

/* ---------- alignment check ---------- */
let aligning = false;
$('alignB').onclick = () => {
  if (!me) return toast('Need a GPS fix first');
  $('layers').classList.add('hide'); aligning = true; setFollow('off');
  map.easeTo({ center: [me.mlng, me.mlat], zoom: 16 });
  banner('Alignment check: zoom in and tap the spot on the map where you are really standing.');
};
async function alignTap(ll) {
  aligning = false;
  const dx = P(ll.lat, ll.lng), d = dist(dx, me.xy), b = bearing(me.mlat, me.mlng, ll.lat, ll.lng);
  banner(me.acc > 50 ? bannerMsg : '');
  const ok = await ask('Alignment check', `Your blue dot is ${Math.round(d)} m from where you tapped (the map spot is ${card(b)} of your dot). GPS accuracy right now: ±${Math.round(me.acc)} m. Shift your dot to match the map?`, false);
  if (ok) {
    const hist = LS.get('alignHist', []); hist.push([ll.lat - me.lat, ll.lng - me.lng]);
    offset = [hist.reduce((s, h) => s + h[0], 0) / hist.length, hist.reduce((s, h) => s + h[1], 0) / hist.length];
    LS.set('alignHist', hist); LS.set('offset', offset); toast(`Correction saved (${hist.length} check${hist.length > 1 ? 's' : ''} averaged)`);
  }
}
$('alignR').onclick = () => { LS.del('alignHist'); LS.set('offset', [0, 0]); offset = [0, 0]; toast('Alignment correction reset'); $('layers').classList.add('hide'); };

window.addEventListener('resize', () => { sizeSheet(); if (me && follow !== 'off') followCam(); });
setInterval(() => { if (meMarker) meMarker.getElement().classList.toggle('stale', Date.now() - lastFixT > 30000); updDbg(); }, 10000);
if (TEST) window.__dotOffset = () => { const d = document.querySelector('#me .dot'); if (!d || !me) return null; const r = d.getBoundingClientRect(), c = map.getContainer().getBoundingClientRect(), p = map.project(meMarker.getLngLat()), q = map.project([me.mlng, me.mlat]); return { dx: Math.round(r.left + r.width / 2 - (c.left + p.x)), dy: Math.round(r.top + r.height / 2 - (c.top + p.y)), lagM: Math.round(dist(P(meMarker.getLngLat().lat, meMarker.getLngLat().lng), me.xy)) }; };
if (TEST) window.__markerOffsets = () => { const c = map.getContainer().getBoundingClientRect(); let worst = 0, n = 0; for (const p of pts) { if (!p.el || p.el.offsetParent === null) continue; const r = p.el.getBoundingClientRect(), q = map.project([p.lng, p.lat]); let ax = r.left + r.width / 2, ay = r.top + r.height / 2; if (p.type === 'mp') ay = r.top; if (p.type === 'saved') ay = r.bottom; const d = Math.hypot(ax - (c.left + q.x), ay - (c.top + q.y)); worst = Math.max(worst, d); n++; } return { n, worstPx: Math.round(worst) }; };
if (TEST) window.__state = () => ({ layer: LS.get('layer', 'map'), eff: effLayer(), satOK, satFails, follow, bearing: Math.round(map.getBearing()) });
if (TEST) {
window.__sagdFix = pos => onFix(pos); // test hook: feed a GPS fix
window.__roads = () => ({ mode: roadMode, real: RG_REAL && { nodes: RG_REAL.N, edges: RG_REAL.E.length, km: RG_REAL.km, osmKm: RG_REAL.osmKm, drvKm: RG_REAL.drvKm, newKm: RG_REAL.newKm }, oldKm: RG_OLD && RG_OLD.km, tracks: tracks.length, rec: rec && { n: rec.p.length, len: rec.len }, steps: navSteps && navSteps.steps.map(s => ({ d: Math.round(s.d), text: s.text, note: s.note || '' })) });
window.__sagd = { get me() { return me; }, get follow() { return follow; }, ranked: (t, n) => ranked(t, n).map(x => ({ id: x.p.id, road: x.i.road, straight: x.i.straight })), get pts() { return pts; }, routeLen: id => { const p = pts.find(q => q.id === id); const i = roadInfo(p); return i && i.road; } };
}
unlock();
})();
