'use strict';
// Miner Control - ASIC / domain diagnosis ("dashcam").
//
// Miners with a hashrateMonitor report the hashrate of every ASIC and of its domains. Every poll is kept in a
// small ring in memory only (last 10 minutes), nothing is written to disk while everything is fine.
// When a domain stays under half of the usual value for 3 minutes, the ring is saved together with everything
// that follows, so the voltages, temperatures and clocks right before the failure are kept.
// A recording ends 10 minutes after everything is normal again, at the latest after its time limit.
// It can also be started and stopped by hand.
//
// Files: <data>/diag/index.json (list of recordings, confirmed failures) and one <id>.jsonl per recording.

const fs = require('fs');
const path = require('path');

const MIN = 60000;
const RING_MS = 10 * MIN;     // lead-up kept in memory
const HOLD_MS = 3 * MIN;      // a failure (and its end) must last this long before it counts
const FINE_MS = 10 * MIN;     // every poll is recorded for this long after a start / failure ...
const COARSE_MS = MIN;        // ... then one sample per minute
const CALM_MS = 10 * MIN;     // an automatic recording ends this long after everything is normal again
const AUTO_MAX_H = 24;
const BOOT_S = 300;           // values are not judged in the first 5 minutes after a miner start
const MAX_RECS = 20;          // the oldest recordings are deleted

let DIR = null, addEvent = () => {}, pollMs = () => 10000;
let recs = [];                // newest first: { id, miner, name, auto, from, start, to, max, what, at, n, size }
let active = {};              // miner id -> confirmed bad parts, e.g. ['4.3', '4.4']
const st = {};                // miner id -> { ring, bad: Map(part -> { since, miss, okSince }), okAll, last }
const buf = {};               // recording id -> samples not yet written to disk
let dirty = false;

const num = v => (typeof v === 'number' && isFinite(v) ? v : null);
const r1 = v => (v === null || v === undefined ? null : Math.abs(v) >= 100 ? Math.round(v) : +v.toFixed(2));

// hashrateMonitor block of AxeOS -> [{ h: GH/s, e: error counter, d: [GH/s per domain] }] or null.
// 0 is a real value (dead domain), null means the miner sent no number.
function parse(hm) {
  if (!hm || !Array.isArray(hm.asics) || !hm.asics.length) return null;
  const list = hm.asics.slice(0, 64).map(a => ({
    h: num(a && a.total), e: num(a && a.errorCount),
    d: a && Array.isArray(a.domains) ? a.domains.slice(0, 16).map(num) : []
  }));
  return list.some(a => a.h !== null || a.d.some(v => v !== null)) ? list : null;
}

// Which parts deliver less than half of what is usual? Part = '<asic>.<domain>' or '<asic>' without domain values.
// The reference is the median of all parts; when most of them are down at once, it is the target of the miner.
function judge(asics, expected) {
  const total = asics.reduce((s, a) => s + (a.h || 0), 0);
  const doms = asics.flatMap(a => a.d).filter(v => v !== null);
  // some firmware fills the list with zeros only although the ASICs hash: use the ASIC totals then
  const useDom = doms.length > 0 && !(total > 0 && doms.every(v => v <= 0));
  const parts = [];
  asics.forEach((a, i) => {
    if (useDom && a.d.length) a.d.forEach((v, k) => { if (v !== null) parts.push([`${i + 1}.${k + 1}`, v]); });
    else if (!useDom && a.h !== null) parts.push([String(i + 1), a.h]);
  });
  const s = parts.map(p => p[1]).sort((x, y) => x - y);
  if (!s.length) return { ref: 0, bad: [], dead: [] };
  const target = expected > 0 ? expected / s.length : 0;
  let ref = s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
  if (ref < target / 2) ref = target;
  const bad = parts.filter(p => p[1] <= 0 || p[1] < ref / 2);
  return { ref, bad: bad.map(p => p[0]), dead: bad.filter(p => p[1] < ref * 0.05).map(p => p[0]) };
}

// ['4.3', '4.4'] -> "ASIC 4: Domain 3 + 4"; an ASIC with all its domains down -> "ASIC 4"
function describe(parts, asics) {
  const by = new Map();
  for (const p of parts) { const [a, d] = p.split('.').map(Number); if (!by.has(a)) by.set(a, []); if (d) by.get(a).push(d); }
  const whole = [], some = [];
  for (const [a, d] of [...by].sort((x, y) => x[0] - y[0])) {
    const n = asics && asics[a - 1] ? asics[a - 1].d.length : 0;
    if (!d.length || d.length === n) whole.push(a); else some.push(`ASIC ${a}: Domain ${d.sort((x, y) => x - y).join(' + ')}`);
  }
  return [...(whole.length ? [`ASIC ${whole.join(' + ')}`] : []), ...some].join(' · ');
}

