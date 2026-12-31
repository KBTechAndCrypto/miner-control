// Miner Control - small read-only dashboard for AxeOS miners (Bitaxe, LuckyAxe, ...)
// No external dependencies: runs on the official node:22-alpine image.
// The server polls each miner's /api/system/info, keeps history and events in /data
// and serves the web page. It never writes anything to a miner.

'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const pool = require('./pool');
const push = require('./push');
const i18n = require('./public/i18n.js');
const scan = require('./scan');
const uptime = require('./uptime');
const diag = require('./diag');
const cool = require('./cool');
const poolctl = require('./poolctl');

const [NODE_MAJOR] = process.versions.node.split('.').map(Number);
if (NODE_MAJOR < 18) { console.error(`Miner Control needs Node.js 18 or newer (found ${process.versions.node}).`); process.exit(1); }

const PORT = parseInt(process.env.PORT || '8080', 10);
// data folder: /data in Docker, otherwise a 'data' folder next to the app (Linux, Windows)
const DATA_DIR = process.env.DATA_DIR || (fs.existsSync('/data') ? '/data' : path.join(__dirname, '..', 'data'));
const PUBLIC_DIR = path.join(__dirname, 'public');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const STORE_FILE = path.join(DATA_DIR, 'store.json');
const HISTORY_FILE = path.join(DATA_DIR, 'history.json');
const MAX_EVENTS = 5000;          // events are also pruned to 30 days (see pruneEvents)
const EVENT_DAYS = 30;
const FETCH_TIMEOUT_MS = 5000;

const PROFILE_NAMES = { 0: '🍃 ECO', 1: '⚖️ Normal', 2: '⚡ Power', 3: '⚙️ Custom', 4: '🌙 Silent' };

const APP_VERSION = '1.19.0';   // shown in the support export
const DEFAULT_LANG = i18n.normalise(process.env.MC_LANG) || 'de';

const DEFAULT_CONFIG = {
  title: 'MINER CONTROL',
  lang: DEFAULT_LANG,
  cost: { kwh: 0, currency: DEFAULT_LANG === 'de' ? 'EUR' : 'USD' },   // electricity price per kWh, 0 = do not show costs
  pollSeconds: 10,
  retentionDays: 30,
  alerts: { asicTemp: 70, vrTemp: 85, hashPct: 80, offlineMin: 2, minVinPct: 93 },
  push: { block: true, offline: true, warn: true, online: true, pool: true, best: true, cooldownMin: 15, v: 2 },
  poolControl: { url: '' },   // Pool Control: '' = same server, 'off', or its address
  miners: []
};

// ---------- persistence helpers ----------
fs.mkdirSync(DATA_DIR, { recursive: true });

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJson(file, obj) {
  // write to a temp file first so a power cut never leaves a half-written file
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj));
  fs.renameSync(tmp, file);
}

let config = Object.assign({}, DEFAULT_CONFIG, readJson(CONFIG_FILE, {}));
if (!i18n.normalise(config.lang)) config.lang = DEFAULT_LANG;
config.cost = Object.assign({}, DEFAULT_CONFIG.cost, config.cost || {});
config.alerts = Object.assign({}, DEFAULT_CONFIG.alerts, config.alerts || {});
// until 1.11.3 the "best" switch could not be saved (it was always stored as off): switch it on once
const oldPush = !config.push || config.push.v !== 2;
config.push = Object.assign({}, DEFAULT_CONFIG.push, config.push || {});
if (oldPush) { config.push.best = true; config.push.v = 2; }
if (!Array.isArray(config.miners)) config.miners = [];
config.poolControl = { url: poolctl.cleanUrl(config.poolControl && config.poolControl.url) || '' };
writeJson(CONFIG_FILE, config);

// store: events + per-miner trackers (best diff, block count) that survive restarts
const store = readJson(STORE_FILE, { events: [], track: {} });
if (!Array.isArray(store.events)) store.events = [];
if (!store.track) store.track = {};
let storeDirty = false;

// history: { minerId: [[minuteTs, hashGH, powerW, maxTempC], ...] }
const history = readJson(HISTORY_FILE, {});

// ---------- runtime state ----------
const live = {};      // minerId -> { online, lastSeen, lastError, data, alerts: Map(key -> {k, a}) }
const bucket = {};    // minerId -> { minute, hash, power, temp, n }

// server-side translation (push messages and the readable copy of each event)
const T = (key, args) => i18n.tr(config.lang, key, args);

