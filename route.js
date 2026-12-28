// Pure routing: no DOM, so it can be tested with node.
const KX = 78720, KY = 111200;
export const dist = (a, b) => Math.hypot((a[0] - b[0]) * KX, (a[1] - b[1]) * KY);
// OSM spells some names two ways (Echaillon / Échaillon)
export const norm = s => (s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
// A piste closes as a whole, by name. "Stade" is not a name: four race courses on different slopes are called that.
export const closeKey = e => e.k === 'l' ? 'l' + e.w : 'p' + (norm(e.n) && norm(e.n) !== 'stade' ? norm(e.n) : e.w);

// The user sets the speed for blues, measured along the slope. Reds -10 %, blacks -50 %.
// Greens carry no percentage of their own: they are slow because they are flat, and gravity below takes care of that.
export const FACTOR = [1, 1, .9, .5];
const factor = d => FACTOR[d ?? 0];
// Textbook estimates for a recreational skier (85 kg, upright, groomed snow, 2000 m), not measurements.
const G = 9.81, FRICTION = .04, DRAG = .0036; // DRAG = air density * CdA / (2 * mass), 1/m
export const STEEP = .14; // gravity alone sustains 60 km/h from about here
/**
 * Ski part of a piste (fractions t0 -> t1, may run backwards) entering at `v` m/s, never faster than `full` m/s.
 * Speed carries over: a short flat is glided through, a long one ends in poling, a start from a lift needs run-up.
 */
function ski(e, v, full, t0, t1) {
  const n = e.h.length - 1, dir = t1 >= t0 ? 1 : -1, at = x => { const i = Math.min(n - 1, Math.floor(x)); return e.h[i] + (e.h[i + 1] - e.h[i]) * (x - i); };
  let x = t0 * n, sec = 0; const end = t1 * n;
  while ((end - x) * dir > 1e-9) {
    const nx = dir > 0 ? Math.min(end, Math.floor(x + 1e-9) + 1) : Math.max(end, Math.ceil(x - 1e-9) - 1);
    const flat = Math.max(.01, Math.abs(nx - x) * e.flat / n), drop = at(x) - at(nx), s = Math.hypot(flat, drop);
    const push = 1 / (1 / 1.5 + Math.max(0, -drop / flat) * 9); // poling on the flat, +9 s per metre climbed
    const steady = G * (drop - FRICTION * flat) / s / DRAG;     // v^2 where gravity, friction and drag balance
    const out = Math.min(full, Math.max(push, Math.sqrt(Math.max(0, steady + (v * v - steady) * Math.exp(-2 * DRAG * s)))));
    sec += s / Math.max(Math.min(push, full), (Math.min(v, full) + out) / 2);
    v = out; x = nx;
  }
  return { sec, v };
}
/** What a set speed really averages per grade across the resort, flats included, km/h. */
export function averages(g, speed) {
  return FACTOR.map((f, d) => {
    let m = 0, sec = 0; const full = speed / 3.6 * f;
    for (const e of g.edges) if (e.k === 'p' && (e.d ?? 0) === d && e.len >= 40) { m += e.len; sec += ski(e, full * .7, full, 0, 1).sec; }
    return m / sec * 3.6;
  });
}

export function prepare(g) {
  g.out = g.nodes.map(() => []);
  g.edges.forEach((e, i) => {
    e.i = i; e.d ??= null;
    if (e.k === 'p') { // lengths along the slope, not on the map
      e.flat = Math.max(e.len, .5); const ds = e.flat / (e.h.length - 1);
      e.len = e.h.slice(1).reduce((a, h, j) => a + Math.hypot(ds, h - e.h[j]), 0);
    }
    g.out[e.a].push([i, 1]);
    if (e.rev != null) g.out[e.b].push([i, -1]);
  });
  return g;
}

/** Nearest place on the network. Lifts can only be entered at a station, pistes anywhere. */
export function snap(g, p, { only, max = 400 } = {}) {
  let best = null;
  for (const e of g.edges) {
    if (e.k === 'w' || (only && !only(e))) continue;
    if (e.k === 'l') {
      for (const n of [e.a, e.b]) {
        const d = dist(g.nodes[n], p);
        if (!best || d < best.dist - 1) best = { e: e.i, node: n, t: n === e.a ? 0 : 1, dist: d, pt: g.nodes[n].slice(0, 2), z: g.nodes[n][2] };
      }
      continue;
    }
    let s = 0;
    for (let i = 1; i < e.g.length; i++) {
      const a = e.g[i - 1], b = e.g[i], L = dist(a, b);
      const dx = (b[0] - a[0]) * KX, dy = (b[1] - a[1]) * KY;
      const u = L ? Math.max(0, Math.min(1, ((p[0] - a[0]) * KX * dx + (p[1] - a[1]) * KY * dy) / (L * L))) : 0;
      const q = [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u], d = dist(q, p);
      if (!best || d < best.dist) best = { e: e.i, s: s + L * u, dist: d, pt: q, node: null };
      s += L;
    }
    if (best && best.e === e.i && best.node == null) {
      best.t = s ? Math.min(1, best.s / s) : 0;
      best.z = Math.round(e.z[0] + (e.z[1] - e.z[0]) * best.t);
    }
  }
  return best && best.dist <= max ? best : null;
}

/**
 * Places to continue from when standing on a piste that is marked closed: the nearest point of every open piste or lift around,
 * reached on foot. The very nearest one may lead nowhere, so the caller tries them all. An open place is returned as is.
 */
function aroundClosed(g, p, { closed, maxD = 3 }, end) {
  if (p.node != null || !closed?.has(closeKey(g.edges[p.e]))) return [p];
  const at = p.at ?? p.pt, near = new Map();
  for (const e of g.edges) {
    if (e.k === 'w' || closed.has(closeKey(e)) || (e.k === 'p' && (e.d ?? 0) > maxD)) continue;
    const s = snap(g, at, { max: 500, only: x => x === e }), k = closeKey(e);
    if (s && !(near.get(k)?.dist <= s.dist)) near.set(k, s);
  }
  const l = [...near.values()].sort((a, b) => a.dist - b.dist).slice(0, 12);
  return l.length ? l.map(s => ({ ...p, ...s, off: s.dist, at, up: Math.max(0, end ? p.z - s.z : s.z - p.z) })) : [p];
}
/** Like route(), but gets you off a closed piste (or to a restaurant on one) on foot, by whichever open piste is quickest. */
export function routeAround(g, from, to, opts) {
  let best = null;
  for (const a of aroundClosed(g, from, opts)) for (const b of to.at ? aroundClosed(g, to, opts, true) : [to]) {
    const r = route(g, a, b, opts); if (r && !(best?.sec <= r.sec)) best = Object.assign(r, { from: a, to: b });
  }
  return best;
}

/** Seconds from one place to every node, Infinity where there is no way. */
export function reach(g, from, opts) {
  const best = new Float64Array(g.nodes.length).fill(Infinity);
  for (const a of aroundClosed(g, from, opts)) route(g, a, null, opts).forEach((s, i) => { if (s < best[i]) best[i] = s; });
  return best;
}

function cut(line, t0, t1) { // part of a polyline between two fractions
  const L = line.slice(1).map((p, i) => dist(line[i], p)), T = L.reduce((a, b) => a + b, 0) || 1;
  const at = t => { let s = t * T, i = 0; while (i < L.length - 1 && s > L[i]) s -= L[i++]; const u = L[i] ? Math.min(1, s / L[i]) : 0, a = line[i], b = line[i + 1]; return [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u]; };
  let s = 0; const mid = [];
  line.forEach((p, i) => { if (i) s += L[i - 1]; if (s / T > t0 + 1e-6 && s / T < t1 - 1e-6) mid.push(p); });
  return [at(t0), ...mid, at(t1)];
}

// how far reality drifts from the estimate: quick and slow case
const FAST = { p: .85, l: 1, w: 1, q: 0 }, SLOW = { p: 1.6, l: 1.1, w: 1.2, q: 2 };

/** Season period (index) for a local date "YYYY-MM-DD", or -1. */
export const period = (g, date) => g.periods.findIndex(([a, b]) => date >= a && date <= b);
/** Opening window of a lift in minutes since midnight, or null when unknown. */
export function hours(e, per, dir = 1) {
  const h = e.hr?.[per];
  return h ? { first: h[0], last: dir > 0 ? h[1] : h[2] } : null;
}

function heap() { // smallest .sec first
  const a = [];
  return {
    push(x) { let i = a.push(x) - 1; while (i) { const p = (i - 1) >> 1; if (a[p].sec <= x.sec) break; a[i] = a[p]; i = p; } a[i] = x; },
    pop() {
      const top = a[0], x = a.pop(); if (!a.length) return top;
      let i = 0; for (;;) { let c = 2 * i + 1; if (c >= a.length) break; if (c + 1 < a.length && a[c + 1].sec < a[c].sec) c++; if (a[c].sec >= x.sec) break; a[i] = a[c]; i = c; }
      a[i] = x; return top;
    },
    get size() { return a.length; },
  };
}

/**
 * Fastest route. opts: maxD 0..3, speed km/h on blues, queue seconds per lift, closed Set of closeKey,
 * per: season period, dep: departure in seconds since midnight, or null to ignore opening hours,
 * only: Set of edge numbers, to follow a given path and nothing else (a shared route),
 * late: true to allow missed lifts (they come back with a negative margin, to explain why there is no route).
 * A lift counts as reachable when even the slow estimate gets there before the last ride. So every place keeps several
 * candidates: a later arrival can still win if its slow estimate is better.
 * Without a goal (to = null) it returns the seconds to every node instead.
 */
export function route(g, from, to, opts) {
  const { maxD = 3, speed = 60, queue = 180, closed = new Set(), per = -1, dep = null, late = false, only = null } = opts;
  const ok = e => only ? only.has(e.i) : !closed.has(closeKey(e)) && !(e.k === 'p' && (e.d ?? 0) > maxD);
  const N = g.nodes.length, best = new Float64Array(N + 1).fill(Infinity), Q = heap();
  const fe = g.edges[from.e], te = to && g.edges[to.e], goal = to ? to.node ?? N : -1, first = to ? null : new Float64Array(N).fill(Infinity);
  const go = (l, node, e, t0, t1) => {
    const dir = t1 >= t0 ? 1 : -1, r = e.k === 'p' ? ski(e, l.v, speed / 3.6 * factor(e.d), t0, t1) : { sec: (dir > 0 ? e.sec : e.rev) * Math.abs(t1 - t0), v: 0 };
    const s = r.sec, q = e.k === 'l' ? queue : 0;
    const h = dep != null && e.k === 'l' ? hours(e, per, dir) : null;
    if (h && !late && dep + l.hi > h.last * 60) return;
    const at = x => h ? Math.max(x, h.first * 60 - dep) : x; // too early: wait for the first ride
    const n = { node, prev: l, e, dir, t0, t1, s, h, v: r.v, sec: at(l.sec) + s + q, lo: at(l.lo) + s * FAST[e.k] + q * FAST.q, hi: at(l.hi) + s * SLOW[e.k] + q * SLOW.q };
    if (n.hi < best[node]) Q.push(n);
  };
  const off = p => p.off > 15 ? p.off : 0, walk = p => off(p) && off(p) + (p.up ?? 0) * 6; // metres off the network; seconds at 1 m/s, +6 s per metre climbed
  const tIn = walk(from), tOut = to ? walk(to) : 0, start = { v: 0, node: from.node ?? -1, sec: tIn, lo: tIn, hi: tIn * SLOW.w };
  if (from.node != null) Q.push(start);
  else { // already standing on this piste, so it is usable whatever the filter says
    go(start, fe.b, fe, from.t, 1);
    if (fe.rev != null) go(start, fe.a, fe, from.t, 0);
    if (to && to.node == null && fe === te && (to.t >= from.t || fe.rev != null)) go(start, N, fe, from.t, to.t);
  }
  let end = null;
  while (Q.size) {
    const l = Q.pop(), u = l.node;
    if (l.hi >= best[u]) continue;
    if (u === goal) { end = l; break; }
    if (first && l.sec < first[u]) first[u] = l.sec;
    best[u] = dep == null || late ? -Infinity : l.hi; // without a clock the first arrival is simply the best one
    if (to && to.node == null && ok(te)) {
      if (u === te.a) go(l, N, te, 0, to.t);
      if (u === te.b && te.rev != null) go(l, N, te, 1, to.t);
    }
    for (const [i, dir] of g.out[u]) { const e = g.edges[i]; if (ok(e)) go(l, dir > 0 ? e.b : e.a, e, dir > 0 ? 0 : 1, dir > 0 ? 1 : 0); }
  }
  if (first) return first;
  if (!end) return null;
  const legs = []; for (let l = end; l.prev; l = l.prev) legs.unshift(l);

  const steps = [], onFoot = (m, sec, line) => ({ k: 'w', n: null, d: null, len: m, dz: 0, sec, line, keys: [] });
  for (const l of legs) {
    const { e, dir } = l, lo = Math.min(l.t0, l.t1), hi = Math.max(l.t0, l.t1);
    const line = cut(e.g, lo, hi); if (dir < 0) line.reverse();
    const s = { k: e.k, n: e.n, d: e.d, type: e.t, est: e.est, down: e.k === 'l' && dir < 0, len: e.len * (hi - lo), dz: (e.z[1] - e.z[0]) * (l.t1 - l.t0), sec: l.s, line, keys: e.k === 'w' ? [] : [closeKey(e)] }; // keys: what to close to avoid this step
    if (e.k === 'l') Object.assign(s, { key: closeKey(e), wait: Math.max(0, l.sec - l.prev.sec - l.s - queue), eta: l.prev.sec, slow: l.prev.hi, h: l.h, margin: l.h ? l.h.last * 60 - dep - l.prev.hi : null });
    if (s.len < 1 && e.k !== 'l') { if (steps.length) steps.at(-1).sec += s.sec; continue; }
    const p = steps.at(-1);
    const same = p && p.k === s.k && s.k !== 'l' && norm(p.n) === norm(s.n);
    const tiny = p && s.k !== 'l' && p.k !== 'l' && (s.len < 60 || p.len < 60);
    if (same || tiny) {
      const main = s.len > p.len ? s : p;
      Object.assign(p, { keys: same ? [...new Set([...p.keys, ...s.keys])] : main.keys, k: main.k, n: main.n, d: same ? Math.max(p.d ?? 0, s.d ?? 0) : main.d, len: p.len + s.len, dz: p.dz + s.dz, sec: p.sec + s.sec, line: p.line.concat(s.line) });
    } else steps.push(s);
  }
  const rides = steps.filter(s => s.k === 'l'), timed = rides.filter(s => s.margin != null), pistes = steps.filter(s => s.k === 'p');
  const foot = (s, m, sec, line) => s?.k === 'w' ? Object.assign(s, { len: s.len + m, sec: s.sec + sec, line }) : null;
  if (tIn && !foot(steps[0], off(from), tIn, [from.at, ...(steps[0]?.line ?? [])])) steps.unshift(onFoot(off(from), tIn, [from.at, from.pt]));
  if (tOut && !foot(steps.at(-1), off(to), tOut, [...(steps.at(-1)?.line ?? []), to.at])) steps.push(onFoot(off(to), tOut, [to.pt, to.at]));
  return {
    steps, dep, edges: [...new Set(legs.map(l => l.e.i))], lifts: rides.length, sec: end.sec + tOut, lo: end.lo + tOut, hi: end.hi + tOut * SLOW.w,
    wait: rides.reduce((a, s) => a + s.wait, 0),
    km: pistes.reduce((a, s) => a + s.len, 0) / 1000,
    maxD: Math.max(-1, ...legs.filter(l => l.e.k === 'p').map(l => l.e.d ?? 0)),
    tight: timed.length ? timed.reduce((a, s) => s.margin < a.margin ? s : a) : null, // the lift with the least time to spare
    missed: timed.find(s => s.margin < 0) ?? null,
  };
}

/* ---------- a route as a short piece of text ---------- */
const b36 = x => Math.round(x).toString(36), num = s => parseInt(s, 36);
const b64 = s => btoa(String.fromCharCode(...new TextEncoder().encode(s))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64 = s => new TextDecoder().decode(Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0)));
/** version ~ from ~ to ~ edges. A place: edge, node, position on the edge, lng, lat, metres climbed off piste, kind, name. */
export function encode(g, from, to, edges = []) {
  const place = p => { const c = p.at ?? p.pt; return [b36(p.e), p.node == null ? '' : b36(p.node), b36(p.t * 1e4), b36(c[0] * 1e5), b36(c[1] * 1e5), b36(p.up ?? 0), (p.gps ? 'g' : p.hub ? 'h' : p.key ? 'k' : 'f') + (p.off > 15 ? 'o' : ''), b64(p.gps ? '' : p.name)].join('.'); };
  return [g.v, place(from), place(to), edges.map(b36).join('.')].join('~');
}
/** Back to { from, to, only }. After a map update edge numbers mean nothing: then only the two ends survive, and stale is set. */
export function decode(g, text) {
  try {
    const [v, a, b, path] = text.split('~'), stale = v !== g.v;
    const place = s => {
      const [e, n, t, x, y, up, kind, name] = s.split('.'), at = [num(x) / 1e5, num(y) / 1e5], o = { name: unb64(name), gps: kind[0] === 'g', hub: kind[0] === 'h', off: 0 };
      if (stale) { const q = snap(g, at, { max: 600 }); return q && { ...o, ...q, ...(q.dist > 15 ? { at, off: q.dist } : {}) }; }
      const E = g.edges[num(e)], node = n === '' ? null : num(n), T = num(t) / 1e4, pt = node == null ? cut(E.g, 0, T).at(-1) : g.nodes[node].slice(0, 2);
      return { ...o, e: E.i, node, t: T, pt, z: Math.round(E.z[0] + (E.z[1] - E.z[0]) * T), key: kind[0] === 'k' ? closeKey(E) : null, ...(kind[1] === 'o' ? { at, off: dist(at, pt), up: num(up) } : {}) };
    };
    const from = place(a), to = place(b), only = stale || !path ? null : new Set(path.split('.').map(num));
    if (!from || !to || [...only ?? []].some(i => !g.edges[i])) return null;
    return { from, to, only, stale };
  } catch { return null; }
}
