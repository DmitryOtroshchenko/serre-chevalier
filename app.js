import * as ml from './vendor/maplibre-gl.mjs';
import { prepare, snap, route, closeKey, norm, dist, hours, period, averages, FACTOR, STEEP } from './route.js';
import { recorder, stats, byLift, calibrate } from './speed.js';

const $ = s => document.querySelector(s), sheet = $('#sheet');
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const get = f => fetch(f).then(r => { if (!r.ok) throw Error(f); return r.json(); });
const COLOR = ['#1f9d4d', '#1b6fd0', '#d92b2b', '#15171a'], LEVEL = ['Зелёные', 'Синие', 'Красные', 'Чёрные'], ONE = ['Зелёная', 'Синяя', 'Красная', 'Чёрная'];
const TYPE = { gondola: 'Гондола', cable_car: 'Канатка', chair_lift: 'Кресло', platter: 'Бугель', drag_lift: 'Бугель', 't-bar': 'Бугель', rope_tow: 'Верёвка', magic_carpet: 'Лента' };
const store = { get(k, d) { try { return JSON.parse(localStorage[k]) ?? d; } catch { return d; } }, set(k, v) { try { localStorage[k] = JSON.stringify(v); } catch { } } };
const day = (d = new Date()) => d.toLocaleDateString('sv');
const hm = m => `${m / 60 | 0}:${String(Math.floor(m % 60)).padStart(2, 0)}`, TIGHT = 15 * 60; // seconds to spare that deserve a warning

const opt = { maxD: 2, blue: 60, queue: 180, hideSmall: true, ...store.get('opt', {}) };
const closed = new Map(store.get('ko', [])); // closeKey -> { n name, t since }
let from = null, to = null, sel = null, picking = null, me = null, watch = null, plan = null, offline = 'wait';

const [g, ctx, pois] = await Promise.all(['data/graph.json', 'data/ctx.json', 'data/pois.json'].map(get));
prepare(g);
const F = (geometry, properties) => ({ type: 'Feature', geometry, properties }), FC = features => ({ type: 'FeatureCollection', features });
const line = c => ({ type: 'LineString', coordinates: c }), point = c => ({ type: 'Point', coordinates: c });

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

