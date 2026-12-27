// Where on a chosen route you are, and when to tell what comes next. No DOM, tested with node.
import { dist } from './route.js';
const KX = 78720, KY = 111200; // metres per degree here
const OFF = 80;        // metres from the line: pistes are wide and mapped by their middle
const LOST = 15e3;     // away from the route for this long before saying so
const END = 25;        // metres to the end of a step that already count as the next one: the queue stands beside the lift

/**
 * steps as route() gives them. feed(fix) takes { t ms, c [lon,lat], acc m, v m/s|null } and returns the state plus what happened:
 * { n step, left metres to its end, sec left for the whole route, lost, done, news: [{ is: 'next'|'lost'|'back'|'done', n, left, then }] }
 */
export function follower(steps) {
  const seg = [], from = [], to = []; let S = 0;
  steps.forEach((s, n) => {
    from.push(S);
    for (let i = 1; i < s.line.length; i++) { const a = s.line[i - 1], b = s.line[i], L = dist(a, b); if (L) seg.push({ a, b, L, s: S, n }); S += L; }
    to.push(S);
  });
  const pace = n => Math.max(.5, (to[n] - from[n]) / Math.max(1, steps[n].sec)); // metres per second the estimate expects
  const goal = steps.at(-1).line.at(-1);
  let at = null, last = null, n = 0, away = null, lost = false, done = false, told = 0, back = [];

  /** Best place on the line between a and b metres, or null. Distance decides; being far from the expected place costs a little. */
  function match(c, a, b, want, price) {
    let best = null;
    for (const q of seg) {
      if (q.s + q.L < a || q.s > b) continue;
      const dx = (q.b[0] - q.a[0]) * KX, dy = (q.b[1] - q.a[1]) * KY, px = (c[0] - q.a[0]) * KX, py = (c[1] - q.a[1]) * KY;
      const u = Math.max(0, Math.min(1, (px * dx + py * dy) / (dx * dx + dy * dy || 1))), pos = q.s + q.L * u;
      if (pos < a || pos > b) continue;
      const d = Math.hypot(px - dx * u, py - dy * u), cost = d + Math.abs(pos - want) * price * (pos < want ? 3 : 1); // going back is rare
      if (!best || cost < best.cost) best = { pos, d, cost };
    }
    return best;
  }
  function feed(f) {
    const news = [], dt = last ? Math.max(0, (f.t - last) / 1000) : 0;
    if (f.acc > 100 || done) return state(news);
    const tol = OFF + Math.min(40, f.acc ?? 0); let m;
    if (at == null) m = match(f.c, 0, S, 0, .01); // anywhere, the earliest place wins
    else {
      m = match(f.c, at - 100, at + Math.max(150, dt * 30), at + (dt > 5 ? dt * pace(n) : 0), .1);
      if (!(m?.d <= tol)) { // not here: maybe further along, by another way. Believed only when several fixes agree
        const j = match(f.c, 0, S, at, .003); back = j?.d <= 40 && (!back.length || Math.abs(j.pos - back.at(-1)) < 150) ? [...back, j.pos] : [];
        m = back.length >= 4 ? j : null;
      } else back = [];
    }
    if (m?.d <= tol) {
      if (lost && at != null) news.push({ is: 'back' }); const first = at == null;
      at = m.pos; last = f.t; away = null; lost = false; back = [];
      let k = steps.findIndex((_, i) => at < to[i] - END); if (k < 0) k = steps.length - 1;
      if (k > n || at < from[n] - 80) n = k;
      if (first) told = n;
      if (at >= S - 40 || (n === steps.length - 1 && dist(f.c, goal) < 40)) { done = true; news.push({ is: 'done' }); }
      else tell(f, news);
    } else {
      away ??= f.t;
      if (!lost && f.t - away >= LOST) { lost = true; news.push({ is: 'lost' }); }
    }
    return state(news);
  }
  function tell(f, news) {
    const i = n + 1, s = steps[n];
    if (told < n) { told = n; return news.push({ is: 'next', n, left: 0, then: null }); } // the step before was over in a moment
    if (i >= steps.length || told >= i) return;
    const left = to[n] - at, lift = s.k === 'l', v = lift ? pace(n) : Math.max(f.v ?? 0, pace(n) * .7);
    if (left > (lift ? v * 45 : Math.max(100, v * 12))) return;
    const then = steps[i].sec < 20 && steps[i + 1] ? i + 1 : null; // too short to be announced in time by itself
    told = then ?? i; news.push({ is: 'next', n: i, left, then });
  }
  function state(news = []) {
    const p = at ?? 0, part = Math.max(0, Math.min(1, (to[n] - p) / (to[n] - from[n] || 1)));
    return { n, left: part * steps[n].len, sec: part * steps[n].sec + steps.slice(n + 1).reduce((a, s) => a + s.sec, 0), found: at != null, lost, done, news };
  }
  return { feed, get state() { return state(); } };
}
