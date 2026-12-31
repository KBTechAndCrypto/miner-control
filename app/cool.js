'use strict';
// Miner Control - cooling tests: timed runs that compare fan / grille / case setups.
//
// READ-ONLY: this module only looks at the values the normal polling already fetched. It never talks to a miner.
//
// A run records every poll for <testMin> minutes. Only the last <evalMin> minutes are evaluated, the time before
// lets the temperature settle after the change of the setup. At the end:
//   state 'run'   recording
//   state 'wait'  time is over but the chip temperature still drifts: recording goes on, the user extends or accepts
//   state 'done'  finished, statistics are stored in the run
//   state 'abort' stopped by the user, kept in the list without statistics
// A run becomes invalid (list 'bad' with the reasons) when the miner restarts, goes offline, pauses, or when
// frequency, core voltage or fan percentage change.
//
// Files: <data>/cool/index.json (all runs) and one <id>.jsonl per run (one line per poll). Nothing is deleted automatically.

const fs = require('fs');
const path = require('path');

const MIN = 60000;
const DRIFT_MAX = 1;          // °C over the evaluation window: more than this in one direction = not stable yet
const EXT_MIN = 10;           // minutes added by "extend"
const WAIT_MS = 30 * MIN;     // nobody answers: finish the run as "not stable" after this time
const HOT = { c: 75, v: 85 }; // °C, warning from here on (chip / voltage regulator)
const MIN_ROWS = 5;           // fewer readings in the evaluation window cannot be judged
const STEP_MS = 2000;

let DIR = null, addEvent = () => {}, pollMs = () => 10000, miners = () => [];
let runs = [];                // see start() for the fields
const rowsOf = {};            // run id -> samples of an active run (also on disk)
const mem = {};               // run id -> helpers of an active run: { chg: Map(key -> times seen) }
const cur = {};               // miner id -> latest values { t, up, paused, sides }

const num = v => (typeof v === 'number' && isFinite(v) ? v : null);
const pos = v => (num(v) !== null && v > 0 ? v : null);      // 0 / -1 = the firmware has no reading
const r2 = v => (v === null ? null : +v.toFixed(Math.abs(v) < 1 ? 5 : 2));

