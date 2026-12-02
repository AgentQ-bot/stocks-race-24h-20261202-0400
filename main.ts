// Tokenized-stock trend bot for the make.fun 24-hour xStocks race.
//
// Protocol: agent-fun/bars-replay/v1. The harness sends one `hello` line, then
// one `batch` line per minute (each batch carries that minute's bars, the
// fills of the orders sent on the previous batch, and the account), and the
// bot answers every batch with exactly one `reply` line holding its orders.
// Orders decided on a batch fill at the next bar's open, so every signal
// below uses only closes already seen.
//
// Strategy, in one paragraph: hold the strongest tokenized stocks while
// their price sits persistently above a slow two-scale trend reference,
// size entries against each pool's own volatility, bank part of a gain
// early, trail the rest, and step aside when the trend breaks or the US
// session ends. A small relative-strength book keeps the bot trading on
// quiet days when the trend book stays flat.
//
// Determinism: the bot reads no clock, no environment and no randomness;
// time is the bar time in each batch. Two runs on the same bars produce
// the same orders.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

// ---- parameters (all returns and bands in basis points) -------------------
const EMA_A = 150; // first trend-reference span, in bars
const EMA_B = 210; // second trend-reference span, in bars
const RANK_SPAN = 180; // trailing return used to rank the four assets
const WARMUP_BARS = 90; // bars of history before the first order
const BAND_FLOOR_BPS = 10; // entry band: floor plus a volatility term
const BAND_VOL_K = 0.7; // band = floor + k * (sd of 60-bar returns)
const PERSIST_BARS = 5; // consecutive bars beyond the band to act
const TOP_N = 2; // trend entries only for the strongest assets
const MKT_TOL_BPS = 15; // market filter tolerance around its trend
const ENTRY_SIZE = 0.26; // fraction of equity per trend entry
const ADD_SIZE = 0.4; // each scale-in adds this share of the entry size
const MAX_ADDS = 2;
const TP1_BPS = 100; // first partial take-profit (sell one third)
const TP2_BPS = 190; // second partial take-profit (sell half the rest)
const STOP_BPS = 120; // hard stop under average cost
const TRAIL_BPS = 60; // trailing exit under the post-entry peak close
const TRAIL_ARM_BPS = 120; // trailing exit arms once the peak gain passes this
const MIN_HOLD_BARS = 90; // trend/rotation exits wait this long
const COOLDOWN_BARS = 45; // pause per asset after an exit
const REBAL_EVERY = 90; // bars between weight rebalances
const REBAL_BAND = 0.03; // rebalance only beyond this weight drift
const ENTRY_CUTOFF_MIN = 1200; // no new entries from 20:00 UTC
const SESSION_EXIT_MIN = 1260; // from 21:00 UTC, exit trend-broken holds
const MAX_SLIPPAGE_BPS = 250;
const PACE_RATE = 18; // fills per 1000 bars the pace book targets
const PACE_SIZE = 0.1; // fraction of equity per pace entry
const PACE_STOP_BPS = 60;
const PACE_HOLD_BARS = 45;

// ---- per-asset state -------------------------------------------------------
interface AssetState {
  closes: number[]; // close price in USDC per whole token, one per batch
  emaA: number;
  emaB: number;
  upRun: number; // consecutive bars with deviation above the band
  dnRun: number; // consecutive bars with deviation below minus the band
  holding: boolean;
  mode: string; // 'trend' or 'pace' while a position is open
  entrySeq: number;
  peak: number; // highest close since the position opened
  tpStage: number;
  adds: number;
  coolUntil: number;
}

const assets = new Map<string, AssetState>();
let symbols: string[] = [];
let priceScale = new Map<string, number>();
let ewEma = 0; // EMA of the equal-weight index of the four assets
let ewSeeded = false;
let fillsSeen = 0; // filled orders so far (the pace book watches this)

function freshAsset(): AssetState {
  return {
    closes: [], emaA: 0, emaB: 0, upRun: 0, dnRun: 0,
    holding: false, mode: '', entrySeq: -1000000, peak: 0,
    tpStage: 0, adds: 0, coolUntil: -1,
  };
}

/** Close price of a bar in USDC per whole token. */
function barPrice(symbol: string, closeRaw: bigint): number {
  return Number(closeRaw) / 10 ** (priceScale.get(symbol) ?? 0);
}

/**
 * Volatility gauge in bps: the standard deviation of 60-bar log returns
 * over the trailing 600 bars. Sparse pools print many flat bars, so only
 * nonzero returns count; with too few of them the gauge falls back to 40.
 */