// Events are stored as a translation key + values (k, a), so the browser can show them in its own
// language. 'text' is the same message in the server language (fallback, and used for push).
// "48 s", "3 min 05 s" - language neutral, used in event texts
function fmtSecs(s) { return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, '0')} s`; }

function addEvent(level, minerId, k, a, src = 'miner') {
  const m = allMiners().find(x => x.id === minerId);
  // pools behind Pool Control: the log names the real pool, not the address of the server
  if (src === 'miner' && a && (a.pool || a.old)) {
    a = { ...a };
    for (const f of ['pool', 'old']) if (a[f]) a[f] = poolctl.label(a[f], m ? addrsOf(m) : []);
  }
  const text = T(k, a);
  store.events.unshift({ t: Date.now(), level, id: m ? m.id : '', miner: m ? m.name : '', k, a, text, src });
  if (store.events.length > MAX_EVENTS) store.events.length = MAX_EVENTS;
  storeDirty = true;
  notify(level, m ? m.name : '', text, src, k, a);
}

// push notification for an event, filtered by the settings in config.push
function notify(level, miner, text, src, k, a) {
  const p = config.push || {};
  const clean = String(text);
  if (src === 'pool' && level !== 'block' && !p.pool) return;
  const map = {
    block: [p.block, T('push.block'), true],
    bad: [p.offline, `🔴 ${miner || 'Pool'}`, true],
    warn: [p.warn, `⚠ ${miner || 'Pool'}`, false],
    ok: [p.online, `🟢 ${miner || 'Pool'}`, false],
    info: [p.best, `🎯 ${miner || 'Pool'}`, false]
  };
  const e = map[level];
  if (!e || !e[0]) return;
  const body = level === 'block' ? `${miner ? miner + ': ' : ''}${clean}` : clean;
  push.send(e[1], body, {
    // cooldown key = same kind of message about the same thing. Measured values (temperatures, minutes …)
    // are left out so a changing number does not count as a new message, but names stay in:
    // "Rental" and "Rental2" connecting are two different messages.
    key: k ? `${miner}|${level}|${k}|${Object.values(a || {}).filter(v => typeof v === 'string' && !/^[\d.,\s%]*$/.test(v)).join('|')}`
           : `${miner}|${level}|${clean.replace(/[\d.,]+/g, '')}`,
    // blocks and new best difficulties are rare and every one is news: no cooldown, each gets its own notification
    cooldownMin: (level === 'block' || level === 'info') ? 0 : Number(p.cooldownMin ?? 15),
    urgent: e[2], tag: (level === 'block' || level === 'info') ? level + '-' + Date.now() : undefined
  }).catch(() => {});
}

// ---------- normalise AxeOS JSON into one compact shape ----------
const num = v => (typeof v === 'number' && isFinite(v) ? v : null);

// pool response time in ms from the miner (0 or missing = no value)
function pingOf(...vals) {
  for (const v of vals) { const n = num(v); if (n !== null && n > 0 && n < 60000) return +n.toFixed(1); }
  return null;
}

// why the miner started last, as reported by its firmware (AxeOS: resetReason, NerdQAxe: lastResetReason,
// others: reset_reason). Empty when the firmware does not report it.
const resetOf = j => String(j.resetReason || j.lastResetReason || j.reset_reason || '').trim().slice(0, 80);
// the ESP reset texts differ per firmware; known ones get a translated name (rst.*), the original stays visible
function resetKey(txt) {
  const r = [[/brown|glitch/i, 'brownout'], [/panic|exception/i, 'panic'], [/watchdog|wdt/i, 'wdt'], [/power/i, 'power'],
    [/deep/i, 'sleep'], [/software|esp_restart|\bsw\b/i, 'sw'], [/extern|\bpin\b|\bext\b/i, 'ext']].find(x => x[0].test(txt));
  return r ? r[1] : 'other';
}
// log entries after a restart: when / how long it took and why, then the pools it is connected to again
function logRestart(id, d, u, quiet) {
  if (!u.restart && !u.booted && !u.slow) return;
  if (!quiet) {
    if (u.restart) addEvent('note', id, 'ev.restart', { min: Math.max(0, Math.round((Date.now() - u.restart) / 60000)) });
    if (u.booted) addEvent('note', id, 'ev.restartBoot', { d: fmtSecs(u.booted.s) });
    if (u.slow) addEvent('note', id, 'ev.restartSlow', {});
    // the reason once per restart (a slow start is followed by 'booted' later)
    const t = store.track[id] || (store.track[id] = {}), boot = Date.now() - (d.uptime || 0) * 1000;
    if (d.reset && !(t.rstBoot && Math.abs(boot - t.rstBoot) < 60000)) {
      t.rstBoot = boot; storeDirty = true;
      addEvent('note', id, 'ev.reset', { rst: resetKey(d.reset), txt: d.reset });
    }
  }
  if (u.slow) return;
  const up = (d.pools || []).filter(p => p.connected !== false).map(p => p.host);
  if (up.length) addEvent('note', id, 'ev.poolAgain', { pool: up.join(' + ') });
}

function normalise(j) {
  const temps = [j.temp, j.temp2, j.temp3, j.temp4].map(num).filter(v => v !== null && v > 0 && v < 150);
  // AxeOS reports mV; 0 means 'no reading yet' (e.g. right after a restart), not 0 V
  const vin = num(j.voltage) !== null && j.voltage > 500 ? j.voltage / 1000 : null;
  let nominal = num(j.nominalVoltage);
  if (nominal && nominal > 100) nominal = nominal / 1000;                // tolerate mV
  if (!nominal && vin) nominal = vin > 8 ? 12 : 5;

  const fans = [{
    name: j.fan2rpm !== undefined && (j.fan2Mode || j.fan2rpm > 0) ? 'Fan 1' : 'Fan',
    pct: num(j.fanspeed), rpm: num(j.fanrpm),
    mode: j.overheat_mode ? 'Overheat' : (j.autofanspeed ? 'Auto' : 'Manual')
  }];
  fans[0].stalled = num(j.fanspeed) > 15 && num(j.fanrpm) === 0;
  if (j.fan2Mode || num(j.fan2rpm) > 0) {
    fans.push({ name: 'Fan 2', pct: num(j.fan2speed), rpm: num(j.fan2rpm), mode: j.fan2Mode || (j.autofan2speed ? 'Auto' : 'Manual'),
      stalled: !!j.fan2Stalled || (num(j.fan2speed) > 15 && num(j.fan2rpm) === 0) });
  }

  let pools = [];
  if (Array.isArray(j.poolStats) && j.poolStats.length && j.dualPool) {
    const bal = num(j.poolBalance);
    const sp = j.stratum && Array.isArray(j.stratum.pools) ? j.stratum.pools : [];
    pools = j.poolStats.map((p, i) => {
      let share = num(p.effectiveBalance);
      if (share === null || share < 0 || share > 100) share = bal !== null ? (i === 0 ? bal : 100 - bal) : null;
      return {
        host: p.url ? `${p.url}:${p.port}` : `Pool ${i + 1}`,
        connected: !!p.connected, accepted: num(p.sharesAccepted) || 0,
        rejected: num(p.sharesRejected) || 0, share,
        ping: pingOf(p.responseTime, sp[i] && sp[i].pingRtt)
      };
    });
  } else {
    const fb = !!j.isUsingFallbackStratum;
    const url = fb ? j.fallbackStratumURL : j.stratumURL;
    const port = fb ? j.fallbackStratumPort : j.stratumPort;
    pools = [{
      host: url ? `${url}:${port}` : 'Pool', fallback: fb, connected: true,
      accepted: num(j.sharesAccepted) || 0, rejected: num(j.sharesRejected) || 0, share: 100,
      ping: pingOf(j.responseTime)
    }];
  }

  const rejectedReasons = Array.isArray(j.sharesRejectedReasons)
    ? j.sharesRejectedReasons.map(r => ({ message: String(r.message || ''), count: num(r.count) || 0 })) : [];

  return {
    hostname: j.hostname || '',
    version: j.version || '',
    axeos: j.axeOSVersion || '', idf: j.idfVersion || '',
    board: j.boardVersion != null ? String(j.boardVersion) : '', model: j.deviceModel || '',
    asicModel: j.ASICModel || '',
    asicCount: num(j.asicCount) || temps.length || null,
    hash: num(j.hashRate),                       // GH/s
    hash1h: num(j.hashRate_1h),
    expected: num(j.expectedHashrate),           // GH/s
    power: num(j.power),
    vin, nominal,
    temps,
    vrTemp: num(j.vrTemp) !== null && j.vrTemp >= 0 ? j.vrTemp : null,    // -1 = no reading
    freq: num(j.frequency),
    vcore: num(j.coreVoltageActual) || num(j.coreVoltage),   // mV
    freqSet: num(j.frequency), vcoreSet: num(j.coreVoltage),  // configured values (cooling tests notice a change)
    errorPct: num(j.errorPercentage),
    asics: diag.parse(j.hashrateMonitor),        // hashrate per ASIC and domain, null = not reported
    fans, pools, rejectedReasons,
    accepted: num(j.sharesAccepted) || 0,
    rejected: num(j.sharesRejected) || 0,
    best: num(j.bestDiff),
    bestSession: num(j.bestSessionDiff),
    blocksTotal: num(j.blocksFoundTotal),
    lastBlockTime: num(j.lastBlockTime),
    blockFound: !!j.blockFound,
    uptime: num(j.uptimeSeconds), reset: resetOf(j),
    profile: j.profile !== undefined && PROFILE_NAMES[j.profile] ? PROFILE_NAMES[j.profile] : null,
    oc: !!j.overclockEnabled,
    paused: !!j.miningPaused,
    overheat: !!j.overheat_mode
  };
}

// ---------- events and alerts ----------
function fmtDiff(v) {
  if (v === null || v === undefined) return '-';
  const u = ['', 'K', 'M', 'G', 'T', 'P', 'E'];
  let i = 0; while (v >= 1000 && i < u.length - 1) { v /= 1000; i++; }
  return v.toFixed(2) + ' ' + u[i];
}

function checkEvents(m, d) {
  const t = store.track[m.id] || (store.track[m.id] = {});
  // blocks: LuckyAxe has a persistent counter, plain AxeOS only a "blockFound" flag
  if (d.blocksTotal !== null) {
    if (t.blocks !== undefined && d.blocksTotal > t.blocks) addEvent('block', m.id, 'ev.block', { n: d.blocksTotal });
    if (t.blocks !== d.blocksTotal) { t.blocks = d.blocksTotal; storeDirty = true; }
  } else {
    if (d.blockFound && t.blockFlag === false) addEvent('block', m.id, 'ev.blockFlag', {});
    if (t.blockFlag !== d.blockFound) { t.blockFlag = d.blockFound; storeDirty = true; }
  }
  // new all-time best difficulty
  if (d.best !== null) {
    if (t.best !== undefined && d.best > t.best) addEvent('info', m.id, 'ev.best', { v: fmtDiff(d.best) });
    if (t.best === undefined || d.best > t.best) { t.best = d.best; storeDirty = true; }
  }
}

// Pool changes: fallback pool active / back on the main pool, pool lost / back (dual pool),
// pool address or mode changed. A change must be seen on 2 polls in a row (no entries for a short hiccup).
// The last known state is kept in store.track, so changes while the dashboard was off are noticed too.
function poolState(d) {
  const ps = d.pools || [];
  return { dual: ps.length > 1, pools: ps.map(p => ({ host: p.host, fb: !!p.fallback, up: p.connected !== false })) };
}
// "connected since" per pool, kept in store.track[id].since = {host: ms}. A pool that is up keeps its time;
// a new, changed or reconnected pool starts now; after a miner restart all pools start at boot time.
// On the very first sight of a miner the boot time is the best guess. Written into d.pools[].since.
function trackPoolSince(id, d) {
  const t = store.track[id] || (store.track[id] = {});
  const now = Date.now(), up = d.uptime, boot = up !== null && up !== undefined ? now - up * 1000 : now;
  const old = t.since || null, restarted = old && t.sinceUp !== undefined && up !== null && up < t.sinceUp;
  const next = {};
  for (const p of d.pools || []) {
    if (p.connected === false) continue;
    const key = p.host + (p.fallback ? '#fb' : '');
    // never earlier than the last boot (the miner may have restarted while the dashboard was off)
    next[key] = !old || restarted ? boot : !old[key] ? now : boot > old[key] + 60000 ? boot : old[key];
    p.since = next[key];
  }
  if (JSON.stringify(next) !== JSON.stringify(old)) { t.since = next; storeDirty = true; }
  t.sinceUp = up;
}

function checkPools(m, st, d) {
  const now = poolState(d), sig = JSON.stringify(now);
  const t = store.track[m.id] || (store.track[m.id] = {});
  if (!t.pools) { t.pools = now; storeDirty = true; addEvent('note', m.id, 'ev.poolNow', { pool: now.pools.map(p => p.host).join(' + ') }); return; }
  if (sig === JSON.stringify(t.pools)) { st.poolCand = null; return; }
  if (st.poolCand !== sig) { st.poolCand = sig; return; }      // first sighting: wait for the next poll
  st.poolCand = null;
  const old = t.pools; t.pools = now; storeDirty = true;
  const hosts = x => x.pools.map(p => p.host).join(' + ');
  if (old.dual !== now.dual) return addEvent('note', m.id, 'ev.poolMode', { mode: now.dual ? 'Dual-Pool' : '1 Pool', pool: hosts(now) });
  if (!now.dual) {
    const o = old.pools[0] || {}, n = now.pools[0] || {};
    if (!o.fb && n.fb) return addEvent('warn', m.id, 'ev.poolFallback', { pool: n.host });
    if (o.fb && !n.fb) return addEvent('ok', m.id, 'ev.poolPrimary', { pool: n.host });
    if (o.host !== n.host) return addEvent('note', m.id, 'ev.poolChanged', { old: o.host || '-', pool: n.host });
    return;
  }
  if (hosts(old) !== hosts(now)) return addEvent('note', m.id, 'ev.poolChanged', { old: hosts(old), pool: hosts(now) });
  now.pools.forEach((p, i) => {
    const o = old.pools[i] || {};
    if (o.up && !p.up) addEvent('warn', m.id, 'ev.poolLost', { pool: p.host });
    if (!o.up && p.up) addEvent('ok', m.id, 'ev.poolBack', { pool: p.host });
  });
}

function checkAlerts(m, st, d, silent, extra = []) {
  const a = config.alerts, now = new Map();
  // an alert is {k: translation key, a: values}; 'key' identifies it, so the same alert with a new value is not a new alert
  const add = (k, args, key = k) => now.set(key, { k, a: args });
  const maxT = d.temps.length ? Math.max(...d.temps) : null;
  {
    if (maxT !== null && maxT > a.asicTemp) add('alert.asic', { v: maxT.toFixed(1) });
    if (d.vrTemp !== null && d.vrTemp > a.vrTemp) add('alert.vr', { v: d.vrTemp.toFixed(1) });
    if (d.hash !== null && d.expected && (d.uptime || 0) > 600 && !d.paused && d.hash < d.expected * a.hashPct / 100)
      add('alert.hash', { v: (d.hash / d.expected * 100).toFixed(0) });
    if ((d.uptime || 0) > 120) for (const f of d.fans) if (f.stalled) add('alert.fan', { name: f.name, pct: f.pct ?? '-' }, 'alert.fan:' + f.name);
  }
  if (d.vin !== null && d.nominal && d.vin < d.nominal * a.minVinPct / 100) add('alert.vin', { v: d.vin.toFixed(2) });
  if (d.overheat) add('alert.overheat', {});
  for (const [k, args] of extra) add(k, args);
  // after a dashboard restart, alerts that are already active are shown on the card but not logged again
  if (!silent) for (const [key, al] of now) if (!st.alerts.has(key)) addEvent('warn', m.id, al.k, al.a);
  st.alerts = now;
}

// ---------- history ----------
function addSample(id, d) {
  const minute = Math.floor(Date.now() / 60000) * 60000;
  let b = bucket[id];
  if (b && b.minute !== minute) flushBucket(id);
  b = bucket[id] || (bucket[id] = { minute, hash: 0, power: 0, temp: 0, n: 0 });
  b.hash += d.hash || 0;
  b.power += d.power || 0;
  b.temp = Math.max(b.temp, d.temps.length ? Math.max(...d.temps) : 0);
  b.n++;
}
function flushBucket(id) {
  const b = bucket[id];
  if (!b || !b.n) { delete bucket[id]; return; }
  (history[id] || (history[id] = [])).push([b.minute, +(b.hash / b.n).toFixed(b.hash / b.n < 10 ? 4 : 1), +(b.power / b.n).toFixed(1), +b.temp.toFixed(1)]);
  delete bucket[id];
}
function pruneHistory() {
  const cutoff = Date.now() - config.retentionDays * 86400000;
  const ids = new Set(allMiners().map(m => m.id));
  for (const id of Object.keys(history)) {
    if (!ids.has(id)) { delete history[id]; continue; }
    const arr = history[id];
    let i = 0; while (i < arr.length && arr[i][0] < cutoff) i++;
    if (i) arr.splice(0, i);
  }
}

function allMiners() { return config.miners; }
const coolMiners = allMiners;

// ---------- share totals that survive miner restarts ----------
// AxeOS counts accepted/rejected shares only since its last boot. Miner Control keeps its own total per miner:
// when the counters (or the uptime) go back, the last counts are added to a base that is kept in store.track.
function trackShares(m, d) {
  const t = store.track[m.id] || (store.track[m.id] = {});
  const sh = t.shares || (t.shares = { baseAcc: 0, baseRej: 0, lastAcc: 0, lastRej: 0, lastUp: null, since: Date.now() });
  const acc = d.accepted || 0, rej = d.rejected || 0;
  const reset = acc < sh.lastAcc || rej < sh.lastRej || (typeof d.uptime === 'number' && sh.lastUp !== null && d.uptime + 5 < sh.lastUp);
  if (reset) { sh.baseAcc += sh.lastAcc; sh.baseRej += sh.lastRej; }
  if (reset || acc !== sh.lastAcc || rej !== sh.lastRej) storeDirty = true;
  sh.lastAcc = acc; sh.lastRej = rej;
  if (typeof d.uptime === 'number') sh.lastUp = d.uptime;
}
const sharesOf = m => {
  const sh = (store.track[m.id] || {}).shares;
  return sh ? { acc: sh.baseAcc + sh.lastAcc, rej: sh.baseRej + sh.lastRej, since: sh.since } : undefined;
};

// ---------- polling ----------
// A miner may have up to two addresses, separated by a comma (e.g. LAN and Wi-Fi of the same device).
const addrsOf = m => String(m.ip || '').split(/[,;\s]+/).map(x => x.trim()).filter(Boolean).slice(0, 2);
const baseOf = a => (/^https?:\/\//.test(a) ? a : `http://${a}`);

