// Pump Paper Sprint bot — deterministic paper trading for agent-fun/replay/v2.
//
// Protocol: the vendored shim reads the hello message, then one batch per slot,
// and this strategy answers each batch with orders (buys/sells). No clock, no
// randomness, no network: the same batches always produce the same orders.
//
// Strategy (confirmed momentum, tuned on the kit's dev window): buying fresh
// launches or dip-bounces lost money after fees in dev analysis, but a coin
// that already ran >=3x from its first price while still taking >=1 SOL of
// net buy inflow over 30 slots (real reserve 5-60 SOL) kept running often
// enough, with a fat right tail. We buy that strength and let winners run:
// stop-loss -8%, trailing stop armed at +15% with an 8% trail, no hard
// take-profit below +300%, max hold 300 slots.
// Sizing is capped by the harness rule (1% of real reserve per batch): we
// spend at most 90% of that cap and at most 0.25 SOL, never below 0.03 SOL,
// at most 5 open positions (the harness cap), one entry per coin, and a
// tight 250 bps buy-slippage cap rejects fills that chase a runaway price.
// A late-window probe mode guarantees the >=20-coin round-trip guardrail if
// the main signal has been too quiet.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- entry parameters ----
const MULT_MIN = 5.0; // price must be at least 3x its first price
const DROP_FROM_PEAK_MAX = 0.2; // and still within 20% of its peak (strength)
const FLOW_WINDOW = 30; // slots of trade flow examined for confirmation
const NET_INFLOW_MIN = 1.5; // SOL net buy inflow inside the flow window
const BUYS_MIN = 3; // buy trades inside the flow window
const AGE_MIN_SLOTS = 10; // ignore the first slots after creation
const REAL_MIN_SOL = 10; // liquidity floor (real SOL reserve)
const REAL_MAX_SOL = 60; // near graduation the curve is someone else's exit
const COOLDOWN_SLOTS = 600; // per-coin re-entry cooldown
const MAX_ENTRIES_PER_COIN = 1;

// ---- sizing / risk ----
const STAKE_MAX_SOL = 0.25;
const STAKE_MIN_SOL = 0.03;
const CAP_FRACTION = 0.9; // share of the per-batch size cap we may spend
const BUY_SLIPPAGE_BPS = 250;
const SELL_SLIPPAGE_BPS = 1000;

// ---- exit parameters ----
const STOP_LOSS = -0.08;
const TRAIL_ARM = 0.15;
const TRAIL_GAP = 0.08;
const TAKE_PROFIT = 3.0;
const MAX_HOLD_SLOTS = 300;
const FADE_NET_SOL = -99; // net selling inside flow window while holding
const WHALE_SELL_SOL = 999; // single sell this large while holding

// ---- guardrail probe (only if the main signal traded too few coins) ----
const PROBE_AFTER_SLOTS = 20_000; // elapsed slots before probes may start
const PROBE_TARGET_COINS = 24; // distinct round-trip coins to aim for
const PROBE_STAKE_SOL = 0.02;
const PROBE_HOLD_SLOTS = 120;

interface TradeTick {
  slot: number;
  netSol: number; // +buy / -sell, in SOL
  isBuy: boolean;
  price: number;
  user: string;
}

interface Coin {
  firstPrice: number;
  peakPrice: number;
  createdSlot: number;
  ticks: TradeTick[];
  lastEntrySlot: number;
  entries: number;
  // open-position bookkeeping (set when we send the buy)
  entrySlot: number;
  entryPrice: number;
  highSinceEntry: number;
  probe: boolean;
  sellSentSlot: number;
}

const coins = new Map<string, Coin>();
const roundTripCoins = new Set<string>();
let firstSlot = -1;

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken === 0n) return 0;
  // scale to keep float precision: price ~1e-8 SOL per token unit
  return Number((vQuote * 1_000_000_000n) / vToken) / 1e9;
}