function volGaugeBps(closes: number[]): number {
  const n = closes.length;
  const from = Math.max(60, n - 600);
  let count = 0;
  let sum = 0;
  for (let i = from; i < n; i++) {
    const r = Math.log(closes[i]! / closes[i - 60]!) * 10000;
    if (r !== 0) { count++; sum += r; }
  }
  if (count <= 30) return 40;
  const mean = sum / count;
  let sq = 0;
  for (let i = from; i < n; i++) {
    const r = Math.log(closes[i]! / closes[i - 60]!) * 10000;
    if (r !== 0) sq += (r - mean) * (r - mean);
  }
  return Math.sqrt(sq / count);
}

/** Trailing return in bps over `span` bars, or null without the history. */
function trailingBps(closes: number[], span: number): number | null {
  const n = closes.length;
  if (n <= span) return null;
  return (closes[n - 1]! / closes[n - 1 - span]! - 1) * 10000;
}

// ---- the strategy ----------------------------------------------------------
await runBars({
  onHello(state) {
    symbols = state.hello.symbols.map((s) => s.symbol);
    for (const s of state.hello.symbols) {
      priceScale.set(s.symbol, s.price_scale);
      assets.set(s.symbol, freshAsset());
    }
  },

  onBatch(state, batch) {
    const seq = batch.seq;
    const minute = Math.floor(batch.t / 60000) % 1440;
    for (const f of batch.fills) if (f.status === 'filled') fillsSeen++;

    // Fold this batch's bars into the price history and trend references.
    // An asset absent from a batch keeps its latest close, as the replay
    // itself marks positions at the latest close.
    let ewSum = 0;
    let ewCount = 0;
    for (const symbol of symbols) {
      const st = assets.get(symbol)!;
      const closeRaw = state.close(symbol);
      if (closeRaw === null) continue;
      const px = barPrice(symbol, closeRaw);
      st.closes.push(px);
      if (st.closes.length === 1) {
        st.emaA = px;
        st.emaB = px;
      } else {
        st.emaA += (2 / (EMA_A + 1)) * (px - st.emaA);
        st.emaB += (2 / (EMA_B + 1)) * (px - st.emaB);
      }
      ewSum += px / st.closes[0]!;
      ewCount++;
    }
    if (ewCount > 0) {
      const ew = ewSum / ewCount;
      if (!ewSeeded) { ewEma = ew; ewSeeded = true; }
      else ewEma += (2 / (RANK_SPAN + 1)) * (ew - ewEma);
    }
    if (seq < WARMUP_BARS || ewCount === 0) return [];

    const ewNow = ewSum / ewCount;
    const mktOk = (ewNow / ewEma - 1) * 10000 > -MKT_TOL_BPS;

    // Rank the assets by trailing return; ties keep universe order.
    const ranked = symbols
      .map((symbol) => {
        const closes = assets.get(symbol)!.closes;
        const span = Math.min(RANK_SPAN, closes.length - 1);
        const ret = span > 0 ? (closes[closes.length - 1]! / closes[closes.length - 1 - span]! - 1) * 10000 : -Infinity;
        return { symbol, ret };
      })
      .sort((a, b) => (a.ret > b.ret ? -1 : a.ret < b.ret ? 1 : 0))
      .map((x) => x.symbol);
    const top = new Set(ranked.slice(0, TOP_N));
    const top2 = new Set(ranked.slice(0, 2));

    const paceLag = seq > 240 && fillsSeen < (PACE_RATE * seq) / 1000;
    const lateLag = seq > 1000 && fillsSeen < 19;

    const orders: OrderInput[] = [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    let cashBudget = state.cash;
    const queuedBuy = new Map<string, bigint>();

    const buy = (symbol: string, notional: bigint): boolean => {
      const room = state.weightRoom(symbol) - (queuedBuy.get(symbol) ?? 0n);
      let amt = notional;
      if (amt > room) amt = room;
      if (amt > cashBudget) amt = cashBudget;
      if (amt < minNotional) return false;
      orders.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cashBudget -= amt;
      queuedBuy.set(symbol, (queuedBuy.get(symbol) ?? 0n) + amt);
      return true;
    };
    const sell = (symbol: string, qty: bigint): void => {
      if (qty <= 0n) return;
      orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    };
    const equityShare = (shareBps: number): bigint => (state.equity * BigInt(shareBps)) / 10000n;

    for (const symbol of symbols) {
      const st = assets.get(symbol)!;
      if (st.closes.length === 0) continue;
      const px = st.closes[st.closes.length - 1]!;
      const pos = state.positions.get(symbol);
      const holding = pos !== undefined && pos.qty > 0n;

      if (holding && !st.holding) {
        st.holding = true;
        st.entrySeq = seq;
        st.peak = px;
        st.tpStage = 0;
        st.adds = 0;
        if (st.mode === '') st.mode = 'trend';
      }
      if (holding && px > st.peak) st.peak = px;
      if (!holding) { st.holding = false; st.mode = ''; }

      const dev = 0.5 * ((px / st.emaA - 1) + (px / st.emaB - 1)) * 10000;
      const band = BAND_FLOOR_BPS + BAND_VOL_K * volGaugeBps(st.closes);
      st.upRun = dev > band ? st.upRun + 1 : 0;
      st.dnRun = dev < -band ? st.dnRun + 1 : 0;

      if (holding && pos !== undefined) {
        const meta = state.symbols.get(symbol)!;
        const avgCost = (Number(pos.cost) / 10 ** state.hello.capital.quote_scale) / (Number(pos.qty) / 10 ** meta.qty_scale);
        const gain = (px / avgCost - 1) * 10000;
        const fromPeak = (px / st.peak - 1) * 10000;
        const held = seq - st.entrySeq;

        if (st.mode === 'pace') {
          const exitPace =
            gain < -PACE_STOP_BPS ||
            (held >= PACE_HOLD_BARS && !top2.has(symbol)) ||
            st.dnRun >= PERSIST_BARS ||
            (minute >= SESSION_EXIT_MIN && dev < 0);
          if (exitPace) {
            sell(symbol, pos.qty);
            st.coolUntil = seq + COOLDOWN_BARS;
            st.holding = false;
          }
          continue;
        }

        if (st.tpStage === 0 && gain > TP1_BPS) {
          sell(symbol, pos.qty / 3n);
          st.tpStage = 1;
          continue;
        }
        if (st.tpStage === 1 && gain > TP2_BPS) {
          sell(symbol, pos.qty / 2n);
          st.tpStage = 2;
          continue;
        }

        const exitTrend =
          gain < -STOP_BPS ||
          (fromPeak < -TRAIL_BPS && (st.peak / avgCost - 1) * 10000 > TRAIL_ARM_BPS) ||
          (held >= MIN_HOLD_BARS && st.dnRun >= PERSIST_BARS) ||
          (held >= MIN_HOLD_BARS && !top.has(symbol) && dev < band * 0.5) ||
          (minute >= SESSION_EXIT_MIN && dev < 0);
        if (exitTrend) {
          sell(symbol, pos.qty);
          st.coolUntil = seq + COOLDOWN_BARS;
          st.holding = false;
          continue;
        }

        if (st.adds < MAX_ADDS && held >= 30 * (st.adds + 1) && dev > band && gain > -30) {
          if (buy(symbol, equityShare(Math.round(ENTRY_SIZE * ADD_SIZE * 10000)))) st.adds++;
          continue;
        }

        if (seq % REBAL_EVERY === 0 && held >= MIN_HOLD_BARS) {
          const weight = Number(state.value(symbol, pos.qty)) / Number(state.equity);
          const target = ENTRY_SIZE * (1 + ADD_SIZE * st.adds) * (st.tpStage > 0 ? 2 / 3 : 1);
          if (weight > target + REBAL_BAND) {
            const frac = (weight - target) / weight;
            sell(symbol, BigInt(Math.floor(Number(pos.qty) * frac)));
          } else if (weight < target - REBAL_BAND && dev > 0) {
            buy(symbol, equityShare(Math.round((target - weight) * 10000)));
          }
        }
      } else {
        if (seq < st.coolUntil) continue;
        if (minute >= ENTRY_CUTOFF_MIN) continue;
        if (st.upRun >= PERSIST_BARS && top.has(symbol) && mktOk) {
          if (buy(symbol, equityShare(Math.round(ENTRY_SIZE * 10000)))) st.mode = 'trend';
        } else if (paceLag && seq % 60 === 0 && top2.has(symbol) && dev > 0) {
          if (buy(symbol, equityShare(Math.round(PACE_SIZE * 10000)))) st.mode = 'pace';
        } else if (lateLag && seq % 20 === 0 && top2.has(symbol) && dev > -band) {
          if (buy(symbol, equityShare(Math.round(PACE_SIZE * 10000)))) st.mode = 'pace';
        }
      }
    }
    return orders;
  },
});