// asks one address; on a second address the hostname must match the one already known (no foreign device)
async function fetchInfo(addr, host) {
  const res = await fetch(`${baseOf(addr)}/api/system/info`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const d = normalise(await res.json());
  if (host && d.hostname && d.hostname !== host) throw new Error('OTHER_DEVICE');
  return d;
}

async function pollMiner(m) {
  const st = live[m.id] || (live[m.id] = { online: false, lastSeen: 0, lastError: '', data: null, alerts: new Map(), everSeen: false });
  if (st.busy) return;              // previous poll still waiting (two addresses can take two timeouts)
  st.busy = true;
  try {
    // try the address that answered last time first, then the other one
    const addrs = addrsOf(m);
    if (!addrs.includes(st.addr)) st.addr = addrs[0];
    const order = [st.addr, ...addrs.filter(a => a !== st.addr)];
    let d = null, used = null, err = null;
    for (const a of order) {
      try { d = await fetchInfo(a, addrs.length > 1 ? st.host : ''); used = a; break; } catch (e) { err = e; }
    }
    if (!d) throw err;
    if (d.hostname) st.host = d.hostname;
    // the miner answered on its other address: only noted in the log (e.g. LAN down, Wi-Fi took over)
    if (used !== st.addr) {
      if (st.everSeen) addEvent('note', m.id, used === addrs[0] ? 'ev.addrBack' : 'ev.addrOther', { ip: used });
      st.addr = used;
    }
    const firstPoll = !st.everSeen;
    if (!st.online && st.everSeen) addEvent('ok', m.id, 'ev.online', {});
    st.online = true; st.everSeen = true; st.lastSeen = Date.now(); st.lastError = ''; st.data = d;
    checkEvents(m, d);
    checkAlerts(m, st, d, firstPoll, poolctl.alerts(m.id));
    const fault = diag.poll(m, d);            // logs its own events; here only the warning on the card
    if (fault) st.alerts.set('alert.diag', { k: fault.dead ? 'alert.diagDead' : 'alert.diagWeak', a: { x: fault.x } });
    cool.poll(m.id, [{ n: '', uid: m.id, d }]);
    trackPoolSince(m.id, d);
    checkPools(m, st, d);
    trackShares(m, d);
    addSample(m.id, d);
    const u = uptime.poll(m.id, d);
    // restarts are only logged, not pushed (they may have been done on purpose)
    logRestart(m.id, d, u);
  } catch (e) {
    uptime.poll(m.id, null);
    st.lastError = e.name === 'TimeoutError' ? 'TIMEOUT' : (e.cause && e.cause.code) || e.message;   // codes are translated on display
    const offlineAfter = config.alerts.offlineMin * 60000;
    if (st.online && Date.now() - st.lastSeen > offlineAfter) {
      st.online = false;
      addEvent('bad', m.id, 'ev.offline', { err: st.lastError });
    }
    if (!st.everSeen) st.online = false;
  } finally { st.busy = false; }
}

let pollTimer = null;
async function pollAll() {
  // Pool Control first, so log entries of this round name the current pool (never wait long for it)
  await Promise.race([poolctl.poll().catch(e => console.log('poolctl:', e.message)), new Promise(r => setTimeout(r, 1000))]);
  const jobs = [...config.miners.map(pollMiner), pool.poll().catch(e => console.log('pool:', e.message))];
  await Promise.all(jobs);
  poolctl.check(allMiners().filter(m => live[m.id] && live[m.id].online && live[m.id].data)
    .map(m => ({ id: m.id, d: live[m.id].data, addrs: addrsOf(m) })));
  if (storeDirty) { writeJson(STORE_FILE, store); storeDirty = false; }
}
function schedule() {
  clearInterval(pollTimer);
  pollTimer = setInterval(pollAll, config.pollSeconds * 1000);
  pollAll();
}

// once a minute: close finished minute buckets, prune and save history
setInterval(() => {
  const minute = Math.floor(Date.now() / 60000) * 60000;
  for (const id of Object.keys(bucket)) if (bucket[id].minute !== minute) flushBucket(id);
  pruneHistory();
  writeJson(HISTORY_FILE, history);
  uptime.tick(allMiners().map(m => m.id));
  diag.tick(config.miners.map(m => m.id));
  pruneEvents();
}, 60000);

// keep the event log for 30 days (newest first)
function pruneEvents() {
  const cutoff = Date.now() - EVENT_DAYS * 86400000;
  let n = store.events.length;
  while (n && store.events[n - 1].t < cutoff) n--;
  if (n !== store.events.length) { store.events.length = n; storeDirty = true; }
}

// restart whose reason was a firmware crash (own entry in the log filter)
const isPanic = e => e.k === 'ev.reset' && !!e.a && e.a.rst === 'panic';
// event log with filters for the log viewer: miner = all | pool | <id>, level = all | pools | panic | <level>, days, from/to (ms)
function eventsFor(q) {
  const days = Math.min(EVENT_DAYS, Math.max(1, Number(q.get('days')) || EVENT_DAYS));
  const from = Math.max(Number(q.get('from')) || 0, Date.now() - days * 86400000);
  const to = Number(q.get('to')) || Infinity;
  const miner = q.get('miner') || 'all', level = q.get('level') || 'all';
  const m = allMiners().find(x => x.id === miner);
  const sel = store.events.filter(e => e.t >= from && e.t < to
    && (miner === 'all' || (miner === 'pool' ? e.src === 'pool'
      : e.src !== 'pool' && (e.id ? e.id === miner : !!m && e.miner === m.name))));
  // 'pools' = the pool-change entries of the miners (fallback, lost/back, changed), 'panic' = restarts by a firmware crash
  const list = level === 'all' ? sel : sel.filter(e => level === 'pools' ? e.src !== 'pool' && /^ev\.pool[A-Z]/.test(e.k || '')
    : level === 'panic' ? isPanic(e) : e.level === level);
  // panic: always counted for the chosen miner and period, whatever kind is shown
  return { total: list.length, events: list.slice(0, 3000), panic: sel.filter(isPanic).length };
}

// Support export: everything a manufacturer's support needs for one miner (or all) and a time window,
// in one answer. The browser turns it into a text file and removes IPs / pool addresses on request.
// Pool user names (they usually contain the wallet address) are never included.
function supportFor(q) {
  const ev = eventsFor(q);
  const miner = q.get('miner') || 'all';
  const days = Math.min(EVENT_DAYS, Math.max(1, Number(q.get('days')) || 7));
  const from = Math.max(Number(q.get('from')) || 0, Date.now() - days * 86400000), to = Number(q.get('to')) || Date.now();
  const sel = allMiners().filter(m => miner === 'all' || m.id === miner);
  const up = uptime.report(sel, Date.now(), 1000);
  const miners = sel.map(m => {
    const st = live[m.id] || {}, d = st.data || {};
    const u = up.miners.find(x => x.id === m.id) || {};
    return {
      id: m.id, name: m.name, ip: m.ip, online: !!st.online, lastSeen: st.lastSeen || null, lastError: st.lastError || '',
      info: st.data ? {
        hostname: d.hostname, version: d.version, axeos: d.axeos, idf: d.idf, board: d.board, model: d.model,
        asicModel: d.asicModel, asicCount: d.asicCount, freq: d.freq, vcore: d.vcore, expected: d.expected, hash: d.hash,
        power: d.power, temps: d.temps, vrTemp: d.vrTemp, vin: d.vin, nominal: d.nominal, uptime: d.uptime, errorPct: d.errorPct,
        fans: (d.fans || []).map(f => ({ name: f.name, pct: f.pct, rpm: f.rpm, mode: f.mode })),
        pools: (d.pools || []).map(p => ({ host: p.host, fallback: !!p.fallback, connected: p.connected, share: p.share, accepted: p.accepted, rejected: p.rejected })),
        rejectedReasons: d.rejectedReasons || [],
      } : null,
      uptime: { d1: u.d1, d7: u.d7, d30: u.d30, outages: u.outages, longest: u.longest, restarts: u.restarts, boot: u.boot || null, since: u.since },
      outages: up.recent.filter(x => x.id === m.id && x.to >= from && x.from <= to),
      grid: uptime.hours(allMiners(), m.id)
    };
  });
  return {
    app: APP_VERSION, generated: Date.now(), from, to, days, miner,
    serverTz: Intl.DateTimeFormat().resolvedOptions().timeZone, node: process.version,
    limits: config.alerts || null, pollSeconds: config.pollSeconds,
    pool: miner === 'all' || miner === 'pool' ? { available: pool.info().available } : null,
    miners: miner === 'pool' ? [] : miners, events: ev.events, total: ev.total
  };
}

// ---------- API ----------
const RANGES = { '1h': [3600e3, 60e3], '6h': [6 * 3600e3, 120e3], '24h': [86400e3, 300e3], '7d': [7 * 86400e3, 1800e3], '30d': [30 * 86400e3, 7200e3] };

function historyFor(range) {
  const [span, step] = RANGES[range] || RANGES['24h'];
  const now = Date.now(), start = Math.floor((now - span) / step) * step;
  const n = Math.ceil((now - start) / step);
  const series = {};
  let first = n;
  for (const m of allMiners()) {
    const sum = new Array(n).fill(0), cnt = new Array(n).fill(0);
    for (const p of history[m.id] || []) {
      if (p[0] < start) continue;
      const i = Math.floor((p[0] - start) / step);
      if (i >= 0 && i < n) { sum[i] += p[1]; cnt[i]++; }
    }
    series[m.id] = sum.map((s, i) => (cnt[i] ? +(s / cnt[i]).toFixed(s / cnt[i] < 10 ? 4 : 1) : null));
    const f = series[m.id].findIndex(v => v !== null);
    if (f >= 0 && f < first) first = f;
  }
  if (first === n) first = Math.max(0, n - 1);
  // drop trailing buckets that have no data yet (the current minute is still being collected)
  let last = n;
  while (last > first + 1 && Object.values(series).every(s => s[last - 1] === null)) last--;
  for (const id of Object.keys(series)) series[id] = series[id].slice(first, last);
  return { start: start + first * step, step, series };
}

function stateJson() {
  return {
    title: config.title,
    lang: config.lang,
    cost: config.cost,
    pollSeconds: config.pollSeconds,
    alerts: config.alerts,
    retentionDays: config.retentionDays,
    pool: pool.info(),          // { available, dir } - the POOL page is hidden without ckpool
    poolctl: poolctl.info(),    // { status } - for the settings
    now: Date.now(),
    miners: allMiners().map(m => {
      const st = live[m.id] || {};
      const via = st;
      return {
        id: m.id, name: m.name, ip: m.ip,
        addr: via.addr || addrsOf(m)[0] || '', addrAlt: !!st.addr && st.addr !== addrsOf(m)[0],
        online: !!st.online, lastSeen: st.lastSeen || 0, lastError: st.lastError || '',
        alerts: st.alerts ? [...st.alerts.values()] : [],
        shares: sharesOf(m),       // total since Miner Control tracks it (survives restarts)
        data: poolctl.overlay(m.id, st.data, addrsOf(m)) || null
      };
    }),
    events: store.events.slice(0, 100)
  };
}

// fixed list of files the web server may deliver (no directory browsing)
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/widget': ['widget.html', 'text/html; charset=utf-8'],
  '/widget.html': ['widget.html', 'text/html; charset=utf-8'],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'],
  '/sw.js': ['sw.js', 'text/javascript; charset=utf-8'],
  '/theme.js': ['theme.js', 'text/javascript; charset=utf-8'],
  '/i18n.js': ['i18n.js', 'text/javascript; charset=utf-8'],
  '/icon-192.png': ['icon-192.png', 'image/png'],
  '/icon-512.png': ['icon-512.png', 'image/png'],
  '/apple-touch-icon.png': ['apple-touch-icon.png', 'image/png'],
  '/badge-96.png': ['badge-96.png', 'image/png']
};

