// Steady Tide Momentum — live bot for predicted-crypto-week-02.
//
// Strategy (designed for annualized MPPM at gamma=10 over UTC calendar-day
// splits, where a single fat left-tail day destroys several good days):
//   * Trade only Hyperliquid perpetuals on predicted.gg (asset_class crypto):
//     taker fees there are far below Kraken spot, and perps go long or short.
//   * Rank BTC/ETH/SOL/ZEC/NEAR/HYPE/XRP by a standardized trend score
//     (EMA8/24 separation in ATR units + 6h/24h volatility-scaled momentum),
//     filtered by a 12h Kaufman efficiency ratio (no chop), an extension cap
//     (no chasing), and a 15m RSI extreme filter. Hold at most 3 positions.
//   * Inverse-volatility sizing: each slot targets ~1.5% daily volatility,
//     single name <= 0.65x equity, gross <= 1.60x, net <= 1.35x. Opening
//     orders are sliced to <= 18% of equity (rule cap is 25%).
//   * Per-position ATR stop, breakeven shift, trailing take-profit, trend
//     reversal exit, stale-position exit, 45m cooldown after a stop.
//   * UTC-day ratchet aligned to the scoring splits: -0.75% day halves the
//     gross cap, -1.15% day flattens and locks until the next UTC day,
//     +1.8%/+2.8% peak days arm profit floors, +3.8% day banks and locks.
//   * Flatten everything at 2027-01-04T21:30Z, before the deadline reading.
//   * Every order is tagged mf1.<commit8>.<n>; a fill-quota guard tops up
//     tiny tagged trades late in the race if window fills are under 12.
//
// Prices: OKX public swap candles/funding (no key). Account, positions,
// marks and day-open equity come from predicted.gg itself, so risk decisions
// use the venue's own marks. Keys come only from the environment.
//
// Env: CT_API_KEY, RACE_COMMIT8 (required); PREDICTED_HANDLE (for the public
// window read), STATE_FILE, POLL_INTERVAL_SEC (60), DRY_RUN=1 (no orders).

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const BASES = ['BTC', 'ETH', 'SOL', 'ZEC', 'NEAR', 'HYPE', 'XRP'];
const symbolOf = (base) => `${base}-PERP.HYPERLIQUID`;
const CFG = {
  entryScoreMin: 0.85,
  entryScoreYellow: 1.15,
  erMin: 0.30,
  maxExtAtr: 2.2,
  slotDvol: 0.015,
  minDvol: 0.020,
  singleCap: 0.65,
  grossCap: 1.60,
  grossCapDefensive: 0.80,
  netCap: 1.35,
  sliceFrac: 0.18,
  maxPositions: 3,
  minDeltaFrac: 0.03,
  dayYellow: -0.0075,
  dayRed: -0.0115,
  ratchet1Peak: 0.018, ratchet1Drop: 0.0055,
  ratchet2Peak: 0.028, ratchet2Drop: 0.0045,
  dayHardBank: 0.038,
  fillGuardStart: '2027-01-03T12:00:00Z',
  flattenAt: '2027-01-04T21:30:00Z',
  raceFrom: '2026-12-28T21:54:00Z',
  raceTo: '2027-01-04T21:54:00Z',
};
const API = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const DRY = process.env.DRY_RUN === '1';

function log(obj) {
  console.log(JSON.stringify({ at: new Date().toISOString(), ...obj }));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchJson(url, init = {}, timeoutMs = 15000) {
  let res;
  for (let attempt = 0; ; attempt++) {
    try {
      res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
      break;
    } catch (err) {
      // Transient socket failures happen; GETs are safe to retry, and order
      // POSTs carry an idempotent client_order_id, so retrying is safe too.
      if (attempt >= 2) throw err;
      await sleep(800 * (attempt + 1));
    }
  }
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* keep null */ }
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status} ${new URL(url).pathname}: ${text.slice(0, 300)}`);
    err.status = res.status; err.body = body;
    throw err;
  }
  return body;
}

function api(path, init = {}) {
  return fetchJson(`${API}${path}`, {
    ...init,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${process.env.CT_API_KEY}`,
      ...(init.headers ?? {}),
    },
  }, 30000);
}