const map = new ml.Map({
  container: 'map', maxBounds: BOX, minZoom: 10, maxZoom: 17.5, maxPitch: 70, attributionControl: false,
  bounds: AREA, fitBoundsOptions: { padding: { top: 20, bottom: 90, left: 10, right: 10 } },
  style: {
    version: 8,
    sources: {
      dem: { type: 'raster-dem', tiles: [new URL('dem/', location.href).href + '{z}/{x}/{y}.png'], encoding: 'terrarium', tileSize: 256, minzoom: 10, maxzoom: 14, bounds: [6.36, 44.78, 6.74, 45.08] },
      relief: { type: 'raster-dem', tiles: [new URL('dem/', location.href).href + '{z}/{x}/{y}.png'], encoding: 'terrarium', tileSize: 256, minzoom: 10, maxzoom: 12, bounds: [6.36, 44.78, 6.74, 45.08] },
      ctx: { type: 'geojson', data: ctx }, pois: { type: 'geojson', data: pois },
      net: { type: 'geojson', data: netFC() }, labels: { type: 'geojson', data: labelFC }, stations: { type: 'geojson', data: stationFC() },
      route: { type: 'geojson', data: FC([]) }, pins: { type: 'geojson', data: FC([]) }, me: { type: 'geojson', data: FC([]) },
    },
    layers: [
      { id: 'bg', type: 'background', paint: { 'background-color': '#f7f9fa' } },
      { id: 'area', type: 'fill', source: 'ctx', filter: ['in', ['get', 'c'], ['literal', ['forest', 'town', 'ice', 'water']]], paint: { 'fill-color': ['match', ['get', 'c'], 'forest', '#d5e0d6', 'town', '#e6e0d8', 'ice', '#e2f0f7', '#a9cbe0'] } },
      { id: 'shade', type: 'hillshade', source: 'dem', paint: { 'hillshade-exaggeration': .32, 'hillshade-shadow-color': '#4a6478', 'hillshade-highlight-color': '#ffffff', 'hillshade-accent-color': '#7b909f' } },
      { id: 'water', type: 'line', source: 'ctx', minzoom: 12, filter: ['in', ['get', 'c'], ['literal', ['river', 'stream']]], paint: { 'line-color': '#9fc3da', 'line-width': ['match', ['get', 'c'], 'river', 2, .8] } },
      { id: 'street', type: 'line', source: 'ctx', minzoom: 13, filter: is('c', 'street'), paint: { 'line-color': '#fff', 'line-width': z(13, 1, 16, 5) } },
      { id: 'road0', type: 'line', source: 'ctx', filter: is('c', 'road'), paint: { 'line-color': '#a9a297', 'line-width': z(10, 1.4, 16, 9) } },
      { id: 'road', type: 'line', source: 'ctx', filter: is('c', 'road'), paint: { 'line-color': '#fff', 'line-width': z(10, .6, 16, 6.5) } },
      { id: 'pfill', type: 'fill', source: 'ctx', filter: is('c', 'piste'), paint: { 'fill-color': byD, 'fill-opacity': .13 } },
      { id: 'routecase', type: 'line', source: 'route', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#15222e', 'line-width': z(10, 8, 16, 20) } },
      { id: 'route', type: 'line', source: 'route', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#ffb700', 'line-width': z(10, 6, 16, 17) } },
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
      { id: 'pin', type: 'circle', source: 'pins', paint: { 'circle-radius': 9, 'circle-color': ['match', ['get', 'c'], 'from', '#fff', '#ffb700'], 'circle-stroke-color': '#15222e', 'circle-stroke-width': 4 } },
      { id: 'acc', type: 'circle', source: 'me', paint: { 'circle-radius': 17, 'circle-color': '#0a7cff', 'circle-opacity': .2 } },
      { id: 'me', type: 'circle', source: 'me', paint: { 'circle-radius': 8, 'circle-color': '#0a7cff', 'circle-stroke-color': '#fff', 'circle-stroke-width': 3 } },
    ],
  },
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
const mins = s => s < 60 ? `${Math.max(5, Math.round(s / 5) * 5)} с` : `${Math.round(s / 60)} мин`;

map.on('click', ev => {
  const { x, y } = ev.point, box = r => [[x - r, y - r], [x + r, y + r]], c = [ev.lngLat.lng, ev.lngLat.lat];
  const f = map.queryRenderedFeatures(box(14), { layers: ['food', 'fname'].filter(l => map.getLayer(l)) })[0];
  let p = f && foodPlace(pois.features.find(q => q.properties.n === f.properties.n && dist(q.geometry.coordinates, f.geometry.coordinates) < 60) ?? f);
  if (!p) {
    const near = map.queryRenderedFeatures(box(18), { layers: ['piste', 'lift'] }).map(q => edgePlace(g.edges[q.properties.i], c));
    const lineDist = q => { const e = g.edges[q.e]; return e.k === 'l' ? Math.min(...segs(e.g, c)) : q.dist; };
    const atStation = q => { if (q.node == null) return Infinity; const m = map.project(q.pt); return Math.hypot(m.x - x, m.y - y); };
    p = near.filter(q => atStation(q) < 16).sort((a, b) => atStation(a) - atStation(b))[0] // a station sits on the piste: the station wins
      ?? near.sort((a, b) => lineDist(a) - lineDist(b))[0];
  }
  if (!p) { if (sel && !picking) { sel = null; render(); } else if (picking) toast('Ткни в трассу, подъёмник или ресторан'); return; }
  choose(p);
});
function segs(l, c) { return l.slice(1).map((b, i) => { const a = l[i], k = 78720, m = 111200, dx = (b[0] - a[0]) * k, dy = (b[1] - a[1]) * m, u = Math.max(0, Math.min(1, ((c[0] - a[0]) * k * dx + (c[1] - a[1]) * m * dy) / (dx * dx + dy * dy || 1))); return Math.hypot((c[0] - a[0]) * k - u * dx, (c[1] - a[1]) * m - u * dy); }); }

function choose(p, fly) {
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
  gpsWait = cb ?? null;
  if (watch != null) navigator.geolocation.clearWatch(watch);
  watch = navigator.geolocation.watchPosition(p => {
    me = { c: [p.coords.longitude, p.coords.latitude], acc: p.coords.accuracy, ts: Date.now() };
    draw('me', FC([F(point(me.c), {})]));
    const f = gpsWait; gpsWait = null; f?.(me);
  }, e => {
    const f = gpsWait; gpsWait = null;
    if (f) { toast(e.code === 1 ? 'Нет доступа к геолокации: разреши его в настройках iPhone' : 'GPS пока не поймал спутники'); f(null); }
  }, { enableHighAccuracy: true, maximumAge: 5000, timeout: 15000 });
}
const mePlace = () => {
  const s = me && snap(g, me.c, { max: 500 });
  return s && { ...s, off: s.dist, at: me.c, name: 'Моё место', mark: 'mme', gps: true };
};
$('#bgps').onclick = () => locate(m => {
  if (!m) return;
  const [[w, s], [e, n]] = BOX;
  if (m.c[0] < w || m.c[0] > e || m.c[1] < s || m.c[1] > n) return toast('Ты сейчас за пределами карты');
  map.easeTo({ center: m.c, zoom: Math.max(14, map.getZoom()) });
});
$('#b3d').onclick = ev => {
  const on = ev.currentTarget.getAttribute('aria-pressed') !== 'true';
  ev.currentTarget.setAttribute('aria-pressed', on);
  map.setTerrain(on ? { source: 'relief', exaggeration: 1.2 } : null);
  map.easeTo(on ? { pitch: 60, bearing: 215 } : { pitch: 0, bearing: 0 }); // from the valley, as on the resort's own piste map
};

/* ---------- routing ---------- */
function goTo(p) {
  to = p; sel = null;
  if (from) return go();
  locate(m => {
    from = m && mePlace();
    if (!from) { picking = 'from'; if (m) toast('Ты не на склоне: выбери старт'); return render(); }
    go();
  });
}
/** What the clock means right now. dep: seconds since midnight while lifts run, null when planning ahead. */
let tomorrow = false;
function service() {
  const now = new Date(), min = now.getHours() * 60 + now.getMinutes(), p = period(g, day(now));
  if (!tomorrow && p >= 0 && min <= SHIFT[p].close) return { per: p, dep: min < SHIFT[p].open ? null : min * 60 + now.getSeconds(), day: 'Сегодня' };
  const t = new Date(now); t.setDate(t.getDate() + 1);
  return { per: period(g, day(t)), dep: null, day: 'Завтра' };
}
function liftHours(e) {
  const s = service(), h = hours(e, s.per), d = e.rev != null && hours(e, s.per, -1), down = d ? `, вниз до ${hm(d.last)}` : '';
  if (!h) return s.per < 0 ? 'Сезон закрыт' : 'Часы работы неизвестны';
  if (s.dep == null) return `${s.day} ${hm(h.first)}–${hm(h.last)}${down}`;
  return s.dep > h.last * 60 ? `Уже закрыт: последний подъём был в ${hm(h.last)}${down}` : `${s.dep < h.first * 60 ? `Откроется в ${hm(h.first)}, последний` : 'Последний'} подъём ${hm(h.last)}${down}`;
}
const compute = (maxD = opt.maxD, x = {}) => { const { per, dep } = service(); return route(g, from, to, { ...opt, speed: opt.blue, maxD, closed: new Set(closed.keys()), per, dep, ...x }); };
function go(fit = true) {
  if (!from || !to) return render();
  plan = compute();
  draw('route', FC((plan?.steps ?? []).map(s => F(line(s.line), { k: s.k }))));
  render();
  if (plan && fit) fitTo(plan.steps.flatMap(s => s.line));
}
function fitTo(c) {
  if (!c.length) return;
  const b = new ml.LngLatBounds(); c.forEach(p => b.extend(p));
  map.fitBounds(b, { padding: { top: 70, bottom: Math.min(sheet.offsetHeight + 30, innerHeight * .62), left: 40, right: 70 }, maxZoom: 15.5, bearing: map.getBearing(), pitch: map.getPitch() });
}
function clear() { tomorrow = false; from = to = sel = plan = picking = null; draw('route', FC([])); render(); }
/* out of order: stays on the list until removed by hand */
function setKo(key, name) {
  name == null ? closed.delete(key) : closed.set(key, { n: name, t: Date.now() });
  store.set('ko', [...closed]); draw('net', netFC());
}
function here(then) { // fresh position as the new start
  me = null; locate(m => { const p = m && mePlace(); if (p) from = p; else if (m) toast('Ты не на склоне'); then(!!p); });
}
function koInRoute(s) {
  const n = liftName(s); setKo(s.key, n); go(false);
  toast(plan ? `${n}: КО. Маршрут перестроен` : `${n}: КО`);
  if (from.gps) here(ok => ok && from && to && go(false)); // by now you may be far from where the route began
}

/* ---------- panels ---------- */
let tt; function toast(t) { const el = $('#toast'); el.textContent = t; el.hidden = false; clearTimeout(tt); tt = setTimeout(() => el.hidden = true, 4000); }
const on = (s, f) => sheet.querySelectorAll(s).forEach(b => b.onclick = () => f(b));
function panel(html, full) { sheet.className = full ? 'full' : ''; sheet.innerHTML = html; }
const range = r => { const q = r.hi < 900 ? 1 : 5, a = Math.max(1, Math.floor(r.lo / 60 / q) * q), b = Math.max(a + 1, Math.ceil(r.hi / 60 / q) * q), h = m => m < 60 ? `${m}` : `${m / 60 | 0}:${String(m % 60).padStart(2, 0)}`; return b < 60 ? `${a}–${b} мин` : `${a < 60 ? '0:' + String(a).padStart(2, 0) : h(a)}–${h(b)} ч`; };
const metres = m => m < 1000 ? `${Math.max(10, Math.round(m / 10) * 10)} м` : `${(m / 1000).toFixed(1).replace('.', ',')} км`;
const plural = (n, a, b, c) => n + ' ' + (n % 10 === 1 && n % 100 !== 11 ? a : n % 10 > 1 && n % 10 < 5 && (n % 100 < 10 || n % 100 > 20) ? b : c);

function render() {
  draw('pins', FC([from && F(point(from.at ?? from.pt), { c: 'from' }), (sel ?? to) && F(point((sel ?? to).at ?? (sel ?? to).pt), { c: 'to' })].filter(Boolean)));
  if (picking) {
    panel(`<div class="row"><div class="grow"><h2>${picking === 'from' ? 'Откуда?' : 'Куда?'}</h2><div class="dim">Ткни на карте или найди по названию</div></div><button class="x" aria-label="Закрыть">×</button></div>
      <div class="row" style="margin-top:12px"><button class="btn ask" id="find">Найти</button>${picking === 'from' ? '<button class="btn" id="gps">Моё место</button>' : ''}</div>`);
    on('.x', () => { picking = null; from && to ? go(false) : clear(); }); on('#find', search);
    on('#gps', () => locate(m => { const p = m && mePlace(); if (p) choose(p); else if (m) toast('Ты не на склоне: выбери старт на карте'); }));
  } else if (sel) {
    const off = closed.has(sel.key), lift = sel.key && g.edges[sel.e].k === 'l' ? g.edges[sel.e] : null;
    panel(`<div class="row"><i class="mark ${sel.mark}"></i><div class="grow"><h2>${esc(sel.name)}</h2><div class="dim">${esc(sel.sub)}</div>${sel.info ? `<div class="dim">${esc(sel.info)}</div>` : ''}${off ? '<b class="tight">Отмечен как нерабочий</b>' : lift ? `<b>${liftHours(lift)}</b>` : ''}</div><button class="x" aria-label="Закрыть">×</button></div>
      <div class="row" style="margin-top:12px"><button class="btn main grow" id="to">Сюда</button><button class="btn grow" id="from">Отсюда</button></div>
      ${sel.key ? `<button class="link" id="shut" style="margin-top:6px">${off ? 'Снова работает' : lift ? 'КО: не работает' : 'Трасса закрыта'}</button>` : ''}`);
    on('.x', () => { sel = null; render(); }); on('#to', () => goTo(sel));
    on('#from', () => { from = sel; sel = null; if (to) go(); else { picking = 'to'; render(); } });
    on('#shut', () => { setKo(sel.key, off ? null : sel.name); if (from && to) { sel = null; go(false); } else render(); });
  } else if (from && to) routePanel();
  else {
    panel(`<div class="row"><button class="btn ask" id="find">Куда едем?</button><button class="btn" id="set">Настройки</button></div>${koLink()}${offline === 'done' ? '' : `<div class="dim" id="off" style="margin-top:8px"></div>`}`);
    on('#ko', koPanel); on('#find', search); on('#set', settings); offText();
  }
}
const koLink = () => closed.size ? `<button class="link" id="ko">Не работает: ${esc([...closed.values()].map(c => c.n).join(', '))}</button>` : '';
function routePanel() {
  const lv = `<div class="levels" role="group" aria-label="Максимальная сложность">${LEVEL.map((l, i) => `<button data-d="${i}" aria-pressed="${opt.maxD === i}"><i class="mark m${i}"></i>${l}</button>`).join('')}</div>`;
  const ends = `<div class="ends dim">${esc(from.name)} → ${esc(to.name)}</div>`, top = h => `<div class="row"><div class="grow">${h}</div><button class="x" aria-label="Закрыть маршрут">×</button></div>`;
  const s = service(), clock = x => hm(Math.floor(((plan?.dep ?? s.dep) + x) / 60)), sign = v => (v > 0 ? '+' : '−') + Math.abs(Math.round(v)) + ' м';
  if (!plan) {
    const alt = [0, 1, 2, 3].find(d => d > opt.maxD && compute(d)), m = s.dep != null && compute(opt.maxD, { late: true })?.missed;
    const why = [
      m && `Сегодня не успеть: ${esc(liftName(m))} закрывается в ${hm(m.h.last)}, а ты будешь там к ${clock(m.slow)} по медленной оценке.`,
      alt != null && `Проехать можно, если разрешить ${LEVEL[alt].toLowerCase()} трассы.`,
      !m && alt == null && (closed.size ? 'Мешает то, что отмечено нерабочим.' : 'Эти точки не связаны между собой.')].filter(Boolean);
    panel(top('<h2>Маршрута нет</h2>') + ends + lv + `<div class="warn">${why.join('<br>')}</div>`
      + (alt != null ? `<button class="btn main wide" data-d="${alt}">Разрешить ${LEVEL[alt].toLowerCase()}</button>` : '')
      + (m ? '<button class="btn wide" id="tmr" style="margin-top:8px">Посчитать на завтра</button>' : '') + koLink());
  } else {
    const r = plan, step = (x, i) => {
      const t = x.k === 'l' ? `<b>${esc(TYPE[x.type])} ${esc(x.n ?? '')}</b>${x.down ? ', вниз' : ''}` : x.k === 'w' ? `<b>Пешком ${metres(x.len)}</b>` : `<b>${esc(x.n || ONE[x.d ?? 1] + ' без названия')}</b>`;
      const h = x.k === 'l' ? x.h ?? hours(g.edges.find(e => closeKey(e) === x.key), s.per, x.down ? -1 : 1) : null;
      const sub = x.k === 'l' ? `${mins(x.sec)}, ${sign(x.dz)}${x.wait > 30 ? `, откроется в ${hm(h.first)}` : ''}` : x.k === 'w' ? mins(x.sec) : `${mins(x.sec)}, ${metres(x.len)}, ${sign(x.dz)}`;
      const when = x.k !== 'l' ? '' : `<br><span class="when${x.margin != null && x.margin < TIGHT ? ' tight' : ''}">${r.dep == null ? '' : `там ≈${clock(x.eta)}, `}${h ? `закрывается ${hm(h.last)}` : 'часы неизвестны'}</span>`;
      return `<div class="item step"><button class="hit" data-i="${i}"><i class="mark ${x.k === 'l' ? 'ml' : x.k === 'w' ? 'mw' : 'm' + (x.d ?? 1)}"></i><span class="grow">${t}<br><span class="dim">${sub}</span>${when}</span></button>${x.k === 'l' ? `<button class="btn ko" data-ko="${i}" aria-label="${esc(liftName(x))} не работает, перестроить">КО</button>` : ''}</div>`;
    };
    // heading for the bottom of a lift usually means riding it
    const e = to.key && !to.t && g.edges[to.e].k === 'l' ? g.edges[to.e] : null, eh = e && r.dep != null && hours(e, s.per);
    const last = eh && { n: e.n, t: e.t, h: eh, slow: r.hi, margin: eh.last * 60 - r.dep - r.hi };
    const q = [r.tight, last].filter(x => x && x.margin < TIGHT).sort((x, y) => x.margin - y.margin)[0];
    panel(top(`<div class="time">${range(r)}</div>`) + ends
      + `<div class="scroll">${r.dep == null ? `<b>${s.per < 0 ? 'Сезон закрыт, часы работы не учтены' : `Расчёт на ${s.day.toLowerCase()}, без учёта закрытия`}</b>` : `<b>Прибытие ${clock(r.lo)}–${clock(r.hi)}</b>, выезд ${clock(0)}`}
      <div class="dim">${plural(r.lifts, 'подъёмник', 'подъёмника', 'подъёмников')}, спуски ${r.km.toFixed(1).replace('.', ',')} км${r.lifts && opt.queue ? `, очередь по ${opt.queue / 60} мин` : ''}</div>
      ${q ? `<div class="warn"><b>Мало запаса.</b> ${esc(liftName(q))} закрывается в ${hm(q.h.last)}, по медленной оценке будешь там в ${clock(q.slow)}.</div>` : ''}${lv}
      ${r.steps.map(step).join('')}<div class="row" style="margin-top:12px">${from.gps ? '<button class="btn grow" id="re">Пересчитать отсюда</button>' : ''}<button class="btn grow" id="chg">Другой старт</button></div>${koLink()}</div>`);
    on('.hit', b => fitTo(r.steps[b.dataset.i].line)); on('[data-ko]', b => koInRoute(r.steps[b.dataset.ko]));
  }
  on('.x', clear); on('[data-d]', b => { opt.maxD = +b.dataset.d; store.set('opt', opt); go(false); }); on('#ko', koPanel);
  on('#tmr', () => { tomorrow = true; go(false); }); on('#re', () => here(ok => ok && go())); on('#chg', () => { picking = 'from'; render(); });
}
function koPanel() {
  panel(`<div class="row"><h2 class="grow">Не работает</h2><button class="x" aria-label="Закрыть">×</button></div><div class="scroll">
    ${closed.size ? [...closed].map(([k, c]) => `<div class="item"><span class="grow"><b>${esc(c.n)}</b><br><span class="dim">с ${new Date(c.t).toLocaleString('ru', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</span></span><button class="btn" data-ok="${esc(k)}">Убрать</button></div>`).join('') : ''}
    <p class="dim" style="padding:14px 0">${closed.size ? 'Маршруты обходят всё из этого списка, пока не уберёшь.' : 'Список пуст. Отметить можно кнопкой «КО» в маршруте или в карточке подъёмника и трассы.'}</p></div>`, true);
  on('.x', back); on('[data-ok]', b => { setKo(b.dataset.ok); koPanel(); });
}
const back = () => from && to ? go(false) : render();

/* ---------- search ---------- */
const index = [
  ...lifts.filter(e => e.n).map(e => ({ n: e.n, m: 'ml', s: TYPE[e.t], r: 0, small: isSmall(e), go: () => edgePlace(e, g.nodes[e.a]) })),
  ...pois.features.filter(f => f.properties.c === 'food').map(f => ({ n: f.properties.n, m: 'mf', s: 'Еда', r: 1, go: () => foodPlace(f) })),
  ...[...pistes.filter(e => e.n).reduce((m, e) => { const k = norm(e.n) + e.d; if (!m.has(k) || e.z[0] > m.get(k).z[0]) m.set(k, e); return m; }, new Map()).values()].map(e => ({ n: e.n, m: 'm' + (e.d ?? 1), s: 'Начало трассы', r: 2, go: () => edgePlace(e, e.g[0]) })),
].map(x => ({ ...x, q: norm(x.n) })).sort((a, b) => a.r - b.r || a.q.localeCompare(b.q));
function search() {
  panel(`<div class="row" style="margin-bottom:8px"><input type="search" placeholder="Подъёмник, трасса, ресторан" aria-label="Поиск" autocomplete="off" autocorrect="off" enterkeyhint="search"><button class="x" aria-label="Закрыть">×</button></div><div class="scroll" id="res"></div>`, true);
  const inp = sheet.querySelector('input'), list = () => {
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
    <div class="set"><button class="sw" id="small" role="switch" aria-checked="${opt.hideSmall}"><span class="grow">Скрыть мелкие подъёмники</span><i></i></button><div class="dim">Детские ленты, верёвки и бугели короче 350 м. Маршрут всё равно может пройти через них.</div></div>
    <div class="set">Не работает<br>${koLink() || '<span class="dim">Список пуст. Отметить можно кнопкой «КО» в маршруте или в карточке.</span>'}</div>
    <div class="set">Офлайн<div class="dim" id="off"></div>${home ? '' : '<div class="dim" style="margin-top:6px">На iPhone: «Поделиться» → «На экран „Домой“», потом один раз открой с иконки при интернете и дождись «Карта сохранена».</div>'}</div>
    <p class="dim" style="padding:14px 0">Трассы и подъёмники: OpenStreetMap, ${g.date.split('-').reverse().join('.')}. Высоты: IGN. Часы: расписание курорта на зиму 2026–27. Приложение не знает, что сломалось или закрыто из-за погоды: сверяйся с табло.</p></div>`, true);
  on('.x', back); offText(); on('#ko', koPanel);
  on('#small', () => { opt.hideSmall = !opt.hideSmall; store.set('opt', opt); draw('net', netFC()); draw('stations', stationFC()); settings(); });
  on('[data-k]', b => { opt[b.dataset.k] = +b.dataset.v; store.set('opt', opt); settings(); });
  const sp = $('#sp'), show = () => {
    const v = opt.blue = +sp.value, a = averages(g, v).map(Math.round); store.set('opt', opt);
    $('#spv').textContent = `${v} км/ч`;
    $('#spd').textContent = `Красные ${Math.round(v * FACTOR[2])}, чёрные ${Math.round(v * FACTOR[3])}. На пологом меньше: быстрее уклона не поедешь. В среднем выходит: зелёные ${a[0]}, синие ${a[1]}, красные ${a[2]}, чёрные ${a[3]}.`;
  };
  sp.oninput = show; show(); on('[data-sp]', b => { sp.value = +sp.value + +b.dataset.sp; show(); }); on('#runs', runsPanel);
}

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
async function keepAwake() {
  try { ride.lock = await navigator.wakeLock.request('screen'); if (!ride) return; ride.awake = true; } catch { if (ride) ride.awake = false; }
}
function watchRide() {
  if (ride.watch != null) navigator.geolocation.clearWatch(ride.watch);
  ride.watch = navigator.geolocation.watchPosition(({ coords: k }) => {
    if (!ride) return;
    ride.err = ''; ride.rec.feed({ t: Date.now(), c: [k.longitude, k.latitude], alt: k.altitude, v: k.speed, acc: k.accuracy });
    me = { c: [k.longitude, k.latitude], acc: k.accuracy, ts: Date.now() }; draw('me', FC([F(point(me.c), {})])); drawRide();
  }, e => { if (ride) { ride.err = e.code === 1 ? 'Нет доступа к геолокации: разреши его в настройках iPhone' : 'Жду GPS'; drawRide(); } }, { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 });
}
function startRide() {
  if (!navigator.geolocation) return toast('Геолокация недоступна');
  ride = { rec: recorder(addRun), t0: Date.now(), beat: Date.now(), note: '', err: '', awake: null, watch: null };
  const el = $('#ride'); el.hidden = false;
  el.innerHTML = '<div class="st"></div><div class="big"><span id="rv"></span><small>км/ч</small></div><div class="cur"></div><div class="note"></div><button id="hold"><i></i><span>Удерживай, чтобы закончить</span></button>';
  let hold; const btn = $('#hold'), up = () => { clearTimeout(hold); btn.classList.remove('on'); };
  btn.onpointerdown = () => { btn.classList.add('on'); hold = setTimeout(stopRide, 1500); }; // a pocket must not be able to stop it
  btn.onpointerup = btn.onpointercancel = btn.onpointerleave = up; btn.oncontextmenu = e => e.preventDefault();
  btn.onkeydown = e => { if (e.key === 'Enter' && !e.repeat) stopRide(); };
  keepAwake(); watchRide(); drawRide();
  ride.timer = setInterval(() => {
    const now = Date.now(); if (now - ride.beat > 15000) ride.note = 'Приложение засыпало: этот кусок не измерен';
    ride.beat = now; ride.rec.tick(now); drawRide();
  }, 1000);
}
function stopRide() {
  if (!ride) return;
  ride.rec.stop(); clearInterval(ride.timer); navigator.geolocation.clearWatch(ride.watch); ride.lock?.release?.().catch(() => { });
  const note = ride.note; ride = null; $('#ride').hidden = true; if (note) toast(note); runsPanel();
}
document.addEventListener('visibilitychange', () => { if (ride && document.visibilityState === 'visible') { keepAwake(); watchRide(); } });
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
    ${v == null ? '<div class="warn">Для оценки маршрутов нужна хотя бы минута на трассах круче ${STEEP * 100 | 0}%: на пологом скорость задаёт гора, а не ты.</div>' : v === opt.blue ? `<div class="warn">Оценка маршрутов уже считает по ${v} км/ч.</div>` : `<button class="btn main wide" id="use" style="margin:12px 0 4px">Считать маршруты по ${v} км/ч</button><div class="dim">Это скорость на синих, вдоль склона. Красные и чёрные в замерах пересчитаны, пологое не учтено. Сейчас ${opt.blue}.</div>`}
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
  navigator.serviceWorker.register('sw.js').then(() => navigator.serviceWorker.ready).then(r => r.active.postMessage('check')).catch(() => { offline = 'fail'; offText(); });
  navigator.storage?.persist?.();
} else offline = 'none';
render();