// compact numbers for phone widgets (Scriptable, KWGT, web widgets ...)
function summaryJson() {
  let th = 0, exp = 0, power = 0, blocks = null, lastBlock = 0, best = null, online = 0;
  const miners = config.miners.map(m => {
    const st = live[m.id] || {}, d = st.data;
    if (d && d.blocksTotal !== null) blocks = (blocks || 0) + d.blocksTotal;
    if (d && d.lastBlockTime) lastBlock = Math.max(lastBlock, d.lastBlockTime);
    if (d && d.best !== null && (best === null || d.best > best)) best = d.best;
    if (st.online && d) { online++; th += (d.hash || 0) / 1000; exp += (d.expected || 0) / 1000; power += d.power || 0; }
    const tmax = d && d.temps.length ? Math.max(...d.temps) : null;
    return {
      name: m.name, online: !!st.online,
      th: d && st.online ? +((d.hash || 0) / 1000).toFixed(2) : 0,
      pct: d && d.expected ? +(d.hash / d.expected * 100).toFixed(1) : null,
      power: d ? d.power : null, tmax, vr: d ? d.vrTemp : null,
      alerts: st.alerts ? [...st.alerts.values()].map(al => T(al.k, al.a)) : []
    };
  });
  return {
    title: config.title, lang: config.lang, time: Date.now(), online, count: config.miners.length,
    th: +th.toFixed(2), expected: +exp.toFixed(2), power: +power.toFixed(1),
    costDay: config.cost.kwh > 0 ? +(power * 24 / 1000 * config.cost.kwh).toFixed(2) : null, currency: config.cost.currency,
    eff: th ? +(power / th).toFixed(1) : null,
    blocks, lastBlock: lastBlock || null, best, bestText: best !== null ? fmtDiff(best) : null,
    miners,
    pool: pool.summary()
  };
}

