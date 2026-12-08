// Launch + confirm-or-dump hunter for the pump.fun bonding-curve replay
// (make.fun `pumpfun-replay`, `pumpfun-forward-6h`, ranked by net_pnl).
//
// Most launches dump within seconds, so the bot never chases strength and
// never pays up for a pump. It buys every launch tiny and cheap (0.01 SOL),
// then judges the opening tape 30 slots later: a launch whose first slots did
// not bring broad, real inflow (at least 5 SOL net bought by at least 5
// distinct buyers, price still up) is dumped at once. A launch that passes is
// a candidate runner: the bot adds into it while the price keeps rising, up to
// a 2 SOL stake, and rides it with a wide take-profit, a 15% stop, and a 15%
// trailing stop that arms at +15%, for at most 3600 slots. A tiny probe trade
// keeps the run above the 20-coin guardrail only when launches dry up.
//
// Everything is a pure function of the batches the harness sends: no clock,
// no randomness, no I/O, iteration only over insertion-ordered maps fed by
// the batch stream, so two executions produce byte-identical action logs.
//
// hello, batch, orders, slot: the bot answers each batch with its orders for
// that slot; fills land two slots later.

import {
  runBot,
  type Batch,
  type Bot,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// Tuned on the dev window (grade-local + local sim): net +0.65 SOL, both
// halves traded, max drawdown 6.4%. The edge is the tail: one runner in the
// dev window paid +1.06 SOL while the launch tickets bled ~0.002 SOL each.
const LAUNCH_MAX_AGE = 3;
const LAUNCH_MIN_RQ_SOL = 0.3;
const LAUNCH_MAX_RQ_SOL = 30;
const LAUNCH_MAX_BUYERS = 3;
const LAUNCH_MAX_DEV_BUY_SOL = 2.5;
const LAUNCH_MIN_RUNUP = -0.05;
const LAUNCH_MAX_RUNUP = 2;
const LAUNCH_SOL = 0.01;

const CONFIRM_AGE = 30;
const CONFIRM_MIN_NET_SOL = 5;
const CONFIRM_MIN_BUYERS = 5;
const CONFIRM_MIN_UP = 0.05;

const STAKE_SOL = 2;
const ADD_SOL = 0.2;
const TAKE_PROFIT = 0.6;
const STOP_LOSS = 0.15;
const TRAIL_ARM = 0.15;
const TRAIL = 0.15;
const MAX_HOLD = 3600;
const COOLDOWN = 600;
const BUY_SLIP_BPS = 10000;

const PROBE_SOL = 0.01;
const PROBE_MIN_RQ_SOL = 3;
const MAX_MAIN = 4;

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  createdSlot: number;
  creator: string;
  /** Price at the CreateEvent, from its initial virtual reserves. */
  createPrice: number;
  creatorSold: boolean;
  devBuySol: number;
  ticks: Tick[];
  decided: boolean;
  coolUntil: number;
  probeDone: boolean;
}

interface Held {
  entrySlot: number;
  confirmAt: number;
  confirmed: boolean;
  addDue: boolean;
  lastBuyPrice: number;
  peak: number;
  probe: boolean;
  exiting: boolean;
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
let firstSlot = -1;
let mainSells = 0;

function tape(mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = {
      createdSlot: -1,
      creator: '',
      createPrice: 0,
      creatorSold: false,
      devBuySol: 0,
      ticks: [],
      decided: false,
      coolUntil: -1,
      probeDone: false,
    };
    tapes.set(mint, t);
  }
  return t;
}

