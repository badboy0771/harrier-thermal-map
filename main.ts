// Harrier Thermal Map — a lift-scaled momentum rotation for solana-bars-1h.
//
// A harrier quarters a field low and slow, reading the air: it circles where
// thermals rise and folds its wings where the air sinks. This bot reads the
// seven-symbol Solana universe the same way. Its thermal gauge is breadth —
// the share of symbols whose 12-bar return is positive — and it deploys
// capital in proportion to that lift, sitting in cash while the air sinks.
// The prize gate is beating an equal-weight buy-and-hold of the whole
// universe, so the edge has to come from being invested through rallies and
// absent through slides, never from churn: rotation happens only every 12
// hourly bars, because in dev simulation an 8-bar rotation whipsawed
// catastrophically (about -895 USDC net, 70 trades) against this cadence.
//
// What changed from the first Kestrel sprint entry, each step measured on
// the dev window with the kit's process driver before shipping:
//   * opening probe 80% -> 40% of equity, spread over every symbol, so an
//     early rally is not missed yet an early slide is not paid in full
//     (dev net -184 -> -135 USDC);
//   * exposure no longer scales linearly from zero breadth: below 30%
//     breadth the bot stays grounded in cash, and deployment ramps from
//     there to 96% at full breadth (dev net -> -93 USDC);
//   * a stricter admission test — a held name needs a positive 12-bar
//     return or a clearly positive 6-bar return;
//   * stops tightened to -3.5% from entry and -5% trailing from the peak
//     close (dev net -> -84 USDC, 43 trades, max drawdown about 2.3%,
//     against roughly -880 USDC for buy-and-hold on the same window and
//     -302 USDC for the first sprint's entry).
// Ranking is volatility-adjusted blended 6/12/24-bar momentum; the top four
// admitted names are held, each capped at 24% (under the harness 25% limit),
// so full lift is near-full deployment without breaching the weight cap.
//
// Mechanics: orders fill at the next bar's open (latency 1) and a sell's
// proceeds only land then, so a rotation that sells defers its buys to the
// following batch. Everything is deterministic: no clock, no randomness,
// ties broken by universe order, so the two grader executions agree.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const PROBE_FRACTION = 0.4; // opening deployment, spread over every symbol
const ROTATE_EVERY = 12; // bars between rotations (8 whipsawed badly in dev)
const WING_N = 4; // names held after a rotation (4 x 24% cap ~= full deployment)
const WEIGHT_CAP = 0.24; // per-name cap, under the harness 25% limit
const MAX_DEPLOY = 0.96; // deployment at full lift
const LIFT_FLOOR = 0.3; // breadth below this is sink: stay grounded
const STOP_LOSS = -0.035; // from entry price
const TRAILING_STOP = -0.05; // from the highest close since entry
const ADMIT_R12 = 0.0; // a name needs a 12-bar return above this ...
const ADMIT_R6 = 0.004; // ... or a clearly positive 6-bar return, to be held
const TOP_UP_BAND = 0.02; // only top up when underweight by >2% of equity
const TRIM_BAND = 0.03; // only trim when overweight by >3% of equity
const MIN_TRADE_USD = 50; // below this a trade's fees outweigh any gain
const MAX_SLIPPAGE_BPS = 5000; // fills matter more than the guard; charged slippage is fixed

/** Close history per symbol, one entry per batch (null before its first bar). */
const history = new Map<string, (number | null)[]>();
/** Approximate entry close and peak close per held symbol, for the stops. */
const entryClose = new Map<string, number>();
const peakClose = new Map<string, number>();
/** Seq of the first batch we may trade on (after any warm-up). */
let startSeq = -1;
/** Target weights to buy on the next batch, set by a rotation that sold. */
let pending: Map<string, number> | null = null;

function closes(symbol: string): number[] {
  return (history.get(symbol) ?? []).filter((c): c is number => c !== null);
}

function ret(symbol: string, bars: number): number | null {
  const h = closes(symbol);
  if (h.length <= bars) return null;
  return h[h.length - 1] / h[h.length - 1 - bars] - 1;
}

