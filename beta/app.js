/* SAGD Maps — OLD VERSION, kept on the beta icon as a backup (Dec 5 2026). The main app has the real-roads version.
   All map data is encrypted in ../data.bin and unlocked on the phone. */
(() => {
'use strict';
const $ = id => document.getElementById(id);
const LS = {
  get(k, d) { try { const v = localStorage.getItem('sagd.' + k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem('sagd.' + k, JSON.stringify(v)); } catch (e) {} },
  del(k) { try { localStorage.removeItem('sagd.' + k); } catch (e) {} }
};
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
  document.documentElement.classList.toggle('dark', dark);
}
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
  let buf;
  try { buf = await fetchBin(); } catch (e) { $('lockE').textContent = 'Could not load map data. Open once with signal or wifi.'; return; }
  const saved = LS.get('key', null);
  if (saved) {
    try { return boot(await decrypt(buf, b64.dec(saved))); } catch (e) { LS.del('key'); }
  }
  $('lock').classList.remove('hide'); $('pass').focus();
  $('lockF').onsubmit = async ev => {
    ev.preventDefault();
    const p = $('pass').value; if (!norm(p)) return;
    $('lockGo').textContent = 'Unlocking…'; $('lockE').textContent = '';
    try {
      const h = header(buf), raw = await deriveRaw(p, h.salt, h.iters);
      const res = await decrypt(buf, raw);
      LS.set('key', b64.enc(raw)); boot(res);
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
const arrow = b => `<svg class="dir" viewBox="0 0 24 24" style="transform:rotate(${Math.round(b)}deg)"><path d="M12 2l6 18-6-4-6 4z" fill="currentColor"/></svg>`;

/* ---------- road graph + routing ---------- */
let RG;
function buildGraph(roads) {
  const N = roads.nodes.length, nodeXY = roads.nodes.map(p => P(p[0], p[1]));
  const E = roads.edges.map(([a, b, L, w, mid]) => {
    const ll = [roads.nodes[a], ...mid, roads.nodes[b]];
    const xy = ll.map(p => P(p[0], p[1]));
    const cum = [0]; for (let i = 1; i < xy.length; i++) cum.push(cum[i - 1] + dist(xy[i - 1], xy[i]));
    const len = cum[cum.length - 1] || 0.01;
    return { a, b, ll, xy, cum, len, f: L > 0 ? Math.max(1, w / L) : 1 };
  });
  const adj = Array.from({ length: N }, () => []);
  E.forEach((e, i) => { adj[e.a].push(i); adj[e.b].push(i); });
  const C = 250, grid = new Map();
  E.forEach((e, ei) => {
    for (let s = 0; s < e.xy.length - 1; s++) {
      const p = e.xy[s], q = e.xy[s + 1];
      const x0 = Math.floor(Math.min(p[0], q[0]) / C), x1 = Math.floor(Math.max(p[0], q[0]) / C);
      const y0 = Math.floor(Math.min(p[1], q[1]) / C), y1 = Math.floor(Math.max(p[1], q[1]) / C);
      for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
        const k = x + ',' + y; let a = grid.get(k); if (!a) grid.set(k, a = []); a.push(ei * 4096 + s);
      }
    }
  });
  RG = { N, nodeXY, E, adj, grid, C };
}
function snap(xy, maxR = 6000) {
  const { grid, C, E } = RG; const cx = Math.floor(xy[0] / C), cy = Math.floor(xy[1] / C);
  let best = null;
  for (let r = 0; r * C <= maxR; r++) {
    for (let x = cx - r; x <= cx + r; x++) for (let y = cy - r; y <= cy + r; y++) {
      if (Math.max(Math.abs(x - cx), Math.abs(y - cy)) !== r) continue;
      const a = grid.get(x + ',' + y); if (!a) continue;
      for (const code of a) {
        const ei = Math.floor(code / 4096), s = code % 4096, e = E[ei], p = e.xy[s], q = e.xy[s + 1];
        const dx = q[0] - p[0], dy = q[1] - p[1], L2 = dx * dx + dy * dy;
        let t = L2 ? ((xy[0] - p[0]) * dx + (xy[1] - p[1]) * dy) / L2 : 0; t = Math.max(0, Math.min(1, t));
        const pt = [p[0] + t * dx, p[1] + t * dy], d = dist(xy, pt);
        if (!best || d < best.d) best = { ei, s, t, d, pt, along: e.cum[s] + t * (e.cum[s + 1] - e.cum[s]) };
      }
    }
    if (best && best.d < (r) * C) break;
  }
  return best;
}
class Heap { constructor() { this.a = []; } push(k, v) { const a = this.a; a.push([k, v]); let i = a.length - 1; while (i) { const p = (i - 1) >> 1; if (a[p][0] <= a[i][0]) break; [a[p], a[i]] = [a[i], a[p]]; i = p; } }
  pop() { const a = this.a, top = a[0], last = a.pop(); if (a.length) { a[0] = last; let i = 0; for (;;) { const l = 2 * i + 1, r = l + 1; let m = i; if (l < a.length && a[l][0] < a[m][0]) m = l; if (r < a.length && a[r][0] < a[m][0]) m = r; if (m === i) break; [a[m], a[i]] = [a[i], a[m]]; i = m; } } return top; } get size() { return this.a.length; } }
function dijkstra(sn) {
  const { N, E, adj } = RG, cost = new Float64Array(N).fill(Infinity), real = new Float64Array(N).fill(Infinity), prev = new Int32Array(N).fill(-1);
  const e0 = E[sn.ei], h = new Heap();
  const init = (n, c, r) => { if (c < cost[n]) { cost[n] = c; real[n] = r; prev[n] = -2; h.push(c, n); } };
  init(e0.a, sn.along * e0.f, sn.along); init(e0.b, (e0.len - sn.along) * e0.f, e0.len - sn.along);
  while (h.size) {
    const [c, u] = h.pop(); if (c > cost[u]) continue;
    for (const ei of adj[u]) {
      const e = E[ei], v = e.a === u ? e.b : e.a, nc = c + e.len * e.f;
      if (nc < cost[v]) { cost[v] = nc; real[v] = real[u] + e.len; prev[v] = ei; h.push(nc, v); }
    }
  }
  return { sn, cost, real, prev };
}
function routeTo(D, tsn) {
  const { E } = RG, e = E[tsn.ei], sn = D.sn;
  let best = null;
  if (tsn.ei === sn.ei) best = { c: Math.abs(tsn.along - sn.along) * e.f, real: Math.abs(tsn.along - sn.along), same: true };
  for (const [n, part] of [[e.a, tsn.along], [e.b, e.len - tsn.along]]) {
    const c = D.cost[n] + part * e.f;
    if (isFinite(c) && (!best || c < best.c)) best = { c, real: D.real[n] + part, node: n, same: false };
  }
  if (!best) return null;
  best.total = best.real + sn.d + tsn.d;
  return best;
}
function partial(e, s, pt, toB) {
  const out = [UNP(pt[0], pt[1])];
  if (toB) for (let i = s + 1; i < e.ll.length; i++) out.push(e.ll[i]);
  else for (let i = s; i >= 0; i--) out.push(e.ll[i]);
  return out;
}
function routeGeom(D, tsn, r, userLL, targetLL, withNodes) {
  const { E } = RG, sn = D.sn, se = E[sn.ei], te = E[tsn.ei];
  let line; const nodes = [];
  if (r.same) {
    const a = sn.along <= tsn.along;
    line = [UNP(sn.pt[0], sn.pt[1])];
    const lo = Math.min(sn.s, tsn.s), hi = Math.max(sn.s, tsn.s);
    const mid = []; for (let i = lo + 1; i <= hi; i++) mid.push(se.ll[i]);
    line.push(...(a ? mid : mid.reverse())); line.push(UNP(tsn.pt[0], tsn.pt[1]));
  } else {
    const chain = []; let n = r.node;
    while (D.prev[n] >= 0) { const e = E[D.prev[n]], from = e.a === n ? e.b : e.a; chain.push([e.a === from ? e.ll : [...e.ll].reverse(), n]); n = from; }
    line = [...partial(se, sn.s, sn.pt, n === se.b)];
    nodes.push([line.length - 1, n]);
    for (let i = chain.length - 1; i >= 0; i--) { line.push(...chain[i][0].slice(1)); nodes.push([line.length - 1, chain[i][1]]); }
    const endPart = partial(te, tsn.s, tsn.pt, r.node === te.b).reverse();
    line.push(...endPart.slice(1));
  }
  const coords = [userLL, ...line, targetLL].map(p => [p[1], p[0]]);
  if (!withNodes) return coords;
  return { coords, nodes: nodes.map(([i, n]) => [i + 1, n]) };
}
/* next turn along a route: first junction ahead where the road bends 35°+ */
function nextTurn(coords, nodes) {
  const xy = coords.map(c => P(c[1], c[0])), cum = [0];
  for (let i = 1; i < xy.length; i++) cum.push(cum[i - 1] + dist(xy[i - 1], xy[i]));
  const at = d => { let i = 1; while (i < cum.length - 1 && cum[i] < d) i++; const s = cum[i] - cum[i - 1] || 1, k = Math.max(0, Math.min(1, (d - cum[i - 1]) / s)); return [xy[i - 1][0] + (xy[i][0] - xy[i - 1][0]) * k, xy[i - 1][1] + (xy[i][1] - xy[i - 1][1]) * k]; };
  const brg = (p, q) => (Math.atan2(q[0] - p[0], q[1] - p[1]) * 180 / Math.PI + 360) % 360;
  const total = cum[cum.length - 1];
  for (const [idx, n] of nodes) {
    if (RG.adj[n].length < 3) continue;
    const d = cum[idx]; if (d < 15 || d > total - 25) continue;
    const bIn = brg(at(Math.max(0, d - 30)), xy[idx]), bOut = brg(xy[idx], at(Math.min(total, d + 30)));
    let delta = ((bOut - bIn + 540) % 360) - 180;
    if (Math.abs(delta) >= 35) return { d, delta, total, startBrg: brg(xy[0], at(Math.min(total, 40))) };
  }
  return { d: null, total, startBrg: brg(xy[0], at(Math.min(total, 40))) };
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
  ['top', 'layb', 'locb', 'sheet'].forEach(id => $(id).classList.remove('hide'));
  initMap(img);
  if (!LS.get('disc', false)) $('disc').classList.remove('hide');
  $('discOk').onclick = () => { LS.set('disc', true); $('disc').classList.add('hide'); startGPS(); if (!startCompass.done) startCompass(); };
  if (LS.get('disc', false)) startGPS();
  renderNear();
}

function initMap(img) {
  const m = D0.meta, b = m.bounds;
  map = new maplibregl.Map({
    container: 'map', attributionControl: { compact: true },
    style: {
      version: 8,
      sources: {
        sat: { type: 'raster', tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'], tileSize: 256, maxzoom: 18, attribution: 'Imagery © Esri, Maxar, Earthstar Geographics' },
        site: { type: 'image', url: img, coordinates: m.overlay },
        acc: { type: 'geojson', data: fc([]) }, route: { type: 'geojson', data: fc([]) }, near: { type: 'geojson', data: fc([]) }
      },
      layers: [
        { id: 'bg', type: 'background', paint: { 'background-color': '#d9ded5' } },
        { id: 'sat', type: 'raster', source: 'sat', layout: { visibility: 'none' } },
        { id: 'site', type: 'raster', source: 'site', paint: { 'raster-fade-duration': 0 } },
        { id: 'acc-f', type: 'fill', source: 'acc', paint: { 'fill-color': '#1a73e8', 'fill-opacity': 0.14 } },
        { id: 'acc-l', type: 'line', source: 'acc', paint: { 'line-color': '#1a73e8', 'line-opacity': 0.5, 'line-width': 1 } },
        { id: 'near-l', type: 'line', source: 'near', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': ['get', 'c'], 'line-width': 4, 'line-dasharray': [1, 1.6], 'line-opacity': 0.95 } },
        { id: 'route-c', type: 'line', source: 'route', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#fff', 'line-width': 11 } },
        { id: 'route-l', type: 'line', source: 'route', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#1a73e8', 'line-width': 7 } }
      ]
    },
    bounds: [[m.overlay[0][0], m.overlay[2][1]], [m.overlay[1][0], m.overlay[0][1]]],
    fitBoundsOptions: { padding: 20 }, maxBounds: b, minZoom: 10, maxZoom: SAT_MAXZ,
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
  setInterval(() => { if (satDown && navigator.onLine) { satDown = false; satFails = 0; if (LS.get('layer', 'auto') === 'auto') setLayer('auto'); } }, 60000);
  map.on('load', () => { ready = true; setLayer(LS.get('layer', 'auto')); drawMe(); renderNear(); if (navTarget) updateNav(true); });
  window.__map = map;
}
const fc = f => ({ type: 'FeatureCollection', features: f });
const src = id => (ready && map && map.getSource(id)) || { setData() {} };
let satFails = 0, satDown = false, satOK = 0, satErr = '';
if (LS.get('layerV', 0) < 2 || !['auto', 'sat', 'site', 'both'].includes(LS.get('layer', 'auto'))) { LS.set('layer', 'auto'); LS.set('layerV', 2); }
function effLayer() { const l = LS.get('layer', 'auto'); if (l !== 'auto') return l; return (navigator.onLine && !satDown) ? 'sat' : 'site'; }
const SITE_MAXZ = 15.5, SAT_MAXZ = 18.4;
function zoomClass() {
  const z = map.getZoom(), el = map.getContainer();
  el.classList.toggle('z-lo', z < 12.6);
  el.classList.toggle('lbl-off', !(effLayer() !== 'site' && LS.get('tLbl', true) && z >= 13));
}

/* ---------- markers ---------- */
function makeMarkers() {
  markers.forEach(m => m.remove()); markers.length = 0;
  for (const p of pts) {
    let el = document.createElement('div');
    if (p.type === 'eaa') { el.className = 'm-eaa'; el.textContent = p.code; }
    else if (p.type === 'mp') { el.className = 'm-mp'; el.innerHTML = `<div class="tri"></div><div class="lb">${esc(p.code)}</div>`; }
    else if (p.type === 'saved') { el.className = 'm-saved'; el.innerHTML = '<div class="shape"></div>'; }
    else { el.className = 'm-lbl'; el.textContent = p.type === 'pad' ? p.name.replace('Well Pad ', 'Pad ') : p.name; }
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
function setLayer(l) {
  LS.set('layer', l);
  document.querySelectorAll('#laySeg button').forEach(b => b.classList.toggle('on', b.dataset.l === l));
  $('blendRow').classList.toggle('hide', l !== 'both');
  if (!ready) return;
  const e = effLayer(), sat = e !== 'site', site = e !== 'sat';
  map.setLayoutProperty('sat', 'visibility', sat ? 'visible' : 'none');
  map.setLayoutProperty('site', 'visibility', site ? 'visible' : 'none');
  map.setPaintProperty('site', 'raster-opacity', e === 'both' ? LS.get('blend', 60) / 100 : 1);
  const mz = sat ? SAT_MAXZ : SITE_MAXZ; map.setMaxZoom(mz); if (map.getZoom() > mz) map.easeTo({ zoom: mz });
  if (l === 'sat' && !navigator.onLine) toast('No signal: satellite needs a connection. Site map still works.');
  zoomClass();
}
function satFailed(e) {
  satErr = (e && e.error && (e.error.status || e.error.message)) || 'tile error'; satFails++; clearTimeout(satFailed.t); satFailed.t = setTimeout(() => { satFails = 0; }, 15000);
  if (satFails >= 6 && satOK === 0 && !satDown) { satDown = true; if (LS.get('layer', 'auto') === 'auto') { setLayer('auto'); toast('No satellite signal, switched to the site map'); } }
}
window.addEventListener('online', () => { satDown = false; satFails = 0; if (ready && LS.get('layer', 'auto') === 'auto') setLayer('auto'); });
window.addEventListener('offline', () => { if (ready && LS.get('layer', 'auto') === 'auto') setLayer('auto'); });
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
  const ext = D0.meta.overlay;
  f.inside = f.mlng > ext[0][0] - 0.03 && f.mlng < ext[1][0] + 0.03 && f.mlat > ext[2][1] - 0.02 && f.mlat < ext[0][1] + 0.02;
  let D = null;
  try { f.sn = snap(f.xy, f.inside ? 6000 : 1500); D = f.sn ? dijkstra(f.sn) : null; } catch (e) { noteErr('route', e); f.sn = null; }
  me = f; lastD = D; lastFixT = Date.now(); fixCount++;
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
  const lay = `Map: ${LS.get('layer', 'auto')} → ${ready ? effLayer() : '?'} · satellite tiles ok ${satOK}, failed ${satFails}${satErr ? ' (' + satErr + ')' : ''}. `;
  el.textContent = lay + (me ? `GPS fixes: ${fixCount} · last ${new Date(me.t).toLocaleTimeString()} · ${me.lat.toFixed(5)}, ${me.lng.toFixed(5)} ±${Math.round(me.acc)} m${lastErr ? ' · error: ' + lastErr : ''}` : `No GPS fix yet${lastErr ? ' · error: ' + lastErr : ''}`);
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
    map.easeTo({ center: [me.mlng, me.mlat], zoom: jump ? nz : Math.max(map.getZoom(), nz - 1), bearing: b != null ? b : map.getBearing(), padding: { top: Math.round(innerHeight * 0.45), bottom: 30, left: 0, right: 0 }, duration: jump ? 900 : 700 });
    return;
  }
  const o = { center: [me.mlng, me.mlat], duration: jump ? 600 : 400, padding: camPad() };
  if (jump && map.getZoom() < 13.5) o.zoom = effLayer() === 'site' ? 14 : 15.5;
  if (follow === 'heading' && heading != null) o.bearing = heading;
  map.easeTo(o);
}
const sheetH = () => $('sheet').offsetHeight || 150;
const landscape = () => innerWidth > innerHeight && innerHeight <= 560;
function sizeSheet() { document.documentElement.style.setProperty('--sheet-h', (landscape() ? 0 : sheetH()) + 'px'); }
const camPad = () => landscape() ? { top: 60, bottom: 20, left: Math.min(400, innerWidth * 0.46) + 20, right: 70 } : { top: 60, bottom: sheetH() * 0.6, left: 0, right: 0 };

/* ---------- distances ---------- */
function roadInfo(p) {
  if (!me) return null;
  const straight = dist(me.xy, p.xy), b = bearing(me.mlat, me.mlng, p.lat, p.lng);
  let road = null, r = null;
  if (lastD && p.sn && me.inside) { r = routeTo(lastD, p.sn); road = r ? r.total : null; }
  if (road != null && road > Math.max(2.5 * straight, straight + 1500)) { road = null; r = null; }
  return { straight, road, b, r };
}
function ranked(type, n = 3) {
  return pts.filter(p => p.type === type).map(p => ({ p, i: roadInfo(p) })).filter(x => x.i)
    .sort((a, b) => a.i.straight - b.i.straight).slice(0, n);
}

/* ---------- nearest sheet ---------- */
let nearOpen = false;
function rowHTML(p, i, extra = '') {
  const d = i ? fmtD(i.straight) : '';
  const sub = i ? `${card(i.b)} ${arrow(i.b - (map ? map.getBearing() : 0))}${i.road != null ? ` · ${fmtD(i.road)} by road, ${fmtT(i.road)}` : ''}` : (p.near ? 'by ' + esc(p.near) : '');
  return `<div class="row" data-id="${esc(p.id)}"><div class="ic ${p.type}">${p.type === 'eaa' ? esc(p.code) : p.type === 'mp' ? 'MP' : p.type === 'saved' ? '★' : ''}</div><div class="tx"><div class="t1">${extra}${esc(p.type === 'mp' ? p.code : p.type === 'eaa' ? 'Area ' + p.code : p.name)}${p.near ? ` <span style="font-weight:400;color:var(--sub)">· ${esc(p.near.replace('Well ', ''))}</span>` : ''}</div><div class="t2">${sub}</div></div><div class="rt"><b style="color:var(--ink)">${d}</b></div></div>`;
}
function renderNear() {
  const el = $('near');
  if (!$('card').classList.contains('hide')) { el.classList.add('hide'); sizeSheet(); return; }
  el.classList.remove('hide');
  let h = '';
  if (!me) h = `<div class="sh-h">Nearest assembly areas and muster points appear here once GPS finds you.</div><div class="cbtns"><button class="btn pri" id="gpsGo">Turn on location</button></div>`;
  else if (!me.inside) h = `<div class="sh-h">You're outside the map area (${fmtD(dist(me.xy, P(D0.meta.center[1], D0.meta.center[0])))} from the site centre).</div>`;
  else {
    const e = ranked('eaa', nearOpen ? 3 : 1), m = ranked('mp', nearOpen ? 3 : 1);
    if (!nearOpen) {
      h += `<div class="sh-h">Nearest to you (straight line) · tap for 3 of each</div>`;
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

/* ---------- place card ---------- */
function select(p, fly) {
  if (sel && sel.el) sel.el.classList.remove('sel');
  sel = p; if (p.el) p.el.classList.add('sel');
  $('results').classList.add('hide'); $('q').blur();
  renderCard();
  if (fly) { setFollow('off'); map.easeTo({ center: [p.lng, p.lat], zoom: Math.max(map.getZoom(), 14.5), padding: { bottom: sheetH() } }); }
}
function closeCard() {
  if (sel && sel.el) sel.el.classList.remove('sel');
  if (sel && sel.type === 'pin' && sel.mk) sel.mk.remove();
  sel = null; $('card').classList.add('hide'); renderNear();
}
function renderCard() {
  const p = sel; if (!p) return;
  const c = $('card'), i = roadInfo(p);
  let sub = TYPE[p.type] || '';
  if (p.near) sub += ' · by ' + p.near;
  if (p.type === 'eaa' || p.type === 'mp') sub += ' · position ±50–150 m';
  let dline = me ? (i.road != null ? `<b>${fmtD(i.road)}</b> by road · ${fmtT(i.road)} at ${LS.get('speed', 30)} km/h<br><span style="color:var(--sub)">${fmtD(i.straight)} straight line, ${card(i.b)}</span>` : `<b>${fmtD(i.straight)}</b> straight line, ${card(i.b)}`) : '<span style="color:var(--sub)">Turn on location to see distance.</span>';
  let btns = `<button class="btn pri" id="cDir">➤ Directions</button>`;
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
function persistSaved() { LS.set('saved', pts.filter(p => p.type === 'saved').map(({ id, name, lat, lng }) => ({ id, name, lat, lng }))); }

/* ---------- directions ---------- */
async function startNav(p) {
  if (!me) { toast('Turn on location first'); startGPS(); return; }
  navTarget = p; $('nav').classList.remove('hide'); $('banner').classList.add('hide'); $('top').classList.add('hide'); $('results').classList.add('hide');
  closeCard(); $('sheet').classList.add('hide'); sizeSheet(); setFollow('off');
  try { if ('wakeLock' in navigator) wake = await navigator.wakeLock.request('screen'); } catch (e) { wake = null; }
  updateNav(true);
}
let navBrg = null;
const TURN_PATHS = { left: 'M10 4l-7 7 7 7v-4h5a3 3 0 0 1 3 3v4h3v-4a6 6 0 0 0-6-6h-5V4z', right: 'M14 4l7 7-7 7v-4H9a3 3 0 0 0-3 3v4H3v-4a6 6 0 0 1 6-6h5V4z', straight: 'M12 3l6 7h-4v11h-4V10H6z', uturn: 'M7 21V9a5 5 0 0 1 10 0v4h3l-4.5 5L11 13h3V9a2 2 0 0 0-4 0v12z', arrive: 'M12 2a7 7 0 0 0-7 7c0 5 7 13 7 13s7-8 7-13a7 7 0 0 0-7-7zm0 9.5a2.5 2.5 0 1 1 0-5 2.5 2.5 0 0 1 0 5z' };
function updateNav(fit) {
  const p = navTarget; if (!p || !me) return;
  const i = roadInfo(p);
  let coords, nodes = [];
  if (i.r) { const g = routeGeom(lastD, p.sn, i.r, [me.mlat, me.mlng], [p.lat, p.lng], true); coords = g.coords; nodes = g.nodes; }
  else coords = [[me.mlng, me.mlat], [p.lng, p.lat]];
  src('route').setData(fc([{ type: 'Feature', geometry: { type: 'LineString', coordinates: coords }, properties: {} }]));
  window.__route = coords;
  src('near').setData(fc([]));
  const d = i.road ?? i.straight, t = nextTurn(coords, nodes);
  navBrg = t.startBrg;
  let icon = 'straight', big, small = `${fmtD(d)} · ${fmtT(d)} to ${p.name}${i.road == null ? ' · straight line (road map incomplete here)' : ''}`;
  if (d < 40) { icon = 'arrive'; big = 'You have arrived'; small = p.name; }
  else if (t.d != null) {
    const a = Math.abs(t.delta), side = t.delta > 0 ? 'right' : 'left';
    icon = a > 135 ? 'uturn' : side;
    const word = a > 135 ? 'Make a U-turn' : (a < 60 ? 'Keep ' + side : 'Turn ' + side);
    big = t.d < 30 ? word + ' now' : `${word} in ${fmtD(t.d)}`;
  } else big = `Continue ${fmtD(d)}`;
  $('navd').textContent = big; $('navs').textContent = small; $('navArrP').setAttribute('d', TURN_PATHS[icon]);
  if (fit) {
    const bb = coords.reduce((b, c) => [[Math.min(b[0][0], c[0]), Math.min(b[0][1], c[1])], [Math.max(b[1][0], c[0]), Math.max(b[1][1], c[1])]], [[180, 90], [-180, -90]]);
    map.fitBounds(bb, { padding: { top: 150, bottom: 60, left: 40, right: 40 }, maxZoom: 16, bearing: 0, duration: 600 });
    clearTimeout(updateNav.t); updateNav.t = setTimeout(() => { if (navTarget && follow === 'off' && !updateNav.touched) setFollow('nav'); }, 2500);
    updateNav.touched = false;
  }
}
function endNav() {
  navTarget = null; $('nav').classList.add('hide'); $('top').classList.remove('hide'); $('sheet').classList.remove('hide'); banner(bannerMsg);
  if (follow === 'nav') setFollow('follow');
  map.easeTo({ padding: { top: 0, bottom: 0, left: 0, right: 0 }, bearing: 0, duration: 500 });
  src('route').setData(fc([])); if (wake) { wake.release().catch(() => {}); wake = null; }
  renderNear();
}
$('navx').onclick = endNav;
document.addEventListener('visibilitychange', async () => { if (navTarget && document.visibilityState === 'visible' && 'wakeLock' in navigator) { try { wake = await navigator.wakeLock.request('screen'); } catch (e) {} } });

/* nearest lines (dashed, along roads) */
function drawNearLines() {
  if (!map || !me || !me.inside || navTarget) { src('near').setData(fc([])); return; }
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
  $('speed').value = LS.get('speed', 30); $('theme').value = LS.get('theme', 'auto'); $('blend').value = LS.get('blend', 60);
  ['tEaa', 'tMp', 'tLbl', 'tSaved'].forEach(k => $(k).checked = LS.get(k, true));
  setLayer(LS.get('layer', 'auto')); updDbg(); $('layers').classList.remove('hide');
};
$('layX').onclick = () => $('layers').classList.add('hide');
$('layers').onclick = e => { if (e.target.id === 'layers') $('layers').classList.add('hide'); };
document.querySelectorAll('#laySeg button').forEach(b => b.onclick = () => setLayer(b.dataset.l));
$('blend').oninput = e => { LS.set('blend', +e.target.value); if (ready) map.setPaintProperty('site', 'raster-opacity', +e.target.value / 100); };
['tEaa', 'tMp', 'tLbl', 'tSaved'].forEach(k => $(k).onchange = e => { LS.set(k, e.target.checked); applyToggles(); });
$('speed').onchange = e => { const v = Math.max(5, Math.min(100, +e.target.value || 30)); LS.set('speed', v); renderNear(); };
$('theme').onchange = e => { LS.set('theme', e.target.value); applyTheme(); };
$('lockB').onclick = async () => { if (await ask('Lock app?', 'This phone will need the passcode again. Your saved spots stay.', false)) { LS.del('key'); location.reload(); } };
$('sosb').onclick = () => { $('sos').classList.remove('hide'); renderSOS(); if (!me) startGPS(); };
$('sosX').onclick = () => $('sos').classList.add('hide');
$('sosCopy').onclick = () => { const t = $('sosRead').innerText; (navigator.clipboard ? navigator.clipboard.writeText(t) : Promise.reject()).then(() => toast('Location copied'), () => toast('Copy failed. Read it out instead.')); };

/* ---------- SOS read-out ---------- */
function renderSOS() {
  const el = $('sosRead');
  if (!me) { el.innerHTML = 'Getting your GPS location…<br><span style="font-size:15px">If this takes long, tell dispatch the nearest pad or muster point sign you can see.</span>'; return; }
  let h = '';
  if (me.inside) {
    const pads = pts.filter(p => p.type === 'pad' || p.type === 'hub' || p.type === 'fac');
    let np = null, nd = Infinity; pads.forEach(p => { const d = dist(me.xy, p.xy); if (d < nd) { nd = d; np = p; } });
    const b = bearing(np.lat, np.lng, me.mlat, me.mlng);
    h += nd < 60 ? `<b>At ${esc(np.name)}</b>` : `<b>About ${fmtD(nd)} ${card(b)} of ${esc(np.name)}</b>`;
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
window.__dotOffset = () => { const d = document.querySelector('#me .dot'); if (!d || !me) return null; const r = d.getBoundingClientRect(), c = map.getContainer().getBoundingClientRect(), p = map.project(meMarker.getLngLat()), q = map.project([me.mlng, me.mlat]); return { dx: Math.round(r.left + r.width / 2 - (c.left + p.x)), dy: Math.round(r.top + r.height / 2 - (c.top + p.y)), lagM: Math.round(dist(P(meMarker.getLngLat().lat, meMarker.getLngLat().lng), me.xy)) }; };
window.__markerOffsets = () => { const c = map.getContainer().getBoundingClientRect(); let worst = 0, n = 0; for (const p of pts) { if (!p.el || p.el.offsetParent === null) continue; const r = p.el.getBoundingClientRect(), q = map.project([p.lng, p.lat]); let ax = r.left + r.width / 2, ay = r.top + r.height / 2; if (p.type === 'mp') ay = r.top; if (p.type === 'saved') ay = r.bottom; const d = Math.hypot(ax - (c.left + q.x), ay - (c.top + q.y)); worst = Math.max(worst, d); n++; } return { n, worstPx: Math.round(worst) }; };
window.__state = () => ({ layer: LS.get('layer', 'auto'), eff: effLayer(), satOK, satFails, follow, bearing: Math.round(map.getBearing()) });
window.__sagd = { get me() { return me; }, get follow() { return follow; }, ranked: (t, n) => ranked(t, n).map(x => ({ id: x.p.id, road: x.i.road, straight: x.i.straight })), get pts() { return pts; }, routeLen: id => { const p = pts.find(q => q.id === id); const i = roadInfo(p); return i && i.road; } };
unlock();
})();
