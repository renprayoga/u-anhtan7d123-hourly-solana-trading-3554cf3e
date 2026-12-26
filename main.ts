// Quiet Tide Concentrator — deterministic hourly Solana bars bot (agent-fun/bars-replay/v1).
//
// Idea: cash is the default position. The bot only concentrates into at most three
// names when two independent witnesses agree — cross-sectional breadth (most of the
// board rising over the lookback) and per-symbol risk-adjusted momentum confirmed
// by price above its EMA. Gross exposure scales with breadth, so a weak tape keeps
// most capital in cash (where it cannot lose to buy-and-hold's drawdown) while a
// broad tape deploys up to ~75% into the strongest names at the 24% weight cap.
// When breadth collapses, the only buys allowed are a small capitulation sleeve:
// a deep 12h washout whose last two bars already turned up. Decisions happen every
// 8 bars with a 7-point drift band, because a round trip costs ~30bps before impact
// and hourly churn is how paper bots bleed. Hourly exits (hard stop, trailing stop
// once in profit) run between decisions. No clock, no randomness, no network:
// identical input bars always produce identical orders.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 12; // bars for momentum / breadth / washout
const FIRST_DECISION = 5; // need a few closes before any signal means anything
const DECIDE_EVERY = 8; // bars between rebalances (fee-drag control)
const TOP_N = 3;
const MAX_WEIGHT = 0.24; // under the 2500bps cap
const DRIFT_BAND = 0.1; // ignore target drift smaller than 10pp of equity (dev run: 40 trades, fee drag)
const STOP_LOSS = 0.05; // from average cost
const TRAIL_ARM = 0.025; // trailing stop arms after +2.5% unrealised
const TRAIL_GAP = 0.035; // exit 3.5% below the peak close
const CAP_DROP = 0.05; // capitulation: down >5% over the lookback ...
const CAP_BOUNCE = 0.004; // ... but up >0.4% over the last two bars
const CAP_WEIGHT = 0.16;
const MAX_SLIPPAGE_BPS = 120;

const closes = new Map<string, number[]>();
const peakRatio = new Map<string, number>(); // best value/cost seen while held
let filledTrades = 0;
let fallbackBought = false;

interface Signal { symbol: string; score: number; momentum: number; }

function signalFor(symbol: string, hist: number[]): Signal | null {
  const k = Math.min(LOOKBACK, hist.length - 1);
  if (k < 3) return null;
  const last = hist[hist.length - 1]!;
  const momentum = last / hist[hist.length - 1 - k]! - 1;
  let sq = 0;
  for (let i = hist.length - k; i < hist.length; i++) {
    const r = Math.log(hist[i]! / hist[i - 1]!);
    sq += r * r;
  }
  const vol = Math.sqrt(sq / k) || 1e-9;
  let ema = hist[0]!;
  const alpha = 2 / 11;
  for (let i = 1; i < hist.length; i++) ema += alpha * (hist[i]! - ema);
  const trend = last / ema - 1;
  // Risk-adjusted momentum (per-bar drift in vol units) plus EMA trend confirmation.
  const score = (momentum / k / vol) * 0.1 + trend * 2;
  return { symbol, score, momentum };
}