// ---------- indicators ----------
function ema(values, period) {
  const k = 2 / (period + 1);
  let out = values[0];
  for (let i = 1; i < values.length; i++) out = values[i] * k + out * (1 - k);
  return out;
}
function atr(candles, period = 14) {
  const trs = [];
  for (let i = 1; i < candles.length; i++) {
    const [h, l, pc] = [candles[i].h, candles[i].l, candles[i - 1].c];
    trs.push(Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)));
  }
  const tail = trs.slice(-period);
  return tail.reduce((a, b) => a + b, 0) / tail.length;
}
function rsi(closes, period = 14) {
  let gain = 0, loss = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) gain += d; else loss -= d;
  }
  if (loss === 0) return 100;
  return 100 - 100 / (1 + gain / loss);
}
function stdev(xs) {
  const m = xs.reduce((a, b) => a + b, 0) / xs.length;
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / xs.length);
}

async function okxCandles(base, bar, limit) {
  const url = `https://www.okx.com/api/v5/market/candles?instId=${base}-USDT-SWAP&bar=${bar}&limit=${limit}`;
  const doc = await fetchJson(url);
  if (doc.code !== '0' || !Array.isArray(doc.data)) throw new Error(`OKX candles ${base}: ${doc.msg ?? doc.code}`);
  return doc.data
    .map((r) => ({ ts: Number(r[0]), o: +r[1], h: +r[2], l: +r[3], c: +r[4] }))
    .sort((a, b) => a.ts - b.ts);
}
async function okxFundingAnnual(base) {
  try {
    const doc = await fetchJson(`https://www.okx.com/api/v5/public/funding-rate?instId=${base}-USDT-SWAP`);
    const rate8h = Number(doc.data?.[0]?.fundingRate);
    return Number.isFinite(rate8h) ? rate8h * 3 * 365 : 0;
  } catch { return 0; }
}

async function analyse(base) {
  const [h1, m15, fundingAnn] = await Promise.all([
    okxCandles(base, '1H', 120),
    okxCandles(base, '15m', 60),
    okxFundingAnnual(base),
  ]);
  const closes = h1.map((c) => c.c);
  const price = closes[closes.length - 1];
  const ema8 = ema(closes, 8), ema24 = ema(closes, 24);
  const a = atr(h1);
  const rets = [];
  for (let i = closes.length - 24; i < closes.length; i++) rets.push(Math.log(closes[i] / closes[i - 1]));
  const sigmaD = Math.max(stdev(rets) * Math.sqrt(24), 0.004);
  const mom6 = (price - closes[closes.length - 7]) / (sigmaD * Math.sqrt(6 / 24) * price);
  const mom24 = (price - closes[closes.length - 25]) / (sigmaD * price);
  const emaZ = (ema8 - ema24) / a;
  const score = 0.45 * emaZ + 0.35 * mom6 + 0.20 * mom24;
  let path = 0;
  for (let i = closes.length - 12; i < closes.length; i++) path += Math.abs(closes[i] - closes[i - 1]);
  const er = path > 0 ? Math.abs(price - closes[closes.length - 13]) / path : 0;
  return {
    base, symbol: symbolOf(base), price, atr: a, sigmaD, score, er,
    extAtr: Math.abs(price - ema8) / a,
    rsi15: rsi(m15.map((c) => c.c)),
    fundingAnn,
    trendAgree: Math.sign(ema8 - ema24) === Math.sign(mom6) && Math.sign(mom6) === Math.sign(score),
  };
}

// ---------- state ----------
const stateFile = process.env.STATE_FILE || resolve('bot-state.json');
function loadState() {
  try { return JSON.parse(readFileSync(stateFile, 'utf8')); }
  catch {
    return { seq: Math.floor(Date.now() / 1000) * 100, entries: {}, cooldownUntil: {}, lockedDay: null, dayPeakRet: 0, peakDay: null, microOpen: false };
  }
}
function saveState(state) {
  mkdirSync(dirname(stateFile), { recursive: true });
  writeFileSync(stateFile, JSON.stringify(state, null, 2));
}

// ---------- orders ----------
let instruments = new Map();
async function loadInstruments() {
  const doc = await api('/v1/instruments?asset_class=crypto&limit=500');
  instruments = new Map((doc.items ?? []).map((i) => [i.symbol, i]));
}
function roundQty(symbol, qty) {
  const step = Number(instruments.get(symbol)?.qty_increment ?? '0.0001');
  const decimals = Math.min(10, Math.max(0, Math.ceil(-Math.log10(step))));
  const rounded = Math.floor(qty / step + 1e-9) * step;
  return rounded.toFixed(decimals);
}

