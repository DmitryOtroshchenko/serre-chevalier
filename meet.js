// Where two skiers can meet soonest, and what the shared document says about it. No DOM, tested with node.
import { reach, routeAround, dist } from './route.js';

const APART = 150; // metres: two stations closer than this are one place
const score = (x, y) => Math.max(x, y) + .15 * Math.min(x, y); // the later one decides; the shorter wait settles a draw
/**
 * Places both can get to, soonest first: up to n stations, then the best restaurant. a, b: { from, opts } as routeAround() takes them,
 * each with their own level and speed. spots: stations and restaurants as places. Returns [{ to, mine, his }], both with a route.
 */
export function common(g, spots, a, b, n = 3) {
  const A = reach(g, a.from, a.opts), B = reach(g, b.from, b.opts);
  const to = (R, s) => s.node != null ? R[s.node] : R[g.edges[s.e].a] + s.t * g.edges[s.e].len / 8 + (s.off ?? 0); // a place on a piste: roughly, the exact route follows
  const exact = (list, k) => {
    const out = [];
    for (const [s] of list.map(s => [s, score(to(A, s), to(B, s))]).filter(x => x[1] < Infinity).sort((x, y) => x[1] - y[1])) {
      if (out.length >= k) break; if (out.some(o => dist(o.to.pt, s.pt) < APART)) continue;
      const mine = routeAround(g, a.from, { ...s }, a.opts), his = mine && routeAround(g, b.from, { ...s }, b.opts); if (his) out.push({ to: s, mine, his });
    }
    return out.sort((x, y) => score(x.mine.sec, x.his.sec) - score(y.mine.sec, y.his.sec));
  };
  return [...exact(spots.filter(s => !s.food), n), ...exact(spots.filter(s => s.food), 4).slice(0, 1)];
}

/**
 * Meetings of one person, newest first. In the document: meet.<id> = { a caller, b called, c [lon,lat], t } and never changes,
 * later facts are added once: yes (time b agreed), end (id of who called it off). Anybody can write there, so nothing is taken on trust.
 */
export function meetings(doc, id, now = Date.now()) {
  const l = doc?.meet; if (!l || typeof l !== 'object') return [];
  return Object.entries(l).filter(([, m]) => typeof m?.a === 'string' && typeof m.b === 'string' && (m.a === id) !== (m.b === id)
    && Array.isArray(m.c) && m.c.length === 2 && m.c.every(Number.isFinite) && Number.isFinite(m.t) && m.t < now + 300e3 && now - m.t < 3 * 3600e3)
    .map(([k, m]) => ({ id: k, mine: m.a === id, who: m.a === id ? m.b : m.a, c: m.c, t: m.t, yes: !!m.yes, end: typeof m.end === 'string' ? m.end : null }))
    .sort((x, y) => y.t - x.t);
}
/** Yesterday's meetings, as a patch that removes them. */
export const stale = (doc, now = Date.now()) => Object.fromEntries(Object.entries(doc?.meet ?? {}).filter(([, m]) => now - m?.t > 24 * 3600e3).map(([k]) => [k, null]));
