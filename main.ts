// Polar Night SOL hourly bot: a long-only bars-replay/v1 strategy.
//
// Shape of the contest this is built for: a short future window of hourly
// bars (about three days), seven Solana symbols, no shorts, a 25% weight
// cap per symbol, roughly 15 bps of fee plus slippage per side, orders
// decided on one bar filling at the next bar's open, at least 8 trades,
// at most 25% drawdown, and a prize only for beating equal-weight
// buy-and-hold. With no warm-up history, the first decision has to be made
// almost blind, so the bot starts invested like buy-and-hold and then tries
// to earn its margin by leaving losers early and recycling that cash only
// into demonstrated strength:
//
//   1. First tradable batch: buy every priced symbol with an equal slice
//      of cash. In a rising window this tracks buy-and-hold from bar one
//      instead of donating the first half day to a lookback.
//   2. Every bar: exit a position that is down 2.8% from its average cost,
//      or that has fallen 3.2% from its peak close since entry after being
//      at least 1% in profit (a trailing stop). Hourly volatility in this
//      universe is roughly 0.6-1.1%, so these stops sit near three hourly
//      sigmas: wide enough to ignore ordinary noise, tight enough to cut
//      a position before a bad day compounds.
//   3. Every sixth bar: re-enter stopped-out symbols only on real strength
//      (12-bar momentum plus half the 4-bar momentum above +1.5%, at least
//      8 bars after the exit, and only while fewer than four symbols are
//      held, so re-entries concentrate instead of re-diversifying into
//      weakness). Cash left over tops up held winners (12-bar momentum
//      above +1.5%) toward a 21% weight, under the 25% cap.
//   4. A guardrail keeper: if fills are still under ten by bar 24 and
//      every twelfth bar after, sell the weakest held position, so a quiet
//      window cannot fail the minimum-trades rule.
//
// The protocol shim below is written for this entry: it reads the hello,
// batch and done lines on stdin and answers each batch with exactly one
// reply line of orders on stdout. It is deterministic (no clock, no
// randomness, no environment, no network) so the two grading runs produce
// identical action logs.

import { createInterface } from 'node:readline';

// ---- strategy constants (few, round, chosen for robustness, not fitted) ----
const STOP_FROM_COST = 0.028; // exit when down this much from average cost
const TRAIL_FROM_PEAK = 0.032; // exit when down this much from the peak close
const TRAIL_ARM_PROFIT = 0.01; // trailing stop arms after this much profit
const MIN_HOLD_BARS = 2; // never stop out on the entry bar's own noise
const REBALANCE_EVERY = 6; // bars between re-entry / top-up checks
const MOMENTUM_LONG = 12; // bars in the main momentum lookback
const MOMENTUM_SHORT = 4; // bars in the confirming momentum lookback
const REENTRY_MIN_SCORE = 0.015; // required momentum score to re-enter
const TOPUP_MIN_MOMENTUM = 0.015; // required 12-bar momentum to top up
const TOPUP_TARGET_WEIGHT = 0.21; // top winners up toward this weight
const REENTRY_MAX_HELD = 4; // re-enter only while holding fewer than this
const REENTRY_SIZE = 0.19; // re-entry slice as a share of equity
const EXIT_COOLDOWN_BARS = 8; // bars to wait after an exit before re-entry
const MAX_BUY_WEIGHT = 0.24; // stay safely under the 25% weight cap
const BUY_SLIPPAGE_BPS = 1000; // generous: gaps should not strand the plan
const SELL_SLIPPAGE_BPS = 2000; // exits matter more than a few bps

// ---- wire types for agent-fun/bars-replay/v1 ----
interface HelloSymbol {
  symbol: string;
  price_scale: number;
  qty_scale: number;
}
interface Hello {
  type: 'hello';
  symbols: HelloSymbol[];
  capital: { quote_scale: number; quote_units: string };
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number };
  fees: { min_notional_quote_units: string };
  warmup_bars?: number;
}
interface Bar {
  symbol: string;
  c: string;
}
interface Fill {
  status: string;
}
interface Batch {
  type: 'batch';
  seq: number;
  bars: Bar[];
  fills: Fill[];
  account: {
    cash_quote_units: string;
    equity_quote_units: string;
    positions: { symbol: string; qty: string; cost_quote_units: string }[];
  };
}
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