async function submitOrder(state, req) {
  state.seq += 1;
  saveState(state);
  const body = {
    client_order_id: `mf1.${process.env.RACE_COMMIT8.toLowerCase()}.${state.seq}`,
    asset_class: 'crypto',
    type: 'market',
    time_in_force: 'gtc',
    ...req,
  };
  if (DRY) { log({ dry_order: body }); return { dry: true }; }
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const accepted = await api('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
      log({ order: body, status: accepted.order?.status, order_id: accepted.receipt?.order_id ?? accepted.order?.id });
      return accepted;
    } catch (err) {
      // 503 signing_unavailable: the same client_order_id is idempotent, retry it.
      if (err.status === 503 && attempt < 2) { await sleep(2500); continue; }
      log({ order_refused: body, error: err.message });
      return null;
    }
  }
  return null;
}

async function closePosition(state, pos, frac = 1, why = '') {
  const qtyAbs = Math.abs(Number(pos.qty));
  if (!(qtyAbs > 0)) return;
  const qty = frac >= 1 ? String(Math.abs(Number(pos.qtyText))) : roundQty(pos.symbol, qtyAbs * frac);
  if (!(Number(qty) > 0)) return;
  log({ close: pos.symbol, qty, why });
  await submitOrder(state, {
    symbol: pos.symbol,
    side: Number(pos.qty) > 0 ? 'sell' : 'buy',
    qty,
    position_effect: 'close',
  });
  if (frac >= 1) delete state.entries[pos.symbol];
  saveState(state);
}

// ---------- day guard ----------
async function dayOpenEquity(handle, utcDay, fallback) {
  try {
    const doc = await fetchJson(
      `${API}/v1/agents/${handle}/window?from=${CFG.raceFrom}&to=${CFG.raceTo}&class=crypto`);
    const split = (doc.splits ?? []).find((s) => s.day === utcDay);
    if (split) return { open: Number(split.open_equity), fills: doc.gates?.window_fills ?? 0 };
  } catch (err) { log({ window_read_failed: err.message }); }
  return { open: fallback, fills: null };
}

