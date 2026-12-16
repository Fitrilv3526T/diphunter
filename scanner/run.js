'use strict';
/* DipHunter autopilot: runs on GitHub Actions every 30 minutes. Fetches Binance public spot
   data (no API keys), rebuilds the deterministic paper account from candle history, and writes
   docs/data/state.json plus CSV logs. Paper trading only - it never places real orders.

   Universe: by default the scanner picks, on its own, the most-traded spot USDT pairs that
   ALSO have a Binance USD-M perpetual (checked against the public data archive), so every
   signal maps to something tradeable on futures. Coins that already paper-traded stay sticky
   so the account stays continuous when volumes shift. Set "symbols" in config.json to pin a
   fixed list instead. */
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const C = require('./core.js');
const { HOUR, DAY, DEFAULTS } = C;
const ROOT = path.join(__dirname, '..'), DATA = path.join(ROOT, 'docs', 'data'), CFG_PATH = path.join(ROOT, 'config.json');
const API = 'https://data-api.binance.vision';
const S3 = 'https://s3-ap-northeast-1.amazonaws.com/data.binance.vision';
const STABLE = new Set(['USDC','TUSD','BUSD','USDP','USDS','FDUSD','DAI','AEUR','EUR','EURI','UST','PAX','SUSD','GBP','AUD','TRY','BRL','RUB','UAH','NGN','ZAR','IDR','PLN','RON','ARS','JPY','CZK','MXN','COP','WBTC','PAXG','XAUT','USD1','PYUSD','RLUSD','XUSD','BFUSD','VAI','BIDR','IDRT','BVND']);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

async function jget(url, tries = 4) {
  for (let t = 0; t < tries; t++) {
    try {
      const r = await fetch(url);
      if (r.status === 429 || r.status === 418) { await sleep(3000 * (t + 1)); continue; }
      if (!r.ok) { const e = new Error('HTTP ' + r.status); e.status = r.status; throw e; }
      return await r.json();
    } catch (e) { if (e.status === 451 || e.status === 403 || t === tries - 1) throw e; await sleep(700 * (t + 1)); }
  }
}
async function pool(items, limit, fn) {
  let i = 0; const out = new Array(items.length);
  await Promise.all(Array.from({ length: limit }, async () => {
    while (i < items.length) { const k = i++; try { out[k] = await fn(items[k], k); } catch (e) { out[k] = null; } }
  }));
  return out;
}

/* page 1h klines back from now until we cover `needed` candles */
async function klinesPaged(sym, needed) {
  const out = [];
  let endMs = null;
  while (out.length < needed) {
    const lim = Math.min(1000, needed - out.length);
    let url = `${API}/api/v3/klines?symbol=${sym}&interval=1h&limit=${lim}`;
    if (endMs != null) url += `&endTime=${endMs}`;
    const rows = await jget(url);
    if (!rows.length) break;
    out.unshift(...rows);
    endMs = rows[0][0] - 1;
    if (rows.length < lim) break; // listing history exhausted
  }
  return out;
}
function toBars(rows) {
  const n = rows.length;
  const b = { t: new Array(n), o: new Float64Array(n), h: new Float64Array(n), l: new Float64Array(n), c: new Float64Array(n) };
  for (let i = 0; i < n; i++) { const r = rows[i]; b.t[i] = r[0]; b.o[i] = +r[1]; b.h[i] = +r[2]; b.l[i] = +r[3]; b.c[i] = +r[4]; }
  return b;
}

/* full spot ticker: prices + 24h quote volumes (also drives universe discovery) */
async function tickerAll() {
  const rows = await jget(`${API}/api/v3/ticker/24hr`);
  const px = {}, vol = {};
  for (const r of rows) { px[r.symbol] = +r.lastPrice; vol[r.symbol] = +r.quoteVolume; }
  return { px, vol };
}