// ---------- storage ----------
const file = id => path.join(DIR, id + '.jsonl');
function saveIndex() {
  if (!DIR || !dirty) return;
  try {
    const f = path.join(DIR, 'index.json');
    fs.writeFileSync(f + '.tmp', JSON.stringify({ recs, active })); fs.renameSync(f + '.tmp', f); dirty = false;
  } catch (e) { console.log('diag:', e.message); }
}
function flush(rec) {
  const rows = buf[rec.id];
  if (!rows || !rows.length) return;
  const txt = rows.map(r => JSON.stringify(r) + '\n').join('');
  try { fs.appendFileSync(file(rec.id), txt); rec.size += Buffer.byteLength(txt); buf[rec.id] = []; dirty = true; }
  catch (e) { console.log('diag:', e.message); if (rows.length > 2000) rows.splice(0, rows.length - 2000); }
}
function init(o) {
  DIR = path.join(o.dataDir, 'diag'); addEvent = o.addEvent || addEvent; pollMs = o.pollMs || pollMs;
  fs.mkdirSync(DIR, { recursive: true });
  let j = {}; try { j = JSON.parse(fs.readFileSync(path.join(DIR, 'index.json'), 'utf8')) || {}; } catch {}
  recs = Array.isArray(j.recs) ? j.recs : []; active = j.active || {};
}

// ---------- recording ----------
const running = id => recs.find(r => r.miner === id && !r.to);
function put(rec, s) { (buf[rec.id] || (buf[rec.id] = [])).push(s.row); s.w = rec.id; rec.n++; rec.last = Math.max(rec.last || 0, s.row.t); dirty = true; }
// everything from the ring that this recording does not have yet
function putRing(rec) { for (const s of (st[rec.miner] || { ring: [] }).ring) if (s.w !== rec.id) put(rec, s); }

function start(m, hours, auto, now = Date.now()) {
  if (!DIR || running(m.id)) return null;
  const ring = (st[m.id] || { ring: [] }).ring;
  let id = now.toString(36); while (recs.some(r => r.id === id)) id += 'x';
  const rec = { id, miner: m.id, name: m.name, auto: !!auto, from: ring.length ? ring[0].row.t : now, start: now, to: null,
    max: hours * 60 * MIN, fine: now + FINE_MS, what: '', at: null, n: 0, size: 0, last: 0 };
  recs.unshift(rec);
  putRing(rec);
  for (const old of recs.filter(r => r.to).slice(Math.max(0, MAX_RECS - recs.filter(r => !r.to).length))) remove(old.id);
  dirty = true; flush(rec); saveIndex();
  return rec;
}
function stop(rec, now = Date.now()) { flush(rec); delete buf[rec.id]; rec.to = now; delete rec.fine; dirty = true; saveIndex(); }
function remove(id) {
  const rec = recs.find(r => r.id === id);
  if (!rec || !rec.to) return false;          // a running recording has to be stopped first
  recs = recs.filter(r => r !== rec); dirty = true; saveIndex();
  try { fs.unlinkSync(file(rec.id)); } catch {}
  return true;
}