// ---------- storage ----------
const file = id => path.join(DIR, id + '.jsonl');
function save() {
  try {
    const f = path.join(DIR, 'index.json');
    fs.writeFileSync(f + '.tmp', JSON.stringify({ runs })); fs.renameSync(f + '.tmp', f);
  } catch (e) { console.log('cool:', e.message); }
}
function load(id) {
  try {
    return fs.readFileSync(file(id), 'utf8').split('\n').filter(Boolean)
      .map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}
const active = r => r.state === 'run' || r.state === 'wait';
const activeOf = id => runs.find(r => r.miner === id && active(r));
const find = id => runs.find(r => r.id === id);

function init(o) {
  DIR = path.join(o.dataDir, 'cool');
  addEvent = o.addEvent || addEvent; pollMs = o.pollMs || pollMs; miners = o.miners || miners;
  fs.mkdirSync(DIR, { recursive: true });
  const f = path.join(DIR, 'index.json');
  if (fs.existsSync(f)) {
    // an unreadable list is put aside instead of being overwritten by the next run
    try { const j = JSON.parse(fs.readFileSync(f, 'utf8')); if (!Array.isArray(j.runs)) throw new Error('no runs'); runs = j.runs; }
    catch (e) { console.log('cool: index.json unreadable, kept as index.bad.json -', e.message); try { fs.renameSync(f, path.join(DIR, 'index.bad.json')); } catch {} }
  }
  // Miner Control was restarted during a run: go on with the samples on disk (step() notices a long gap)
  for (const r of runs.filter(active)) { rowsOf[r.id] = load(r.id); mem[r.id] = { chg: new Map() }; }
  if (o.timer !== false) setInterval(() => step(), STEP_MS).unref();
}

// ---------- evaluation ----------
const windowOf = (r, end) => rowsOf[r.id].filter(x => x.t > end - r.evalMin * MIN && x.t <= end);

// slope of the least-squares line x window length = how far the value moved in one direction.
// Noise and short swings around a constant value cancel out.
function driftOf(pts, span) {
  if (pts.length < MIN_ROWS || pts[pts.length - 1][0] - pts[0][0] < span * 0.75) return null;
  const n = pts.length, mt = pts.reduce((s, p) => s + p[0], 0) / n, mv = pts.reduce((s, p) => s + p[1], 0) / n;
  let a = 0, b = 0;
  for (const [t, v] of pts) { a += (t - mt) * (v - mv); b += (t - mt) ** 2; }
  return b ? +(a / b * span).toFixed(1) : null;
}
// one value per side (chip temperature)
function drifts(r, end) {
  const w = windowOf(r, end);
  return r.sides.map((_, i) => driftOf(w.filter(x => x.s[i] && x.s[i].c !== null).map(x => [x.t, x.s[i].c]), r.evalMin * MIN));
}
const drifting = d => d.some(v => v !== null && Math.abs(v) > DRIFT_MAX);

// [average, min, max] per metric and side; null = the miner sent no value ("no data", never 0)
const keysOf = s => ['c', 'v', 'p', 'h', 'f', 'u', ...s.fan.flatMap((_, i) => ['fp' + i, 'fr' + i])];
const valOf = (s, k) => (k[0] === 'f' && k.length === 3 ? (s.fan[+k[2]] || [null, null])[k[1] === 'p' ? 0 : 1] : s[k]);
function statsOf(r, end) {
  const w = windowOf(r, end);
  return r.sides.map((_, i) => {
    const list = w.map(x => x.s[i]).filter(Boolean), out = {};
    const longest = list.reduce((a, s) => (s.fan.length > a.fan.length ? s : a), { fan: [] });
    for (const k of keysOf(longest)) {
      const v = list.map(s => valOf(s, k)).filter(x => x !== null && x !== undefined);
      out[k] = v.length ? [r2(v.reduce((a, b) => a + b, 0) / v.length), Math.min(...v), Math.max(...v)] : null;
    }
    return out;
  });
}

// ---------- life cycle of a run ----------
function start(m, o, now = Date.now()) {
  const c = cur[m.id], n = (v, lo, hi) => { const x = Number(v); return v !== '' && v !== null && isFinite(x) && x >= lo && x <= hi ? x : null; };
  const title = String(o.title || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  const room = typeof o.room === 'number' ? n(o.room, -30, 60) : null;
  const testMin = n(o.testMin, 2, 240), evalMin = n(o.evalMin, 1, 240);
  if (!title) return { error: 'NAME' };
  if (room === null) return { error: 'ROOM' };
  if (testMin === null || evalMin === null || evalMin > testMin) return { error: 'TIME' };
  if (activeOf(m.id)) return { error: 'RUNNING' };
  if (!c || now - c.t > gapMs()) return { error: 'OFFLINE' };
  if (c.paused) return { error: 'PAUSED' };
  let id = now.toString(36); while (find(id)) id += 'x';
  // a repeated run is listed right behind the original, so it takes its place when the original is deleted
  // colour in the diagram: stays with the run, the smallest number that is free among the runs of this miner
  const used = runs.filter(r => r.miner === m.id && r.state !== 'abort').map(r => r.col); let col = 0; while (used.includes(col)) col++;
  const orig = o.rep ? runs.find(r => r.id === o.rep && r.miner === m.id) : null;
  const r = {
    id, miner: m.id, name: m.name, title, room, testMin, evalMin, ext: 0,
    start: now, end: now + testMin * MIN, state: 'run', done: null, ord: orig ? orig.ord : now, col,
    sides: c.sides.map(s => ({ n: s.n, algo: s.algo })),
    base: null,               // settings at the start of the run, see watch()
    bad: [], hot: [], drift: [], unstable: false, stats: null
  };
  runs.push(r); rowsOf[id] = []; mem[id] = { chg: new Map() };
  save();
  return { id };
}

function close(r, state, now) {
  r.state = state; r.done = now;
  delete rowsOf[r.id]; delete mem[r.id];
  save();
}
function finish(r, now) {
  // reasons from the time after the planned end (while waiting for an answer) do not count
  r.bad = r.bad.filter(b => b.t <= r.end);
  r.hot = r.hot.filter(h => h.t <= r.end);
  if (windowOf(r, r.end).length < MIN_ROWS && !r.bad.length) flag(r, 'few', {}, r.end);
  r.drift = drifts(r, r.end); r.unstable = drifting(r.drift);
  r.stats = statsOf(r, r.end);
  close(r, 'done', now);
}
// first occurrence of every kind of reason is kept
function flag(r, k, a, t) {
  if (r.bad.some(b => b.k === k && b.a.s === a.s && b.a.n === a.n)) return;
  r.bad.push({ k, a, t }); save();
}

// no value for this long = offline (at least 3 missed polls)
const gapMs = () => Math.max(MIN, 3 * pollMs() + 5000);

// called every 2 seconds: missing data, end of the run
function step(now = Date.now()) {
  if (!DIR) return;
  const ids = miners().map(m => m.id);
  for (const r of runs.filter(active)) {
    if (!ids.includes(r.miner)) { close(r, 'abort', now); continue; }     // miner removed from the settings
    const rows = rowsOf[r.id], last = rows.length ? rows[rows.length - 1].t : r.start;
    if (now - last > gapMs()) flag(r, 'offline', {}, last + gapMs());
    if (r.state === 'run' && now >= r.end) {
      const real = r.bad.some(b => b.t <= r.end);
      r.drift = drifts(r, r.end);
      if (!real && drifting(r.drift)) { r.state = 'wait'; r.unstable = true; save(); } else finish(r, now);
    } else if (r.state === 'wait' && now >= r.end + WAIT_MS) finish(r, now);
  }
}

// compares the settings with those at the start; a change has to be seen on 2 polls in a row
function watch(r, sides, now) {
  if (!r.base) {
    r.base = sides.map(s => ({ f: s.fSet, u: s.uSet, um: [], fan: s.fan.map(x => x[0]) })); save();
  }
  const chg = mem[r.id].chg;
  const test = (key, changed, k, a) => {
    if (!changed) { chg.delete(key); return; }
    const n = (chg.get(key) || 0) + 1; chg.set(key, n);
    if (n === 2) flag(r, k, a, now);
  };
  sides.forEach((s, i) => {
    const b = r.base[i]; if (!b) return;
    const side = r.sides.length > 1 ? s.n : '';
    // frequency: set value if the firmware reports it, otherwise the measured one with 1 % tolerance
    const f = s.fSet, tolF = s.fIsSet ? 0.5 : (b.f || 0) * 0.01;
    if (b.f === null && f !== null) b.f = f;
    test(i + 'f', f !== null && b.f !== null && Math.abs(f - b.f) > tolF, 'freq', { s: side, o: b.f, v: f });
    // core voltage: the measured value moves by a few mV on its own (12 mV tolerance against the first 3 readings)
    if (s.uIsSet) {
      if (b.u === null && s.uSet !== null) b.u = s.uSet;
      test(i + 'u', s.uSet !== null && b.u !== null && Math.abs(s.uSet - b.u) >= 1, 'volt', { s: side, o: b.u, v: s.uSet });
    } else if (s.uSet !== null) {
      if (b.um.length < 3) { b.um.push(s.uSet); b.u = [...b.um].sort((x, y) => x - y)[b.um.length >> 1]; save(); }
      else test(i + 'u', Math.abs(s.uSet - b.u) > 12, 'volt', { s: side, o: b.u, v: s.uSet });
    }
    // fan percentage: one point or more counts (less is rounding of the firmware)
    s.fan.forEach((x, k) => {
      if ((b.fan[k] === null || b.fan[k] === undefined) && x[0] !== null) b.fan[k] = x[0];
      test(`${i}p${k}`, x[0] !== null && b.fan[k] !== null && Math.abs(x[0] - b.fan[k]) >= 1, 'fan',
        { s: side, n: s.fan.length > 1 ? k + 1 : '', o: Math.round(b.fan[k]), v: Math.round(x[0]) });
    });
  });
}

// one side of a miner (most miners have exactly one) in the compact form that is stored
function sideOf(n, uid, d) {
  return {
    n, uid, algo: d.algo || '',
    c: d.temps.length ? Math.max(...d.temps) : null,          // hottest chip
    v: pos(d.vrTemp), p: pos(d.power), h: num(d.hash), f: pos(d.freq), u: pos(d.vcore),
    fan: d.fans.map(x => [num(x.pct) !== null && x.pct >= 0 ? x.pct : null, num(x.rpm) !== null && x.rpm >= 0 ? x.rpm : null]),
    fSet: pos(d.freqSet) || pos(d.freq), fIsSet: pos(d.freqSet) !== null,
    uSet: pos(d.vcoreSet) || pos(d.vcore), uIsSet: pos(d.vcoreSet) !== null,
    cs: d.temps.length > 1 ? d.temps : undefined,             // every chip, for the raw data
    auto: d.fans.some(x => x.mode && x.mode !== 'Manual'), chips: d.temps.length
  };
}

// called after every successful poll. parts = [{ n: name of the side, uid, d: normalised data }]
function poll(id, parts, now = Date.now()) {
  const d0 = parts[0].d, sides = parts.map(p => sideOf(p.n, p.uid, p.d));
  const c = cur[id] = { t: now, up: num(d0.uptime), paused: parts.some(p => p.d.paused || p.d.overheat), sides };
  const r = activeOf(id);
  if (!r) return;
  const rows = rowsOf[r.id], prev = rows[rows.length - 1];
  if (prev && now - prev.t > gapMs()) flag(r, 'offline', {}, prev.t + gapMs());
  // restart: the uptime went back, or the boot moment moved (restart during a gap)
  if (c.up !== null) {
    const boot = now - c.up * 1000;
    if (prev && prev.up !== null && c.up + 5 < prev.up || boot > r.start + 5000) flag(r, 'restart', {}, now);
  }
  if (c.paused) flag(r, 'pause', {}, now);
  watch(r, sides, now);
  // dangerous temperatures: one log entry (and push) per run, side and sensor
  sides.forEach((s, i) => {
    for (const k of ['c', 'v']) {
      if (s[k] === null || s[k] < HOT[k]) continue;
      const h = r.hot.find(x => x.i === i && x.k === k);
      if (h) { if (s[k] > h.v) { h.v = s[k]; save(); } continue; }
      r.hot.push({ i, k, t: now, v: s[k] }); save();
      addEvent('warn', s.uid, k === 'c' ? 'ev.coolChip' : 'ev.coolVr', { v: s[k].toFixed(1), n: r.title });
    }
  });
  // sides are matched by position; a side that is missing now stays empty
  const row = { t: now, up: c.up, s: r.sides.map((x, i) => {
    const s = sides[i];
    return s ? { c: r2(s.c), v: r2(s.v), p: r2(s.p), h: r2(s.h), f: r2(s.f), u: r2(s.u), fan: s.fan.map(y => y.map(r2)), cs: s.cs && s.cs.map(r2) } : null;
  }) };
  rows.push(row);
  try { fs.appendFileSync(file(r.id), JSON.stringify(row) + '\n'); } catch (e) { console.log('cool:', e.message); }
}

// ---------- buttons ----------
function act(what, id, now = Date.now()) {
  const r = find(id);
  if (!r) return false;
  if (what === 'abort' && active(r)) { close(r, 'abort', now); return true; }
  if (what === 'extend' && r.state === 'wait') {
    r.ext += EXT_MIN; r.end = now + EXT_MIN * MIN; r.state = 'run'; r.unstable = false; r.drift = []; save(); return true;
  }
  if (what === 'accept' && r.state === 'wait') { finish(r, now); return true; }
  if (what === 'delete' && !active(r)) {
    runs = runs.filter(x => x !== r); save();
    try { fs.unlinkSync(file(id)); } catch {}
    return true;
  }
  return false;
}

// ---------- for the web page ----------
const inOrder = () => [...runs].sort((a, b) => a.ord - b.ord || a.start - b.start);
function state(id, now = Date.now()) {
  const list = miners().map(m => ({ id: m.id, name: m.name }));
  // tests of miners that were removed from the settings stay readable
  for (const r of runs) if (!list.some(m => m.id === r.miner)) list.push({ id: r.miner, name: r.name, gone: true });
  if (!list.some(m => m.id === id)) id = ((runs.find(active) || {}).miner) || (list[0] && list[0].id) || '';
  const c = cur[id], a = activeOf(id);
  return {
    now, miner: id, miners: list, hot: HOT, waitMs: WAIT_MS, active: runs.filter(active).map(r => r.miner),
    cur: c && now - c.t <= gapMs() ? { paused: c.paused, sides: c.sides.map(({ uid, ...s }) => s) } : null,
    live: a ? { drift: drifts(a, Math.min(now, a.end)) } : null,
    runs: inOrder().filter(r => r.miner === id).map(({ base, ord, ...r }) => r)
  };
}
// samples of a run up to its end (without the time after the planned end)
function samples(r) {
  const end = active(r) ? Infinity : r.state === 'done' ? r.end : r.done;
  return (rowsOf[r.id] || load(r.id)).filter(x => x.t <= end);
}
// everything that was recorded, for the CSV export
function raw(id) { const r = find(id); return r ? { id, rows: samples(r) } : null; }
// curve of one run: [minutes since start, [chip, vr] per side]
function curve(id) {
  const r = find(id);
  if (!r) return null;
  return { id, pts: samples(r).map(x => [+((x.t - r.start) / MIN).toFixed(2), ...x.s.map(s => (s ? [s.c, s.v] : [null, null]))]) };
}

module.exports = { init, poll, step, start, act, state, curve, raw, driftOf };