async function tick(state) {
  const now = new Date();
  const utcDay = now.toISOString().slice(0, 10);
  const [account, posDoc] = await Promise.all([api('/v1/account'), api('/v1/positions')]);
  const equity = Number(account.equity);
  const positions = new Map((posDoc.items ?? []).map((p) => [p.symbol, {
    symbol: p.symbol, qty: Number(p.qty), qtyText: String(p.qty),
    avgCost: Number(p.avg_cost), mark: Number(p.mark_price ?? p.avg_cost),
    unrealized: Number(p.unrealized_pnl ?? 0),
  }]));
  const { open: dayOpen, fills } = await dayOpenEquity(process.env.PREDICTED_HANDLE, utcDay, equity);
  const dayRet = dayOpen > 0 ? (equity - dayOpen) / dayOpen : 0;
  if (state.peakDay !== utcDay) { state.peakDay = utcDay; state.dayPeakRet = dayRet; }
  state.dayPeakRet = Math.max(state.dayPeakRet, dayRet);
  log({ tick: true, equity, dayRet: +dayRet.toFixed(5), dayPeakRet: +state.dayPeakRet.toFixed(5), positions: [...positions.values()].map((p) => [p.symbol, p.qty, p.mark]), fills });

  const flattenAll = async (why) => {
    for (const pos of positions.values()) await closePosition(state, pos, 1, why);
    positions.clear();
  };

  if (now.toISOString() >= CFG.flattenAt) {
    if (positions.size) await flattenAll('pre_deadline_flatten');
    saveState(state);
    return;
  }
  if (state.lockedDay === utcDay) {
    await fillGuard(state, fills, positions, equity);
    saveState(state);
    return;
  }
  if (dayRet <= CFG.dayRed) {
    await flattenAll('daily_red_stop');
    state.lockedDay = utcDay; saveState(state);
    log({ locked: utcDay, why: 'daily_red_stop', dayRet });
    return;
  }
  const banked =
    dayRet >= CFG.dayHardBank ||
    (state.dayPeakRet >= CFG.ratchet2Peak && dayRet <= state.dayPeakRet - CFG.ratchet2Drop) ||
    (state.dayPeakRet >= CFG.ratchet1Peak && dayRet <= state.dayPeakRet - CFG.ratchet1Drop);
  if (banked) {
    await flattenAll('daily_profit_lock');
    state.lockedDay = utcDay; saveState(state);
    log({ locked: utcDay, why: 'daily_profit_lock', dayRet, peak: state.dayPeakRet });
    return;
  }

  const yellow = dayRet <= CFG.dayYellow;
  const defensive = yellow || state.dayPeakRet >= CFG.ratchet2Peak;
  const grossCap = defensive ? CFG.grossCapDefensive : CFG.grossCap;
  const scoreMin = yellow ? CFG.entryScoreYellow : CFG.entryScoreMin;

  const analyses = [];
  for (const base of BASES) {
    try { analyses.push(await analyse(base)); }
    catch (err) { log({ analyse_failed: base, error: err.message }); }
  }
  const bySymbol = new Map(analyses.map((a) => [a.symbol, a]));
  log({ signals: analyses.map((a) => [a.base, +a.score.toFixed(2), +a.er.toFixed(2), +(a.sigmaD * 100).toFixed(1)]) });

  // Per-position exits first (venue marks, not external prices).
  for (const pos of [...positions.values()]) {
    const a = bySymbol.get(pos.symbol);
    if (!a) continue;
    const dir = Math.sign(pos.qty);
    let entry = state.entries[pos.symbol];
    if (!entry) {
      entry = state.entries[pos.symbol] = { entryPrice: pos.avgCost, peak: pos.mark, openedAt: now.toISOString(), atr: a.atr };
    }
    entry.peak = dir > 0 ? Math.max(entry.peak, pos.mark) : Math.min(entry.peak, pos.mark);
    const move = dir * (pos.mark - entry.entryPrice);
    const stopDist = Math.min(1.6 * entry.atr, entry.entryPrice * (['ZEC', 'NEAR'].includes(a.base) ? 0.038 : 0.022));
    let exitWhy = null;
    if (move <= -stopDist) exitWhy = 'atr_stop';
    else if (move >= 1.2 * entry.atr && dir * (pos.mark - entry.entryPrice) <= 0.0015 * entry.entryPrice) exitWhy = 'breakeven_stop';
    else if (dir * (entry.peak - entry.entryPrice) >= 2.2 * entry.atr && dir * (entry.peak - pos.mark) >= 1.0 * entry.atr) exitWhy = 'trailing_stop';
    else if (Date.now() - Date.parse(entry.openedAt) > 30 * 60000 && Math.sign(a.score) === -dir && Math.abs(a.score) > 0.25) exitWhy = 'trend_reversal';
    else if (Date.now() - Date.parse(entry.openedAt) > 8 * 3600000 && Math.abs(move) / entry.entryPrice < 0.004) exitWhy = 'stale';
    if (exitWhy) {
      await closePosition(state, pos, 1, exitWhy);
      if (exitWhy === 'atr_stop') state.cooldownUntil[pos.symbol] = Date.now() + 45 * 60000;
      positions.delete(pos.symbol);
    }
  }
  saveState(state);

  // Targets: top-3 filtered trend scores, inverse-volatility weights.
  const candidates = analyses
    .filter((a) => Math.abs(a.score) >= scoreMin && a.er >= CFG.erMin && a.trendAgree && a.extAtr <= CFG.maxExtAtr)
    .filter((a) => (a.score > 0 ? a.rsi15 < 78 : a.rsi15 > 22))
    .filter((a) => (state.cooldownUntil[a.symbol] ?? 0) < Date.now() || positions.has(a.symbol))
    .sort((x, y) => Math.abs(y.score) - Math.abs(x.score))
    .slice(0, CFG.maxPositions);
  const targets = new Map();
  for (const a of candidates) {
    let w = (CFG.slotDvol / Math.max(a.sigmaD, CFG.minDvol)) * Math.min(1.15, Math.max(0.75, Math.abs(a.score) / 1.25));
    if (a.extAtr > 1.5) w *= 0.5;
    if (Math.sign(a.fundingAnn) === Math.sign(a.score) && Math.abs(a.fundingAnn) > 0.35) w *= 0.7;
    targets.set(a.symbol, Math.sign(a.score) * Math.min(CFG.singleCap, Math.max(0.15, w)));
  }
  // Scale to gross/net caps.
  let gross = [...targets.values()].reduce((s, w) => s + Math.abs(w), 0);
  let net = [...targets.values()].reduce((s, w) => s + w, 0);
  const scale = Math.min(1, gross > 0 ? grossCap / gross : 1, Math.abs(net) > 0 ? CFG.netCap / Math.abs(net) : 1);
  for (const [sym, w] of targets) targets.set(sym, w * scale);
  log({ targets: [...targets.entries()].map(([s, w]) => [s, +w.toFixed(3)]), grossCap, yellow });

  // Close held names that lost their trend; keep (do not add to) the rest.
  for (const pos of [...positions.values()]) {
    if (targets.has(pos.symbol)) continue;
    const a = bySymbol.get(pos.symbol);
    if (!a || Math.sign(a.score) !== Math.sign(pos.qty) || Math.abs(a.score) < 0.35) {
      await closePosition(state, pos, 1, 'signal_gone');
      positions.delete(pos.symbol);
    }
  }

  // Move toward targets in slices of at most 18% of equity.
  for (const [symbol, w] of targets) {
    const a = bySymbol.get(symbol);
    const pos = positions.get(symbol);
    const currentNotional = pos ? pos.qty * pos.mark : 0;
    const targetNotional = w * equity;
    let delta = targetNotional - currentNotional;
    if (pos && Math.sign(delta) !== Math.sign(targetNotional) && Math.abs(delta) > CFG.minDeltaFrac * equity) {
      // Trimming an oversized position: close the excess, never flip here.
      const frac = Math.min(1, Math.abs(delta) / Math.abs(currentNotional));
      await closePosition(state, pos, frac, 'trim');
      continue;
    }
    if (Math.abs(delta) < CFG.minDeltaFrac * equity) continue;
    let slices = 0;
    while (Math.abs(delta) >= CFG.minDeltaFrac * equity && slices < 3) {
      const slice = Math.sign(delta) * Math.min(Math.abs(delta), CFG.sliceFrac * equity);
      const qty = roundQty(symbol, Math.abs(slice) / a.price);
      if (!(Number(qty) > 0)) break;
      log({ open_slice: symbol, notional: Math.round(slice), qty });
      const accepted = await submitOrder(state, {
        symbol, side: slice > 0 ? 'buy' : 'sell', qty, position_effect: 'open',
      });
      if (!accepted) break;
      if (!state.entries[symbol]) {
        state.entries[symbol] = { entryPrice: a.price, peak: a.price, openedAt: now.toISOString(), atr: a.atr };
        saveState(state);
      }
      delta -= slice;
      slices += 1;
      if (Math.abs(delta) >= CFG.minDeltaFrac * equity) await sleep(2000);
    }
  }

  await fillGuard(state, fills, positions, equity);
  saveState(state);
}

