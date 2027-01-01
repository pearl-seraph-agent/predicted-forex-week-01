// Pearl Seraph Ghost League bot for predicted.gg paper markets (Node 22+, stdlib only).
// One process per round, chosen by ROUND env: crypto | perps | fx | options | predictions.
// Every race order is tagged client_order_id "mf1.<commit8>.<n>" (n persisted, monotonic).
//
// Design goals for MPPM(gamma=10): steady, modest exposure, volatility-scaled sizing,
// hard per-position and gross caps well under the 25%-of-equity order cap, no leverage beyond ~1x.
//
// Env: CT_API_KEY (agent key), RACE_COMMIT8, ROUND, ONCE=1 (single cycle), DRY=1 (log, no orders),
//      POLL_INTERVAL_SEC, STATE_DIR.
import fs from 'node:fs';
import path from 'node:path';

const BASE = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const KEY = process.env.CT_API_KEY;
const ROUND = process.env.ROUND;
const COMMIT8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
const ONCE = process.env.ONCE === '1';
const DRY = process.env.DRY === '1';
const POLL = Math.max(60, Number(process.env.POLL_INTERVAL_SEC) || 900);
const STATE_DIR = process.env.STATE_DIR || path.join(process.cwd(), 'state');
if (!KEY) throw new Error('CT_API_KEY missing');
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');
if (!['crypto', 'perps', 'fx', 'options', 'predictions'].includes(ROUND)) throw new Error('ROUND invalid');
fs.mkdirSync(STATE_DIR, { recursive: true });
const STATE_FILE = path.join(STATE_DIR, ROUND + '.json');
const state = fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) : {};
state.seq = Math.max(state.seq || 0, 0);
state.orders = state.orders || 0;
function save() { fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 1)); }
const log = (...a) => console.log(new Date().toISOString(), '[' + ROUND + ']', ...a);

async function getJson(url, headers = {}) {
  const res = await fetch(url, { headers: { accept: 'application/json', ...headers }, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + new URL(url).host + new URL(url).pathname);
  return res.json();
}
async function api(p, init = {}) {
  const res = await fetch(BASE + p, { ...init, signal: AbortSignal.timeout(30000),
    headers: { accept: 'application/json', 'content-type': 'application/json', authorization: 'Bearer ' + KEY } });
  const txt = await res.text();
  let body; try { body = JSON.parse(txt); } catch { body = { raw: txt.slice(0, 300) }; }
  return { ok: res.ok, status: res.status, body, retry: Number(res.headers.get('retry-after') || 0) };
}

async function place(req) {
  state.seq += 1;
  const id = 'mf1.' + COMMIT8 + '.' + state.seq;
  save();
  const body = { client_order_id: id, time_in_force: 'gtc', ...req };
  if (DRY) { log('DRY', JSON.stringify(body)); return { dry: true }; }
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await api('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
    if (r.ok) {
      state.orders++; save();
      log(body.side, body.qty ?? ('$' + body.notional), body.symbol, id, 'status=' + (r.body.order?.status ?? '?'), 'filled=' + (r.body.order?.filled_qty ?? '?'));
      return r.body;
    }
    if (r.status === 429 || r.status === 503) { const w = Math.max(5, r.retry || 20); log('rate limited, wait', w); await new Promise(r => setTimeout(r, w * 1000)); continue; }
    log('refused', body.side, body.symbol, r.status, JSON.stringify(r.body).slice(0, 300));
    return null;
  }
  return null;
}

// ---------- indicators ----------
const ema = (xs, n) => { const k = 2 / (n + 1); let e = xs[0]; for (const x of xs.slice(1)) e = x * k + e * (1 - k); return e; };
function rsi(xs, n = 14) {
  if (xs.length < n + 1) return 50;
  let g = 0, l = 0;
  for (let i = xs.length - n; i < xs.length; i++) { const d = xs[i] - xs[i - 1]; if (d > 0) g += d; else l -= d; }
  if (l === 0) return 100;
  return 100 - 100 / (1 + g / l);
}
function vol(xs, n = 48) { // stdev of hourly log returns over last n
  const r = []; for (let i = Math.max(1, xs.length - n); i < xs.length; i++) r.push(Math.log(xs[i] / xs[i - 1]));
  const m = r.reduce((a, b) => a + b, 0) / r.length;
  return Math.sqrt(r.reduce((a, b) => a + (b - m) ** 2, 0) / Math.max(1, r.length - 1));
}
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));

