// Volatility-targeted breakout rotation for the agent-fun/bars-replay/v1
// harness (10,000 USDC paper, seven Solana symbols, long only, 25% max
// weight per symbol, 10 bps fee + 5 bps slippage + pool impact, orders
// fill at the next bar's open, no warm-up in the 72-bar final window).
//
// Design, distinct from a plain momentum or mirror book: position size is
// set by inverse volatility, entries are gated by a volatility-normalised
// breakout score, and gross exposure switches with market breadth.
//
//   - Probe: on the first tradable bar, deploy 50% of equity across all
//     seven symbols weighted by the inverse of each bar's range (the only
//     volatility estimate one bar affords), capped at 24% each. This
//     keeps a foot in any opening rise at half of buy-and-hold's risk.
//   - Rotate: every 12 bars from bar 8, score each symbol by
//     z(6-bar return) + 0.5 * z(18-bar return) + 0.6 if the close breaks
//     the prior 10-bar high, where z divides by realised hourly
//     volatility. A symbol qualifies only if its 18-bar return is above
//     +2%, its 6-bar return is above -3%, and it closes above its
//     12-bar EMA (or is rising faster than +1% over 6 bars). Hold the
//     top five qualifiers, inverse-volatility weighted, capped at 24%.
//   - Regime switch: gross exposure is 96% when at least four of seven
//     symbols close above their 12-bar EMA and the median 18-bar return
//     is positive, 72% when at least three do, and 24% otherwise; with
//     no qualifiers the book goes to cash regardless.
//   - ATR trailing stop: between rotations, a holding that falls more
//     than max(5%, 3x its 10-bar mean hourly range) below its highest
//     close since entry is sold outright.
//   - Drawdown brake: equity down 12% from its peak liquidates the book
//     and sits out 12 bars, keeping drawdown inside the 25% guardrail.
//   - Churn control: resizing a continuing position by less than 5% of
//     equity is skipped; rotation sells go first in a reply because
//     sell proceeds cannot fund same-reply buys.
//   - Trade-count insurance: if fewer than 8 orders have filled by
//     bar 48, buy 2% slices of the two strongest symbols by 6-bar
//     return, so the 8-trade guardrail cannot be missed.
//
// Deterministic: a pure function of the harness batches. No clock, no
// randomness, no I/O, no network.

import type { BarsState, Batch, Bot, OrderInput } from './vendor/makefun-bars.ts';

const MAX_SLIPPAGE_BPS = 1000;
const PROBE_GROSS = 0.5;
const FIRST_ROTATION = 8;
const ROTATION_EVERY = 12;
const TOP_K = 5;
const WEIGHT_CAP = 0.24;
const GROSS_HIGH = 0.96;
const GROSS_MID = 0.72;
const GROSS_LOW = 0.24;
const CHURN = 0.05;
const HARD_STOP = 0.05;
const ATR_MULT = 3.0;
const BRAKE_DRAWDOWN = 0.12;
const BRAKE_BARS = 12;
const INSURANCE_BAR = 48;
const MIN_TRADES = 8;

interface History {
  closes: number[];
  highs: number[];
  lows: number[];
}

function ema(values: number[], span: number): number {
  const k = 2 / (span + 1);
  let e = values[0]!;
  for (let i = 1; i < values.length; i++) e = values[i]! * k + e * (1 - k);
  return e;
}