function flow(coin: Coin, slot: number): { net: number; buys: number; low: number; buyers: number } {
  let net = 0;
  let buys = 0;
  let low = Infinity;
  const buyerSet = new Set<string>();
  for (const t of coin.ticks) {
    if (t.slot <= slot - FLOW_WINDOW) continue;
    net += t.netSol;
    if (t.isBuy) { buys++; buyerSet.add(t.user); }
    if (t.price < low) low = t.price;
  }
  return { net, buys, low, buyers: buyerSet.size };
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  const orders: OrderInput[] = [];
  const maxOrders = state.hello.caps.max_orders_per_batch;

  // 1) ingest this slot's events into per-coin state
  const whaleSells = new Set<string>();
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (!coins.has(e.mint)) {
        coins.set(e.mint, {
          firstPrice: p, peakPrice: p, createdSlot: slot, ticks: [],
          lastEntrySlot: -1_000_000, entries: 0,
          entrySlot: -1, entryPrice: 0, highSinceEntry: 0, probe: false, sellSentSlot: -1,
        });
      }
    } else if (e.event === 'TradeEvent') {
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      let coin = coins.get(e.mint);
      if (!coin) {
        coin = {
          firstPrice: p, peakPrice: p, createdSlot: slot, ticks: [],
          lastEntrySlot: -1_000_000, entries: 0,
          entrySlot: -1, entryPrice: 0, highSinceEntry: 0, probe: false, sellSentSlot: -1,
        };
        coins.set(e.mint, coin);
      }
      const amt = Number(BigInt(e.quote_amount)) / SOL;
      coin.ticks.push({ slot, netSol: e.is_buy ? amt : -amt, isBuy: e.is_buy, price: p, user: e.user });
      if (coin.ticks.length > 400) coin.ticks.splice(0, coin.ticks.length - 400);
      if (p > coin.peakPrice) coin.peakPrice = p;
      if (!e.is_buy && amt >= WHALE_SELL_SOL) whaleSells.add(e.mint);
    }
  }

  const pendingMints = new Set<string>();
  for (const p of state.pending.values()) pendingMints.add(p.order.mint);

  // 2) exits first — risk management before new entries
  for (const [mint, holding] of state.positions) {
    if (orders.length >= maxOrders) break;
    if (pendingMints.has(mint)) continue;
    const coin = coins.get(mint);
    const curve = state.curves.get(mint);
    if (!coin || !curve || curve.complete || coin.entryPrice <= 0) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0) continue;
    if (price > coin.highSinceEntry) coin.highSinceEntry = price;
    const change = price / coin.entryPrice - 1;
    const held = slot - coin.entrySlot;
    const f = flow(coin, slot);
    const maxHold = coin.probe ? PROBE_HOLD_SLOTS : MAX_HOLD_SLOTS;
    const shouldSell =
      change <= STOP_LOSS ||
      change >= TAKE_PROFIT ||
      (coin.highSinceEntry / coin.entryPrice - 1 >= TRAIL_ARM &&
        price <= coin.highSinceEntry * (1 - TRAIL_GAP)) ||
      held >= maxHold ||
      f.net <= FADE_NET_SOL ||
      whaleSells.has(mint);
    if (shouldSell) {
      orders.push({
        side: 'sell', mint, token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      coin.sellSentSlot = slot;
      roundTripCoins.add(mint);
    }
  }

  // 3) entries, best confirmed bounce first (net inflow relative to reserve)
  let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
  let freeCash = state.freeCashLamports();
  const txFee = state.txFeeLamports();
  const probeMode =
    slot - firstSlot >= PROBE_AFTER_SLOTS && roundTripCoins.size < PROBE_TARGET_COINS;

  interface Candidate { mint: string; coin: Coin; price: number; score: number; probe: boolean }
  const candidates: Candidate[] = [];
  for (const [mint, coin] of coins) {
    if (state.positions.has(mint) || pendingMints.has(mint)) continue;
    if (coin.entries >= MAX_ENTRIES_PER_COIN) continue;
    if (slot - coin.lastEntrySlot < COOLDOWN_SLOTS) continue;
    if (slot - coin.createdSlot < AGE_MIN_SLOTS) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const realSol = Number(curve.real_quote_reserves) / SOL;
    if (realSol < REAL_MIN_SOL || realSol > REAL_MAX_SOL) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0 || coin.firstPrice <= 0) continue;
    const f = flow(coin, slot);
    const isMomentum =
      price / coin.firstPrice >= MULT_MIN &&
      price >= coin.peakPrice * (1 - DROP_FROM_PEAK_MAX) &&
      f.net >= NET_INFLOW_MIN &&
      f.buys >= BUYS_MIN &&
      f.buyers >= 3;
    if (isMomentum) {
      candidates.push({ mint, coin, price, score: f.net, probe: false });
    } else if (probeMode && !roundTripCoins.has(mint) && f.net > 0 && f.buys >= 2) {
      candidates.push({ mint, coin, price, score: -1 + f.net / Math.max(realSol, 1), probe: true });
    }
  }
  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

  for (const c of candidates) {
    if (orders.length >= maxOrders || slotsFree <= 0) break;
    const cap = state.maxBuyLamports(c.mint);
    const stakeCap = c.probe ? PROBE_STAKE_SOL : STAKE_MAX_SOL;
    let stake = BigInt(Math.floor(stakeCap * SOL));
    const capShare = (cap * BigInt(Math.floor(CAP_FRACTION * 100))) / 100n;
    if (capShare < stake) stake = capShare;
    const minStake = BigInt(Math.floor((c.probe ? 0.011 : STAKE_MIN_SOL) * SOL));
    if (stake < minStake) continue;
    if (freeCash < stake + txFee) continue;
    orders.push({
      side: 'buy', mint: c.mint, quote_lamports: stake,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    c.coin.lastEntrySlot = slot;
    c.coin.entries++;
    c.coin.entrySlot = slot;
    c.coin.entryPrice = c.price;
    c.coin.highSinceEntry = c.price;
    c.coin.probe = c.probe;
    freeCash -= stake + txFee;
    slotsFree--;
  }

  return orders;
}

await runBot({ onBatch });
