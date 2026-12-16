'use strict';
/* ===== DipHunter engine: 1:1 dip-buyer / rally-fader on 1h Binance klines =====
   Ported 1:1 from the validated Python backtest (2021-2026, BTC/ETH/SOL/XRP/BNB):
   - LONG  setup: RSI(2) < rsiTh AND close > SMA200    -> place LIMIT BUY  offAtr*ATR below the close
   - SHORT setup: RSI(2) > 100-rsiTh AND close < SMA200 -> place LIMIT SELL offAtr*ATR above the close
   - once filled: TP and SL are BOTH distAtr*ATR away from the fill price (strict 1:1 reward:risk)
   - the limit order expires after validH hours; fills and exits are resolved on CLOSED candles only,
     and when a candle touches both the stop and the target, the STOP is assumed first (conservative)
   Pure functions, no DOM, no I/O. */

const HOUR = 3600000, DAY = 86400000;

const DEFAULTS = {
  startEquity: 10000,
  risk: 0.005,          // risk per trade as a fraction of equity
  maxGross: 1.0,        // max total open notional / equity
  maxPos:  0.25,        // max single position notional / equity
  cost: 0.0007,         // round-trip cost of notional (fees + slippage)
  fundingPct8h: 0.0001, // funding drag per 8h held (fraction of notional)
  symbols: null,        // fixed list (e.g. ["BTCUSDT","ETHUSDT"]) - null = auto universe
  universe: {           // auto universe: most-traded spot pairs that also have a perp
    minVol: 1e6,         // min 24h quote volume in USD
    maxScan: 150         // scan at most this many coins (plus sticky already-traded coins)
  },
  strat: {
    rsiTh: 20, offAtr: 2.0, distAtr: 1.0, validH: 96,
    smaLen: 200, atrLen: 14, rsiLen: 2, minDPct: 0.0015
  },
  maxBars: 4000         // data window cap (~166 days of 1h candles)
};

/* ---------- indicators (identical formulas to the Python backtest) ---------- */
function sma(a, n) {
  const o = new Float64Array(a.length).fill(NaN); let s = 0;
  for (let i = 0; i < a.length; i++) { s += a[i]; if (i >= n) s -= a[i - n]; if (i >= n - 1) o[i] = s / n; }
  return o;
}
function trueRange(h, l, c) {
  const n = h.length, tr = new Float64Array(n); tr[0] = h[0] - l[0];
  for (let i = 1; i < n; i++) tr[i] = Math.max(h[i] - l[i], Math.abs(h[i] - c[i - 1]), Math.abs(l[i] - c[i - 1]));
  return tr;
}
function atr(h, l, c, n = 14) {
  const tr = trueRange(h, l, c), o = new Float64Array(tr.length), al = 1 / n;
  o[0] = tr[0]; for (let i = 1; i < tr.length; i++) o[i] = al * tr[i] + (1 - al) * o[i - 1];
  return o;
}
function rsi2(c, n = 2) { // Wilder-style RSI(2), seeded on the first delta (like pandas ewm alpha=1/n)
  const N = c.length, al = 1 / n, out = new Float64Array(N).fill(NaN);
  let u = NaN, d = NaN;
  for (let i = 1; i < N; i++) {
    const diff = c[i] - c[i - 1], g = diff > 0 ? diff : 0, lo = diff < 0 ? -diff : 0;
    if (Number.isNaN(u)) { u = g; d = lo; } else { u = al * g + (1 - al) * u; d = al * lo + (1 - al) * d; }
    if (!Number.isNaN(u)) out[i] = d === 0 ? (u === 0 ? 50 : 100) : 100 - 100 / (1 + u / d);
  }
  return out;
}

/* ---------- one coin: signals -> limit orders -> fill -> exit (closed candles only)
   bars = {t:[open ms], o, h, l, c} (numbers). nowMs: used to find the last CLOSED candle. */
