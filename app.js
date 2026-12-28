import * as ml from './vendor/maplibre-gl.mjs';
import { prepare, snap, routeAround, encode, decode, closeKey, norm, dist, hours, period, averages, FACTOR, STEEP } from './route.js';
import { recorder, stats, byLift, calibrate } from './speed.js';
import { follower } from './follow.js';
import { db } from './db.js';
import { common, meetings, stale } from './meet.js';

const $ = s => document.querySelector(s), sheet = $('#sheet');
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const get = f => fetch(f).then(r => { if (!r.ok) throw Error(f); return r.json(); });
const COLOR = ['#1f9d4d', '#1b6fd0', '#d92b2b', '#15171a'], LEVEL = ['Зелёные', 'Синие', 'Красные', 'Чёрные'], ONE = ['Зелёная', 'Синяя', 'Красная', 'Чёрная'];
const TYPE = { gondola: 'Гондола', cable_car: 'Канатка', chair_lift: 'Кресло', platter: 'Бугель', drag_lift: 'Бугель', 't-bar': 'Бугель', rope_tow: 'Верёвка', magic_carpet: 'Лента' };
const store = { get(k, d) { try { return JSON.parse(localStorage[k]) ?? d; } catch { return d; } }, set(k, v) { try { localStorage[k] = JSON.stringify(v); } catch { } } };
const day = (d = new Date()) => d.toLocaleDateString('sv');
const hm = m => `${m / 60 | 0}:${String(Math.floor(m % 60)).padStart(2, 0)}`, TIGHT = 15 * 60; // seconds to spare that deserve a warning

const opt = { maxD: 2, blue: 60, queue: 180, hideSmall: true, sat: false, voice: true, fold: true, ...store.get('opt', {}) };
const closed = new Map(store.get('ko', [])); // closeKey -> { n name, t since }
let fresh = false; // a newer version has been saved and takes over once nothing is open
let fixed = null, shared = false; // edges of a route opened from a link: followed as sent until something is changed
let from = null, to = null, sel = null, picking = null, me = null, watch = null, plan = null, guide = null, offline = 'wait';

const [g, ctx, pois] = await Promise.all(['data/graph.json', 'data/ctx.json', 'data/pois.json'].map(get));
prepare(g);
const F = (geometry, properties) => ({ type: 'Feature', geometry, properties }), FC = features => ({ type: 'FeatureCollection', features });
const line = c => ({ type: 'LineString', coordinates: c }), point = c => ({ type: 'Point', coordinates: c });

// ways home: one per valley. No key on purpose: arriving there is not riding that lift, so its hours do not matter
const hubs = g.hubs.map(h => {
  const e = g.edges.find(e => e.k === 'l' && e.w === h.w), [x, y, z] = g.nodes[e.a];
  return { e: e.i, node: e.a, t: 0, dist: 0, pt: [x, y], z, key: null, hub: true, name: h.n, mark: 'mh', sub: `Станция ${h.l} · ${z} м` };
});

/* ---------- map ---------- */
const liftName = s => s.n || TYPE[s.type ?? s.t];
// carpets, ropes and teaching drags: routes may use them, the map and search do not have to show them
const isSmall = e => ['magic_carpet', 'rope_tow'].includes(e.t) || (['platter', 'drag_lift', 't-bar'].includes(e.t) && e.len < 350);
const shown = () => opt.hideSmall ? lifts.filter(e => !isSmall(e)) : lifts;
const lifts = g.edges.filter(e => e.k === 'l'), pistes = g.edges.filter(e => e.k === 'p');
const netFC = () => FC([
  ...pistes.map(e => F(line(e.g), { i: e.i, k: 'p', d: e.d ?? 1, n: e.n ?? '', off: closed.has(closeKey(e)) })),
  ...shown().map(e => F(line(e.g), { i: e.i, k: 'l', n: e.n ?? '', len: e.len, off: closed.has(closeKey(e)) })),
]);
// draw each piste as one line where possible so its name has room to be placed
const labelFC = (() => {
  const by = new Map();
  for (const e of pistes) if (e.n) { const k = e.w + e.n; by.has(k) && by.get(k).c.at(-1).join() === e.g[0].join() ? by.get(k).c.push(...e.g.slice(1)) : by.has(k) || by.set(k, { c: [...e.g], n: e.n, d: e.d ?? 1 }); }
  return FC([...by.values()].map(v => F(line(v.c), { n: v.n, d: v.d })));
})();
const SHIFT = g.periods.map((_, i) => { const h = lifts.filter(e => e.hr).map(e => e.hr[i]); return { open: Math.min(...h.map(x => x[0])), close: Math.max(...h.flat()) }; });
const stationFC = () => FC(shown().flatMap(e => [e.a, e.b].map(n => F(point(g.nodes[n].slice(0, 2)), { len: e.len }))));
const byD = ['match', ['get', 'd'], 0, COLOR[0], 1, COLOR[1], 2, COLOR[2], COLOR[3]];
const z = (...s) => ['interpolate', ['linear'], ['zoom'], ...s], is = (k, v) => ['==', ['get', k], v];
const FONT = ['-apple-system, system-ui, sans-serif'], halo = { 'text-halo-color': '#fff', 'text-halo-width': 1.6 };
const BOX = [[6.36, 44.782], [6.739, 45.079]], AREA = [[6.488, 44.893], [6.645, 44.973]];