// Called after every successful poll with the normalised miner data (d.asics = parse()).
// Returns { dead, x } for the warning on the miner card while a failure is confirmed, otherwise null.
function poll(m, d, now = Date.now()) {
  if (!d.asics) return null;
  const s = st[m.id] || (st[m.id] = { ring: [], bad: new Map((active[m.id] || []).map(p => [p, { since: now, ok: true, miss: 0, calm: null }])), last: 0, calm: null });
  const row = {
    t: now, h: r1(d.hash), e: r1(d.expected), p: r1(d.power), vi: r1(d.vin), vc: r1(d.vcore), f: r1(d.freq),
    tp: d.temps.map(r1), vr: r1(d.vrTemp), fn: d.fans.map(f => [f.pct, f.rpm]), up: d.uptime,
    a: d.asics.map(a => [r1(a.h), a.e, a.d.map(r1)])
  };
  const smp = { row, w: null };
  const conf = () => [...s.bad].filter(x => x[1].ok).map(x => x[0]);
  let changed = false;

  // ---- judge the values (not while paused, in overheat mode or right after a start)
  const judged = !d.paused && !d.overheat && !(typeof d.uptime === 'number' && d.uptime < BOOT_S);
  if (s.last && now - s.last > MIN + 2 * pollMs() || !judged) {      // gap: unconfirmed sightings start over
    for (const [p, b] of s.bad) if (b.ok) b.calm = null; else s.bad.delete(p);
    s.calm = null;
  }
  s.last = now;
  const j = judge(d.asics, d.expected);
  const fresh = [], gone = [];
  if (judged) {
    const bad = new Set(j.bad);
    for (const p of bad) {
      const b = s.bad.get(p);
      if (!b) s.bad.set(p, { since: now, ok: false, miss: 0, calm: null });
      else { b.miss = 0; b.calm = null; if (!b.ok && now - b.since >= HOLD_MS) { b.ok = true; fresh.push(p); } }
    }
    for (const [p, b] of s.bad) {
      if (bad.has(p)) continue;
      if (!b.ok) { if (++b.miss >= 2) s.bad.delete(p); continue; }   // one good value in between is tolerated
      if (b.calm === null) b.calm = now;
      if (now - b.calm >= HOLD_MS) { s.bad.delete(p); gone.push(p); }
    }
  }

  // ---- ring: 10 minutes, counted from the first sighting while a failure is not confirmed yet
  const open = [...s.bad.values()].filter(b => !b.ok || now - b.since < HOLD_MS + pollMs()).map(b => b.since);
  s.ring.push(smp);
  const keep = Math.min(now, ...open, ...fresh.map(p => s.bad.get(p).since)) - RING_MS;
  while (s.ring.length > 1 && s.ring[0].row.t < keep) s.ring.shift();

  // ---- failure confirmed: event, and save the lead-up
  let rec = running(m.id);
  if (fresh.length) {
    changed = true;
    const x = describe(fresh, d.asics), dead = fresh.every(p => j.dead.includes(p));
    addEvent('warn', m.id, dead ? 'ev.diagDead' : 'ev.diagWeak', { x });
    if (!rec) rec = start(m, AUTO_MAX_H, true, now);
    if (rec) {
      rec.fine = now + FINE_MS; putRing(rec);
      const at = Math.min(...fresh.map(p => s.bad.get(p).since));
      if (rec.at === null) rec.at = at;
      rec.what = describe(conf(), d.asics); dirty = true;
    }
  }
  if (gone.length) { changed = true; addEvent('ok', m.id, 'ev.diagOk', { x: describe(gone, d.asics) }); }

  if (rec) {
    if (smp.w !== rec.id && (now < rec.fine || gone.length || now - (rec.last || 0) >= COARSE_MS - 500)) put(rec, smp);
    // quiet for long enough?
    if (s.bad.size || !judged) s.calm = null; else if (s.calm === null) s.calm = now;
    if (now - rec.start >= rec.max || (rec.auto && s.calm !== null && now - s.calm >= CALM_MS)) stop(rec, now);
  } else s.calm = null;

  const c = conf();
  if (changed) { if (c.length) active[m.id] = c; else delete active[m.id]; dirty = true; saveIndex(); }
  return c.length ? { dead: c.every(p => j.dead.includes(p)), x: describe(c, d.asics) } : null;
}

// once a minute: write the collected samples, end recordings that are over (also when the miner is offline or was removed)
function tick(ids, now = Date.now()) {
  for (const r of recs.filter(x => !x.to)) {
    flush(r);
    if (!ids.includes(r.miner) || now - r.start >= r.max) stop(r, now);
  }
  for (const id of Object.keys(st)) if (!ids.includes(id)) delete st[id];
  for (const id of Object.keys(active)) if (!ids.includes(id)) { delete active[id]; dirty = true; }
  saveIndex();
}

// ---------- for the web page ----------
const pub = r => ({ id: r.id, miner: r.miner, name: r.name, auto: r.auto, from: r.from, start: r.start, to: r.to, max: r.max, what: r.what, at: r.at, n: r.n,
  size: r.size + (buf[r.id] || []).reduce((s, x) => s + JSON.stringify(x).length + 1, 0) });
function list() { return recs.map(pub); }
// state of one miner: the last 10 minutes from memory and which parts are down (confirmed / still being watched)
function live(id) {
  const s = st[id];
  const ring = s ? s.ring.filter(x => x.row.t >= s.last - RING_MS).map(x => x.row) : [];
  const bad = s ? [...s.bad] : [], r = running(id), last = ring[ring.length - 1];
  const asics = last ? last.a.map(a => ({ d: a[2] })) : null;
  const pick = ok => describe(bad.filter(x => x[1].ok === ok).map(x => x[0]), asics);
  return { rows: ring, fault: pick(true), watch: pick(false), rec: r ? r.id : null };
}
function rows(id) {
  const rec = recs.find(r => r.id === id);
  if (!rec) return null;
  let out = [];
  try { out = fs.readFileSync(file(rec.id), 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch {}
  out = out.concat(buf[rec.id] || []).sort((a, b) => a.t - b.t);
  return { rec: pub(rec), rows: out };
}
const startManual = (m, hours) => start(m, [1, 6, 24, 168].includes(Number(hours)) ? Number(hours) : 24, false);
function stopManual(id) { const r = recs.find(x => x.id === id && !x.to); if (r) stop(r); return !!r; }

module.exports = { init, parse, judge, describe, poll, tick, list, live, rows, startManual, stopManual, remove };