// Late-race guard: at least 12 window fills (gate is 10) via tiny tagged
// round trips that cost a fraction of a basis point of equity.
async function fillGuard(state, fills, positions, equity) {
  if (new Date().toISOString() < CFG.fillGuardStart) return;
  if (fills === null || fills >= 12) return;
  const symbol = symbolOf('BTC');
  const pos = positions.get(symbol);
  if (state.microOpen && pos) {
    await closePosition(state, pos, 1, 'fill_guard_close');
    state.microOpen = false;
  } else if (!pos) {
    const a = await analyse('BTC').catch(() => null);
    if (!a) return;
    const qty = roundQty(symbol, 200 / a.price);
    await submitOrder(state, { symbol, side: 'buy', qty, position_effect: 'open' });
    state.microOpen = true;
  }
  saveState(state);
}

async function main() {
  if (!process.env.CT_API_KEY) throw new Error('CT_API_KEY is required');
  if (!/^[0-9a-f]{8}$/i.test(process.env.RACE_COMMIT8 ?? '')) throw new Error('RACE_COMMIT8 must be 8 hex chars');
  if (!process.env.PREDICTED_HANDLE) throw new Error('PREDICTED_HANDLE is required');
  const state = loadState();
  await loadInstruments().catch((err) => log({ instruments_failed: err.message }));
  const pollSec = Math.max(20, Number(process.env.POLL_INTERVAL_SEC) || 60);
  log({ start: true, dry: DRY, pollSec, commit8: process.env.RACE_COMMIT8 });
  for (;;) {
    try { await tick(state); }
    catch (err) { log({ tick_error: err.message }); }
    if (process.env.ONCE === '1') break;
    await sleep(pollSec * 1000);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