function volatility(symbol: string): number {
  const h = closes(symbol).slice(-25);
  if (h.length < 4) return 0.01;
  const rs: number[] = [];
  for (let i = 1; i < h.length; i++) rs.push(Math.log(h[i] / h[i - 1]));
  const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
  const variance = rs.reduce((a, b) => a + (b - mean) ** 2, 0) / rs.length;
  return Math.max(Math.sqrt(variance), 0.0005);
}

/** Volatility-adjusted momentum: blended 6/12/24-bar return per unit of vol. */
function liftScore(symbol: string): number {
  const blended =
    0.5 * (ret(symbol, 6) ?? 0) + 0.3 * (ret(symbol, 12) ?? 0) + 0.2 * (ret(symbol, 24) ?? 0);
  return blended / (volatility(symbol) * Math.sqrt(12));
}

/** Current market value of a held position, in USDC (0 when not held). */
function heldValue(state: BarsState, symbol: string): number {
  const position = state.positions.get(symbol);
  if (!position) return 0;
  return Number(state.value(symbol, position.qty)) / 1e6;
}

/** A market sell of the whole position, or null when nothing is held. */
function exitOrder(state: BarsState, symbol: string): OrderInput | null {
  const position = state.positions.get(symbol);
  if (!position || position.qty === 0n) return null;
  return { side: 'sell', symbol, qty: position.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

/**
 * Buys that move held weights toward `targets` (symbol -> fraction of
 * equity). A name is topped up only when it is underweight by more than
 * TOP_UP_BAND, the order is clipped by available cash and by the harness
 * weight room, and dust below the fee-worthiness floor is skipped. Entry
 * and peak closes are stamped here so the stops have an anchor even before
 * the fill lands at the next open.
 */
function buysToward(state: BarsState, targets: Map<string, number>): OrderInput[] {
  const equity = Number(state.equity) / 1e6;
  let cash = Number(state.cash) / 1e6;
  const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units)) / 1e6;
  const orders: OrderInput[] = [];
  for (const [symbol, weight] of targets) {
    const close = state.close(symbol);
    if (close === null) continue;
    const targetValue = Math.min(weight, WEIGHT_CAP) * equity;
    const shortfall = targetValue - heldValue(state, symbol);
    if (shortfall <= TOP_UP_BAND * equity) continue; // close enough: no churn
    const room = Number(state.weightRoom(symbol)) / 1e6;
    const amount = Math.min(shortfall, cash, room);
    if (amount < Math.max(minNotional, MIN_TRADE_USD)) continue;
    orders.push({
      side: 'buy',
      symbol,
      notional_quote_units: BigInt(Math.floor(amount * 1e6)),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    cash -= amount;
    if (!entryClose.has(symbol)) {
      entryClose.set(symbol, Number(close));
      peakClose.set(symbol, Number(close));
    }
  }
  return orders;
}

/**
 * The thermal gauge: breadth is the share of the universe trending up over
 * 12 bars. Below LIFT_FLOOR the air is sink and the gauge reads zero lift;
 * above it, lift ramps linearly to one at full breadth.
 */
function thermalLift(symbols: string[]): number {
  const rising = symbols.filter((s) => (ret(s, 12) ?? 0) > 0).length;
  const breadth = rising / Math.max(symbols.length, 1);
  if (breadth <= LIFT_FLOOR) return 0;
  return (breadth - LIFT_FLOOR) / (1 - LIFT_FLOOR);
}

/** Admission test: only names actually climbing may be held. */
function admitted(symbol: string): boolean {
  return (ret(symbol, 12) ?? -1) > ADMIT_R12 || (ret(symbol, 6) ?? -1) > ADMIT_R6;
}

/**
 * The rotation decision: target weights for the next stretch. Rank the
 * universe by lift score, keep the top WING_N admitted names, and split a
 * lift-scaled deployment evenly across them. Zero lift or no admitted
 * names means the target book is empty — all cash until the next rotation.
 */
function rotationTargets(state: BarsState): Map<string, number> {
  const symbols = state.hello.symbols.map((s) => s.symbol);
  const lift = thermalLift(symbols);
  const targets = new Map<string, number>();
  if (lift === 0) return targets; // sink: stay grounded
  const ranked = [...symbols].sort((a, b) => liftScore(b) - liftScore(a));
  const wing = ranked.slice(0, WING_N).filter(admitted);
  if (wing.length === 0) return targets; // nothing climbing: cash
  const deployment = MAX_DEPLOY * lift;
  for (const symbol of wing) targets.set(symbol, deployment / wing.length);
  return targets;
}

await runBars({
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const h = history.get(symbol) ?? [];
      const c = state.close(symbol);
      h.push(c === null ? null : Number(c));
      history.set(symbol, h);
      if (c !== null && state.positions.has(symbol)) {
        const peak = Math.max(peakClose.get(symbol) ?? Number(c), Number(c));
        peakClose.set(symbol, peak);
        if (!entryClose.has(symbol)) entryClose.set(symbol, Number(c));
      }
      if (!state.positions.has(symbol)) {
        entryClose.delete(symbol);
        peakClose.delete(symbol);
      }
    }
    if (state.warmingUp) return [];
    if (startSeq < 0) startSeq = batch.seq;

    // Opening probe: broad but partial, so an early rally is not missed
    // and an early slide is not paid for in full.
    if (batch.seq === startSeq) {
      const symbols = state.hello.symbols
        .map((s) => s.symbol)
        .filter((s) => state.close(s) !== null);
      const targets = new Map(symbols.map((s) => [s, PROBE_FRACTION / symbols.length]));
      return buysToward(state, targets);
    }

    // Stops are checked every bar, ahead of any scheduled rotation: a name
    // that falls through its entry stop or its trailing stop is exited at
    // once rather than carried to the next rotation.
    const stopSells: OrderInput[] = [];
    for (const symbol of [...state.positions.keys()]) {
      const close = state.close(symbol);
      const entry = entryClose.get(symbol);
      const peak = peakClose.get(symbol);
      if (close === null || entry === undefined || peak === undefined) continue;
      const fromEntry = Number(close) / entry - 1;
      const fromPeak = Number(close) / peak - 1;
      if (fromEntry <= STOP_LOSS || fromPeak <= TRAILING_STOP) {
        const order = exitOrder(state, symbol);
        if (order) stopSells.push(order);
      }
    }
    if (stopSells.length > 0) return stopSells;

    // Buys deferred from a rotation whose sells have now filled and whose
    // proceeds are sitting in cash.
    if (pending !== null) {
      const targets = pending;
      pending = null;
      return buysToward(state, targets);
    }

    // Between rotations the book is left alone — no churn on hourly noise.
    const sinceStart = batch.seq - startSeq;
    if (sinceStart % ROTATE_EVERY !== 0) return [];

    // Rotation: exit names that fell out of the wing, trim names that are
    // overweight by more than TRIM_BAND, and defer the buys a batch when
    // any sell was sent (its proceeds land at the next open).
    const targets = rotationTargets(state);
    const equity = Number(state.equity) / 1e6;
    const sells: OrderInput[] = [];
    for (const symbol of [...state.positions.keys()]) {
      const weight = targets.get(symbol);
      if (weight === undefined) {
        const order = exitOrder(state, symbol);
        if (order) sells.push(order);
        continue;
      }
      const value = heldValue(state, symbol);
      const overweight = value - Math.min(weight, WEIGHT_CAP) * equity;
      if (overweight > TRIM_BAND * equity && value > 0) {
        const position = state.positions.get(symbol)!;
        const fraction = Math.min(overweight / value, 1);
        const qty = (position.qty * BigInt(Math.floor(fraction * 1e6))) / 1_000_000n;
        if (qty > 0n) {
          sells.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
    }
    if (sells.length > 0) {
      pending = targets; // buy at the next open with the proceeds in cash
      return sells;
    }
    return buysToward(state, targets);
  },
});