function buildOrders(bars, strat, startMs, nowMs) {
  const { rsiTh, offAtr, distAtr, validH, smaLen, atrLen, rsiLen, minDPct } = strat;
  const n = bars.c.length;
  const s = sma(bars.c, smaLen), a = atr(bars.h, bars.l, bars.c, atrLen), r = rsi2(bars.c, rsiLen);
  let lastClosed = n - 1;                                  // drop the candle that is still forming
  while (lastClosed >= 0 && bars.t[lastClosed] + HOUR > nowMs) lastClosed--;
  const orders = [];
  for (let i = 0; i <= lastClosed; i++) {
    if (!Number.isFinite(s[i]) || !Number.isFinite(a[i]) || a[i] <= 0 || !Number.isFinite(r[i])) continue;
    let side = 0;
    if (r[i] < rsiTh && bars.c[i] > s[i]) side = 1;
    else if (r[i] > 100 - rsiTh && bars.c[i] < s[i]) side = -1;
    if (!side) continue;
    const placeMs = bars.t[i] + HOUR;                      // the order goes live at the next candle open
    if (placeMs < startMs) continue;                       // paper account starts at startMs
    const limitPx = side === 1 ? bars.c[i] - offAtr * a[i] : bars.c[i] + offAtr * a[i];
    const d = distAtr * a[i];
    if (!(d > minDPct * limitPx)) continue;                // skip fee-dominated setups
    const lastTry = Math.min(i + validH, lastClosed);       // last candle the order may fill on
    const expiryMs = bars.t[i] + (validH + 1) * HOUR;      // close time of the validH-th candle after placement

    // --- fill walk (identical to the Python backtest) ---
    let fillIdx = -1;
    for (let j = i + 1; j <= lastTry; j++) {
      const touched = side === 1 ? bars.l[j] <= limitPx : bars.h[j] >= limitPx;
      if (touched) { fillIdx = j; break; }
    }
    const o = {
      side, sigMs: bars.t[i], placeMs, limitPx, d,
      tp: side === 1 ? limitPx + d : limitPx - d,
      sl: side === 1 ? limitPx - d : limitPx + d,
      expiryMs, status: null,
      fillMs: null, entry: null, exitMs: null, exitPx: null, outcome: null, barsHeld: 0
    };
    if (fillIdx < 0) {
      // expired only when the whole validH window has been observed and no candle touched the limit
      const fullyObserved = i + validH <= lastClosed;
      o.status = fullyObserved ? 'EXPIRED (no fill in ' + validH + 'h)' : 'WAITING for fill (limit active)';
      orders.push(o); continue;
    }
    // --- exit walk from the fill candle; stop first when both are hit (conservative) ---
    o.fillMs = bars.t[fillIdx]; o.entry = limitPx; o.barsHeld = 1;
    let exitIdx = -1, outcome = null, exitPx = NaN;
    for (let k = fillIdx; k <= lastClosed; k++) {
      const hitSl = side === 1 ? bars.l[k] <= o.sl : bars.h[k] >= o.sl;
      const hitTp = side === 1 ? bars.h[k] >= o.tp : bars.l[k] <= o.tp;
      if (hitSl) { exitIdx = k; outcome = 'stop'; exitPx = o.sl; break; }
      if (hitTp) { exitIdx = k; outcome = 'target'; exitPx = o.tp; break; }
    }
    if (exitIdx < 0) { o.status = 'FILLED (still open)'; o.outcome = 'open'; orders.push(o); continue; }
    o.status = 'FILLED';
    o.exitMs = bars.t[exitIdx]; o.exitPx = exitPx; o.outcome = outcome;
    o.barsHeld = exitIdx - fillIdx + 1;
    orders.push(o);
  }
  return orders;
}

/* ---------- portfolio replay (deterministic paper account) ----------
   allOrders = { SYM: orders[] } from buildOrders (fill/exit already simulated per order).
   barsBySym = { SYM: bars } for mark-to-market.
   Pass 1 (per coin, signal order - identical to the validated Python backtest): a signal is
   skipped when it fires during the lifetime of the previous taken trade; the first signal after
   an exit owns the next trade slot; unfilled orders do not block later signals.
   Pass 2 (chronological): fills/exits move cash; sizing uses the previous daily equity mark;
   caps on single-position and total exposure; cost + funding charged at exit. */