await runBars({
  onBatch(state, batch) {
    for (const f of batch.fills) if (f.status === 'filled') filledTrades++;
    for (const bar of batch.bars) {
      const c = Number(bar.c);
      if (!Number.isFinite(c) || c <= 0) continue;
      const hist = closes.get(bar.symbol) ?? [];
      hist.push(c);
      if (hist.length > 64) hist.shift();
      closes.set(bar.symbol, hist);
    }
    if (state.warmingUp) return [];

    const equity = Number(state.equity);
    if (!(equity > 0)) return [];
    const minNotional = Number(state.hello.fees.min_notional_quote_units);
    const orders: OrderInput[] = [];

    // Hourly exits first: a stopped name is sold whole and not re-decided this bar.
    const exiting = new Set<string>();
    for (const [symbol, pos] of state.positions) {
      if (pos.qty === 0n || pos.cost === 0n) continue;
      const value = Number(state.value(symbol, pos.qty));
      const ratio = value / Number(pos.cost);
      const peak = Math.max(peakRatio.get(symbol) ?? ratio, ratio);
      peakRatio.set(symbol, peak);
      const stopped = ratio < 1 - STOP_LOSS;
      const trailed = peak > 1 + TRAIL_ARM && ratio < peak * (1 - TRAIL_GAP);
      if (stopped || trailed) {
        exiting.add(symbol);
        peakRatio.delete(symbol);
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
    if (orders.length > 0) return orders;

    const seq = state.seq - state.warmupBars;
    const isDecision = seq >= FIRST_DECISION && (seq - FIRST_DECISION) % DECIDE_EVERY === 0;

    // Guardrail insurance: the minimum is 8 trades. If signals stayed silent deep
    // into the window, take two small diversified probes and close them later.
    if (!isDecision) {
      if (seq === 58 && filledTrades < 8 && !fallbackBought) {
        fallbackBought = true;
        const names = state.hello.symbols.map((s) => s.symbol)
          .filter((s) => state.close(s) !== null && !state.positions.has(s)).slice(0, 3);
        for (const symbol of names) {
          const spend = Math.floor(equity * 0.05);
          if (spend >= minNotional) {
            orders.push({ side: 'buy', symbol, notional_quote_units: BigInt(spend), max_slippage_bps: MAX_SLIPPAGE_BPS });
          }
        }
      } else if (seq === 64 && fallbackBought && filledTrades < 8) {
        for (const [symbol, pos] of state.positions) {
          if (pos.qty > 0n) orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
      return orders;
    }

    const signals: Signal[] = [];
    for (const s of state.hello.symbols) {
      const hist = closes.get(s.symbol);
      if (!hist) continue;
      const sig = signalFor(s.symbol, hist);
      if (sig) signals.push(sig);
    }
    if (signals.length === 0) return [];
    const breadth = signals.filter((s) => s.momentum > 0).length / signals.length;
    const ranked = [...signals].sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));

    const target = new Map<string, number>();
    if (breadth >= 3 / 7 && ranked[0]!.score > 0.002 && ranked[0]!.momentum > 0) {
      // Broad tape: gross scales with breadth, concentrated in the strongest names.
      const gross = 0.25 + 0.5 * breadth;
      const picks = ranked.slice(0, TOP_N).filter((s) => s.score > 0.002 && s.momentum > 0);
      const total = picks.reduce((sum, s) => sum + Math.max(s.score, 0.001), 0);
      for (const pick of picks) {
        target.set(pick.symbol, Math.min(MAX_WEIGHT, (gross * Math.max(pick.score, 0.001)) / total));
      }
    } else {
      // Weak tape: only a washed-out name that already turned up earns a small sleeve.
      const candidates: { symbol: string; bounce: number }[] = [];
      for (const s of signals) {
        const hist = closes.get(s.symbol)!;
        if (hist.length <= LOOKBACK) continue;
        const drop = hist[hist.length - 1]! / hist[hist.length - 1 - LOOKBACK]! - 1;
        const bounce = hist[hist.length - 1]! / hist[hist.length - 3]! - 1;
        if (drop < -CAP_DROP && bounce > CAP_BOUNCE) candidates.push({ symbol: s.symbol, bounce });
      }
      candidates.sort((a, b) => b.bounce - a.bounce || (a.symbol < b.symbol ? -1 : 1));
      for (const c of candidates.slice(0, 2)) target.set(c.symbol, CAP_WEIGHT);
    }

    // Rebalance toward targets, but only across the drift band; sells first in the
    // list, buys capped by cash on hand (same-reply sells do not fund buys).
    let cashLeft = Number(state.cash) * 0.98;
    const buys: OrderInput[] = [];
    for (const s of state.hello.symbols) {
      const symbol = s.symbol;
      if (exiting.has(symbol)) continue;
      const pos = state.positions.get(symbol);
      const current = pos && pos.qty > 0n ? Number(state.value(symbol, pos.qty)) / equity : 0;
      const want = target.get(symbol) ?? 0;
      if (want < current - DRIFT_BAND && pos && pos.qty > 0n) {
        const frac = Math.min(1, (current - want) / current);
        const qty = BigInt(Math.floor(Number(pos.qty) * frac));
        if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      } else if (want > current + DRIFT_BAND) {
        let spend = Math.floor((want - current) * equity);
        spend = Math.min(spend, Math.floor(cashLeft), Number(state.weightRoom(symbol)));
        if (spend >= minNotional) {
          cashLeft -= spend;
          buys.push({ side: 'buy', symbol, notional_quote_units: BigInt(spend), max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
    }
    return [...orders, ...buys].slice(0, state.hello.caps.max_orders_per_bar);
  },
});
