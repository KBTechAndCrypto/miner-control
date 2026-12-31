// Miner Control - reads Pool Control (own stratum proxy) to show the real pool behind it.
// Read-only: the only request ever sent is GET /api/state. Wallets, user names and pool passwords
// in that answer are dropped right here and never reach the web page, the log or the disk.
//
// A miner behind Pool Control only knows "<server>:<port>". Every entry in Pool Control has its own port,
// so host + port lead to the entry and with it to the real pool. Without Pool Control (not installed,
// stopped, no answer) nothing is added and Miner Control shows the pool reported by the miner.

'use strict';
const os = require('os');

const DEFAULT_PORT = 18091;
const TIMEOUT_MS = 3000;
const DOWN_MS = 60000;               // report an outage after this time (a quick restart is no news)
const WIN_MS = 60 * 60000;           // hashrate comparison: average of the last hour
const WARN_MIN_MS = 30 * 60000;      // earliest warning
const SHOW_MIN_MS = 10 * 60000;      // earliest display
const WARN_LOW = 0.75, WARN_OK = 0.85;

let ctx = null;                      // { store, addEvent, markDirty, getConfig }
let snap = null;                     // last good answer (cleaned), null = not available right now
let status = 'none';                 // none | ok | auth | format | down
let failSince = 0, busy = false, lastUrl = '';
const cmp = new Map();               // miner id -> { sig, last, seen, rows: [[t, ms, expected, accepted, variance]], low }

const str = (v, n) => String(v ?? '').slice(0, n);
const num = v => (typeof v === 'number' && isFinite(v) ? v : null);
const mem = () => ctx.store.poolctl || (ctx.store.poolctl = { seen: false, down: false, entries: {} });

// settings value -> '' (same server), 'off' or 'http(s)://host:port'; null = invalid
function cleanUrl(v) {
  let s = String(v ?? '').trim();
  if (!s) return '';
  if (/^(off|aus|-)$/i.test(s)) return 'off';
  if (!/^https?:\/\//i.test(s)) s = 'http://' + s;
  let u;
  try { u = new URL(s); } catch { return null; }
  if (!u.hostname || u.username || u.password || s.length > 200) return null;
  // an explicit ":80" is dropped by URL(), so look at the text
  const hasPort = /^https?:\/\/(\[[^\]]*\]|[^/:]+):\d+/i.test(s);
  return `${u.protocol}//${u.hostname}${u.port ? ':' + u.port : hasPort || u.protocol === 'https:' ? '' : ':' + DEFAULT_PORT}`;
}
function baseUrl() {
  const c = ctx.getConfig().poolControl;
  const u = (c && c.url) || '';
  return u === 'off' ? null : u || `http://127.0.0.1:${DEFAULT_PORT}`;
}

const isLoop = h => /^(localhost|127\..*|\[?::1\]?)$/i.test(h);
function ownHosts() {
  const out = new Set(['localhost', '127.0.0.1']);
  for (const list of Object.values(os.networkInterfaces())) for (const i of list || []) out.add(i.address.toLowerCase());
  const n = os.hostname().toLowerCase();
  for (const x of ['', '.local', '.lan', '.fritz.box']) out.add(n + x);
  return out;
}

function clean(j) {
  if (!j || !Array.isArray(j.pools) || !Array.isArray(j.miners)) return null;
  const pools = new Map(j.pools.map(p => [p.id, { id: str(p.id, 60), name: str(p.name, 60), coin: str(p.coin, 12), host: `${str(p.host, 200)}:${p.port}` }]));
  return {
    entries: j.miners.map(m => {
      const s = m.stats || {};
      return {
        id: str(m.id, 60), name: str(m.name, 40), port: Number(m.port),
        pool: pools.get(m.activePoolId) || null, backup: !!m.activePoolId && m.activePoolId !== m.poolId,
        ips: [...(Array.isArray(m.ips) ? m.ips : []), ...(Array.isArray(m.addresses) ? m.addresses : [])].map(x => str(x, 60).toLowerCase()),
        connections: num(m.connections) || 0, hash: num(m.hashrate), diff: num(m.diff),
        since: num(s.since) || 0, reply: num(s.replyMs)
      };
    }).filter(e => e.port > 0)
  };
}