function cleanConfig(body) {
  const n = (v, lo, hi, def) => { const x = Number(v); return isFinite(x) ? Math.min(hi, Math.max(lo, x)) : def; };
  const out = {
    title: String(body.title || config.title).slice(0, 40),
    lang: i18n.normalise(body.lang) || config.lang,
    cost: {
      kwh: Math.round(n(body.cost && body.cost.kwh, 0, 10, config.cost.kwh) * 10000) / 10000,
      currency: ['EUR', 'USD'].includes(String(body.cost && body.cost.currency).toUpperCase()) ? String(body.cost.currency).toUpperCase() : config.cost.currency
    },
    pollSeconds: Math.round(n(body.pollSeconds, 5, 300, config.pollSeconds)),
    retentionDays: Math.round(n(body.retentionDays, 1, 365, config.retentionDays)),
    alerts: {
      asicTemp: n(body.alerts && body.alerts.asicTemp, 30, 120, config.alerts.asicTemp),
      vrTemp: n(body.alerts && body.alerts.vrTemp, 30, 150, config.alerts.vrTemp),
      hashPct: n(body.alerts && body.alerts.hashPct, 10, 100, config.alerts.hashPct),
      offlineMin: n(body.alerts && body.alerts.offlineMin, 0.5, 60, config.alerts.offlineMin),
      minVinPct: n(body.alerts && body.alerts.minVinPct, 50, 100, config.alerts.minVinPct)
    },
    push: {
      block: body.push ? !!body.push.block : config.push.block, offline: body.push ? !!body.push.offline : config.push.offline,
      warn: body.push ? !!body.push.warn : config.push.warn, online: body.push ? !!body.push.online : config.push.online,
      pool: body.push ? !!body.push.pool : config.push.pool, best: body.push ? !!body.push.best : config.push.best,
      cooldownMin: Math.round(n(body.push && body.push.cooldownMin, 0, 1440, config.push.cooldownMin)), v: 2
    },
    pool: { name: String((body.pool && body.pool.name) || (config.pool && config.pool.name) || '').slice(0, 40), coin: String((body.pool && body.pool.coin) || (config.pool && config.pool.coin) || 'BCH').slice(0, 10).toUpperCase(), hideDays: Math.round(n(body.pool && body.pool.hideDays, 0, 365, (config.pool && config.pool.hideDays) ?? 7)) },
    poolControl: { url: (body.poolControl ? poolctl.cleanUrl(body.poolControl.url) : null) ?? config.poolControl.url },
    miners: []
  };
  const list = Array.isArray(body.miners) ? body.miners.slice(0, 20) : [];
  for (const m of list) {
    // one or two addresses, separated by a comma
    const parts = String(m.ip || '').split(/[,;\s]+/).map(x => x.trim()).filter(Boolean).slice(0, 2);
    if (!parts.length || !parts.every(x => /^(https?:\/\/)?[A-Za-z0-9.\-:\[\]]{1,100}$/.test(x))) continue;
    const ip = parts.join(', ');
    const old = config.miners.find(x => x.id === m.id);
    out.miners.push({ id: old ? old.id : crypto.randomBytes(4).toString('hex'), name: String(m.name || ip).slice(0, 40), ip });
  }
  return out;
}