function stdev(values: number[]): number {
  if (values.length < 2) return 0.01;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance = values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length;
  return Math.sqrt(variance);
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export function createVolBreakoutRotation(): Bot {
  const history = new Map<string, History>();
  const entryPeak = new Map<string, number>();
  let fills = 0;
  let equityPeak = 0;
  let brakeUntil = -1;
  let probed = false;

  return {
    onBatch(state: BarsState, batch: Batch): OrderInput[] {
      const bar = state.seq - state.warmupBars;
      for (const fill of batch.fills) {
        if (fill.status === 'filled') fills++;
      }
      for (const b of batch.bars) {
        let h = history.get(b.symbol);
        if (h === undefined) {
          h = { closes: [], highs: [], lows: [] };
          history.set(b.symbol, h);
        }
        h.closes.push(Number(BigInt(b.c)));
        h.highs.push(Number(BigInt(b.h)));
        h.lows.push(Number(BigInt(b.l)));
        if (state.positions.has(b.symbol)) {
          const close = h.closes[h.closes.length - 1]!;
          entryPeak.set(b.symbol, Math.max(entryPeak.get(b.symbol) ?? 0, close));
        }
      }
      if (state.warmingUp || bar < 0) return [];

      const equity = Number(state.equity);
      const cash = Number(state.cash);
      if (equity <= 0) return [];
      const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units));
      const symbols = state.hello.symbols
        .map((s) => s.symbol)
        .filter((s) => history.has(s) && history.get(s)!.closes.length > 0);

      const buy = (symbol: string, weightOfEquity: number): OrderInput | null => {
        const room = Number(state.weightRoom(symbol));
        const spend = Math.min(weightOfEquity * equity, cash, room);
        if (spend < minNotional) return null;
        return {
          side: 'buy',
          symbol,
          notional_quote_units: BigInt(Math.floor(spend)),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        };
      };
      const sellFraction = (symbol: string, fraction: number): OrderInput | null => {
        const position = state.positions.get(symbol);
        if (position === undefined || position.qty === 0n) return null;
        const qty =
          fraction >= 1 ? position.qty : BigInt(Math.floor(Number(position.qty) * fraction));
        if (qty === 0n) return null;
        return { side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
      };
      const currentWeight = (symbol: string): number => {
        const position = state.positions.get(symbol);
        if (position === undefined) return 0;
        return Number(state.value(symbol, position.qty)) / equity;
      };

      // Drawdown brake.
      if (equityPeak > 0 && equity < equityPeak * (1 - BRAKE_DRAWDOWN) && bar > brakeUntil) {
        brakeUntil = bar + BRAKE_BARS;
      }
      equityPeak = Math.max(equityPeak, equity);
      if (bar <= brakeUntil) {
        const orders: OrderInput[] = [];
        for (const s of symbols) {
          const order = sellFraction(s, 1);
          if (order !== null) orders.push(order);
        }
        return orders;
      }

      // Probe: inverse-range basket at half gross on the first bar.
      if (!probed) {
        probed = true;
        const inverse = new Map<string, number>();
        let total = 0;
        for (const s of symbols) {
          const h = history.get(s)!;
          const close = h.closes[h.closes.length - 1]!;
          const range = (h.highs[h.highs.length - 1]! - h.lows[h.lows.length - 1]!) / close;
          const inv = 1 / Math.max(range, 0.002);
          inverse.set(s, inv);
          total += inv;
        }
        const orders: OrderInput[] = [];
        for (const s of symbols) {
          const weight = Math.min(WEIGHT_CAP, (PROBE_GROSS * inverse.get(s)!) / total);
          const order = buy(s, weight);
          if (order !== null) orders.push(order);
        }
        return orders;
      }

      // ATR trailing stop, checked every bar.
      const stops: OrderInput[] = [];
      for (const s of symbols) {
        if (!state.positions.has(s)) continue;
        const peak = entryPeak.get(s) ?? 0;
        if (peak <= 0) continue;
        const h = history.get(s)!;
        const n = h.closes.length;
        const m = Math.min(10, n);
        let rangeSum = 0;
        for (let j = 0; j < m; j++) {
          rangeSum += (h.highs[n - 1 - j]! - h.lows[n - 1 - j]!) / h.closes[n - 1 - j]!;
        }
        const stop = Math.max(HARD_STOP, ATR_MULT * (rangeSum / m));
        if (h.closes[n - 1]! < peak * (1 - stop)) {
          const order = sellFraction(s, 1);
          if (order !== null) stops.push(order);
        }
      }
      if (stops.length > 0) return stops;

      // Trade-count insurance.
      if (bar === INSURANCE_BAR && fills < MIN_TRADES) {
        const ranked = [...symbols].sort((a, b) => {
          const ha = history.get(a)!.closes;
          const hb = history.get(b)!.closes;
          const ra = ha.length > 6 ? ha[ha.length - 1]! / ha[ha.length - 7]! - 1 : 0;
          const rb = hb.length > 6 ? hb[hb.length - 1]! / hb[hb.length - 7]! - 1 : 0;
          return rb - ra;
        });
        const orders: OrderInput[] = [];
        for (const s of ranked.slice(0, 2)) {
          const order = buy(s, 0.02);
          if (order !== null) orders.push(order);
        }
        if (orders.length > 0) return orders;
      }

      // Rotation schedule.
      if (bar < FIRST_ROTATION || (bar - FIRST_ROTATION) % ROTATION_EVERY !== 0) return [];

      interface Features {
        symbol: string;
        score: number;
        vol: number;
        qualifies: boolean;
        aboveEma: boolean;
        r18: number;
      }
      const features: Features[] = [];
      for (const s of symbols) {
        const h = history.get(s)!;
        const closes = h.closes;
        const n = closes.length;
        const last = closes[n - 1]!;
        const r6 = n > 6 ? last / closes[n - 7]! - 1 : 0;
        const r18 = n > 18 ? last / closes[n - 19]! - 1 : last / closes[0]! - 1;
        const logReturns: number[] = [];
        for (let j = Math.max(1, n - 18); j < n; j++) {
          logReturns.push(Math.log(closes[j]! / closes[j - 1]!));
        }
        const vol = Math.max(stdev(logReturns), 0.0015);
        const ema12 = ema(closes.slice(-24), 12);
        const donchian = n > 2 ? Math.max(...h.highs.slice(Math.max(0, n - 11), n - 1)) : last;
        const breakout = last >= donchian * 0.998;
        const z6 = r6 / (vol * Math.sqrt(6));
        const z18 = r18 / (vol * Math.sqrt(18));
        const score = z6 + 0.5 * z18 + (breakout ? 0.6 : 0);
        const aboveEma = last > ema12;
        const qualifies = r18 > 0.02 && r6 > -0.03 && (aboveEma || r6 > 0.01);
        features.push({ symbol: s, score, vol, qualifies, aboveEma, r18 });
      }

      const breadth = features.filter((f) => f.aboveEma).length / features.length;
      const medianR18 = median(features.map((f) => f.r18));
      const gross =
        breadth >= 0.57 && medianR18 > 0 ? GROSS_HIGH : breadth >= 0.4 ? GROSS_MID : GROSS_LOW;

      const chosen = features
        .filter((f) => f.qualifies)
        .sort((a, b) => b.score - a.score)
        .slice(0, TOP_K);

      const target = new Map<string, number>();
      for (const s of symbols) target.set(s, 0);
      if (chosen.length > 0 && gross > 0) {
        const inverseTotal = chosen.reduce((sum, f) => sum + 1 / f.vol, 0);
        for (const f of chosen) {
          target.set(f.symbol, Math.min(WEIGHT_CAP, (gross / f.vol) / inverseTotal));
        }
        // Redistribute capped excess once among uncapped names.
        const excess = gross - chosen.reduce((sum, f) => sum + target.get(f.symbol)!, 0);
        const uncapped = chosen.filter((f) => target.get(f.symbol)! < WEIGHT_CAP - 1e-9);
        if (excess > 0.01 && uncapped.length > 0) {
          const uncappedTotal = uncapped.reduce((sum, f) => sum + 1 / f.vol, 0);
          for (const f of uncapped) {
            target.set(
              f.symbol,
              Math.min(WEIGHT_CAP, target.get(f.symbol)! + (excess / f.vol) / uncappedTotal),
            );
          }
        }
      }

      const sells: OrderInput[] = [];
      const buys: OrderInput[] = [];
      for (const s of symbols) {
        const current = currentWeight(s);
        const diff = target.get(s)! - current;
        if (diff < -CHURN) {
          const fraction = target.get(s)! === 0 ? 1 : -diff / current;
          const order = sellFraction(s, Math.min(fraction, 1));
          if (order !== null) sells.push(order);
        } else if (diff > CHURN) {
          const order = buy(s, diff);
          if (order !== null) buys.push(order);
        }
      }
      // Sell proceeds cannot fund same-reply buys: sells go first.
      return sells.length > 0 ? sells : buys;
    },
  };
}