// ---- state kept between batches ----
let hello: Hello | null = null;
let warmupBars = 0;
let started = false; // the opening equal-weight buys have been sent
let orderCounter = 0;
let filledTrades = 0; // fills the harness has reported back
const closes = new Map<string, number[]>(); // close history per symbol
const latestClose = new Map<string, number>();
const entryBar = new Map<string, number>(); // batch a position first appeared
const peakClose = new Map<string, number>(); // highest close since entry
const lastExitBar = new Map<string, number>(); // batch a position vanished
let heldBefore = new Set<string>();

function meta(symbol: string): HelloSymbol | undefined {
  return hello?.symbols.find((s) => s.symbol === symbol);
}

/** Momentum over the last `bars` closes: last close vs the close that far back. */
function momentum(symbol: string, bars: number): number {
  const history = closes.get(symbol) ?? [];
  if (history.length < 2) return 0;
  const now = history[history.length - 1]!;
  const then = history[Math.max(0, history.length - 1 - bars)]!;
  return then > 0 ? now / then - 1 : 0;
}

/** Blended strength score used to rank re-entry candidates. */
function strength(symbol: string): number {
  return momentum(symbol, MOMENTUM_LONG) + 0.5 * momentum(symbol, MOMENTUM_SHORT);
}

function decide(batch: Batch): Order[] {
  if (hello === null) return [];
  const quoteScale = 10 ** hello.capital.quote_scale;
  const cash = Number(BigInt(batch.account.cash_quote_units)) / quoteScale;
  const equity = Number(BigInt(batch.account.equity_quote_units)) / quoteScale;
  const minNotional = Number(BigInt(hello.fees.min_notional_quote_units)) / quoteScale;
  const tradableSeq = batch.seq - warmupBars;

  // Record this batch's bars before deciding anything on them.
  for (const bar of batch.bars) {
    const m = meta(bar.symbol);
    if (m === undefined) continue;
    const price = Number(BigInt(bar.c)) / 10 ** m.price_scale;
    if (!(price > 0)) continue;
    latestClose.set(bar.symbol, price);
    const history = closes.get(bar.symbol) ?? [];
    history.push(price);
    closes.set(bar.symbol, history);
  }
  for (const fill of batch.fills) if (fill.status === 'filled') filledTrades += 1;

  // Track entries, peaks and exits from the account snapshot.
  const positions = new Map<string, { qtyRaw: bigint; qty: number; costPrice: number; value: number }>();
  for (const p of batch.account.positions) {
    const m = meta(p.symbol);
    const price = latestClose.get(p.symbol);
    if (m === undefined || price === undefined) continue;
    const qty = Number(BigInt(p.qty)) / 10 ** m.qty_scale;
    const cost = Number(BigInt(p.cost_quote_units)) / quoteScale;
    positions.set(p.symbol, {
      qtyRaw: BigInt(p.qty),
      qty,
      costPrice: qty > 0 ? cost / qty : price,
      value: qty * price,
    });
    if (!heldBefore.has(p.symbol)) {
      entryBar.set(p.symbol, batch.seq);
      peakClose.set(p.symbol, price);
    } else {
      peakClose.set(p.symbol, Math.max(peakClose.get(p.symbol) ?? price, price));
    }
  }
  for (const symbol of heldBefore) {
    if (!positions.has(symbol)) lastExitBar.set(symbol, batch.seq);
  }
  heldBefore = new Set(positions.keys());

  if (tradableSeq < 0) return []; // warm-up bar: orders would be rejected

  const orders: Order[] = [];
  let plannedSpend = 0; // sells in this reply never fund its buys
  const nextId = () => `o${++orderCounter}`;

  const buy = (symbol: string, usdc: number): boolean => {
    const heldValue = positions.get(symbol)?.value ?? 0;
    const room = Math.max(0, MAX_BUY_WEIGHT * equity - heldValue);
    const spend = Math.min(usdc, cash - plannedSpend, room);
    if (spend < Math.max(minNotional, 1) || latestClose.get(symbol) === undefined) return false;
    plannedSpend += spend;
    orders.push({
      side: 'buy',
      client_id: nextId(),
      symbol,
      notional_quote_units: String(Math.floor(spend * quoteScale)),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    return true;
  };

  const sellAll = (symbol: string): boolean => {
    const position = positions.get(symbol);
    if (position === undefined || position.qtyRaw <= 0n) return false;
    orders.push({
      side: 'sell',
      client_id: nextId(),
      symbol,
      qty: position.qtyRaw.toString(),
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    });
    return true;
  };

  // 1. Opening: equal slices of every priced symbol, like buy-and-hold.
  if (!started) {
    const priced = hello.symbols.map((s) => s.symbol).filter((s) => latestClose.has(s));
    if (priced.length === 0) return [];
    started = true;
    const slice = cash / priced.length;
    for (const symbol of priced) buy(symbol, slice);
    return orders.slice(0, hello.caps.max_orders_per_bar);
  }

  // 2. Stops, checked on every bar.
  const selling = new Set<string>();
  for (const [symbol, position] of positions) {
    const price = latestClose.get(symbol)!;
    const age = batch.seq - (entryBar.get(symbol) ?? batch.seq);
    if (age < MIN_HOLD_BARS) continue;
    const peak = peakClose.get(symbol) ?? price;
    const stoppedOut = price < position.costPrice * (1 - STOP_FROM_COST);
    const trailedOut = peak > position.costPrice * (1 + TRAIL_ARM_PROFIT) && price < peak * (1 - TRAIL_FROM_PEAK);
    if ((stoppedOut || trailedOut) && sellAll(symbol)) selling.add(symbol);
  }

  // 3. Re-entries and winner top-ups on the rebalance cadence.
  if (tradableSeq % REBALANCE_EVERY === 0 && tradableSeq > 0) {
    const held = [...positions.keys()].filter((s) => !selling.has(s));
    const candidates = hello.symbols
      .map((s) => s.symbol)
      .filter((s) => !held.includes(s) && latestClose.has(s))
      .filter((s) => batch.seq - (lastExitBar.get(s) ?? -EXIT_COOLDOWN_BARS) >= EXIT_COOLDOWN_BARS)
      .sort((a, b) => strength(b) - strength(a) || (a < b ? -1 : 1));
    const slots = Math.max(0, REENTRY_MAX_HELD - held.length);
    for (const symbol of candidates.slice(0, slots)) {
      if (strength(symbol) > REENTRY_MIN_SCORE && cash - plannedSpend > 0.02 * equity) {
        buy(symbol, Math.min((cash - plannedSpend) * 0.85, REENTRY_SIZE * equity));
      }
    }
    // Top up held winners toward the target weight with leftover cash.
    const winners = held
      .filter((s) => momentum(s, MOMENTUM_LONG) > TOPUP_MIN_MOMENTUM)
      .sort((a, b) => momentum(b, MOMENTUM_LONG) - momentum(a, MOMENTUM_LONG) || (a < b ? -1 : 1));
    for (const symbol of winners) {
      const weight = (positions.get(symbol)?.value ?? 0) / equity;
      if (weight >= TOPUP_TARGET_WEIGHT) continue;
      const amount = Math.min((cash - plannedSpend) * 0.8, (TOPUP_TARGET_WEIGHT - weight) * equity);
      if (amount > 0.015 * equity) buy(symbol, amount);
    }
  }

  // 4. Minimum-trades keeper: shed the weakest holding on a slow window.
  if (tradableSeq >= 24 && tradableSeq % 12 === 0 && filledTrades + orders.length < 10 && positions.size > 0) {
    const weakest = [...positions.entries()]
      .filter(([s]) => !selling.has(s))
      .sort((a, b) => latestClose.get(a[0])! / a[1].costPrice - latestClose.get(b[0])! / b[1].costPrice)[0];
    if (weakest !== undefined) sellAll(weakest[0]);
  }

  return orders.slice(0, hello.caps.max_orders_per_bar);
}

// ---- line protocol loop: one reply per batch, stdout carries replies only ----
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  if (line.trim() === '') continue;
  const message = JSON.parse(line) as { type?: string };
  if (message.type === 'hello') {
    hello = message as Hello;
    warmupBars = hello.warmup_bars ?? 0;
  } else if (message.type === 'batch') {
    const batch = message as Batch;
    const orders = decide(batch);
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
  } else if (message.type === 'done') {
    break;
  }
}
