/**
 * One shared JSON document for a few friends, kept at mantledb.sh: no account, no key, whoever knows the address reads and writes it.
 * Limits: 64 KB per document, 10,000 requests a day. Writes are merge patches (RFC 7396): send only what changed, null removes a key.
 *   const d = db('main', () => draw(d.data));  d.set({ loc: { dima: { c: [6.5, 44.9], t: Date.now() } } });  d.set({ loc: { dima: null } });
 * Patches that pile up offline are joined into one. on = false stops asking the server once everything is delivered.
 * Give every person and record a key of its own, then nobody overwrites anybody. Arrays are replaced whole.
 */
const HOST = 'https://mantledb.sh/v2/sc779b66bc09b3db28/', EVERY = 30e3;
const obj = x => x && typeof x === 'object' && !Array.isArray(x);
export function merge(a, p) {
  if (!obj(p)) return p;
  const o = obj(a) ? { ...a } : {};
  for (const k in p) if (p[k] === null) delete o[k]; else o[k] = merge(o[k], p[k]);
  return o;
}
const join = (a, b) => { if (!obj(a) || !obj(b)) return b; const o = { ...a }; for (const k in b) o[k] = join(o[k], b[k]); return o; }; // two patches as one
export function db(name, changed = () => { }) {
  const url = HOST + name, key = 'db-' + name, json = { 'content-type': 'application/json' };
  let { doc = {}, out = [] } = JSON.parse(localStorage[key] ?? '{}'), live = false, busy = false, sending = false, timer; // out: patches not delivered yet, they survive a restart
  const save = () => { localStorage[key] = JSON.stringify({ doc, out }); };
  const ask = async (o = {}) => { const r = await fetch(url, { cache: 'no-cache', signal: AbortSignal.timeout(15e3), ...o }); if (!r.ok) throw Object.assign(Error(r.status), { status: r.status }); return r.json(); };
  const self = { on: true, every: null, // ms between questions while something urgent goes on
     get data() { return out.reduce(merge, doc); }, get live() { return live; }, get waiting() { return out.length; }, set(p) { out.push(out.length > (sending ? 1 : 0) ? join(out.pop(), p) : p); save(); changed(); sync(); }, sync };
  async function sync() {
    if (busy || document.hidden || !(self.on || out.length)) return; busy = true; clearTimeout(timer);
    const was = JSON.stringify([self.data, live, out.length]);
    try {
      while (out.length) { sending = true; await ask({ method: 'PATCH', headers: json, body: JSON.stringify(out[0]) }); sending = false; doc = merge(doc, out.shift()); save(); }
      doc = await ask(); live = true; save();
    } catch (e) {
      live = sending = false;
      if (e.status === 404) await ask({ method: 'POST', headers: json, body: '{}' }).catch(() => { }); // the document is gone: start a new one
    }
    busy = false; timer = setTimeout(sync, !out.length ? self.every ?? EVERY : live ? 0 : 5e3);
    if (was !== JSON.stringify([self.data, live, out.length])) changed();
  }
  document.addEventListener('visibilitychange', sync); addEventListener('online', sync); sync();
  return self;
}