const ROOM = [[BOX[0][0], 44.6], BOX[1]], ROOM3D = [[6, 44.4], [7.1, 45.45]]; // space around the map, or a long route could not be lifted above the panel
const map = new ml.Map({
  container: 'map', maxBounds: ROOM,
  minZoom: 10, maxZoom: 17.5, maxPitch: 70, attributionControl: false,
  bounds: AREA, fitBoundsOptions: { padding: { top: 20, bottom: 90, left: 10, right: 10 } },
  style: {
    version: 8,
    sources: {
      sat: { type: 'raster', tiles: [new URL('sat/', location.href).href + '{z}/{x}/{y}.webp'], tileSize: 256, minzoom: 10, maxzoom: 16, bounds: [6.36, 44.782, 6.739, 45.079] },
      dem: { type: 'raster-dem', tiles: [new URL('dem/', location.href).href + '{z}/{x}/{y}.png'], encoding: 'terrarium', tileSize: 256, minzoom: 10, maxzoom: 14, bounds: [6.36, 44.78, 6.74, 45.08] },
      relief: { type: 'raster-dem', tiles: [new URL('dem/', location.href).href + '{z}/{x}/{y}.png'], encoding: 'terrarium', tileSize: 256, minzoom: 10, maxzoom: 12, bounds: [6.36, 44.78, 6.74, 45.08] },
      ctx: { type: 'geojson', data: ctx }, pois: { type: 'geojson', data: pois },
      net: { type: 'geojson', data: netFC() }, labels: { type: 'geojson', data: labelFC }, stations: { type: 'geojson', data: stationFC() }, hubs: { type: 'geojson', data: FC(hubs.map((h, i) => F(point(h.pt), { n: h.name, i }))) },
      route: { type: 'geojson', data: FC([]) }, pins: { type: 'geojson', data: FC([]) }, mates: { type: 'geojson', data: FC([]) }, me: { type: 'geojson', data: FC([]) },
    },
    layers: [
      { id: 'bg', type: 'background', paint: { 'background-color': '#f7f9fa' } },
      { id: 'area', type: 'fill', source: 'ctx', filter: ['in', ['get', 'c'], ['literal', ['forest', 'town', 'ice', 'water']]], paint: { 'fill-color': ['match', ['get', 'c'], 'forest', '#d5e0d6', 'town', '#e6e0d8', 'ice', '#e2f0f7', '#a9cbe0'] } },
      { id: 'shade', type: 'hillshade', source: 'dem', paint: { 'hillshade-exaggeration': .32, 'hillshade-shadow-color': '#4a6478', 'hillshade-highlight-color': '#ffffff', 'hillshade-accent-color': '#7b909f' } },
      { id: 'sat', type: 'raster', source: 'sat', layout: { visibility: 'none' }, paint: { 'raster-saturation': -.25, 'raster-brightness-min': .12, 'raster-fade-duration': 0 } },
      { id: 'water', type: 'line', source: 'ctx', minzoom: 12, filter: ['in', ['get', 'c'], ['literal', ['river', 'stream']]], paint: { 'line-color': '#9fc3da', 'line-width': ['match', ['get', 'c'], 'river', 2, .8] } },
      { id: 'street', type: 'line', source: 'ctx', minzoom: 13, filter: is('c', 'street'), paint: { 'line-color': '#fff', 'line-width': z(13, 1, 16, 5) } },
      { id: 'road0', type: 'line', source: 'ctx', filter: is('c', 'road'), paint: { 'line-color': '#a9a297', 'line-width': z(10, 1.4, 16, 9) } },
      { id: 'road', type: 'line', source: 'ctx', filter: is('c', 'road'), paint: { 'line-color': '#fff', 'line-width': z(10, .6, 16, 6.5) } },
      { id: 'pfill', type: 'fill', source: 'ctx', filter: is('c', 'piste'), paint: { 'fill-color': byD, 'fill-opacity': .13 } },
      { id: 'routecase', type: 'line', source: 'route', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#15222e', 'line-width': z(10, 8, 16, 20) } },
      { id: 'route', type: 'line', source: 'route', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#ffb700', 'line-width': z(10, 6, 16, 17) } },
      { id: 'case', type: 'line', source: 'net', layout: { visibility: 'none', 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#fff', 'line-width': z(10, 2.6, 13, 5, 16, 10), 'line-opacity': ['case', ['get', 'off'], .2, .9] } },
      { id: 'piste', type: 'line', source: 'net', filter: is('k', 'p'), layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': byD, 'line-width': z(10, 1.2, 13, 2.6, 16, 6), 'line-opacity': ['case', ['get', 'off'], .2, 1] } },
      { id: 'lift', type: 'line', source: 'net', filter: is('k', 'l'), paint: { 'line-color': '#15222e', 'line-width': z(10, 1.6, 13, 3.4, 16, 6), 'line-opacity': ['case', ['get', 'off'], .2, 1] } },
      { id: 'liftin', type: 'line', source: 'net', filter: is('k', 'l'), paint: { 'line-color': '#fff', 'line-width': z(10, .6, 13, 1.6, 16, 3), 'line-dasharray': [4, 3] } },
      { id: 'walk', type: 'line', source: 'route', filter: is('k', 'w'), paint: { 'line-color': '#15222e', 'line-width': 3, 'line-dasharray': [1, 1.5] } },
      { id: 'station', type: 'circle', source: 'stations', minzoom: 11.5, filter: ['step', ['zoom'], ['>', ['get', 'len'], 300], 14, true], paint: { 'circle-radius': z(11.5, 2, 16, 6), 'circle-color': '#fff', 'circle-stroke-color': '#15222e', 'circle-stroke-width': z(11.5, 1.5, 16, 3) } },
      { id: 'food', type: 'circle', source: 'pois', minzoom: 13, filter: is('c', 'food'), paint: { 'circle-radius': 5, 'circle-color': '#a35b00', 'circle-stroke-color': '#fff', 'circle-stroke-width': 1.5 } },
      { id: 'pname', type: 'symbol', source: 'labels', minzoom: 12.8, layout: { 'symbol-placement': 'line', 'symbol-spacing': 320, 'text-field': ['get', 'n'], 'text-font': FONT, 'text-size': z(13, 11, 16, 15), 'text-offset': [0, -.9] }, paint: { 'text-color': byD, ...halo } },
      { id: 'peak', type: 'symbol', source: 'pois', minzoom: 12, filter: is('c', 'peak'), layout: { 'text-field': ['concat', '▲ ', ['get', 'n'], '\n', ['get', 'z']], 'text-font': FONT, 'text-size': 11 }, paint: { 'text-color': '#4b5a66', ...halo } },
      { id: 'fname', type: 'symbol', source: 'pois', minzoom: 14, filter: is('c', 'food'), layout: { 'text-field': ['get', 'n'], 'text-font': FONT, 'text-size': 12, 'text-anchor': 'top', 'text-offset': [0, .6] }, paint: { 'text-color': '#7d4600', ...halo } },
      { id: 'place', type: 'symbol', source: 'pois', filter: ['step', ['zoom'], ['all', is('c', 'place'), ['<=', ['get', 'r'], 1]], 13, is('c', 'place')], layout: { 'text-field': ['get', 'n'], 'text-font': FONT, 'text-size': ['match', ['get', 'r'], 0, 16, 1, 13, 11], 'symbol-sort-key': ['get', 'r'] }, paint: { 'text-color': '#3b3630', ...halo } },
      { id: 'lname', type: 'symbol', source: 'net', minzoom: 11.8, filter: ['step', ['zoom'], ['all', is('k', 'l'), ['!=', ['get', 'n'], ''], ['>', ['get', 'len'], 600]], 14.5, ['all', is('k', 'l'), ['!=', ['get', 'n'], '']]], layout: { 'symbol-placement': 'line-center', 'text-field': ['get', 'n'], 'text-font': FONT, 'text-size': z(12, 11, 16, 16), 'text-offset': [0, -.9] }, paint: { 'text-color': '#15222e', 'text-halo-color': '#fff', 'text-halo-width': 2.2 } },
      { id: 'hub', type: 'symbol', source: 'hubs', layout: { 'text-field': ['get', 'n'], 'text-font': FONT, 'text-size': z(10, 13, 14, 16), 'text-anchor': 'bottom', 'text-offset': [0, -1.2], 'icon-image': 'hub', 'icon-text-fit': 'both', 'icon-allow-overlap': true, 'text-allow-overlap': true }, paint: { 'text-color': '#fff' } },
      { id: 'pin', type: 'circle', source: 'pins', paint: { 'circle-radius': 9, 'circle-color': ['match', ['get', 'c'], 'from', '#fff', '#ffb700'], 'circle-stroke-color': '#15222e', 'circle-stroke-width': 4 } },
      { id: 'mate', type: 'circle', source: 'mates', paint: { 'circle-radius': 9, 'circle-color': '#8e3bd1', 'circle-opacity': ['case', ['get', 'old'], .55, 1], 'circle-stroke-color': '#fff', 'circle-stroke-width': 3 } },
      { id: 'mname', type: 'symbol', source: 'mates', layout: { 'text-field': ['get', 'n'], 'text-font': FONT, 'text-size': 14, 'text-anchor': 'bottom', 'text-offset': [0, -.9], 'text-allow-overlap': true, 'text-ignore-placement': true }, paint: { 'text-color': '#6a1fa8', 'text-halo-color': '#fff', 'text-halo-width': 2.4 } },
      { id: 'acc', type: 'circle', source: 'me', paint: { 'circle-radius': 17, 'circle-color': '#0a7cff', 'circle-opacity': .2 } },
      { id: 'me', type: 'circle', source: 'me', paint: { 'circle-radius': 8, 'circle-color': '#0a7cff', 'circle-stroke-color': '#fff', 'circle-stroke-width': 3 } },
    ],
  },
});
map.once('style.load', () => { // dark plate with a house; the middle stretches to fit the name. Must exist before the first tiles are laid out
  const c = Object.assign(document.createElement('canvas'), { width: 144, height: 78 }), x = c.getContext('2d'); x.scale(3, 3);
  x.beginPath(); x.roundRect(1, 1, 46, 24, 7); x.fillStyle = '#15222e'; x.fill(); x.lineWidth = 1.5; x.strokeStyle = '#fff'; x.stroke();
  x.fillStyle = '#ffb700'; x.beginPath(); [[14, 6.5], [21, 12.5], [19, 12.5], [19, 19], [9, 19], [9, 12.5], [7, 12.5]].forEach(p => x.lineTo(...p)); x.fill();
  map.addImage('hub', x.getImageData(0, 0, 144, 78), { pixelRatio: 3, stretchX: [[75, 120]], stretchY: [[30, 48]], content: [72, 15, 126, 63] });
});
map.on('error', e => console.error(e.error?.message ?? e));
map.addControl(new ml.AttributionControl({ compact: true, customAttribution: '© OpenStreetMap contributors · IGN' }), 'top-left');
const src = id => map.getSource(id);
const ready = new Promise(r => map.once('load', r));
const draw = async (id, fc) => { await ready; src(id).setData(fc); };

/* ---------- places ---------- */
const edgePlace = (e, p) => {
  const s = snap(g, p, { only: x => x === e, max: 1e9 });
  if (e.k === 'l') return { ...s, key: closeKey(e), name: e.n || TYPE[e.t], mark: 'ml', sub: `${TYPE[e.t]}, ${s.t ? 'верхняя' : 'нижняя'} станция · ${s.z} м`, info: `${mins(e.sec)}${e.est ? ' (оценка)' : ''}, ${e.z[0]} → ${e.z[1]} м` };
  return { ...s, key: closeKey(e), name: e.n || `${ONE[e.d ?? 1]} трасса`, mark: 'm' + (e.d ?? 1), sub: `${e.d == null ? 'Сложность не указана' : ONE[e.d]} · ${s.z} м` };
};
const foodPlace = f => { const s = snap(g, f.geometry.coordinates); return s && { ...s, off: s.dist, at: f.geometry.coordinates, name: f.properties.n, mark: 'mf', sub: `Еда · ${f.properties.z} м` }; };
const mins = s => s < 60 ? `${Math.max(5, Math.round(s / 5) * 5)} с` : s < 3570 ? `${Math.round(s / 60)} мин` : `${Math.round(s / 60) / 60 | 0} ч ${Math.round(s / 60) % 60} мин`;

map.on('click', ev => {
  const { x, y } = ev.point, box = r => [[x - r, y - r], [x + r, y + r]], c = [ev.lngLat.lng, ev.lngLat.lat];
  const hub = map.queryRenderedFeatures(ev.point, { layers: ['hub'].filter(l => map.getLayer(l)) })[0];
  const f = map.queryRenderedFeatures(box(14), { layers: ['food', 'fname'].filter(l => map.getLayer(l)) })[0];
  const pal = map.queryRenderedFeatures(box(14), { layers: ['mate', 'mname'].filter(l => map.getLayer(l)) })[0], mate = pal && friends().find(m => m.id === pal.properties.id), far = mate && !matePlace(mate);
  if (far) return toast(`${mate.n}, ${ago(mate.t)}. Далеко от трасс`);
  let l = [], p = mate ? matePlace(mate) : hub ? { ...hubs[hub.properties.i] } : f && foodPlace(pois.features.find(q => q.properties.n === f.properties.n && dist(q.geometry.coordinates, f.geometry.coordinates) < 60) ?? f);
  if (!p || p.hub) { // a valley plate covers what lies under it: offer that too
    const near = map.queryRenderedFeatures(box(18), { layers: ['piste', 'lift'] }).map(q => edgePlace(g.edges[q.properties.i], c));
    const lineDist = q => { const e = g.edges[q.e]; return e.k === 'l' ? Math.min(...segs(e.g, c)) : q.dist; };
    const atStation = q => { if (q.node == null) return Infinity; const m = map.project(q.pt); return Math.hypot(m.x - x, m.y - y); };
    p ??= near.filter(q => atStation(q) < 16).sort((a, b) => atStation(a) - atStation(b))[0] // a station sits on the piste: the station wins
      ?? near.sort((a, b) => lineDist(a) - lineDist(b))[0];
    // lines are dense when zoomed out: keep what else is under the finger within reach
    if (p) l = [...near.sort((a, b) => lineDist(a) - lineDist(b)).reduce((m, q) => m.has(q.key) ? m : m.set(q.key, q), new Map([[p.key, p]])).values()].slice(0, 5);
  }
  if (from && to && !picking) { if (p) peek(l.length ? l : [p]); return; } // a chosen route survives stray taps
  if (!p) { if (sel && !picking) { sel = null; render(); } else if (picking) toast('Ткни в трассу, подъёмник или ресторан'); return; }
  p.near = l; choose(p);
});
function segs(l, c) { return l.slice(1).map((b, i) => { const a = l[i], k = 78720, m = 111200, dx = (b[0] - a[0]) * k, dy = (b[1] - a[1]) * m, u = Math.max(0, Math.min(1, ((c[0] - a[0]) * k * dx + (c[1] - a[1]) * m * dy) / (dx * dx + dy * dy || 1))); return Math.hypot((c[0] - a[0]) * k - u * dx, (c[1] - a[1]) * m - u * dy); }); }

const full = p => { if (p.hub) return `Возврат в ${p.name}`; const e = p.key && g.edges[p.e]; return !e?.n ? p.name : `${e.k === 'l' ? TYPE[e.t] : 'Трасса'} ${e.n}`; };
/** With a route chosen a tap only shows what is there; the one thing it offers is KO. */
function peek(l) {
  const line = p => { const e = p.key && g.edges[p.e], off = closed.has(p.key); if (p.mate) return `<div class="row"><span class="grow"><b>${esc(p.name)}</b><br>${esc(p.sub)}</span><button class="btn" data-meet="${esc(p.mate)}">Встретиться</button></div>`; return `<div class="row"><span class="grow"><b>${esc(full(p))}</b><br>${off ? 'В списке нерабочих' : e?.k === 'l' ? liftHours(e) : p.hub ? 'Чтобы ехать сюда, выбери «Другой финиш»' : esc(p.sub)}</span>${e ? `<button class="btn" data-pk="${l.indexOf(p)}">${off ? 'Снять КО' : 'КО'}</button>` : ''}</div>`; };
  toast(l.slice(0, 3).map(line).join(''), 8000, true); const shown = Date.now();
  $('#toast').querySelectorAll('[data-meet]').forEach(b => b.onclick = () => { if (Date.now() - shown > 350) { $('#toast').hidden = true; call(b.dataset.meet); } });
  $('#toast').querySelectorAll('[data-pk]').forEach(b => b.onclick = () => { const p = l[b.dataset.pk], e = g.edges[p.e]; if (Date.now() - shown > 350) koInRoute([p.key], e, !closed.has(p.key)); }); // the hint opens under the finger: a double tap must not press it
}
function choose(p, fly) {
  fixed = null;
  if (picking === 'from') { from = p; picking = null; sel = null; return go(); }
  if (picking === 'to') { to = p; picking = null; sel = null; return go(); }
  sel = p; render();
  if (fly) map.easeTo({ center: p.at ?? p.pt, zoom: Math.max(map.getZoom(), 14), padding: { bottom: 200 } });
}

/* ---------- gps ---------- */
let gpsWait = null;
function locate(cb) {
  if (me && Date.now() - me.ts < 60000) return cb?.(me);
  if (!navigator.geolocation) { toast('Геолокация недоступна'); return cb?.(null); }
  gpsWait = cb ?? null; lookOut();
}
function lookOut() {
  if (watch != null) navigator.geolocation.clearWatch(watch);
  watch = navigator.geolocation.watchPosition(p => {
    seen(p.coords); const f = gpsWait; gpsWait = null; f?.(me);
  }, e => {
    const f = gpsWait; gpsWait = null;
    if (f) { toast(e.code === 1 ? 'Нет доступа к геолокации: разреши его в настройках iPhone' : 'GPS пока не поймал спутники'); f(null); }
  }, { enableHighAccuracy: true, maximumAge: 5000, timeout: 15000 });
}
const seen = k => { const first = !me; me = { c: [k.longitude, k.latitude], acc: k.accuracy, ts: Date.now() }; draw('me', FC([F(point(me.c), {})])); if (first && $('.where')) render(); if (!guide && meeting() && !pair.there && dist(me.c, meeting().c) < NEAR) return arrived(); report(); };
const mePlace = () => {
  const s = me && snap(g, me.c, { max: 500 });
  return s && { ...s, off: s.dist, at: me.c, name: 'Моё место', mark: 'mme', gps: true };
};
const onMap = ([x, y], [[w, s], [e, n]] = BOX) => x > w && x < e && y > s && y < n;
$('#bgps').onclick = () => locate(m => {
  if (!m) return;
  if (!onMap(m.c)) return toast('Ты сейчас за пределами карты');
  if (guide) { guide.follow = true; drawGuide(); return chase(); }
  map.easeTo({ center: m.c, zoom: Math.max(14, map.getZoom()) });
});
$('#b3d').onclick = ev => {
  const on = ev.currentTarget.getAttribute('aria-pressed') !== 'true';
  ev.currentTarget.setAttribute('aria-pressed', on);
  map.setTerrain(on ? { source: 'relief', exaggeration: 1.2 } : null);
  const cam = on ? { pitch: 60, bearing: 215 } : { pitch: 0, bearing: 0 }; // from the valley, as on the resort's own piste map
  map.setMaxBounds(on ? ROOM3D : ROOM);
  if (plan) fitTo(plan.steps.flatMap(s => s.line), cam); else map.easeTo(cam);
};
// aerial photo instead of the drawn relief; lines get a white edge so black pistes and lifts stay visible on dark forest
const photo = () => {
  $('#bsat').setAttribute('aria-pressed', opt.sat);
  for (const l of ['sat', 'case']) map.setLayoutProperty(l, 'visibility', opt.sat ? 'visible' : 'none');
  for (const l of ['area', 'shade', 'water', 'street', 'road0', 'road']) map.setLayoutProperty(l, 'visibility', opt.sat ? 'none' : 'visible');
};
$('#bsat').onclick = () => { opt.sat = !opt.sat; store.set('opt', opt); ready.then(photo); };
if (opt.sat) ready.then(photo);
// MapLibre ignores a two-finger twist until it covers 25 px of arc, 15-40° on a phone, so turning the map feels broken.
// It has no public setting for that; the library is vendored, so recheck this override when upgrading it.
// In 2D the stock threshold stays: there a pinch should not knock north off the top.
const twist = map.touchZoomRotate._touchRotate, stock = twist._isBelowThreshold;
twist._isBelowThreshold = function (v) { return map.getTerrain() ? Math.abs(v.angleWith(this._startVector)) * 180 / Math.PI < 5 : stock.call(this, v); };

/* ---------- friends ---------- */
// Mutual and off by default: who shows up on the map sees the others. iOS gives GPS only while the app is on screen,
// so a point tells where someone last looked at the map, and is worth nothing without its age
const mate = { on: false, n: '', id: Array.from(crypto.getRandomValues(new Uint8Array(4)), b => b.toString(16).padStart(2, 0)).join(''), ...store.get('mate', {}) };
let net = null, sent = 0;
function connect() {
  net ??= db(['localhost', '127.0.0.1'].includes(location.hostname) ? 'test' : 'main', news); net.on = mate.on;
  if (mate.on) { net.sync(); if (watch == null && !ride && !guide && navigator.geolocation) lookOut(); }
}
function report(now) { // every request counts against a daily limit shared by all
  if (!mate.on || !net || !me || !onMap(me.c) || me.acc > 200 || (!now && Date.now() - sent < 60e3)) return;
  sent = Date.now(); net.set({ loc: { [mate.id]: { n: mate.n, c: me.c.map(x => +x.toFixed(5)), t: me.ts, o: [opt.maxD, opt.blue], m: pair ? { id: pair.id, eta: eta() } : null } } }); // o, m: what a meeting needs to know
}
/** Others seen today. Anybody can write to the document, so nothing in it is taken on trust. */
function friends() {
  const l = net?.data?.loc, now = Date.now(); if (!mate.on || !l || typeof l !== 'object') return [];
  return Object.entries(l).filter(([id, v]) => id !== mate.id && typeof v?.n === 'string' && v.n.trim() && Array.isArray(v.c) && v.c.length === 2 && v.c.every(Number.isFinite) && onMap(v.c) && Number.isFinite(v.t) && day(new Date(v.t)) === day())
    .map(([id, v]) => ({ id, n: v.n.trim().slice(0, 20), c: v.c, t: Math.min(now, v.t), o: Array.isArray(v.o) && [0, 1, 2, 3].includes(v.o[0]) && v.o[1] >= 10 && v.o[1] <= 100 ? v.o : null, m: typeof v.m?.id === 'string' ? { id: v.m.id, eta: Number.isFinite(v.m.eta) ? v.m.eta : null } : null })).sort((a, b) => b.t - a.t).slice(0, 20);
}
const ago = t => { const m = Math.floor((Date.now() - t) / 60e3); return m < 2 ? 'только что' : m < 60 ? `${m} мин назад` : `${m / 60 | 0} ч${m % 60 ? ` ${m % 60} мин` : ''} назад`; };
const matePlace = m => { const s = snap(g, m.c, { max: 500 }); return s && { ...s, off: s.dist, at: m.c, name: m.n, mark: 'mm', mate: m.id, sub: `${ago(m.t)}, ${s.z} м` }; };
const mateRows = () => friends().map(m => `<button class="link" data-mate="${esc(m.id)}">${esc(m.n)}, ${ago(m.t)}</button>`).join('') || `<span class="dim">${net?.live ? 'Пока никого' : 'Нет связи, покажу, когда появится'}</span>`;
function drawMates() {
  draw('mates', FC(friends().map(m => F(point(m.c), { id: m.id, n: `${m.n}\n${ago(m.t)}`, old: Date.now() - m.t > 30 * 60e3 }))));
  const el = $('#mates'); if (el) { el.innerHTML = mateRows(); onMates(); }
}
const onMates = () => on('[data-mate]', b => {
  const m = friends().find(x => x.id === b.dataset.mate), p = m && matePlace(m); if (!m) return;
  if (p && !(from && to)) return choose(p, true);
  if (guide) guide.follow = false; back(); map.easeTo({ center: m.c, zoom: Math.max(14, map.getZoom()) }); // a chosen route stays
});
setInterval(() => { if (mate.on && !document.hidden) { drawMates(); drawPal(); } }, 30e3); // the age grows by itself

/* ---------- meeting ---------- */
// One calls, the other agrees, then both are guided to the same place by their own level and speed. The place never moves by itself:
// a phone without network would keep riding to the old one. Another place is another call.
const NEAR = 40, spots = [ // where people can find each other: stations and restaurants
  ...lifts.filter(e => !isSmall(e)).flatMap((e, i, l) => [e.a, e.b].map((n, t) => { const [x, y, z] = g.nodes[n], twin = l.some(o => o !== e && o.n === e.n); return { e: e.i, node: n, t, dist: 0, pt: [x, y], z, key: null, lift: closeKey(e), name: `${twin ? `${TYPE[e.t]} ` : ''}${e.n || TYPE[e.t]}, ${t ? 'наверху' : 'внизу'}`, mark: 'ml', sub: `${TYPE[e.t]} · ${z} м` }; })),
  ...pois.features.filter(f => f.properties.c === 'food').map(foodPlace).filter(Boolean).map(p => ({ ...p, food: true })),
];
const spotAt = c => { const d = p => dist(p.at ?? p.pt, c), p = spots.reduce((a, b) => d(b) < d(a) ? b : a); return d(p) < 30 ? p : null; };
let pair = store.get('pair', null), calling = null, palWas; // pair: { id of the meeting, there, link for the other one }; calling: { id whom, list }
const keepPair = p => { pair = p; store.set('pair', p); palWas = undefined; };
const mine = () => mate.on ? meetings(net?.data, mate.id) : [], friend = id => friends().find(m => m.id === id);
const meeting = () => pair && (mine().find(m => m.id === pair.id && !m.end) ?? null);
/** The latest call from a friend that still waits for an answer. */
const invited = () => { const now = meeting(); return mine().find(m => !m.mine && !m.yes && !m.end && Date.now() - m.t < 3600e3 && m.t > (now?.t ?? 0) && friend(m.who) && spotAt(m.c)) ?? null; };
const at = ms => { const d = new Date(ms); return `≈${hm(d.getHours() * 60 + d.getMinutes())}`; };
/** When I get there: ms, 0 once there, null when unknown. */
const eta = () => { const s = guide?.f.state; return pair?.there ? 0 : guide ? s.found && !s.lost ? Math.round(finish()) : null : plan ? Math.round(plan.at + plan.sec * 1000) : null; };
const skill = m => { const { per, dep } = service(true); return { ...opt, speed: opt.blue, ...(m?.o && { maxD: m.o[0], speed: m.o[1] }), closed: new Set(closed.keys()), per, dep }; };

function call(id) {
  if (!me || Date.now() - me.ts >= 60e3) say('Ищу тебя'); // also wakes the voice: iOS lets a page speak only from a tap
  calling = { id }; sel = null; render();
  locate(m => {
    if (calling?.id !== id) return; const f = friend(id), a = m && mePlace(), b = f && matePlace(f);
    if (!a || !b) { calling = null; if (m) toast(a ? `${f?.n ?? 'Друг'}: далеко от трасс` : 'Ты не на склоне'); return render(); }
    calling = { id, t: Date.now(), list: common(g, spots.filter(s => !closed.has(s.lift)), { from: a, opts: skill() }, { from: b, opts: skill(f) }) }; render();
  });
}
function callPanel() {
  const f = friend(calling.id), l = calling.list; if (!f) { calling = null; return render(); }
  const row = ({ to: p, mine: a, his: b }, i) => `<button class="item" data-i="${i}"><i class="mark ${p.mark}"></i><span class="grow"><b>${esc(p.name)}</b><br><span class="dim">${a.sec < 45 ? 'ты уже там' : `ты ${mins(a.sec)}`}, ${esc(f.n)} ${b.sec < 45 ? 'уже там' : mins(b.sec)}</span></span><b>${at(calling.t + Math.max(a.sec, b.sec) * 1000)}</b></button>`;
  panel(`<div class="row"><i class="mark mm"></i><div class="grow"><h2>Встреча: ${esc(f.n)}</h2><div class="dim">${Date.now() - f.t < 180e3 ? 'Где вы оба будете раньше всего' : `Точка друга: ${ago(f.t)}, время примерное`}</div></div><button class="x" aria-label="Закрыть">×</button></div>
    ${f.o ? '' : `<div class="warn">У друга старая версия карты: приглашение там не появится, пока её не откроют при интернете.</div>`}
    <div class="scroll">${!l ? '<p class="dim" style="padding:14px 0">Ищу тебя и считаю</p>' : l.map(row).join('') || `<div class="warn">Нет места, куда вы оба доедете${service().day !== 'Сегодня' ? ': подъёмники уже закрыты' : ' по своим трассам'}.</div>`}</div>`);
  on('.x', () => { calling = null; render(); }); on('[data-i]', b => { const x = l[b.dataset.i], id = Array.from(crypto.getRandomValues(new Uint8Array(4)), b => b.toString(16).padStart(2, 0)).join('');
    join(id, x.to, { ...stale(net.data), [id]: { a: mate.id, b: f.id, c: (x.to.at ?? x.to.pt).map(v => +v.toFixed(5)), t: Date.now() } }, encode(g, x.his.from, x.his.to, x.his.edges)); });
}
/** Both sides end up here: remember the meeting, tell the other one, go. */
function join(id, p, patch, link) {
  for (const m of mine()) if (m.id !== id && !m.end && (m.id === pair?.id || (!m.mine && !m.yes))) patch[m.id] = { end: mate.id }; // one meeting at a time
  stopGuide(); calling = sel = picking = fixed = null; tomorrow = shared = false; keepPair({ id, there: false, link });
  net.set({ meet: patch }); from = mePlace(); to = { ...p }; go(false);
  if (dist(me.c, p.at ?? p.pt) < NEAR) return arrived();
  if (plan) { startGuide(); onGuide({}); } if (!pair.there) report(true);
}
function invitePanel(m) {
  const f = friend(m.who), p = spotAt(m.c), a = mePlace(), r = a && routeAround(g, a, { ...p }, skill());
  panel(`<div class="row"><i class="mark mm"></i><div class="grow"><h2>${esc(f.n)} зовёт встретиться</h2><div class="dim">${Date.now() - m.t < 120e3 ? '' : `${ago(m.t)}. `}${esc(p.sub)}</div></div></div>
    <div class="where"><b>${esc(p.name)}</b><br>${r ? r.sec < 45 ? 'Ты уже там' : `Ты там через ${mins(r.sec)}` : a ? 'Туда нет дороги по твоим трассам' : 'Ищу тебя'}${f.m?.id === m.id && f.m.eta != null ? `, ${esc(f.n)} ${f.m.eta ? at(f.m.eta) : 'уже там'}` : ''}</div>
    <div class="row"><button class="btn grow" id="nope">Не могу</button>${a && !r ? '' : '<button class="btn main grow" id="yes">Поехали</button>'}</div><button class="link" id="other">Предложить другую точку</button>`);
  on('#nope', () => { net.set({ meet: { [m.id]: { end: mate.id } } }); render(); }); on('#other', () => call(m.who));
  on('#yes', () => { if (!me || Date.now() - me.ts >= 60e3) say('Ищу тебя'); locate(x => { if (!x) return; const a = mePlace(); if (!a) return toast('Ты не на склоне'); if (!routeAround(g, a, { ...p }, skill())) return render(); join(m.id, p, { [m.id]: { yes: Date.now() } }); }); });
}
function arrived() {
  stopGuide(); keepPair({ ...pair, there: true }); say('Ты на месте'); report(true); calling = sel = picking = null; render();
}
function therePanel() {
  panel(`<h2>Ты на месте</h2><div class="ends dim">${esc(to.name)}</div><div id="pal"></div><button class="btn main wide" id="met">Встретились</button>`); drawPal(); on('#met', clear);
}
/** Meeting over for me: found each other, gave up, or going somewhere else. */
function leave() { const id = pair.id; keepPair(null); if (net && mate.on) { net.set({ meet: { [id]: { end: mate.id } } }); report(true); } }
const palState = m => { const f = friend(m.who); return m.end ? 'end' : f?.m?.id === m.id && f.m.eta === 0 ? 'here' : m.mine && !m.yes ? 'wait' : 'yes'; };
function palText(m) {
  const f = friend(m.who), n = f?.n ?? 'Друг', s = palState(m), t = f?.m?.id === m.id && f.m.eta;
  return s === 'wait' ? net.live ? `${n}: жду ответа` : `Нет связи, ${n} пока не знает` : s === 'here' ? `${n} на месте` : t > Date.now() ? `${n} едет, ${at(t)}` : `${n} едет`;
}
function drawPal() { // how the other one is doing
  const el = $('#pal'), m = meeting(); if (!el) return; if (!m) return el.innerHTML = '';
  const ask = palState(m) === 'wait' && pair.link; el.innerHTML = `<i class="mark mm"></i><span class="grow">${esc(palText(m))}</span>${ask ? '<button class="btn" id="tell">Написать</button>' : ''}`;
  on('#tell', () => send(`Встречаемся: ${to.name}. Открой карту и нажми «Поехали».\n${SITE}#r=${pair.link}`));
}
/** Something came from the shared document. */
let invitedWas = null, palsWas = '';
function news() {
  drawMates(); if (!mate.on) { if (palsWas) { palsWas = ''; if ($('[data-hub]') && !picking) render(); } return; }
  const m = pair && mine().find(x => x.id === pair.id), s = m ? palState(m) : null, inv = invited(), f = m && friend(m.who), n = f?.n ?? 'Друг', free = !sheet.classList.contains('full') && !picking && !calling;
  net.every = pair || inv ? 10e3 : null; let redraw = false; const ids = pals(); if (ids !== palsWas) { palsWas = ids; redraw = !!$('[data-hub]'); }
  if (pair && !m) { keepPair(null); redraw = true; } // too old, or somebody wiped the document
  if (m && s !== palWas) {
    if (palWas && s === 'yes') { const min = f?.m?.eta && Math.max(1, Math.round((f.m.eta - Date.now()) / 60e3)); say(`${n} едет${min ? `, будет через ${plural(min, 'минуту', 'минуты', 'минут')}` : ''}`); }
    if (palWas && s === 'here') say(`${n} на месте`);
    const met = pair.there && palWas === 'here'; palWas = s;
    if (s === 'end') { const there = pair.there, t = m.yes || !m.mine ? `${n}: встреча закончена` : `${n}: не могу`; keepPair(null); if (!met && inv?.who !== m.who) { say(t); toast(t, 8000); } if (there) return clear(); redraw = true; } // the same person has just offered another place: that call speaks for itself
  }
  if (inv?.id !== invitedWas) { invitedWas = inv?.id; redraw = true; if (inv) say(`${friend(inv.who).n} зовёт встретиться.`, spotAt(inv.c).name); }
  if (redraw && free) render(); else drawPal(); if (guide) drawGuide();
}

/* ---------- routing ---------- */
function goTo(p) {
  to = p; sel = fixed = null;
  if (from) return go();
  locate(m => {
    from = m && mePlace();
    if (!from) { picking = 'from'; if (m) toast('Ты не на склоне: выбери старт'); return render(); }
    go();
  });
}
/** What the clock means right now. dep: seconds since midnight while lifts run, null when planning ahead. */
let tomorrow = false;
function service(live = !!pair) { // live: also after closing time, when only the way down is left
  const now = new Date(), min = now.getHours() * 60 + now.getMinutes(), p = period(g, day(now));
  if (!tomorrow && p >= 0 && (live || min <= SHIFT[p].close)) return { per: p, dep: !live && min < SHIFT[p].open ? null : min * 60 + now.getSeconds(), day: 'Сегодня' };
  const t = new Date(now); t.setDate(t.getDate() + 1);
  return { per: period(g, day(t)), dep: null, day: 'Завтра' };
}
function liftHours(e) {
  const s = service(), h = hours(e, s.per), d = e.rev != null && hours(e, s.per, -1), down = d ? `, вниз до ${hm(d.last)}` : '';
  if (!h) return s.per < 0 ? 'Сезон закрыт' : 'Часы работы неизвестны';
  if (s.dep == null) return `${s.day} ${hm(h.first)}–${hm(h.last)}${down}`;
  return s.dep > h.last * 60 ? `Уже закрыт: последний подъём был в ${hm(h.last)}${down}` : `${s.dep < h.first * 60 ? `Откроется в ${hm(h.first)}, последний` : 'Последний'} подъём ${hm(h.last)}${down}`;
}
const compute = (maxD = opt.maxD, x = {}) => {
  const { per, dep } = service(), o = { ...opt, speed: opt.blue, maxD, closed: new Set(closed.keys()), per, dep, ...(fixed && { only: fixed, closed: new Set() }), ...x };
  return routeAround(g, from, to, o);
};
function go(fit = true) {
  if (!from || !to) return render();
  { const m = meeting(); if (m && dist(to.at ?? to.pt, m.c) > NEAR) leave(); } // another finish
  plan = compute(); if (plan) plan.at = Date.now();
  store.set('last', { d: day(), r: encode(g, from, to, fixed ? [...fixed] : []), s: shared && !!fixed });
  draw('route', FC((plan?.steps ?? []).map(s => F(line(s.line), { k: s.k }))));
  if (guide) { if (!plan) stopGuide(); else if (way(plan) !== guide.way) { guide.f = follower(plan.steps); guide.way = way(plan); if (me) onGuide({}); } }
  render();
  if (plan && fit && !guide) fitTo(plan.steps.flatMap(s => s.line));
}
const way = r => r.steps.flatMap(s => s.keys).join();
const again = () => guide ? here(() => go(false)) : go(false); // under way the old start means nothing
function fitTo(c, cam = { bearing: map.getBearing(), pitch: map.getPitch() }) {
  if (!c.length) return;
  const b = new ml.LngLatBounds(); c.forEach(p => b.extend(p));
  map.fitBounds(b, { padding: { top: 70, bottom: Math.min(sheet.offsetHeight + 30, innerHeight - 190), left: 40, right: 70 }, maxZoom: 15.5, ...cam });
  if (cam.pitch) map.once('idle', () => { if (!touched) fit3d(c); });
}
// fitBounds knows nothing of perspective and mountains: measure where the line really lands and correct the camera
let touched = false; map.on('movestart', e => { touched = !!e.originalEvent; if (touched && guide?.follow) { guide.follow = false; drawGuide(); } });
function fit3d(c) {
  const get = () => ({ center: map.getCenter(), zoom: map.getZoom(), bearing: map.getBearing(), pitch: map.getPitch() }), start = get();
  const box = { l: 40, r: innerWidth - 80, t: 90, b: Math.max(200, innerHeight - sheet.offsetHeight - 30) };
  for (let i = 0; i < 8; i++) {
    const q = c.map(p => map.project(p)), xs = q.map(a => a.x), ys = q.map(a => a.y), l = Math.min(...xs), r = Math.max(...xs), t = Math.min(...ys), b = Math.max(...ys);
    const k = Math.min((box.r - box.l) / Math.max(1, r - l), (box.b - box.t) / Math.max(1, b - t)), dx = (l + r - box.l - box.r) / 2, dy = (t + b - box.t - box.b) / 2;
    if (Math.abs(dx) + Math.abs(dy) < 4 && k > .98 && k < 1.05) break;
    map.panBy([dx, dy], { animate: false }); map.jumpTo({ zoom: Math.min(15.5, map.getZoom() + Math.log2(k) * .8) });
  }
  const end = get(); map.jumpTo(start); map.easeTo({ ...end, duration: 500 });
}
function clear() {
  stopGuide(); if (meeting()) leave(); keepPair(null);
  store.set('last', null); if (location.hash) history.replaceState(null, '', location.pathname);
  tomorrow = shared = false; from = to = sel = plan = picking = fixed = null; draw('route', FC([])); render(); }
/* out of order: stays on the list until removed by hand */
function setKo(keys, name) {
  const t = Date.now(); for (const k of keys) name == null ? closed.delete(k) : closed.set(k, { n: name, t });
  store.set('ko', [...closed]); draw('net', netFC());
}
function here(then) { // fresh position as the new start
  if (!guide) me = null; locate(m => { const p = m && mePlace(); if (p) { from = p; fixed = null; } else if (m) toast('Ты не на склоне'); then(!!p); });
}
/** One entry per press: an unnamed piste may consist of several pieces. Lifts and pistes share names, so say which. */
function koList() {
  const m = new Map();
  for (const [k, c] of closed) {
    const id = c.t + c.n, e = g.edges.find(e => e.k !== 'w' && closeKey(e) === k), lift = k[0] === 'l';
    if (!m.has(id)) m.set(id, { ...c, keys: [], mark: lift ? 'ml' : 'm' + (e?.d ?? 1), kind: lift ? TYPE[e?.t] ?? 'Подъёмник' : `${ONE[e?.d ?? 1]} трасса`, short: lift ? c.n : `трасса ${c.n}` });
    m.get(id).keys.push(k);
  }
  return [...m.values()];
}
function koInRoute(keys, s, off = true) { // s: a step of the route or an edge
  const own = s.k === 'l' ? liftName(s) : s.n || 'без названия', was = plan && way(plan);
  if (plan?.steps.some(x => x.keys.some(k => keys.includes(k)))) fixed = null;
  setKo(keys, off ? own : null); if (guide && !fixed) { const p = mePlace(); if (p) from = p; } go(false);
  const same = plan && was?.endsWith(way(plan));
  toast(`${s.k === 'l' ? own : `Трасса ${own}`}: ${off ? 'КО' : s.k === 'l' ? 'снова работает' : 'снова открыта'}${!plan ? '' : same ? '. Маршрут не изменился' : '. Маршрут перестроен'}`);
  if (from.gps && !same && !guide) here(ok => ok && from && to && go(false)); // by now you may be far from where the route began
}

/* sharing: the link carries the whole route, there is no server */
const SITE = ['localhost', '127.0.0.1'].includes(location.hostname) ? 'https://dmitryotroshchenko.github.io/serre-chevalier/' : new URL('./', location.href).href;
async function share() {
  // one string: given text and url apart, iOS hands them over as two items and the receiver may keep only the text
  const msg = `${from.gps ? 'Маршрут до' : `${from.name} →`} ${to.name}, ${range(plan)}\n${SITE}#r=${encode(g, plan.from, plan.to, plan.edges)}`;
  send(msg);
}
async function send(msg) {
  if (navigator.share) try { return await navigator.share({ text: msg }); } catch (e) { if (e.name === 'AbortError') return; }
  try { await navigator.clipboard.writeText(msg); toast('Ссылка скопирована'); } catch { prompt('Скопируй ссылку', msg); }
}
const inLink = s => s.match(/#r=([\w.~-]+)/)?.[1];
function open(text, own) { // own: the route this phone had before the app was closed
  const r = decode(g, text); if (!r) { if (!own) toast('Не получилось прочитать маршрут из ссылки'); return render(); }
  tomorrow = false; sel = picking = null; fixed = r.only; shared = !own || own.s; from = r.from; to = r.to;
  if (from.gps) { from.name = own && !own.s ? 'Моё место' : 'Старт'; from.gps = !!own && !own.s; }
  ready.then(() => go()); if (r.stale && !own) toast('Карта с тех пор обновилась, маршрут посчитан заново');
}
addEventListener('hashchange', () => { const r = inLink(location.hash); if (r) open(r); });

/* ---------- panels ---------- */
let tt; function toast(t, ms = 4000, html) { const el = $('#toast'); el[html ? 'innerHTML' : 'textContent'] = t; el.hidden = false; clearTimeout(tt); tt = setTimeout(() => el.hidden = true, ms); }
const on = (s, f) => sheet.querySelectorAll(s).forEach(b => b.onclick = () => f(b));
function panel(html, full) { sheet.className = full ? 'full' : ''; sheet.innerHTML = html; }
const range = r => { const q = r.hi < 900 ? 1 : 5, a = Math.max(1, Math.floor(r.lo / 60 / q) * q), b = Math.max(a + 1, Math.ceil(r.hi / 60 / q) * q), h = m => m < 60 ? `${m}` : `${m / 60 | 0}:${String(m % 60).padStart(2, 0)}`; return b < 60 ? `${a}–${b} мин` : `${a < 60 ? '0:' + String(a).padStart(2, 0) : h(a)}–${h(b)} ч`; };
const metres = m => m < 1000 ? `${Math.max(10, Math.round(m / 10) * 10)} м` : `${(m / 1000).toFixed(1).replace('.', ',')} км`;
const plural = (n, a, b, c) => n + ' ' + (n % 10 === 1 && n % 100 !== 11 ? a : n % 10 > 1 && n % 10 < 5 && (n % 100 < 10 || n % 100 > 20) ? b : c);

function render() {
  draw('pins', FC([from && F(point(from.at ?? from.pt), { c: 'from' }), (sel ?? to) && F(point((sel ?? to).at ?? (sel ?? to).pt), { c: 'to' })].filter(Boolean)));
  const inv = !picking && !calling && invited(); if (calling) return callPanel(); if (inv) return invitePanel(inv);
  if (pair?.there && meeting() && to && !picking) return therePanel();
  if (picking) {
    panel(`<div class="row"><div class="grow"><h2>${picking === 'from' ? 'Откуда?' : 'Куда?'}</h2><div class="dim">Ткни на карте или найди по названию</div></div><button class="x" aria-label="Закрыть">×</button></div>
      <div class="row" style="margin-top:12px"><button class="btn ask" id="find">Найти</button>${picking === 'from' ? '<button class="btn" id="gps">Моё место</button>' : ''}</div>${picking === 'to' ? homes() : ''}`);
    on('[data-hub]', b => choose({ ...hubs[b.dataset.hub] }));
    on('.x', () => { picking = null; from && to ? go(false) : clear(); }); on('#find', search);
    on('#gps', () => locate(m => { const p = m && mePlace(); if (p) choose(p); else if (m) toast('Ты не на склоне: выбери старт на карте'); }));
  } else if (sel) {
    const near = (sel.near ?? []).filter(q => q.key !== sel.key), off = closed.has(sel.key), lift = sel.key && g.edges[sel.e].k === 'l' ? g.edges[sel.e] : null;
    panel(`<div class="row"><i class="mark ${sel.mark}"></i><div class="grow"><h2>${esc(sel.hub ? full(sel) : sel.name)}</h2><div class="dim">${esc(sel.sub)}</div>${sel.info ? `<div class="dim">${esc(sel.info)}</div>` : ''}${off ? `<b class="tight">${lift ? 'Отмечен как нерабочий' : 'Отмечена как закрытая'}</b>` : lift ? `<b>${liftHours(lift)}</b>` : ''}</div><button class="x" aria-label="Закрыть">×</button></div>
      <div class="row" style="margin-top:12px">${sel.mate ? '<button class="btn main grow" id="meet">Встретиться</button>' : ''}<button class="btn ${sel.mate ? '' : 'main grow'}" id="to">Сюда</button><button class="btn ${sel.mate ? '' : 'grow'}" id="from">Отсюда</button>${sel.key ? `<button class="btn" id="shut">${off ? 'Снять КО' : 'КО'}</button>` : ''}</div>
      ${near.length ? `<div class="near"><span class="dim">Рядом:</span>${near.map((q, i) => `<button class="link" data-near="${i}">${esc(full(q))}</button>`).join('')}</div>` : ''}`);
    on('[data-near]', b => { const q = near[b.dataset.near]; q.near = sel.near; sel = q; render(); });
    on('.x', () => { sel = null; render(); }); on('#to', () => goTo(sel)); on('#meet', () => call(sel.mate));
    on('#from', () => { from = sel; sel = null; if (to) go(); else { picking = 'to'; render(); } });
    on('#shut', () => { setKo([sel.key], off ? null : lift || g.edges[sel.e].n ? sel.name : 'без названия'); render(); });
  } else if (from && to) routePanel();
  else {
    if (fresh && !ride) return location.reload();
    panel(`<div class="row"><button class="btn ask" id="find">Куда едем?</button><button class="btn" id="set">Настройки</button></div>${homes()}${pals()}${koLink()}${offline === 'done' ? '' : `<div class="dim" id="off" style="margin-top:8px"></div>`}`);
    on('#ko', koPanel); on('#find', search); on('#set', settings); on('[data-hub]', b => goTo({ ...hubs[b.dataset.hub] })); on('[data-meet]', b => call(b.dataset.meet)); offText();
  }
}
const homes = () => `<div class="homes"><div class="dim">Возврат в долину</div>${hubs.map((h, i) => `<button data-hub="${i}">${h.name}</button>`).join('')}</div>`;
const pals = () => { const l = friends().filter(matePlace).slice(0, 4); return l.length ? `<div class="homes"><div class="dim">Встретиться</div>${l.map(m => `<button data-meet="${esc(m.id)}">${esc(m.n)}</button>`).join('')}</div>` : ''; };
const koLink = () => closed.size ? `<button class="link" id="ko">Не работает: ${esc(koList().map(c => c.short).join(', '))}</button>` : '';
function routePanel() {
  const lv = `<div class="levels" role="group" aria-label="Максимальная сложность">${LEVEL.map((l, i) => `<button data-d="${i}" aria-pressed="${opt.maxD === i}"><i class="mark m${i}"></i>${l}</button>`).join('')}</div>`;
  const icon = (id, name, d) => `<button class="act" id="${id}" aria-label="${name}"><svg viewBox="0 0 24 24"><path d="${d}"/></svg></button>`;
  const ends = `<div class="ends dim">${esc(from.name)} → ${esc(to.name)}</div>`, drop = '<button class="btn" id="drop">Сбросить</button>', gear = icon('set', 'Настройки', 'M4 7h9M19 7h1M4 17h1M11 17h9M16 4.2v5.6M8 14.2v5.6');
  const tail = `${from.gps || guide ? '<button class="btn wide" id="re" style="margin-top:12px">Пересчитать отсюда</button>' : ''}<div class="row" style="margin-top:8px"><button class="btn grow" id="chg">Другой старт</button><button class="btn grow" id="dst">Другой финиш</button></div>${koLink()}`;
  const s = service(), clock = x => hm(Math.floor(((plan?.dep ?? s.dep) + x) / 60)), sign = v => (v > 0 ? '+' : '−') + Math.abs(Math.round(v)) + ' м';
  if (!plan) {
    const alt = [0, 1, 2, 3].find(d => d > opt.maxD && compute(d)), ko = closed.size && compute(opt.maxD, { closed: new Set() }), m = s.dep != null && compute(opt.maxD, { late: true })?.missed;
    const why = [
      m && `Сегодня не успеть: ${esc(liftName(m))} закрывается в ${hm(m.h.last)}, а ты будешь там к ${clock(m.slow)} по медленной оценке.`,
      alt != null && `Проехать можно, если разрешить ${LEVEL[alt].toLowerCase()} трассы.`,
      ko && 'Мешает то, что отмечено нерабочим.',
      !m && !ko && alt == null && 'Эти точки не связаны между собой.'].filter(Boolean);
    panel(`<h2>Маршрута нет</h2>${ends}<div class="row" style="margin-top:8px"><button class="btn grow" id="drop">Сбросить</button>${gear}</div>` + lv + `<div class="warn">${why.join('<br>')}</div>`
      + (alt != null ? `<button class="btn main wide" data-d="${alt}">Разрешить ${LEVEL[alt].toLowerCase()}</button>` : '')
      + (m ? '<button class="btn wide" id="tmr" style="margin-top:8px">Посчитать на завтра</button>' : '') + tail);
  } else {
    const r = plan, step = (x, i) => {
      const t = x.k === 'l' ? `<b>${esc(TYPE[x.type])} ${esc(x.n ?? '')}</b>${x.down ? ', вниз' : ''}` : x.k === 'w' ? `<b>Пешком ${metres(x.len)}</b>` : `<b>${esc(x.n || ONE[x.d ?? 1] + ' без названия')}</b>`;
      const h = x.k === 'l' ? x.h ?? hours(g.edges.find(e => closeKey(e) === x.key), s.per, x.down ? -1 : 1) : null;
      const sub = x.k === 'l' ? `${mins(x.sec)}, ${sign(x.dz)}${x.wait > 30 ? `, откроется в ${hm(h.first)}` : ''}` : x.k === 'w' ? mins(x.sec) : `${mins(x.sec)}, ${metres(x.len)}, ${sign(x.dz)}`;
      const when = x.k !== 'l' ? '' : `<br><span class="when${x.margin != null && x.margin < TIGHT ? ' tight' : ''}">${r.dep == null ? '' : `там ≈${clock(x.eta)}, `}${h ? `закрывается ${hm(h.last)}` : 'часы неизвестны'}</span>`;
      return `<div class="item step" data-n="${i}"><button class="hit" data-i="${i}"><i class="mark ${x.k === 'l' ? 'ml' : x.k === 'w' ? 'mw' : 'm' + (x.d ?? 1)}"></i><span class="grow">${t}<br><span class="dim">${sub}</span>${when}</span></button>${x.keys.length ? `<button class="btn ko" data-ko="${i}" aria-label="${x.k === 'l' ? esc(liftName(x)) + ' не работает' : 'Трасса ' + esc(x.n || 'без названия') + ' закрыта'}, перестроить">КО</button>` : ''}</div>`;
    };
    // heading for the bottom of a lift usually means riding it
    const e = to.key && !to.t && g.edges[to.e].k === 'l' ? g.edges[to.e] : null, eh = e && r.dep != null && hours(e, s.per);
    const last = eh && { n: e.n, t: e.t, h: eh, slow: r.hi, margin: eh.last * 60 - r.dep - r.hi };
    const q = [r.tight, last].filter(x => x && x.margin < TIGHT).sort((x, y) => x.margin - y.margin)[0];
    const bad = fixed ? [...new Set(r.steps.filter(x => x.keys.some(k => closed.has(k))).map(x => x.k === 'l' ? liftName(x) : `трасса ${x.n || 'без названия'}`))] : [];
    // folded: two lines and the map; unfolded: everything. Under way the two lines are filled by drawGuide
    const lost = guide?.f.state.lost, brief = bad.length ? `<div class="ends tight">По пути нерабочее: ${esc(bad.join(', '))}</div>` : q ? `<div class="ends tight">Мало запаса: ${esc(liftName(q))} до ${hm(q.h.last)}</div>` : ends;
    const side = !opt.fold ? '' : lost ? '<button class="btn" id="re">Пересчитать</button>' : guide ? '<button class="btn" id="dark">Шаги</button>' : '<button class="btn main" id="lead">Вести</button>';
    const head = `<div class="row head"><button class="lines" id="lines">${guide ? '' : `<div class="time">${range(r)}</div>${opt.fold ? brief : ends}`}</button>${side}<button id="fold" aria-expanded="${!opt.fold}" aria-label="${opt.fold ? 'Развернуть маршрут' : 'Свернуть маршрут'}"><svg viewBox="0 0 24 24"><path d="${opt.fold ? 'M3.5 16.5 12 8l8.5 8.5' : 'M3.5 8 12 16.5 20.5 8'}"/></svg></button></div>${pair ? '<div id="pal"></div>' : ''}`;
    if (opt.fold) panel(head); else panel(head
      + `<div class="row bar">${guide ? '<button class="btn grow" id="halt">Закончить</button><button class="btn" id="dark">Шаги</button>' : `<button class="btn main grow" id="lead">Вести</button>${drop}`}${icon('share', 'Поделиться маршрутом', 'M12 15V3M8 6.5 12 2.7l4 3.8M6.5 10H5v11h14V10h-1.5')}${gear}</div>`
      + `<div class="scroll">${fixed && shared ? `<div class="dim">Маршрут по ссылке, время под твою скорость</div>` : ''}${bad.length ? `<div class="warn"><b>По пути нерабочее:</b> ${esc(bad.join(', '))}. Нажми «КО» у этого шага, чтобы объехать.</div>` : ''}${r.dep == null ? `<b>${s.per < 0 ? 'Сезон закрыт, часы работы не учтены' : `Расчёт на ${s.day.toLowerCase()}, без учёта закрытия`}</b>` : `<b>Прибытие ${clock(r.lo)}–${clock(r.hi)}</b>, выезд ${clock(0)}`}
      <div class="dim">${plural(r.lifts, 'подъёмник', 'подъёмника', 'подъёмников')}, спуски ${r.km.toFixed(1).replace('.', ',')} км${r.lifts && opt.queue ? `, очередь по ${opt.queue / 60} мин` : ''}</div>
      ${q ? `<div class="warn"><b>Мало запаса.</b> ${esc(liftName(q))} закрывается в ${hm(q.h.last)}, по медленной оценке будешь там в ${clock(q.slow)}.</div>` : ''}${lv}
      ${r.steps.map(step).join('')}${tail}</div>`);
    on('.hit', b => fitTo(r.steps[b.dataset.i].line)); on('[data-ko]', b => koInRoute(r.steps[b.dataset.ko].keys, r.steps[b.dataset.ko]));
    on('#fold', fold); on('#lines', fold); on('#lead', startGuide); on('#halt', () => { stopGuide(); go(); }); on('#dark', () => { guide.dark = true; drawGuide(); });
    drawPal(); if (guide) { drawGuide(); sheet.querySelector('.now')?.scrollIntoView({ block: 'center' }); }
  }
  on('#drop', askDrop); on('#share', share); on('#set', settings); on('[data-d]', b => { fixed = null; opt.maxD = +b.dataset.d; store.set('opt', opt); again(); }); on('#ko', koPanel);
  on('#tmr', () => { tomorrow = true; go(false); }); on('#re', () => here(ok => ok && go())); on('#chg', () => { picking = 'from'; render(); }); on('#dst', () => { picking = 'to'; render(); });
}
let foldAt = 0;
function fold() { // the panel jumps under the finger: the second half of a double tap must not press what is there now
  opt.fold = !opt.fold; store.set('opt', opt); foldAt = Date.now(); render();
  if (guide) return me && chase();
  if (plan && !touched) fitTo(plan.steps.flatMap(s => s.line));
}
sheet.addEventListener('click', e => { if (Date.now() - foldAt < 350) { e.stopPropagation(); e.preventDefault(); } }, true);
function askDrop() { // the harmless button sits where a double tap is likelier to land
  panel(`<h2>Сбросить маршрут?</h2><div class="ends dim">${esc(from.name)} → ${esc(to.name)}</div><div class="row"><button class="btn grow" id="yes">Сбросить</button><button class="btn main grow" id="no">Оставить</button></div>`);
  on('#yes', clear); on('#no', render);
}
function koPanel() {
  panel(`<div class="row"><h2 class="grow">Не работает</h2><button class="x" aria-label="Закрыть">×</button></div><div class="scroll">
    ${koList().map((c, i) => `<div class="item"><i class="mark ${c.mark}"></i><span class="grow"><b>${esc(c.n)}</b><br><span class="dim">${c.kind}, с ${new Date(c.t).toLocaleString('ru', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</span></span><button class="btn" data-ok="${i}">Убрать</button></div>`).join('')}
    <p class="dim" style="padding:14px 0">${closed.size ? 'Маршруты обходят всё из этого списка, пока не уберёшь.' : 'Список пуст. Отметить можно кнопкой «КО» в маршруте или после тапа по трассе либо подъёмнику на карте.'}</p></div>`, true);
  on('.x', back); on('[data-ok]', b => { setKo(koList()[b.dataset.ok].keys); koPanel(); });
}
const back = () => from && to && !guide ? go(false) : render();

/* ---------- search ---------- */
const index = [
  ...hubs.map(h => ({ n: h.name, m: 'mh', s: 'Возврат в долину', r: -1, go: () => ({ ...h }) })),
  ...lifts.filter(e => e.n).map(e => ({ n: e.n, m: 'ml', s: TYPE[e.t], r: 0, small: isSmall(e), go: () => edgePlace(e, g.nodes[e.a]) })),
  ...pois.features.filter(f => f.properties.c === 'food').map(f => ({ n: f.properties.n, m: 'mf', s: 'Еда', r: 1, go: () => foodPlace(f) })),
  ...[...pistes.filter(e => e.n).reduce((m, e) => { const k = norm(e.n) + e.d; if (!m.has(k) || e.z[0] > m.get(k).z[0]) m.set(k, e); return m; }, new Map()).values()].map(e => ({ n: e.n, m: 'm' + (e.d ?? 1), s: 'Начало трассы', r: 2, go: () => edgePlace(e, e.g[0]) })),
].map(x => ({ ...x, q: norm(x.n) })).sort((a, b) => a.r - b.r || a.q.localeCompare(b.q));
function search() {
  panel(`<div class="row" style="margin-bottom:8px"><input type="search" placeholder="Подъёмник, трасса, ресторан" aria-label="Поиск" autocomplete="off" autocorrect="off" enterkeyhint="search"><button class="x" aria-label="Закрыть">×</button></div><div class="scroll" id="res"></div>`, true);
  const inp = sheet.querySelector('input'), list = () => {
    const link = inLink(inp.value); if (link) return open(link); // the installed app cannot be opened by a link on iOS, but takes a pasted one
    const q = norm(inp.value.trim()), r = index.filter(x => !(x.small && opt.hideSmall) && (!q || x.q.includes(q))).sort((a, b) => q ? b.q.startsWith(q) - a.q.startsWith(q) : 0);
    $('#res').innerHTML = r.map(x => `<button class="item" data-i="${index.indexOf(x)}"><i class="mark ${x.m}"></i><span class="grow">${esc(x.n)}</span><span class="dim">${x.s}</span></button>`).join('') || '<p class="dim" style="padding:16px 0">Ничего не нашлось. Попробуй часть названия.</p>';
    on('#res .item', b => { const p = index[b.dataset.i].go(); p ? choose(p, true) : toast('Это место далеко от трасс'); });
  };
  inp.oninput = list; list(); on('.x', render); inp.focus();
}

/* ---------- settings ---------- */
function settings() {
  const seg = (k, vs) => `<div class="seg">${vs.map(([v, l]) => `<button data-k="${k}" data-v="${v}" aria-pressed="${opt[k] === v}">${l}</button>`).join('')}</div>`;
  const home = navigator.standalone || matchMedia('(display-mode: standalone)').matches;
  panel(`<div class="row"><h2 class="grow">Настройки</h2><button class="x" aria-label="Закрыть">×</button></div><div class="scroll">
    <div class="set"><div class="row"><span class="grow">Скорость на синих</span><b id="spv"></b></div>
      <div class="row" style="margin-top:8px"><button class="btn" data-sp="-1" aria-label="Медленнее">−</button><input type="range" id="sp" class="grow" min="10" max="100" step="1" value="${opt.blue}" aria-label="Скорость на синих, км/ч"><button class="btn" data-sp="1" aria-label="Быстрее">+</button></div>
      <div class="dim" id="spd" style="margin-top:8px"></div><button class="link" id="runs">Замеры за сегодня</button></div>
    <div class="set">Очередь на подъёмник${seg('queue', [[0, 'Нет'], [180, '3 мин'], [360, '6 мин'], [600, '10 мин']])}</div>
    <div class="set">Друзья на карте${mate.on ? `<div id="mates">${mateRows()}</div><div class="dim">Друзья видят тебя как «${esc(mate.n)}». Точка обновляется, пока карта открыта на экране.</div><button class="link" id="nomate">Убрать меня с карты</button>`
    : `<form id="mateon" class="row" style="margin:8px 0"><input type="text" name="n" class="grow" maxlength="20" placeholder="Твоё имя" aria-label="Твоё имя" autocomplete="off" value="${esc(mate.n)}"><button class="btn main">Включить</button></form><div class="dim">Вы видите друг друга: кто где последний раз открывал карту. Имя, место, уровень и скорость лежат на открытом сервере, прочитать их может кто угодно.</div>`}</div>
    <div class="set"><button class="sw" id="voice" role="switch" aria-checked="${opt.voice}"><span class="grow">Говорить, что дальше</span><i></i></button><div class="dim">Когда ведёт по маршруту. Включи, чтобы услышать пример.</div></div>
    <div class="set"><button class="sw" id="small" role="switch" aria-checked="${opt.hideSmall}"><span class="grow">Скрыть мелкие подъёмники</span><i></i></button><div class="dim">Детские ленты, верёвки и бугели короче 350 м. Маршрут всё равно может пройти через них.</div></div>
    <div class="set">Не работает<br>${koLink() || '<span class="dim">Список пуст. Отметить можно кнопкой «КО» в маршруте или в карточке.</span>'}</div>
    <div class="set">Офлайн<div class="dim" id="off"></div>${home ? '' : '<div class="dim" style="margin-top:6px">На iPhone: «Поделиться» → «На экран „Домой“», потом один раз открой с иконки при интернете и дождись «Карта сохранена».</div>'}</div>
    <p class="dim" style="padding:14px 0">Трассы и подъёмники: OpenStreetMap, ${g.date.split('-').reverse().join('.')}. Высоты: IGN. Часы: расписание курорта на зиму 2026–27. Приложение не знает, что сломалось или закрыто из-за погоды: сверяйся с табло.</p></div>`, true);
  on('.x', back); offText(); on('#ko', koPanel);
  onMates(); on('#nomate', () => { if (meeting()) leave(); mate.on = false; store.set('mate', mate); net.set({ loc: { [mate.id]: null } }); net.on = false; drawMates(); settings(); });
  const mf = $('#mateon'); if (mf) mf.onsubmit = e => { e.preventDefault(); const n = mf.n.value.trim(); if (!n) return mf.n.focus(); Object.assign(mate, { n, on: true }); store.set('mate', mate); sent = 0; connect(); if (me && Date.now() - me.ts < 60e3) report(); settings(); };
  on('#voice', () => { opt.voice = !opt.voice; store.set('opt', opt); hush(); if (opt.voice) say('Через 100 метров красная', 'Yret'); settings(); });
  on('#small', () => { opt.hideSmall = !opt.hideSmall; store.set('opt', opt); draw('net', netFC()); draw('stations', stationFC()); settings(); });
  on('[data-k]', b => { opt[b.dataset.k] = +b.dataset.v; store.set('opt', opt); settings(); });
  const sp = $('#sp'), show = () => {
    const v = opt.blue = +sp.value, a = averages(g, v).map(Math.round); store.set('opt', opt);
    $('#spv').textContent = `${v} км/ч`;
    $('#spd').textContent = `Красные ${Math.round(v * FACTOR[2])}, чёрные ${Math.round(v * FACTOR[3])}. На пологом меньше: быстрее уклона не поедешь. В среднем выходит: зелёные ${a[0]}, синие ${a[1]}, красные ${a[2]}, чёрные ${a[3]}.`;
  };
  sp.oninput = show; show(); on('[data-sp]', b => { sp.value = +sp.value + +b.dataset.sp; show(); }); on('#runs', runsPanel);
}

/* ---------- guidance ---------- */
// French names go to a French voice: a Russian one spells them out
const queue = new Set(); // Safari drops a phrase that waits its turn unless something still refers to it
function say(...parts) {
  if (!opt.voice || !window.speechSynthesis) return;
  const ru = t => !/[a-zà-ÿœ]/i.test(t), l = [];
  for (const t of parts.flatMap(t => t?.match(/[^a-zà-ÿœ]+|[^а-яё]+/gi) ?? []).map(t => t.trim()).filter(Boolean)) l.length && ru(t) && ru(l.at(-1)) ? l.push(`${l.pop()} ${t}`) : l.push(t); // one breath per language
  for (const t of l) {
    const u = Object.assign(new SpeechSynthesisUtterance(t), { lang: ru(t) ? 'ru-RU' : 'fr-FR' });
    queue.add(u); u.onend = u.onerror = () => queue.delete(u); speechSynthesis.speak(u);
  }
}
const hush = () => { window.speechSynthesis?.cancel(); queue.clear(); };
const aloud = s => s.k === 'l' ? [TYPE[s.type].toLowerCase(), s.n] : s.k === 'w' ? [`пешком ${Math.max(10, Math.round(s.len / 10) * 10)} метров`] : [ONE[s.d ?? 1].toLowerCase() + (s.n ? '' : ' без названия'), s.n];
const title = s => s.k === 'l' ? `${TYPE[s.type]} ${s.n ?? ''}` : s.k === 'w' ? 'Пешком' : s.n || `${ONE[s.d ?? 1]} без названия`;
const dot = s => `<i class="mark ${s.k === 'l' ? 'ml' : s.k === 'w' ? 'mw' : 'm' + (s.d ?? 1)}"></i>`;
function startGuide() {
  if (!navigator.geolocation) return toast('Геолокация недоступна');
  if (watch != null && !gpsWait) { navigator.geolocation.clearWatch(watch); watch = null; }
  guide = { f: follower(plan.steps), way: way(plan), follow: true, dark: false, awake: null, err: '', watch: null, fix: onGuide, draw: drawGuide };
  opt.fold = true; hush(); say(pair ? 'Встречаемся,' : 'Веду до', to.name); keepAwake(guide); watchGps(guide); render();
}
function stopGuide() {
  if (!guide) return; letGo(guide); guide = null; hush(); $('#steps').hidden = true; $('#bgps').setAttribute('aria-pressed', false);
}
function onGuide(k) {
  const was = guide.f.state, s = guide.f.feed({ t: me.ts, c: me.c, acc: me.acc, v: k.speed ?? null }), l = plan.steps;
  if (!was.found && s.found && !s.done) say('Сейчас', ...aloud(l[s.n]));
  for (const e of s.news) {
    if (e.is === 'next') say(!e.left ? 'Сейчас' : l[s.n].k === 'l' ? l[s.n].down ? 'Внизу' : 'Наверху' : e.left < 75 ? 'Дальше' : `Через ${Math.round(e.left / 50) * 50} метров`, ...aloud(l[e.n]), ...(e.then ? ['потом', ...aloud(l[e.then])] : []));
    if (e.is === 'lost') say(s.found ? 'Ты сошёл с маршрута' : 'Ты не на маршруте');
    if (e.is === 'done' && meeting()) return arrived();
    if (e.is === 'done') { stopGuide(); say('Приехали'); toast(`Приехали: ${to.name}`, 8000); return render(); }
  }
  if (was.lost !== s.lost && $('#lines')) render();
  chase();
}
const finish = () => { const s = guide.f.state; return Date.now() + (s.sec + plan.steps.slice(s.n + 1).filter(x => x.k === 'l').length * opt.queue) * 1000; };
function chase() { if (guide.follow && !guide.dark && onMap(me.c)) map.easeTo({ center: me.c, zoom: Math.max(14, map.getZoom()), offset: [0, -sheet.offsetHeight / 2], duration: 900 }); }
/** The two lines of the folded panel, marks in the unfolded list, and the dark screen for the pocket. */
function drawGuide() {
  if (!guide || !plan) return;
  const s = guide.f.state, l = plan.steps, a = l[s.n], b = l[s.n + 1], left = a.k === 'l' ? mins(s.left / a.len * a.sec) : metres(s.left), el = $('#lines');
  const state = guide.err || (s.lost ? s.found ? 'Ты сошёл с маршрута' : 'Ты не на маршруте' : !s.found ? 'Ищу тебя на маршруте' : '');
  if (el) el.innerHTML = state ? `<div class="${s.lost ? 'tight' : ''}"><b>${state}</b></div>` : `<div class="cur">${dot(a)}<b>${esc(title(a))}</b><span>${left}</span></div><div class="cur dim">${b ? `Дальше: ${dot(b)}<span class="nm">${esc(title(b))}</span>` : `Дальше финиш: ${esc(to.name)}`}</div>`;
  sheet.querySelectorAll('.step').forEach(x => { x.classList.toggle('now', s.found && +x.dataset.n === s.n); x.classList.toggle('past', s.found && +x.dataset.n < s.n); });
  $('#bgps').setAttribute('aria-pressed', guide.follow);
  const box = $('#steps'), was = box.hidden; box.hidden = !guide.dark; if (box.hidden) { if (!was) chase(); return; }
  const p = l[s.n - 1], m = meeting(), inv = invited();
  const more = x => x.k === 'l' ? `${mins(x.sec)}, ${x.h ? `закрывается ${hm(x.h.last)}` : `+${Math.round(x.dz)} м`}` : `${metres(x.len)}, −${Math.abs(Math.round(x.dz))} м`;
  box.querySelector('.st').textContent = `Шаг ${s.n + 1} из ${l.length}, ${m ? 'ты там' : 'финиш'} ${at(finish())}${m ? `\n${palText(m)}` : ''}`;
  box.querySelector('.three').innerHTML = `<div class="was">${p ? `${dot(p)}<span>${esc(title(p))}</span>` : ''}</div>
    <div class="is"><span>${esc(title(a))}</span><small>${dot(a)}${state && !s.lost ? '' : `ещё ${left}`}</small></div>
    <div class="next"><small>Дальше</small><span>${b ? dot(b) + esc(title(b)) : `Финиш: ${esc(to.name)}`}</span>${b ? `<small>${more(b)}</small>` : ''}</div>`;
  box.querySelector('.note').textContent = inv ? `${friend(inv.who).n} зовёт встретиться. Нажми «Карта»` : state || (guide.awake === false ? 'Экран может погаснуть, и я перестану вести. Отключи автоблокировку в настройках iPhone.' : 'Не гаси экран: без него iPhone не отдаёт GPS.');
}
$('#tomap').onclick = () => { if (guide) { guide.dark = false; drawGuide(); } };

/* ---------- speed measurement ---------- */
// append-only log; a run is never edited, only marked void once
const runs = store.get('runs', []);
const today = () => runs.filter(r => !r.void && new Date(r.t).toLocaleDateString('sv') === day());
const kmh = v => Math.round(v * 3.6), span = s => `${s / 60 | 0}:${String(Math.floor(s % 60)).padStart(2, 0)}`;
let ride = null;
function addRun(p) {
  if (byLift(g, p)) { ride && (ride.note = 'Спуск на подъёмнике не засчитан'); return; }
  const s = stats(p), c = calibrate(g, p);
  runs.push({ t: s.t, sec: Math.round(s.sec), dist: Math.round(s.dist), avg: s.avg, max: s.max, drop: s.drop == null ? null : Math.round(s.drop), m: Math.round(c.m), msec: Math.round(c.sec) });
  store.set('runs', runs.slice(-300)); if (ride) ride.note = '';
}
/* o: a speed run or guidance. Screen on and a steady stream of positions, both of which iOS drops when the app leaves the foreground */
async function keepAwake(o) {
  try { o.lock = await navigator.wakeLock.request('screen'); if (o.over) o.lock.release(); else o.awake = true; } catch { o.awake = false; }
}
function watchGps(o) {
  if (o.watch != null) navigator.geolocation.clearWatch(o.watch);
  o.watch = navigator.geolocation.watchPosition(({ coords: k }) => {
    if (o.over) return;
    o.err = ''; seen(k); o.fix(k); if (!o.over) o.draw();
  }, e => { if (!o.over) { o.err = e.code === 1 ? 'Нет доступа к геолокации: разреши его в настройках iPhone' : 'Жду GPS'; o.draw(); } }, { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 });
}
const letGo = o => { o.over = true; if (o.watch != null) navigator.geolocation.clearWatch(o.watch); o.lock?.release?.().catch(() => { }); if (mate.on && watch == null) lookOut(); };
function startRide() {
  if (!navigator.geolocation) return toast('Геолокация недоступна');
  ride = { rec: recorder(addRun), t0: Date.now(), beat: Date.now(), note: '', err: '', awake: null, watch: null, draw: drawRide, fix: k => ride.rec.feed({ t: Date.now(), c: [k.longitude, k.latitude], alt: k.altitude, v: k.speed, acc: k.accuracy }) };
  const el = $('#ride'); el.hidden = false;
  el.innerHTML = '<div class="st"></div><div class="big"><span id="rv"></span><small>км/ч</small></div><div class="cur"></div><div class="note"></div><button id="hold"><i></i><span>Удерживай, чтобы закончить</span></button>';
  let hold; const btn = $('#hold'), up = () => { clearTimeout(hold); btn.classList.remove('on'); };
  btn.onpointerdown = () => { btn.classList.add('on'); hold = setTimeout(stopRide, 1500); }; // a pocket must not be able to stop it
  btn.onpointerup = btn.onpointercancel = btn.onpointerleave = up; btn.oncontextmenu = e => e.preventDefault();
  btn.onkeydown = e => { if (e.key === 'Enter' && !e.repeat) stopRide(); };
  keepAwake(ride); watchGps(ride); drawRide();
  ride.timer = setInterval(() => {
    const now = Date.now(); if (now - ride.beat > 15000) ride.note = 'Приложение засыпало: этот кусок не измерен';
    ride.beat = now; ride.rec.tick(now); drawRide();
  }, 1000);
}
function stopRide() {
  if (!ride) return;
  ride.rec.stop(); clearInterval(ride.timer); letGo(ride);
  const note = ride.note; ride = null; $('#ride').hidden = true; if (note) toast(note); runsPanel();
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { for (const o of [ride, guide]) if (o) { keepAwake(o); watchGps(o); } if (mate.on && !ride && !guide) lookOut(); } });
const facts = r => `${metres(r.dist)}, ${span(r.sec)}, макс. ${kmh(r.max)} км/ч${r.drop == null ? '' : `, −${Math.max(0, Math.round(r.drop))} м`}`;
function drawRide() {
  if (!ride) return;
  const s = ride.rec.state(Date.now()), el = $('#ride'), last = today().filter(r => r.t >= ride.t0).at(-1);
  el.querySelector('.st').textContent = ride.err || { wait: 'Жду старта: разгонись до 15 км/ч', run: 'Замер идёт', slow: `Стоишь? Закончу через ${Math.ceil(s.left / 1000)} с`, lift: 'Подъём, не считаю' }[s.phase];
  el.className = s.phase; $('#rv').textContent = s.v == null ? '–' : kmh(s.v);
  el.querySelector('.cur').innerHTML = s.run ? `<b>Средняя ${kmh(s.run.avg)}</b><br>${facts(s.run)}` : last ? `<b>Прошлый спуск: ${kmh(last.avg)}</b><br>${facts(last)}` : '';
  el.querySelector('.note').textContent = ride.note || (ride.awake === false ? 'Экран может погаснуть, и замер прервётся. Отключи автоблокировку в настройках iPhone.' : 'Не гаси экран: без него iPhone не меряет.');
}
function runsPanel() {
  const l = today(), m = l.reduce((a, r) => a + r.m, 0), sec = l.reduce((a, r) => a + r.msec, 0), v = sec >= 60 ? Math.max(10, Math.min(100, kmh(m / sec))) : null;
  const dist = l.reduce((a, r) => a + r.dist, 0), time = l.reduce((a, r) => a + r.sec, 0);
  panel(`<div class="row"><h2 class="grow">Замеры за сегодня</h2><button class="x" aria-label="Закрыть">×</button></div><div class="scroll">${l.length ? `
    <div class="time" style="margin-top:8px">${kmh(dist / time)} км/ч</div><div class="dim">средняя за ${plural(l.length, 'спуск', 'спуска', 'спусков')}, ${metres(dist)}, макс. ${kmh(Math.max(...l.map(r => r.max)))} км/ч</div>
    ${v == null ? `<div class="warn">Для оценки маршрутов нужна хотя бы минута на трассах круче ${Math.round(STEEP * 100)}%: на пологом скорость задаёт гора, а не ты.</div>` : v === opt.blue ? `<div class="warn">Оценка маршрутов уже считает по ${v} км/ч.</div>` : `<button class="btn main wide" id="use" style="margin:12px 0 4px">Считать маршруты по ${v} км/ч</button><div class="dim">Это скорость на синих, вдоль склона. Красные и чёрные в замерах пересчитаны, пологое не учтено. Сейчас ${opt.blue}.</div>`}
    ${[...l].reverse().map(r => `<div class="item"><span class="grow"><b>${kmh(r.avg)} км/ч</b>, ${new Date(r.t).toLocaleTimeString('ru', { hour: '2-digit', minute: '2-digit' })}<br><span class="dim" style="white-space:normal">${facts(r)}</span></span><button class="link" data-void="${r.t}">Не считать</button></div>`).join('')}`
    : '<p class="dim" style="padding:12px 0">Пока пусто. Спуск короче 100 м не записывается.</p>'}
    <button class="btn wide" id="again" style="margin-top:14px">Начать замер</button></div>`, true);
  on('.x', back); on('#again', startRide);
  on('#use', () => { opt.blue = v; store.set('opt', opt); runsPanel(); });
  on('[data-void]', b => { runs.find(r => r.t === +b.dataset.void).void = Date.now(); store.set('runs', runs); runsPanel(); });
}
$('#bspeed').onclick = startRide;

/* ---------- offline ---------- */
let pct = 0;
function offText() {
  const el = $('#off'); if (!el) return;
  el.textContent = offline === 'done' ? 'Карта сохранена, интернет не нужен' : offline === 'fail' ? 'Карта не сохранилась целиком. Открой приложение ещё раз при интернете.' : offline === 'none' ? 'Этот браузер не умеет сохранять карту' : `Сохраняю карту на телефон: ${pct}%`;
}
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.onmessage = ({ data }) => {
    if (data.pct != null) { pct = data.pct; offline = 'wait'; } else if (data.state) offline = data.state;
    if (offline === 'done' && !sheet.classList.contains('full') && $('#off')) render(); else offText();
  };
  if (navigator.serviceWorker.controller) navigator.serviceWorker.addEventListener('controllerchange', () => { fresh = true; if (!from && !to && !sel && !picking && !sheet.classList.contains('full')) render(); });
  navigator.serviceWorker.register('sw.js').then(() => navigator.serviceWorker.ready).then(r => r.active.postMessage('check')).catch(() => { offline = 'fail'; offText(); });
  navigator.storage?.persist?.();
} else offline = 'none';
if (mate.on || store.get('db-main', {}).out?.length) connect(); // a goodbye may still be waiting for the network
const linked = inLink(location.hash), last = store.get('last');
if (linked) open(linked); else if (last?.d === day()) open(last.r, last); else render();