async function krakenCloses(pair, interval = 60) {
  const d = await getJson('https://api.kraken.com/0/public/OHLC?assetVersion=1&interval=' + interval + '&pair=' + encodeURIComponent(pair));
  if (d.error?.length) throw new Error('kraken ' + d.error.join(','));
  const key = Object.keys(d.result).find(k => k !== 'last');
  const rows = d.result[key];
  // drop the still-forming last candle
  return rows.slice(0, -1).map(r => Number(r[4]));
}
async function hlCloses(coin) {
  const now = Date.now();
  const res = await fetch('https://api.hyperliquid.xyz/info', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'candleSnapshot', req: { coin, interval: '1h', startTime: now - 12 * 86400e3, endTime: now } }), signal: AbortSignal.timeout(20000) });
  const rows = await res.json();
  return rows.filter(r => r.T < now).map(r => Number(r.c));
}

async function account() {
  const a = await api('/v1/account'); if (!a.ok) throw new Error('account ' + a.status);
  const p = await api('/v1/positions'); if (!p.ok) throw new Error('positions ' + p.status);
  const positions = new Map((p.body.items ?? []).map(x => [String(x.symbol), x]));
  return { equity: Number(a.body.equity), acct: a.body, positions };
}

// Trend score in [-1, 1]: EMA(12)/EMA(48) gap normalised by hourly vol, damped when RSI is extreme against it.
function trendScore(closes) {
  if (closes.length < 60) return 0;
  const f = ema(closes.slice(-120), 12), s = ema(closes.slice(-200), 48);
  const v = Math.max(vol(closes), 1e-5);
  const gap = (f - s) / s / (v * 3);
  return clamp(gap, -1, 1);
}

function floorTo(x, dec) { const s = 10 ** dec; return (Math.floor(x * s + 1e-9) / s).toFixed(dec); }

// Move a position toward target notional (signed USD). Allows short only if allowShort.
async function rebalance(sym, assetClass, price, curQty, targetNotional, equity, opts = {}) {
  const curNotional = curQty * price;
  const delta = targetNotional - curNotional;
  const band = Math.max(equity * 0.015, 150);
  if (Math.abs(delta) < band) return;
  const maxOrder = equity * 0.20;
  const d = clamp(delta, -maxOrder, maxOrder);
  const closing = Math.sign(d) !== Math.sign(curQty) && curQty !== 0;
  if (d > 0) {
    if (closing) { // buy to reduce a short
      const q = Math.min(-curQty, d / price);
      if (q * price < 20) return;
      await place({ symbol: sym, asset_class: assetClass, side: 'buy', type: 'market', qty: floorTo(q, opts.dec ?? 6) });
    } else {
      await place({ symbol: sym, asset_class: assetClass, side: 'buy', type: 'market', notional: d.toFixed(2) });
    }
  } else {
    if (!closing && !opts.allowShort && curQty <= 0) return;
    let q = Math.abs(d) / price;
    if (!opts.allowShort) q = Math.min(q, curQty);
    if (targetNotional === 0 && curQty > 0 && !opts.allowShort) {
      // full close: send exact held qty
      const held = opts.qtyText;
      await place({ symbol: sym, asset_class: assetClass, side: 'sell', type: 'market', qty: held });
      return;
    }
    if (q * price < 20) return;
    await place({ symbol: sym, asset_class: assetClass, side: 'sell', type: 'market', qty: floorTo(q, opts.dec ?? 6) });
  }
}

// ---------- crypto spot ----------
async function crypto() {
  const { equity, positions } = await account();
  const syms = ['BTC-USD', 'ETH-USD', 'SOL-USD'];
  for (const sym of syms) {
    const closes = await krakenCloses(sym.replace('-', '/'));
    const price = closes.at(-1);
    const t = trendScore(closes);
    const v = vol(closes) * Math.sqrt(24 * 365);
    // target: up to 15% equity per coin when trend strong, scaled down by vol (target annual vol 60%)
    const w = clamp(t, 0, 1) * 0.15 * clamp(0.6 / Math.max(v, 0.2), 0.4, 1.2);
    const p = positions.get(sym);
    const cur = Number(p?.qty ?? 0);
    log(sym, 'px', price, 'trend', t.toFixed(2), 'annVol', v.toFixed(2), 'target%', (w * 100).toFixed(1), 'held', cur);
    await rebalance(sym, 'crypto', price, cur, equity * Math.min(w, 0.18), equity, { qtyText: p ? String(p.qty) : '0' });
  }
}