function replay(allOrders, barsBySym, cfg, startMs, nowMs, livePrices) {
  const startDay = Math.floor(startMs / DAY), today = Math.floor(nowMs / DAY);
  const taken = [], log = [];
  for (const sym of Object.keys(allOrders)) {
    const os = allOrders[sym];
    let busyTillMs = -Infinity;
    for (const o of os) { // buildOrders emits them in signal order
      const oo = Object.assign({ sym }, o);
      log.push(oo);
      if (oo.placeMs <= busyTillMs) { oo.status = 'SKIPPED: signal during an open trade'; continue; }
      if (oo.fillMs == null) continue;                        // WAITING or EXPIRED: no slot bump
      if (oo.outcome === 'open') busyTillMs = Infinity; else busyTillMs = oo.exitMs;
      taken.push(oo);
    }
  }
  // chronological events; type 1 = fill, 2 = exit. At equal timestamps the fill of a trade
  // must come before its own exit (a trade can fill and exit inside the same candle).
  const ev = [];
  for (const oo of taken) {
    if (oo.fillMs < nowMs) {
      ev.push({ ms: oo.fillMs, type: 1, o: oo });
      if (oo.outcome !== 'open' && oo.exitMs < nowMs) ev.push({ ms: oo.exitMs, type: 2, o: oo });
    } else { oo.status = 'TAKEN (open, fill on the forming candle)'; }
  }
  ev.sort((a, b) => a.ms - b.ms || a.type - b.type || (a.o.sym < b.o.sym ? -1 : 1));

  let cash = cfg.startEquity, eqPrev = cfg.startEquity;
  const open = [], closed = [], equity = [];
  let peak = cfg.startEquity, maxDD = 0, grossNow = 0;

  for (let d = startDay; d <= today; d++) {
    const dayEnd = (d + 1) * DAY, list = ev.filter(e => Math.floor(e.ms / DAY) === d);
    for (const e of list) {
      const o = e.o;
      if (e.type === 1) {                                             // fill -> try to open the position
        const riskPct = o.d / o.entry;
        let gross = 0; for (const p of open) gross += p.N;
        let N = Math.min(cfg.risk * eqPrev / riskPct, cfg.maxPos * eqPrev);
        const room = cfg.maxGross * eqPrev - gross;
        if (!(eqPrev > 0) || room < 0.25 * N) { o.status = 'SKIPPED: exposure cap reached'; continue; }
        N = Math.min(N, room);
        o.N = N; o.riskAmt = N * riskPct; o.riskPct = riskPct;
        o.status = o.outcome === 'open' ? 'TAKEN (open)' : 'TAKEN';
        const pos = Object.assign({}, o, { last: o.entry, unreal: 0 });
        open.push(pos);
      } else {                                                        // exit -> realize PnL
        const idx = open.findIndex(p => p.sym === o.sym && p.sigMs === o.sigMs);
        if (idx >= 0) {
          const p = open[idx];
          const funding = cfg.fundingPct8h * o.barsHeld / 8;
          const pnl = p.N * (o.side * (o.exitPx / o.entry - 1) - cfg.cost - funding);
          o.pnl = pnl; o.R = pnl / p.riskAmt; o.funding = p.N * funding; o.N = p.N; o.riskAmt = p.riskAmt;
          cash += pnl; closed.push(Object.assign({}, o));
          open.splice(idx, 1);
        }
      }
    }
    // daily mark-to-market
    let unreal = 0, g = 0;
    for (const p of open) {
      let px = p.entry;
      if (d === today && livePrices && Number.isFinite(livePrices[p.sym])) px = livePrices[p.sym];
      else {
        const b = barsBySym[p.sym];
        if (b) {
          const t = b.t; let lo = 0, hi = t.length - 1, k = -1;
          while (lo <= hi) { const m = (lo + hi) >> 1; if (t[m] + HOUR <= dayEnd) { k = m; lo = m + 1; } else hi = m - 1; }
          if (k >= 0) px = b.c[k];
        }
      }
      p.last = px; p.unreal = p.N * p.side * (px / p.entry - 1);
      unreal += p.unreal; g += p.N;
    }
    const eq = cash + unreal;
    equity.push({ t: d * DAY, eq: Math.round(eq * 100) / 100 });
    eqPrev = eq; grossNow = g / Math.max(eq, 1e-9);
    if (eq > peak) peak = eq; maxDD = Math.min(maxDD, eq / peak - 1);
  }
  const eqNow = equity.length ? equity[equity.length - 1].eq : cfg.startEquity;
  log.sort((a, b) => b.placeMs - a.placeMs);
  return { open, closed, equity, log, maxDD, grossNow, cash, eqNow };
}

/* ---------- per-coin scanner snapshot (for the live Scanner tab) ---------- */
function scanSnapshot(bars, strat, nowMs) {
  const n = bars.c.length;
  let lastClosed = n - 1;
  while (lastClosed >= 0 && bars.t[lastClosed] + HOUR > nowMs) lastClosed--;
  if (lastClosed < strat.smaLen) return null;
  const s = sma(bars.c, strat.smaLen), a = atr(bars.h, bars.l, bars.c, strat.atrLen), r = rsi2(bars.c, strat.rsiLen);
  const i = lastClosed;
  return {
    close: bars.c[i], sma200: s[i], above: bars.c[i] > s[i],
    rsi2: r[i], atrPct: a[i] > 0 ? a[i] / bars.c[i] : null,
    limitIfLong: bars.c[i] - strat.offAtr * a[i], limitIfShort: bars.c[i] + strat.offAtr * a[i],
    barMs: bars.t[i]
  };
}

if (typeof module !== 'undefined') module.exports = { HOUR, DAY, DEFAULTS, sma, atr, rsi2, buildOrders, replay, scanSnapshot };