/* every USD-M perpetual that ever existed, from the public data archive (cached 12h) */
async function loadPerps(seen) {
  const now = Date.now();
  if (seen.perps && Array.isArray(seen.perps.list) && now - seen.perps.fetchedMs < 12 * HOUR) {
    return new Set(seen.perps.list);
  }
  const set = new Set(); let marker = null;
  for (let g = 0; g < 60; g++) {
    let u = `${S3}?prefix=data/futures/um/monthly/klines/&delimiter=/`;
    if (marker) u += '&marker=' + encodeURIComponent(marker);
    try {
      const r = await fetch(u); if (!r.ok) break;
      const xml = await r.text();
      for (const m of xml.matchAll(/<Prefix>data\/futures\/um\/monthly\/klines\/([A-Z0-9_]+)\/<\/Prefix>/g)) set.add(m[1]);
      if (/<IsTruncated>true<\/IsTruncated>/.test(xml)) {
        const nm = /<NextMarker>([^<]+)<\/NextMarker>/.exec(xml); marker = nm ? nm[1] : null; if (!marker) break;
      } else break;
    } catch (e) { break; }
  }
  seen.perps = { list: [...set], fetchedMs: now };
  log(`perp list refreshed: ${set.size} symbols`);
  return set;
}

/* spot USDT pairs above the volume floor that also have a perpetual (1000X-mapped), top N by volume */
function pickUniverse(vol, perps, sticky, cfgU) {
  const cand = [];
  for (const s of Object.keys(vol)) {
    if (!s.endsWith('USDT')) continue;
    const b = s.slice(0, -4);
    if (STABLE.has(b) || b.endsWith('USD')) continue;
    let leveraged = false;
    for (const suf of ['UP', 'DOWN', 'BULL', 'BEAR']) {
      if (b.endsWith(suf) && vol[b.slice(0, -suf.length) + 'USDT'] !== undefined) { leveraged = true; break; }
    }
    if (leveraged) continue;
    if (vol[s] < cfgU.minVol) continue;
    if (!perps.has(s) && !perps.has('1000' + b + 'USDT')) continue;
    cand.push([s, vol[s]]);
  }
  cand.sort((a, b) => b[1] - a[1]);
  const top = cand.slice(0, cfgU.maxScan).map(x => x[0]);
  return { symbols: [...new Set([...top, ...sticky])], eligible: cand.length };
}

const tstr = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 16) + 'Z';
function clean(o, keys) { const r = {}; for (const k of keys) { const v = o[k]; if (v !== undefined) r[k] = (typeof v === 'number' && !Number.isFinite(v)) ? null : v; } return r; }
const ORDER_KEYS = ['sym', 'side', 'sigMs', 'placeMs', 'limitPx', 'd', 'tp', 'sl', 'expiryMs', 'status', 'fillMs', 'entry', 'exitMs', 'exitPx', 'outcome', 'barsHeld', 'N', 'riskAmt', 'riskPct', 'pnl', 'R', 'funding'];