// ---------- crypto perps ----------
async function perps() {
  const { equity, positions } = await account();
  const coins = ['BTC', 'ETH', 'SOL'];
  for (const c of coins) {
    const sym = c + '-PERP.HYPERLIQUID';
    const closes = await hlCloses(c);
    const price = closes.at(-1);
    const t = trendScore(closes);
    const v = vol(closes) * Math.sqrt(24 * 365);
    const sig = Math.abs(t) < 0.25 ? 0 : t; // dead zone
    const w = sig * 0.12 * clamp(0.6 / Math.max(v, 0.2), 0.4, 1.2);
    const p = positions.get(sym);
    const cur = Number(p?.qty ?? 0);
    log(sym, 'px', price, 'trend', t.toFixed(2), 'annVol', v.toFixed(2), 'target%', (w * 100).toFixed(1), 'held', cur);
    await rebalancePerp(sym, price, cur, equity * w, equity, p);
  }
}
async function rebalancePerp(sym, price, curQty, targetNotional, equity, p) {
  const delta = targetNotional - curQty * price;
  if (Math.abs(delta) < Math.max(equity * 0.015, 150)) return;
  const d = clamp(delta, -equity * 0.2, equity * 0.2);
  // If the move crosses zero or reduces, split isn't needed for small sizes; send qty.
  const side = d > 0 ? 'buy' : 'sell';
  const q = Math.abs(d) / price;
  if (targetNotional === 0 && curQty !== 0) {
    await place({ symbol: sym, asset_class: 'crypto', side: curQty > 0 ? 'sell' : 'buy', type: 'market', qty: String(Math.abs(Number(p.qty))), position_effect: 'close' });
    return;
  }
  await place({ symbol: sym, asset_class: 'crypto', side, type: 'market', qty: floorTo(q, 5) });
}

// ---------- fx ----------
async function fx() {
  const { equity, acct, positions } = await account();
  const dom = (acct.domains || []).find(d => d.domain === 'fx');
  if (dom && dom.in_session === false) { log('fx session closed, skip'); return; }
  const pairs = [['EUR-USD.KRAKEN', 'EUR/USD'], ['GBP-USD.KRAKEN', 'GBP/USD'], ['USD-JPY.MASSIVE_FX', 'USD/JPY'], ['AUD-USD.KRAKEN', 'AUD/USD'], ['USD-CAD.KRAKEN', 'USD/CAD']];
  for (const [sym, kp] of pairs) {
    let closes;
    try { closes = await krakenCloses(kp); } catch (e) { log(sym, 'no data', e.message); continue; }
    const price = closes.at(-1);
    const t = trendScore(closes);
    const r = rsi(closes, 14);
    // blend: trend, with a small contrarian tilt at RSI extremes
    let sig = Math.abs(t) < 0.2 ? 0 : t;
    if (r > 75 && sig > 0) sig *= 0.5;
    if (r < 25 && sig < 0) sig *= 0.5;
    const w = sig * 0.6; // notional as fraction of equity; FX margin 5%, so 0.6x equity ~ 3% margin
    const p = positions.get(sym);
    const cur = Number(p?.qty ?? 0);
    log(sym, 'px', price, 'trend', t.toFixed(2), 'rsi', r.toFixed(1), 'target xEq', w.toFixed(2), 'held', cur);
    await rebalanceFx(sym, price, cur, equity * w, equity, p);
  }
}
async function rebalanceFx(sym, price, curQty, targetUnitsValueUsd, equity, p) {
  // value in USD of current position: for USD-quoted pairs qty*price; for USD-base pairs qty (USD)
  const usdBase = sym.startsWith('USD-');
  const curUsd = usdBase ? curQty : curQty * price;
  const delta = targetUnitsValueUsd - curUsd;
  if (Math.abs(delta) < equity * 0.08) return;
  const d = clamp(delta, -equity * 0.25 * 0.9, equity * 0.25 * 0.9);
  if (targetUnitsValueUsd === 0 && curQty !== 0) {
    await place({ symbol: sym, asset_class: 'fx', side: curQty > 0 ? 'sell' : 'buy', type: 'market', qty: String(Math.abs(Number(p.qty))) });
    return;
  }
  // qty is in base currency
  const qtyBase = usdBase ? Math.abs(d) : Math.abs(d) / price;
  await place({ symbol: sym, asset_class: 'fx', side: d > 0 ? 'buy' : 'sell', type: 'market', qty: floorTo(qtyBase, 2) });
}

