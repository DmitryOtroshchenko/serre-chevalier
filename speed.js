// Speed measurement: turns a stream of GPS fixes into ski runs. No DOM, tested with node.
import { dist, snap, FACTOR, STEEP } from './route.js';
export const GO = 15 / 3.6, SLOW = 10 / 3.6, STOP = 60e3; // start at 15 km/h; end after a minute below 10
const GAP = 20e3;   // no fixes for this long while moving: the phone slept, nothing after it can be trusted
const CLIMB = 25;   // metres gained inside a "run": that is a lift
const MIN = 100;    // metres; shorter bursts are not a run

/** fix: { t ms, c [lon,lat], alt m|null, v m/s|null, acc m }. onRun gets the points of each finished run. */
export function recorder(onRun) {
  let last = null, tail = [], fastIn = 0, run = null, low = 0, fast = 0, lift = null;
  const speedOf = f => {
    if (f.v != null && f.v >= 0) return f.v;
    const a = tail.find(q => f.t - q.t <= 6000) ?? null; // no Doppler speed: average over a few seconds, single steps are too noisy
    return a && f.t > a.t ? dist(a.c, f.c) / ((f.t - a.t) / 1000) : 0;
  };
  function finish(end = run.length - 1) { // the run ends at its last fast moment, so the waiting minute never counts
    while (end > 0 && run[end].v < SLOW) end--;
    const pts = run.slice(0, end + 1); run = null; fastIn = 0;
    if (pts.length > 1 && stats(pts).dist >= MIN) onRun(pts);
  }
  const rec = {
    tick(t) { if (run && t - run[fast].t > STOP) finish(); },
    feed(f) {
      if (f.acc > 50 || (last && f.t <= last.t)) return;
      const p = { t: f.t, c: f.c, alt: f.alt ?? null, v: speedOf(f) };
      if (run && p.t - last.t > GAP && last.v >= SLOW) finish();
      rec.tick(p.t);
      if (last && p.t - last.t > GAP) { fastIn = 0; tail = []; }
      if (lift && p.alt != null) { lift.top = Math.max(lift.top, p.alt); if (p.alt < lift.top - 10) lift = null; }
      if (run) {
        run.push(p);
        if (p.v >= SLOW) fast = run.length - 1;
        if (p.alt != null) {
          if (run[low].alt == null || p.alt <= run[low].alt) low = run.length - 1;
          else if (p.alt - run[low].alt > CLIMB) { lift = { top: p.alt }; finish(low); }
        }
      } else if (!lift) {
        fastIn = p.v >= GO ? fastIn + 1 : 0;
        if (fastIn === 2) { run = [last, p]; low = p.alt != null && last.alt != null && last.alt < p.alt ? 0 : 1; fast = 1; } // two fixes in a row: one can be a glitch
      }
      last = p; tail.push(p); if (tail.length > 12) tail.shift();
    },
    stop() { if (run) finish(); },
    state(t) {
      return { v: last && t - last.t < 10000 ? last.v : null, phase: run ? (t - run[fast].t > 3000 ? 'slow' : 'run') : lift ? 'lift' : 'wait',
        left: run ? Math.max(0, STOP - (t - run[fast].t)) : null, run: run && stats(run) };
    },
  };
  return rec;
}

const step = (a, b) => { const dt = (b.t - a.t) / 1000; return dt > 5 ? dist(a.c, b.c) : (a.v + b.v) / 2 * dt; };
export function stats(p) {
  let d = 0, max = 0;
  for (let i = 1; i < p.length; i++) {
    d += step(p[i - 1], p[i]);
    if (i > 1) max = Math.max(max, [p[i - 2].v, p[i - 1].v, p[i].v].sort((a, b) => a - b)[1]); // median of three drops GPS spikes
  }
  const sec = (p.at(-1).t - p[0].t) / 1000, a = p.find(q => q.alt != null)?.alt, b = p.findLast(q => q.alt != null)?.alt;
  return { t: p[0].t, sec, dist: d, avg: sec ? d / sec : 0, max, drop: a == null ? null : a - b };
}

const toLine = (c, l) => { // metres from a point to a polyline
  let m = Infinity;
  for (let i = 1; i < l.length; i++) {
    const a = l[i - 1], b = l[i], L = dist(a, b) || 1, w = dist(a, c), q = [78720, 111200];
    const u = Math.max(0, Math.min(1, ((c[0] - a[0]) * q[0] * (b[0] - a[0]) * q[0] + (c[1] - a[1]) * q[1] * (b[1] - a[1]) * q[1]) / (L * L)));
    m = Math.min(m, u ? dist(c, [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u]) : w);
  }
  return m;
};
/** Riding a gondola down passes every speed and height test, but it follows the cable. */
export function byLift(g, p) {
  const s = p.filter((_, i) => i % Math.ceil(p.length / 60) === 0);
  return g.edges.some(e => e.k === 'l' && e.rev != null && s.filter(q => toLine(q.c, e.g) < 15).length >= s.length * .95);
}
/**
 * Metres and seconds that tell the speed setting: only where the piste is steep enough that the skier, not gravity,
 * chooses the speed. Metres run along the slope (GPS measures flat) and are scaled up by the grade penalty.
 */
export function calibrate(g, p) {
  let m = 0, sec = 0, k = null, at = -Infinity;
  for (let i = 1; i < p.length; i++) {
    if (p[i].t - at >= 3000) {
      at = p[i].t; k = null; const s = snap(g, p[i].c, { only: e => e.k === 'p', max: 40 });
      if (s) {
        const e = g.edges[s.e], n = e.h.length - 1, j = Math.min(n - 1, Math.floor(s.t * n)), grade = (e.h[j] - e.h[j + 1]) / (e.flat / n);
        if (grade >= STEEP) k = Math.hypot(1, grade) / FACTOR[e.d ?? 0];
      }
    }
    if (k) { m += step(p[i - 1], p[i]) * k; sec += (p[i].t - p[i - 1].t) / 1000; }
  }
  return { m, sec };
}