async function main() {
  fs.mkdirSync(DATA, { recursive: true });
  let user = {}; try { user = JSON.parse(fs.readFileSync(CFG_PATH, 'utf8')); } catch (e) {}
  const cfg = Object.assign({}, DEFAULTS, user, {
    strat: Object.assign({}, DEFAULTS.strat, user.strat || {}),
    universe: Object.assign({}, DEFAULTS.universe, user.universe || {})
  });
  const seenPath = path.join(DATA, 'seen.json');
  let seen = { keys: {} }; try { seen = JSON.parse(fs.readFileSync(seenPath, 'utf8')); if (!seen.keys) seen.keys = {}; } catch (e) {}

  if (!cfg.startMs) {
    cfg.startMs = Date.now();   // the paper account starts NOW - the first run on your repo
    log('paper account starts now:', tstr(cfg.startMs));
    fs.writeFileSync(CFG_PATH, JSON.stringify({
      universe: cfg.universe, risk: cfg.risk, startEquity: cfg.startEquity, cost: cfg.cost,
      fundingPct8h: cfg.fundingPct8h, maxGross: cfg.maxGross, maxPos: cfg.maxPos, startMs: cfg.startMs
    }, null, 2) + '\n');
  }
  const now = Date.now();

  let live = {}, symbols = null, universeInfo = null;
  const { px, vol } = await tickerAll();
  live = px;
  const perps = await loadPerps(seen);        // also refreshes seen.perps cache
  if (Array.isArray(cfg.symbols) && cfg.symbols.length) {
    symbols = cfg.symbols;
    universeInfo = { mode: 'fixed list from config.json', scanned: symbols.length, eligible: symbols.length };
    log(`fixed universe: ${symbols.length} coins`);
  } else {
    const u = pickUniverse(vol, perps, seen.stickySyms || [], cfg.universe);
    symbols = u.symbols;
    universeInfo = { mode: `top ${symbols.length} by 24h volume (of ${u.eligible} spot pairs with a perp, min $${cfg.universe.minVol >= 1e6 ? Math.round(cfg.universe.minVol / 1e6) + 'M' : Math.round(cfg.universe.minVol / 1e3) + 'K'}/day)`, scanned: symbols.length, eligible: u.eligible };
    log(`universe: ${symbols.length} coins (${u.eligible} eligible)`);
  }

  const needed = Math.min(cfg.maxBars, Math.max(600, Math.ceil((now - cfg.startMs) / HOUR) + cfg.strat.smaLen + cfg.strat.validH + 60));
  const fetched = await pool(symbols, 6, async (sym) => [sym, toBars(await klinesPaged(sym, needed))]);

  const barsBySym = {}, orders = {}, scan = {};
  for (const item of fetched) {
    if (!item) continue;
    const [sym, bars] = item;
    if (!bars.c.length) continue;
    barsBySym[sym] = bars;
    orders[sym] = C.buildOrders(bars, cfg.strat, cfg.startMs, now);
    if (Number.isFinite(live[sym])) {
      const snap = C.scanSnapshot(bars, cfg.strat, now);
      if (snap) { snap.live = live[sym]; snap.qv24 = vol[sym] || null; scan[sym] = snap; }
    }
  }
  log(`candles loaded for ${Object.keys(barsBySym).length} coins`);
  const res = C.replay(orders, barsBySym, cfg, cfg.startMs, now, live);
  res.log.sort((a, b) => b.placeMs - a.placeMs);
  const pending = res.log.filter(o => String(o.status).startsWith('WAITING'));

  // first-seen tracking (for FRESH tags and one-time alerts)
  const fresh = [];
  for (const o of res.log) {
    const k = `${o.sym}|${o.sigMs}`;
    if (!seen.keys[k]) {
      seen.keys[k] = now;
      if (now - o.placeMs < 6 * HOUR && (String(o.status).startsWith('TAKEN') || String(o.status).startsWith('WAITING'))) fresh.push(o);
    }
    o.seen = seen.keys[k];
  }
  const ks = Object.keys(seen.keys);
  if (ks.length > 6000) ks.sort((a, b) => seen.keys[a] - seen.keys[b]).slice(0, ks.length - 6000).forEach(k => delete seen.keys[k]);

  // sticky coins: anything that ever paper-traded stays in the universe
  const sticky = new Set(seen.stickySyms || []);
  for (const p of res.open) sticky.add(p.sym);
  for (const o of res.log) if (String(o.status).startsWith('TAKEN')) sticky.add(o.sym);
  seen.stickySyms = [...sticky];

  const wins = res.closed.filter(p => p.pnl > 0).length;
  const sumR = res.closed.reduce((a, p) => a + (Number.isFinite(p.R) ? p.R : 0), 0);
  log(`equity $${res.eqNow.toFixed(0)} | open ${res.open.length} | pending ${pending.length} | closed ${res.closed.length} | win rate ${res.closed.length ? (100 * wins / res.closed.length).toFixed(1) : '-'}% | fresh ${fresh.length}`);

  const state = {
    updatedMs: now,
    cfg: {
      startMs: cfg.startMs, startEquity: cfg.startEquity, risk: cfg.risk, maxGross: cfg.maxGross,
      maxPos: cfg.maxPos, cost: cfg.cost, fundingPct8h: cfg.fundingPct8h,
      symbols: Array.isArray(cfg.symbols) && cfg.symbols.length ? cfg.symbols : null,
      universe: cfg.universe, strat: cfg.strat
    },
    universe: universeInfo, scan,
    equityNow: res.eqNow, cash: res.cash, maxDD: res.maxDD, grossNow: res.grossNow,
    open: res.open.map(p => clean(p, ORDER_KEYS)),
    pending: pending.slice(0, 250).map(p => clean(p, ORDER_KEYS)),
    pendingCount: pending.length,
    closed: res.closed.slice(-400).map(p => clean(p, ORDER_KEYS)),
    closedCount: res.closed.length,
    wins, sumR: Math.round(sumR * 100) / 100,
    equity: res.equity,
    log: res.log.slice(0, 400).map(o => Object.assign(clean(o, ORDER_KEYS), { seen: o.seen })),
    note: 'Paper account started when this repo first ran the scan - no backfilled trades. '
      + 'Costs: ' + (cfg.cost * 100).toFixed(3) + '% per round trip + ' + (cfg.fundingPct8h * 100).toFixed(3) + '% per 8h held (flat funding estimate). '
      + 'Prices are Binance spot candles; the perpetuals of these coins track them closely. Signals only count on candles closed after the start date.'
  };

  // commit policy: save only when something changed, or every 3 hours
  const fp = crypto.createHash('md5').update(JSON.stringify([
    res.open.map(p => p.sym + '|' + p.sigMs), pending.map(p => p.sym + '|' + p.sigMs),
    res.closed.length, res.log.filter(x => String(x.status).startsWith('TAKEN')).length
  ])).digest('hex');
  const lastCommit = seen.lastCommitMs || 0, changed = fp !== seen.fp, stale = now - lastCommit > 3 * HOUR;
  const write = changed || stale || !fs.existsSync(path.join(DATA, 'state.json'));
  if (write) {
    fs.writeFileSync(path.join(DATA, 'state.json'), JSON.stringify(state));
    fs.writeFileSync(path.join(DATA, 'closed_trades.csv'),
      'exit_utc,coin,side,signal_candle,entry,exit,outcome,notional,pnl,R,funding,hours_held\n' +
      res.closed.map(p => [tstr(p.exitMs), p.sym, p.side === 1 ? 'long' : 'short', tstr(p.sigMs), p.entry, p.exitPx, p.outcome,
        p.N.toFixed(2), p.pnl.toFixed(2), (+p.R).toFixed(3), (p.funding || 0).toFixed(2), p.barsHeld].join(',')).join('\n') + '\n');
    fs.writeFileSync(path.join(DATA, 'signal_log.csv'),
      'first_seen_utc,signal_candle_utc,coin,side,limit,status\n' +
      res.log.map(x => [tstr(x.seen), tstr(x.sigMs), x.sym, x.side === 1 ? 'long' : 'short', x.limitPx, '"' + x.status + '"'].join(',')).join('\n') + '\n');
    seen.fp = fp; seen.lastCommitMs = now;
    log('state written');
  } else log('nothing changed, state not rewritten');
  fs.writeFileSync(seenPath, JSON.stringify(seen));

  // optional Telegram alerts (set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID as repo secrets)
  const tok = process.env.TELEGRAM_BOT_TOKEN, chat = process.env.TELEGRAM_CHAT_ID;
  if (tok && chat && fresh.length) {
    const txt = fresh.slice(0, 6).map(o => {
      const hd = o.side === 1 ? 'LONG' : 'SHORT';
      if (String(o.status).startsWith('TAKEN')) return `${hd} ${o.sym} FILLED @ ${o.entry}\nstop ${o.sl}  target ${o.tp}  (1:1)\nnotional $${Math.round(o.N)}  risk $${Math.round(o.riskAmt)}`;
      return `${hd} ${o.sym}: limit order placed @ ${o.limitPx}\n(stop ${o.sl} / target ${o.tp}, expires ${tstr(o.expiryMs)})`;
    }).join('\n\n');
    try { await fetch(`https://api.telegram.org/bot${tok}/sendMessage`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: chat, text: 'DipHunter paper signals\n\n' + txt }) }); } catch (e) { log('telegram failed'); }
  }
}
main().catch(e => { console.error('FAILED:', e); process.exit(1); });