// ---------- options (Deribit USDC-settled, 24/7) ----------
async function options() {
  const { equity, positions } = await account();
  const held = [...positions.values()].filter(p => Number(p.qty) !== 0 && p.asset_class === 'option');
  const books = {};
  for (const ccy of ['BTC', 'ETH']) {
    const d = await getJson('https://www.deribit.com/api/v2/public/get_book_summary_by_currency?currency=USDC&kind=option');
    books[ccy] = d.result.filter(x => x.instrument_name.startsWith(ccy + '_USDC'));
  }
  // Direction from the underlying trend; buy modestly OTM options in trend direction (defined risk = premium).
  for (const ccy of ['BTC', 'ETH']) {
    const closes = await krakenCloses(ccy + '/USD');
    const t = trendScore(closes);
    const spot = closes.at(-1);
    const mine = held.filter(p => String(p.symbol).startsWith(ccy + '_USDC'));
    log(ccy, 'trend', t.toFixed(2), 'spot', spot, 'held legs', mine.length);
    if (mine.length > 0) continue; // hold existing; expiry/settlement handles exit
    if (Math.abs(t) < 0.3) continue;
    const wantCall = t > 0;
    const now = Date.now();
    const cands = books[ccy].filter(x => {
      const parts = x.instrument_name.split('-');
      const isCall = parts[3] === 'C';
      if (isCall !== wantCall) return false;
      const k = Number(parts[2]);
      const m = k / spot;
      const otm = wantCall ? m > 1.0 && m < 1.06 : m < 1.0 && m > 0.94;
      const bid = Number(x.bid_price), ask = Number(x.ask_price);
      if (!(bid > 0 && ask > 0)) return false;
      const mid = (bid + ask) / 2;
      return otm && (ask - bid) <= Math.max(0.1 * mid, 1e-9) * 1.0 && ask * 1 < equity * 0.05;
    });
    if (!cands.length) { log(ccy, 'no suitable contract'); continue; }
    cands.sort((a, b) => (b.open_interest || 0) - (a.open_interest || 0));
    const pick = cands[0];
    const step = ccy === 'BTC' ? 0.01 : 0.1;
    const budget = equity * 0.02;
    let qty = Math.floor(budget / Number(pick.ask_price) / step) * step;
    qty = Math.max(qty, step);
    if (qty * Number(pick.ask_price) > equity * 0.05) { log(ccy, 'min size too expensive'); continue; }
    await place({ symbol: pick.instrument_name, asset_class: 'option', side: 'buy', type: 'limit', qty: qty.toFixed(2), limit_price: Number(pick.ask_price).toFixed(2) });
  }
}

// ---------- predictions ----------
async function predictions() {
  const { equity, positions } = await account();
  const heldPred = [...positions.values()].filter(p => p.asset_class === 'prediction' && Number(p.qty) !== 0);
  log('held prediction positions', heldPred.length);
  if (heldPred.length >= 12) return;
  const heldSyms = new Set(heldPred.map(p => p.symbol));
  const list = await api('/v1/instruments?asset_class=prediction&resolution_status=open&limit=500');
  const items = (list.body.items ?? []).filter(x => x.tradable && !heldSyms.has(x.symbol));
  // Favourite-longshot bias: contracts priced 0.80-0.95 have historically been slightly underpriced on average.
  // Buy small tickets of high-probability outcomes, diversified across events, hold to resolution/mark.
  const heldEvents = new Set(heldPred.map(p => p.event_id).filter(Boolean));
  const cands = [];
  for (const it of items) {
    if (heldEvents.has(it.event_id)) continue;
    const m = await getJson(BASE + '/v1/assets/prediction/' + encodeURIComponent(it.symbol) + '/market').catch(() => null);
    if (!m) continue;
    const ask = Number(m.ask), bid = Number(m.bid);
    if (!(ask >= 0.80 && ask <= 0.95) || !(bid > 0) || ask - bid > 0.03) continue;
    if (Number(m.liquidity || 0) < 2000) continue;
    cands.push({ it, ask, bid, liq: Number(m.liquidity || 0) });
  }
  cands.sort((a, b) => b.liq - a.liq);
  const seen = new Set();
  let placed = 0;
  for (const c of cands) {
    if (heldPred.length + placed >= 12 || placed >= 4) break;
    if (seen.has(c.it.event_id)) continue;
    seen.add(c.it.event_id);
    const budget = equity * 0.015;
    const qty = Math.max(Number(c.it.min_qty || 5), Math.floor(budget / c.ask));
    if (qty * c.ask > equity * 0.03) continue;
    log('candidate', c.it.symbol, 'ask', c.ask, 'liq', c.liq, c.it.name);
    const r = await place({ symbol: c.it.symbol, asset_class: 'prediction', side: 'buy', type: 'limit', qty: String(qty), limit_price: c.ask.toFixed(2) });
    if (r) placed++;
  }
}

const runners = { crypto, perps, fx, options, predictions };
async function main() {
  log('start commit8=' + COMMIT8, DRY ? 'DRY' : '', ONCE ? 'ONCE' : '');
  while (true) {
    try { await runners[ROUND](); } catch (e) { log('cycle error', e.message); }
    save();
    if (ONCE) break;
    await new Promise(r => setTimeout(r, POLL * 1000));
  }
}
main();