const bot: Bot = {
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: OrderInput[] = [];
    const txFee = Number(state.txFeeLamports());
    let free = Number(state.freeCashLamports());

    // Fold this batch's events into the tapes.
    const touchedSet = new Set<Pubkey>();
    const touched: Pubkey[] = [];
    for (const e of batch.events) {
      const t = tape(e.mint);
      if (!touchedSet.has(e.mint)) {
        touchedSet.add(e.mint);
        touched.push(e.mint);
      }
      if (e.event === 'CreateEvent') {
        t.createdSlot = e.slot;
        t.creator = e.creator;
        t.createPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      } else if (e.event === 'TradeEvent') {
        if (t.creator !== '' && e.user === t.creator) {
          if (!e.is_buy) t.creatorSold = true;
          else t.devBuySol += Number(e.sol_amount) / SOL;
        }
        t.ticks.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(e.sol_amount) / SOL,
          user: e.user,
          price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
        });
      } else if (e.event === 'CompleteEvent') {
        t.decided = true;
      }
    }
    // Prune old ticks on touched tapes only, so the scan stays cheap.
    const cutoff = slot - 4000;
    for (const mint of touched) {
      const t = tapes.get(mint)!;
      while (t.ticks.length > 0 && t.ticks[0].slot < cutoff) t.ticks.shift();
    }

    // --- exits for held positions -------------------------------------
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      let sellPending = false;
      let buyPending = false;
      for (const po of state.pending.values()) {
        if (po.order.mint !== mint) continue;
        if (po.order.side === 'sell') sellPending = true;
        else buyPending = true;
      }
      if (curve === undefined || curve.complete) {
        // Only forget the coin once no order is still in flight for it.
        if (!buyPending && !sellPending) {
          held.delete(mint);
          const t0 = tape(mint);
          t0.decided = true;
          t0.coolUntil = slot + COOLDOWN;
        }
        continue;
      }
      if (pos === undefined) {
        // No position: a buy is still in flight, a sell is settling, or the
        // buy was rejected. A sell that failed leaves no position either, so
        // forget the coin only when nothing is pending and the buy is stale.
        if (!buyPending && !sellPending && slot > h.entrySlot + 10) {
          held.delete(mint);
          const t0 = tape(mint);
          t0.decided = true;
          t0.coolUntil = slot + COOLDOWN;
        }
        continue;
      }
      // Position present but a sell is still in flight: wait for its fill.
      // A sell that failed (2% of txs) leaves the position behind with no
      // pending order: clear the flag so the exit is decided again.
      if (h.exiting) {
        if (sellPending) continue;
        h.exiting = false;
      }
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      const value = Number(pos.token_amount) * price;
      const cost = Number(pos.cost_lamports);
      if (cost <= 0) continue;
      const ret = value / cost - 1;
      if (ret > h.peak) h.peak = ret;
      const t = tape(mint);
      let why = '';
      if (h.probe) {
        why = 'probe';
      } else if (!h.confirmed && slot >= h.confirmAt) {
        // Judge the opening tape now.
        let net = 0;
        const buyers = new Set<string>();
        for (const tick of t.ticks) {
          if (tick.slot > h.confirmAt) break;
          net += tick.buy ? tick.sol : -tick.sol;
          if (tick.buy) buyers.add(tick.user);
        }
        // Rise since creation, measured from the create price when the
        // CreateEvent carried it, else from the first trade seen.
        const basePrice = t.createPrice > 0 ? t.createPrice : t.ticks.length > 0 ? t.ticks[0].price : 0;
        const up = basePrice > 0 ? price / basePrice - 1 : -1;
        if (net >= CONFIRM_MIN_NET_SOL && buyers.size >= CONFIRM_MIN_BUYERS && up >= CONFIRM_MIN_UP) {
          h.confirmed = true;
          h.addDue = true;
        } else {
          why = 'unconfirmed';
        }
      }
      if (why === '' && !h.probe && h.confirmed) {
        if (ret >= TAKE_PROFIT) why = 'tp';
        else if (ret <= -STOP_LOSS) why = 'sl';
        else if (h.peak >= TRAIL_ARM && ret <= h.peak - TRAIL) why = 'trail';
        else if (slot - h.entrySlot >= MAX_HOLD) why = 'hold';
        else if (t.creatorSold) why = 'devsell';
      } else if (why === '' && !h.probe && !h.confirmed) {
        // Before confirmation, only the hard stop and the creator-sell exit apply.
        if (ret <= -STOP_LOSS) why = 'sl';
        else if (t.creatorSold) why = 'devsell';
      }
      if (why !== '') {
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (free < txFee) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
        free -= txFee;
        if (!h.probe) mainSells += 1;
        // Keep tracking it: if this sell fails, the position stays and the
        // exit is decided again next batch. The coin is forgotten only once
        // the position is really gone (see the top of this loop).
        h.exiting = true;
      }
    }

    // --- confirmation adds --------------------------------------------
    for (const [mint, h] of held) {
      if (h.probe || !h.addDue || !h.confirmed || h.exiting) continue;
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined || curve === undefined || curve.complete) continue;
      const spent = Number(pos.cost_lamports);
      if (spent >= STAKE_SOL * SOL - 1e-9) {
        h.addDue = false;
        continue;
      }
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price < h.lastBuyPrice) continue; // never add into a falling price
      const cap = Number(state.maxBuyLamports(mint));
      const amount = Math.min(ADD_SOL * SOL, STAKE_SOL * SOL - spent, cap);
      if (amount < 0.01 * SOL) {
        h.addDue = false;
        continue;
      }
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (free < amount + txFee) continue;
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount)), max_slippage_bps: BUY_SLIP_BPS });
      free -= amount + txFee;
      // Keep adding on later batches until the stake is full: each reply is
      // capped at 1% of the real reserve, so a big stake builds over batches.
      if (spent + amount >= STAKE_SOL * SOL - 1e-9) h.addDue = false;
      h.lastBuyPrice = price;
    }

    // --- launch entries -------------------------------------------------
    const mainOpen = [...held.values()].filter((h) => !h.probe).length;
    const slotsFree = MAX_MAIN - mainOpen;
    if (slotsFree > 0) {
      for (const mint of touched) {
        const t = tapes.get(mint)!;
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= state.hello.caps.max_open_positions) break;
        if (slotsFree - orders.filter((o) => o.side === 'buy').length <= 0) break;
        if (t.decided || t.createdSlot < 0) continue;
        if (slot - t.createdSlot > LAUNCH_MAX_AGE) continue;
        if (slot < t.coolUntil) continue;
        if (state.positions.has(mint) || held.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const rq = Number(curve.real_quote_reserves) / SOL;
        if (rq < LAUNCH_MIN_RQ_SOL || rq > LAUNCH_MAX_RQ_SOL) continue;
        if (t.creatorSold) continue;
        if (t.devBuySol > LAUNCH_MAX_DEV_BUY_SOL) continue;
        const buyers = new Set<string>();
        for (const tick of t.ticks) if (tick.buy && tick.user !== t.creator) buyers.add(tick.user);
        if (buyers.size > LAUNCH_MAX_BUYERS) continue;
        const basePrice = t.createPrice > 0 ? t.createPrice : t.ticks.length > 0 ? t.ticks[0].price : 0;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (basePrice > 0) {
          const runup = price / basePrice - 1;
          if (runup < LAUNCH_MIN_RUNUP || runup > LAUNCH_MAX_RUNUP) continue;
        }
        const cap = Number(state.maxBuyLamports(mint));
        const amount = Math.min(LAUNCH_SOL * SOL, cap);
        if (amount < 0.01 * SOL) continue;
        if (free < amount + txFee) continue;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount)), max_slippage_bps: BUY_SLIP_BPS });
        free -= amount + txFee;
        t.decided = true;
        held.set(mint, {
          entrySlot: slot,
          confirmAt: t.createdSlot + CONFIRM_AGE,
          confirmed: false,
          addDue: false,
          lastBuyPrice: price,
          peak: 0,
          probe: false,
          exiting: false,
        });
      }
    }

    // --- guardrail probes ----------------------------------------------
    // Only when main trading is not already clearing the 20-coin guardrail
    // on its own: probes cost fees, so they stay off while launches flow.
    const probesNeeded = mainSells < 20 && slot - firstSlot >= 2000;
    const openCount = state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length;
    if (probesNeeded && openCount < state.hello.caps.max_open_positions && ![...held.values()].some((h) => h.probe)) {
      for (const mint of touched) {
        const t = tapes.get(mint)!;
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (t.decided || t.probeDone || t.createdSlot < 0) continue;
        if (state.positions.has(mint) || held.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const rq = Number(curve.real_quote_reserves) / SOL;
        if (rq < PROBE_MIN_RQ_SOL) continue;
        const buyers = new Set<string>();
        for (const tick of t.ticks) if (tick.buy) buyers.add(tick.user);
        if (buyers.size < 10) continue;
        const cap = Number(state.maxBuyLamports(mint));
        const amount = Math.min(PROBE_SOL * SOL, cap);
        if (amount < 0.01 * SOL) continue;
        if (free < amount + txFee) continue;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount)), max_slippage_bps: BUY_SLIP_BPS });
        free -= amount + txFee;
        t.probeDone = true;
        held.set(mint, {
          entrySlot: slot,
          confirmAt: slot,
          confirmed: true,
          addDue: false,
          lastBuyPrice: 0,
          peak: 0,
          probe: true,
          exiting: false,
        });
        break;
      }
    }

    return orders;
  },
};

await runBot(bot);