function send(res, code, type, body) {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(body);
}

// optional private files (own themes) in public/private - not part of the release
const PRIVATE_RE = /^\/private\/((?:fonts\/)?[\w.-]+\.(js|css|woff2?|png))$/;
const PRIVATE_TYPES = { js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', woff: 'font/woff', woff2: 'font/woff2', png: 'image/png' };

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const pm = req.method === 'GET' && url.pathname.match(PRIVATE_RE);
  if (pm) {
    fs.readFile(path.join(PUBLIC_DIR, 'private', pm[1]), (err, buf) => {
      // no private themes installed: an empty script, so the page loads without errors
      if (err) return pm[1] === 'themes.js' ? send(res, 200, PRIVATE_TYPES.js, '') : send(res, 404, 'text/plain', 'missing');
      send(res, 200, PRIVATE_TYPES[pm[2]], buf);
    });
    return;
  }
  if (req.method === 'GET' && STATIC[url.pathname]) {
    const [file, type] = STATIC[url.pathname];
    fs.readFile(path.join(PUBLIC_DIR, file), (err, buf) =>
      err ? send(res, 404, 'text/plain', file + ' missing') : send(res, 200, type, buf));
    return;
  }
  if (req.method === 'GET' && url.pathname === '/api/push/key') return send(res, 200, 'application/json', JSON.stringify({ key: push.publicKey(), devices: push.count() }));
  if (req.method === 'POST' && url.pathname.startsWith('/api/push/')) {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 16384) req.destroy(); });
    req.on('end', async () => {
      let j = {}; try { j = JSON.parse(body || '{}'); } catch {}
      const what = url.pathname.slice('/api/push/'.length);
      if (what === 'subscribe') return send(res, push.subscribe(j.subscription, j.label) ? 200 : 400, 'application/json', JSON.stringify({ devices: push.count() }));
      if (what === 'unsubscribe') { push.unsubscribe(j.endpoint); return send(res, 200, 'application/json', JSON.stringify({ devices: push.count() })); }
      if (what === 'status') return send(res, 200, 'application/json', JSON.stringify({ subscribed: push.has(j.endpoint), devices: push.count() }));
      if (what === 'test') {
        const r = await push.send('>_ Miner Control', T('push.test'), { key: 'test', cooldownMin: 0 });
        return send(res, 200, 'application/json', JSON.stringify(r));
      }
      send(res, 404, 'text/plain', 'not found');
    });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/api/scan') {
    // looks for AxeOS miners in the local network (only on button click, only private ranges)
    let body = '';
    req.on('data', c => { body += c; if (body.length > 2048) req.destroy(); });
    req.on('end', () => {
      let j = {}; try { j = JSON.parse(body || '{}'); } catch {}
      scan.run(j.range, config.miners.flatMap(addrsOf))
        .then(r => send(res, 200, 'application/json', JSON.stringify(r)))
        .catch(e => send(res, e.code === 'BUSY' ? 429 : 400, 'application/json', JSON.stringify({ error: e.code || 'FAILED' })));
    });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/api/lang') {
    // language switch from the page header: only changes the language, nothing else in the settings
    let body = '';
    req.on('data', c => { body += c; if (body.length > 1024) req.destroy(); });
    req.on('end', () => {
      let j = {}; try { j = JSON.parse(body || '{}'); } catch {}
      const lang = i18n.normalise(j.lang);
      if (!lang) return send(res, 400, 'application/json', JSON.stringify({ error: 'unknown language' }));
      config.lang = lang;
      writeJson(CONFIG_FILE, config);
      send(res, 200, 'application/json', JSON.stringify({ lang }));
    });
    return;
  }
  // diagnosis page: state of one miner + list of recordings, one recording, start / stop / delete
  if (req.method === 'GET' && url.pathname === '/api/diag') return send(res, 200, 'application/json', JSON.stringify({ now: Date.now(), ...diag.live(url.searchParams.get('miner') || ''), recs: diag.list() }));
  if (req.method === 'GET' && url.pathname === '/api/diag/rec') {
    const r = diag.rows(url.searchParams.get('id') || '');
    return r ? send(res, 200, 'application/json', JSON.stringify(r)) : send(res, 404, 'application/json', '{"error":"NOT_FOUND"}');
  }
  if (req.method === 'POST' && /^\/api\/diag\/(start|stop|delete)$/.test(url.pathname)) {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 1024) req.destroy(); });
    req.on('end', () => {
      let j = {}; try { j = JSON.parse(body || '{}') || {}; } catch {}
      const what = url.pathname.split('/').pop(), id = String(j.id || '');
      const m = config.miners.find(x => x.id === id);
      const ok = what === 'start' ? !!(m && live[id] && live[id].data && live[id].data.asics && diag.startManual(m, j.hours))
        : what === 'stop' ? diag.stopManual(id) : diag.remove(id);
      send(res, ok ? 200 : 409, 'application/json', JSON.stringify({ ok }));
    });
    return;
  }
  // cooling tests: state of one miner + its runs, curve / raw data of one run, buttons (nothing is sent to the miner)
  if (req.method === 'GET' && url.pathname === '/api/cool') return send(res, 200, 'application/json', JSON.stringify(cool.state(url.searchParams.get('miner') || '')));
  if (req.method === 'GET' && /^\/api\/cool\/(curve|raw)$/.test(url.pathname)) {
    const r = (url.pathname.endsWith('raw') ? cool.raw : cool.curve)(url.searchParams.get('id') || '');
    return r ? send(res, 200, 'application/json', JSON.stringify(r)) : send(res, 404, 'application/json', '{"error":"NOT_FOUND"}');
  }
  if (req.method === 'POST' && /^\/api\/cool\/(start|abort|extend|accept|delete)$/.test(url.pathname)) {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 2048) req.destroy(); });
    req.on('end', () => {
      let j = {}; try { j = JSON.parse(body || '{}') || {}; } catch {}
      const what = url.pathname.split('/').pop(), id = String(j.id || '');
      if (what !== 'start') { const ok = cool.act(what, id); return send(res, ok ? 200 : 409, 'application/json', JSON.stringify({ ok })); }
      const m = coolMiners().find(x => x.id === id), r = m ? cool.start(m, j) : { error: 'OFFLINE' };
      send(res, r.error ? 409 : 200, 'application/json', JSON.stringify(r));
    });
    return;
  }
  if (req.method === 'GET' && url.pathname === '/api/pool') return send(res, 200, 'application/json', JSON.stringify(pool.state()));
  if (req.method === 'GET' && url.pathname === '/api/pool/history') return send(res, 200, 'application/json', JSON.stringify(pool.history(url.searchParams.get('range'))));
  if (req.method === 'GET' && url.pathname === '/api/summary') return send(res, 200, 'application/json', JSON.stringify(summaryJson()));
  if (req.method === 'GET' && url.pathname === '/api/state') return send(res, 200, 'application/json', JSON.stringify(stateJson()));
  if (req.method === 'GET' && url.pathname === '/api/events') return send(res, 200, 'application/json', JSON.stringify(eventsFor(url.searchParams)));
  if (req.method === 'GET' && url.pathname === '/api/support') return send(res, 200, 'application/json', JSON.stringify(supportFor(url.searchParams)));
  if (req.method === 'GET' && url.pathname === '/api/uptime/hours') return send(res, 200, 'application/json', JSON.stringify(uptime.hours(allMiners(), url.searchParams.get('miner') || 'all')));
  if (req.method === 'GET' && url.pathname === '/api/uptime') return send(res, 200, 'application/json', JSON.stringify(uptime.report(allMiners())));
  if (req.method === 'GET' && url.pathname === '/api/history') return send(res, 200, 'application/json', JSON.stringify(historyFor(url.searchParams.get('range'))));
  if (req.method === 'GET' && url.pathname === '/api/config') return send(res, 200, 'application/json', JSON.stringify(config));
  if (req.method === 'POST' && url.pathname === '/api/config') {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 65536) req.destroy(); });
    req.on('end', () => {
      try {
        const oldCur = config.cost.currency;
        config = cleanConfig(JSON.parse(body));
        if (config.cost.currency !== oldCur) pool.refreshPrice();   // coin price is fetched in the chosen currency
        writeJson(CONFIG_FILE, config);
        for (const id of Object.keys(live)) if (!allMiners().find(m => m.id === id)) delete live[id];
        pruneHistory();
        schedule();
        send(res, 200, 'application/json', JSON.stringify(config));
      } catch (e) {
        send(res, 400, 'application/json', JSON.stringify({ error: 'invalid config' }));
      }
    });
    return;
  }
  send(res, 404, 'text/plain', 'not found');
});

function shutdown() {
  for (const id of Object.keys(bucket)) flushBucket(id);
  try { writeJson(HISTORY_FILE, history); writeJson(STORE_FILE, store); uptime.tick(allMiners().map(m => m.id)); diag.tick(config.miners.map(m => m.id)); } catch {}
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

push.init(DATA_DIR);
uptime.init(DATA_DIR);
cool.init({ dataDir: DATA_DIR, addEvent, pollMs: () => config.pollSeconds * 1000, miners: coolMiners });
diag.init({ dataDir: DATA_DIR, addEvent, pollMs: () => config.pollSeconds * 1000 });
poolctl.init({ store, addEvent, markDirty: () => { storeDirty = true; }, getConfig: () => config });
pool.init({ store, addEvent, markDirty: () => { storeDirty = true; }, getConfig: () => config, dataDir: DATA_DIR });
server.listen(PORT, () => console.log(`Miner Control listening on port ${PORT}, ${config.miners.length} miner(s) configured, data in ${DATA_DIR}`));
schedule();