async function poll() {
  if (busy) return;
  const base = baseUrl();
  if (base !== lastUrl) { lastUrl = base; snap = null; failSince = 0; status = 'none'; cmp.clear(); }
  if (!base) { snap = null; return; }
  busy = true;
  let next = null, st = 'down';
  try {
    const headers = {};
    if (process.env.MC_POOLCONTROL_PASSWORD) headers.Authorization = 'Basic ' + Buffer.from('mc:' + process.env.MC_POOLCONTROL_PASSWORD).toString('base64');
    const r = await fetch(base + '/api/state', { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (r.status === 401) st = 'auth';
    else if (r.status < 500) {
      let j = null;
      if (r.ok) { const txt = await r.text(); try { j = JSON.parse(txt); } catch {} }
      next = clean(j);
      st = next ? 'ok' : 'format';
    }
  } catch { /* not running or no answer */ } finally { busy = false; }
  if (base !== baseUrl()) return;            // address changed while waiting
  if (next) {
    // host names under which the miners may know this Pool Control
    const h = new URL(base).hostname.toLowerCase(), own = ownHosts();
    next.hosts = isLoop(h) || own.has(h) ? own.add(h) : new Set([h]);
  }
  snap = next; status = st;
  outage(st);
}

// "not reachable" once after a minute, "back" once. Only when it was seen before (= it is in use).
function outage(st) {
  const s = mem();
  if (st !== 'down') {
    failSince = 0;
    if (st === 'ok') {
      if (!s.seen) { s.seen = true; ctx.markDirty(); }
      if (s.down) { s.down = false; ctx.markDirty(); ctx.addEvent('ok', '', 'ev.poolPcUp', {}); }
    }
    return;
  }
  if (!s.seen || s.down) return;
  if (!failSince) failSince = Date.now();
  if (Date.now() - failSince >= DOWN_MS) { s.down = true; ctx.markDirty(); ctx.addEvent('bad', '', 'ev.poolPcDown', {}); }
}

// Pool Control entry behind a pool line of a miner, null = the miner is connected directly
function find(host, addrs) {
  if (!snap) return null;
  const m = String(host).toLowerCase().replace(/^[a-z0-9+]+:\/\//, '').match(/^(.*):(\d+)$/);
  if (!m) return null;
  const e = snap.entries.find(x => x.port === Number(m[2]));
  if (!e) return null;
  if (snap.hosts.has(m[1])) return e;
  // unknown host name: only if Pool Control itself knows this miner's address on that port
  return !/^[\d.]+$/.test(m[1]) && (addrs || []).some(a => e.ips.includes(String(a).toLowerCase())) ? e : null;
}

// browser address of Pool Control. The default address (127.0.0.1) is useless in a browser:
// take the server address the miner itself uses.
function linkFor(host) {
  const u = new URL(lastUrl);
  return isLoop(u.hostname) ? `${u.protocol}//${String(host).replace(/^[a-z0-9+]+:\/\//i, '').replace(/:\d+$/, '')}:${u.port || 80}/` : lastUrl + '/';
}

const nameOf = p => (p.name || p.host) + (p.coin && !p.name.toUpperCase().split(/[^A-Z0-9]+/).includes(p.coin) ? ' · ' + p.coin : '');
// text for log entries: the real pool instead of the server address. The last known pool is remembered,
// so "disconnected" still names it when the connection or Pool Control itself is gone.
function label(hosts, addrs) {
  const names = mem().names || {};
  return String(hosts).split(' + ').map(h => {
    const e = find(h, addrs), n = e && e.pool ? nameOf(e.pool) : names[h.toLowerCase()];
    return n ? `${n} (Pool Control)` : h;
  }).join(' + ');
}

// copy of the miner data for the page, with pools[].via for every pool behind Pool Control
function overlay(id, d, addrs) {
  if (!snap || !d || !d.pools) return d;
  let link = null;
  const pools = d.pools.map(p => {
    const e = find(p.host, addrs);
    if (!e) return p;
    link = link || linkFor(p.host);
    if (!e.pool) return p;                   // no pool connected behind it: show what the miner says
    const seen = mem().entries[e.id];
    const since = Math.max(p.since || 0, (seen && seen.pool === e.pool.id && seen.since) || 0);
    return { ...p, since: since || p.since, via: { name: e.pool.name || e.pool.host, coin: e.pool.coin, host: e.pool.host, backup: e.backup, port: e.port, ping: e.reply } };
  });
  return link ? { ...d, pools, pcLink: link, pcHash: compared(id) } : d;
}

// after every polling round: pool changes and hashrate comparison. list = [{ id, d, addrs }] of reachable miners
function check(list) {
  if (!snap) { cmp.clear(); return; }
  const s = mem(), now = Date.now();
  for (const { id, d, addrs } of list) {
    const hits = (d.pools || []).map(p => ({ p, e: find(p.host, addrs) })).filter(x => x.e);
    for (const { p, e } of hits) {
      const key = String(p.host).toLowerCase(), names = s.names || (s.names = {});
      if (e.pool && names[key] !== nameOf(e.pool)) { names[key] = nameOf(e.pool); ctx.markDirty(); }
      const o = s.entries[e.id];
      if (!o) { s.entries[e.id] = { miner: id, pool: '', name: '', backup: false, since: 0 }; ctx.markDirty(); }
      else if (o.miner !== id) { o.miner = id; ctx.markDirty(); }
    }
    compare(id, d, hits, now);
  }
  for (const k of Object.keys(s.names || {})) if (!snap.entries.some(e => k.endsWith(':' + e.port))) { delete s.names[k]; ctx.markDirty(); }
  for (const id of cmp.keys()) if (!list.some(x => x.id === id)) cmp.delete(id);
  for (const id of Object.keys(s.entries)) {
    const e = snap.entries.find(x => x.id === id), o = s.entries[id];
    if (!e) { delete s.entries[id]; ctx.markDirty(); continue; }        // entry deleted in Pool Control
    if (!e.pool || (o.pool === e.pool.id && o.backup === e.backup)) continue;
    const first = !o.pool, changed = o.pool !== e.pool.id;
    const a = { old: o.name, pool: e.pool.name, port: String(e.port) };
    if (!first && changed) {
      if (e.backup) ctx.addEvent('warn', o.miner, 'ev.poolPcBackup', a);
      else if (o.backup) ctx.addEvent('ok', o.miner, 'ev.poolPcMain', a);
      else ctx.addEvent('ok', o.miner, 'ev.poolPcChanged', a);
    }
    Object.assign(o, { pool: e.pool.id, name: e.pool.name, backup: e.backup, since: changed ? (first ? e.since : now) : o.since });
    ctx.markDirty();
  }
}

// What the miner reports against what the pool accepts (Pool Control estimates it from the accepted shares).
// Shares arrive by chance, so the warning needs a gap well above the normal scatter (4 sigma).
function compare(id, d, hits, now) {
  const ok = hits.length && d.hash !== null && !d.paused
    // one connection per port, otherwise the value belongs to several devices
    && hits.every(({ e }) => e.pool && e.connections === 1 && e.diff > 0);
  // a short gap (reconnect) keeps the average, after 10 minutes without a usable value it is dropped
  if (!ok) { const c = cmp.get(id); if (c) { c.last = 0; if (now - c.seen > 10 * 60000) cmp.delete(id); } return; }
  const sig = hits.map(({ e }) => `${e.id}:${e.pool.id}:${e.since}`).join('|');
  let c = cmp.get(id);
  if (!c || c.sig !== sig) cmp.set(id, c = { sig, last: 0, seen: now, rows: [], low: false });
  c.seen = now;
  const ms = c.last ? Math.min(now - c.last, 5 * 60000) : 0;
  c.last = now;
  // Pool Control's value is a 10 minute average: skip its start-up phase
  if (!ms || hits.some(({ e }) => now - e.since < 11 * 60000)) return;
  let exp = 0, acc = 0, v = 0;
  for (const { p, e } of hits) {
    const h = d.hash * 1e9 * (p.share === null || p.share === undefined ? 100 : p.share) / 100;
    exp += h * ms; acc += (e.hash || 0) * ms; v += h * ms * e.diff * 4294967296 * 1000;   // scatter: few big shares = more
  }
  c.rows.push([now, ms, exp, acc, v]);
  while (c.rows.length && c.rows[0][0] < now - WIN_MS) c.rows.shift();
  const r = sum(c);
  if (r.ms < WARN_MIN_MS || r.ratio === null) c.low = false;
  else if (c.low) c.low = r.ratio < WARN_OK;
  else c.low = r.ratio < WARN_LOW && r.sigma > 4;
}
function sum(c) {
  const s = [0, 0, 0, 0];
  for (const r of c.rows) for (let i = 0; i < 4; i++) s[i] += r[i + 1];
  return { ms: s[0], ratio: s[1] > 0 ? s[2] / s[1] : null, hash: s[0] ? s[2] / s[0] : 0, sigma: s[3] > 0 ? (s[1] - s[2]) / Math.sqrt(s[3]) : 0 };
}
// for the card: accepted hashrate in GH/s and % of what the miner reports
function compared(id) {
  const c = cmp.get(id); if (!c) return null;
  const r = sum(c);
  return r.ms < SHOW_MIN_MS || r.ratio === null ? null : { gh: +(r.hash / 1e9).toFixed(1), pct: Math.round(r.ratio * 100), min: Math.round(r.ms / 60000) };
}
// extra alerts for checkAlerts()
function alerts(id) {
  const c = snap && cmp.get(id);
  return c && c.low ? [['alert.pcHash', { v: Math.round(sum(c).ratio * 100) }]] : [];
}

// 'absent' = never seen here: most people do not use it, so this is no fault
const info = () => ({ status: !baseUrl() ? 'off' : status === 'down' && !mem().seen ? 'absent' : status });
function init(o) { ctx = o; }
module.exports = { init, poll, check, overlay, label, alerts, info, cleanUrl };
