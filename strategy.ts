// Six-hour pump.fun paper-trading sprint: a selective flow scalp, written fresh.
//
// The idea in one paragraph: almost every pump.fun launch spikes in its first seconds
// and then bleeds out, so this bot refuses to chase the spike. It waits until a curve
// is a little older, checks that real buyers — only a handful of them — are still
// putting SOL in, that the creator is not dumping, and that the price is holding near
// its recent high, and only then takes a small, fixed-size bite. Every bite is managed
// the same way: bank the whole thing at +15%, cut it at -8%, never nurse a flat
// position past ten slots, and walk away the moment the creator sells. A slow trickle
// of tiny probes keeps the coin count above the pace the guardrails demand.
//
// Everything here is deterministic: no clock, no environment, no randomness. The only
// inputs are the batches the harness replays, so the two grading executions agree.

import {
  LAMPORTS_PER_SOL,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------------------
// Tunables
// ---------------------------------------------------------------------------

export interface ScalpSettings {
  /** Youngest age, in slots, at which a curve may be bought. */
  minAgeSlots: number;
  /** Oldest age, in slots, at which a curve may be bought. */
  maxAgeSlots: number;
  /** Real SOL reserves a curve must hold to be tradable, [low, high]. */
  reserveSolRange: [number, number];
  /** Window, in slots, over which fresh flow is measured. */
  flowWindowSlots: number;
  /** Minimum net buying (buys minus sells), in SOL, inside the flow window. */
  minNetFlowSol: number;
  /** Most distinct wallets allowed to have bought the curve, ever. */
  maxBuyers: number;
  /** Most SOL the creator may have bought before the bot walks away. */
  maxCreatorBuySol: number;
  /** Window, in slots, for the recent price high. */
  highWindowSlots: number;
  /** Price must still be at least this fraction of the recent high. */
  minHighFraction: number;
  /** Price must be at most this many times the launch price. */
  maxLaunchMultiple: number;
  /** SOL spent on a normal entry. */
  stakeSol: number;
  /** SOL spent on a pace-keeping probe. */
  probeSol: number;
  /** Smallest buy worth sending (a round trip needs at least 0.01 SOL). */
  minBuySol: number;
  /** Gain at which the whole position is banked. */
  takeProfit: number;
  /** Loss at which the whole position is cut. */
  stopLoss: number;
  /** Slots a position may be held while it is not clearly winning. */
  holdLimitSlots: number;
  /** Gain above which the hold limit no longer applies. */
  holdWaiverGain: number;
  /** Slots after which a position is closed as stale, whatever it did. */
  staleSlots: number;
  /** Coins the bot aims to have touched by the end of the window. */
  paceCoinTarget: number;
  /**
   * Slots in the window the pace is prorated over. The dev dataset spans
   * 403,213 slots over 24 hours, so a 6-hour window is about 100,800 slots
   * in this numbering — not 54,000, which assumed 0.4 s slots.
   */
  windowSlots: number;
  /** Slippage tolerance on every order, in basis points. */
  maxSlippageBps: number;
  /** Most entries to open in a single batch. */
  maxEntriesPerBatch: number;
}

export const SCALP_SETTINGS: ScalpSettings = {
  minAgeSlots: 15,
  maxAgeSlots: 600,
  reserveSolRange: [0.5, 30],
  flowWindowSlots: 15,
  minNetFlowSol: 0.1,
  maxBuyers: 3,
  maxCreatorBuySol: 2,
  highWindowSlots: 60,
  minHighFraction: 0.92,
  maxLaunchMultiple: 5,
  stakeSol: 0.08,
  probeSol: 0.01,
  minBuySol: 0.01,
  takeProfit: 0.15,
  stopLoss: -0.08,
  holdLimitSlots: 10,
  holdWaiverGain: 0.05,
  staleSlots: 300,
  paceCoinTarget: 24,
  windowSlots: 100800,
  maxSlippageBps: 500,
  maxEntriesPerBatch: 8,
};

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** Lamports as SOL, for human-scale comparisons. */
function toSol(lamports: bigint): number {
  return Number(lamports) / Number(LAMPORTS_PER_SOL);
}

/** SOL as lamports, rounded to the nearest lamport. */
function toLamports(sol: number): bigint {
  return BigInt(Math.round(sol * Number(LAMPORTS_PER_SOL)));
}

/** SOL per token from a curve's virtual reserves; NaN when there is no price. */
function priceFromReserves(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return Number.NaN;
  return Number(virtualQuote) / Number(virtualToken);
}

// ---------------------------------------------------------------------------
// Per-curve tape: everything the bot remembers about one mint
// ---------------------------------------------------------------------------

interface FlowTick {
  slot: number;
  /** Signed lamports: buys positive, sells negative. */
  lamports: bigint;
}

interface PriceTick {
  slot: number;
  price: number;
}

interface CurveTape {
  mint: Pubkey;
  /** Slot of the CreateEvent, null when the curve predates the window. */
  createdSlot: number | null;
  /** Curve creator, null when no CreateEvent was seen. */
  creator: Pubkey | null;
  /** SOL per token at creation; NaN when unknown. */
  launchPrice: number;
  /** Wallets that have ever bought this curve. */
  buyers: Set<Pubkey>;
  /** Lamports the creator has spent buying their own curve. */
  creatorSpent: bigint;
  /** True once the creator has sold any amount. */
  creatorExited: boolean;
  /** Signed flow ticks, newest last. */
  flow: FlowTick[];
  /** Post-trade price samples, newest last. */
  peaks: PriceTick[];
  /** True when the curve's latest trade was a buy. */
  latestTradeWasBuy: boolean;
  /** Slot of the latest activity seen on this curve. */
  seenSlot: number;
  /** True once a CompleteEvent arrived: the curve is done trading. */
  complete: boolean;
}

interface OpenPosition {
  mint: Pubkey;
  /** SOL per token at the moment the buy was decided. */
  entryPrice: number;
  /** Slot the buy was decided on. */
  openedSlot: number;
}

/** Spend the bot has promised in this batch but the harness has not seen yet. */
interface SpendPlan {
  reserved: bigint;
}

// ---------------------------------------------------------------------------
// The bot
// ---------------------------------------------------------------------------

export class FlowScalper {
  private readonly settings: ScalpSettings;
  private readonly tapes = new Map<Pubkey, CurveTape>();
  private readonly open = new Map<Pubkey, OpenPosition>();
  /** Buys sent but not yet confirmed by a fill, keyed by the client id sent. */
  private readonly awaiting = new Map<string, OpenPosition>();
  /** Coins the bot has ever held: entries never revisit one. */
  private readonly touched = new Set<Pubkey>();
  private firstSlot = -1;

  constructor(settings: ScalpSettings = SCALP_SETTINGS) {
    this.settings = settings;
  }

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (this.firstSlot < 0) this.firstSlot = batch.slot;
    this.settleFills(batch);
    this.ingest(batch);
    this.reconcile(state);
    this.prune(batch.slot);
    const spend: SpendPlan = { reserved: 0n };
    const orders: OrderInput[] = [];
    orders.push(...this.planExits(state, batch.slot));
    orders.push(...this.planEntries(state, batch.slot, orders.length, spend));
    orders.push(...this.planProbe(state, batch, orders.length, spend));
    return orders;
  }

  // -- bookkeeping -----------------------------------------------------------

  /** Fold this batch's fills into the position book. */
  private settleFills(batch: Batch): void {
    for (const fill of batch.fills) {
      const pending = this.awaiting.get(fill.client_id);
      if (pending !== undefined) {
        this.awaiting.delete(fill.client_id);
        if (fill.status === 'filled') {
          this.open.set(fill.mint, pending);
          this.touched.add(fill.mint);
        }
        continue;
      }
      // Any filled sell — ours, or the harness flattening a finished curve —
      // closes the position record.
      if (fill.side === 'sell' && fill.status === 'filled') this.open.delete(fill.mint);
    }
  }

  /** Keep the position book honest against what the account actually holds. */
  private reconcile(state: BotState): void {
    for (const mint of [...this.open.keys()]) {
      if (!state.positions.has(mint) && !this.sellPending(state, mint)) this.open.delete(mint);
    }
    for (const mint of state.positions.keys()) {
      if (this.open.has(mint) || this.buyPending(state, mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined) continue;
      const price = priceFromReserves(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (Number.isFinite(price)) {
        this.open.set(mint, { mint, entryPrice: price, openedSlot: state.slot });
      }
    }
  }

  /** Record one chain event on its curve's tape. */
  private ingest(batch: Batch): void {
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        const tape = this.tapeFor(event.mint);
        tape.createdSlot = event.slot;
        tape.creator = event.creator;
        tape.launchPrice = priceFromReserves(
          BigInt(event.virtual_quote_reserves),
          BigInt(event.virtual_token_reserves),
        );
        tape.seenSlot = event.slot;
      } else if (event.event === 'TradeEvent') {
        const tape = this.tapeFor(event.mint);
        tape.seenSlot = event.slot;
        const amount = BigInt(event.sol_amount);
        tape.flow.push({ slot: event.slot, lamports: event.is_buy ? amount : -amount });
        const price = priceFromReserves(
          BigInt(event.virtual_quote_reserves),
          BigInt(event.virtual_token_reserves),
        );
        if (Number.isFinite(price)) tape.peaks.push({ slot: event.slot, price });
        if (event.is_buy) {
          tape.buyers.add(event.user);
          if (tape.creator !== null && event.user === tape.creator) tape.creatorSpent += amount;
        } else if (tape.creator !== null && event.user === tape.creator) {
          tape.creatorExited = true;
        }
        tape.latestTradeWasBuy = event.is_buy;
      } else {
        const tape = this.tapes.get(event.mint);
        if (tape !== undefined) tape.complete = true;
      }
    }
  }

  /** Drop tapes that can no longer produce an entry, and trim the kept ones. */
  private prune(nowSlot: number): void {
    const s = this.settings;
    const horizon = s.maxAgeSlots + 60;
    for (const [mint, tape] of this.tapes) {
      const tooOld =
        (tape.createdSlot !== null && nowSlot - tape.createdSlot > horizon) ||
        nowSlot - tape.seenSlot > horizon;
      if (tooOld && !this.open.has(mint)) {
        this.tapes.delete(mint);
        continue;
      }
      const flowCutoff = nowSlot - s.flowWindowSlots;
      tape.flow = tape.flow.filter((tick) => tick.slot > flowCutoff);
      const peakCutoff = nowSlot - s.highWindowSlots;
      tape.peaks = tape.peaks.filter((tick) => tick.slot > peakCutoff);
    }
  }

  private tapeFor(mint: Pubkey): CurveTape {
    let tape = this.tapes.get(mint);
    if (tape === undefined) {
      tape = {
        mint,
        createdSlot: null,
        creator: null,
        launchPrice: Number.NaN,
        buyers: new Set(),
        creatorSpent: 0n,
        creatorExited: false,
        flow: [],
        peaks: [],
        latestTradeWasBuy: false,
        seenSlot: -1,
        complete: false,
      };
      this.tapes.set(mint, tape);
    }
    return tape;
  }

  private sellPending(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === 'sell') return true;
    }
    return false;
  }

  private buyPending(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === 'buy') return true;
    }
    return false;
  }

  // -- exits -----------------------------------------------------------------

  /**
   * Why a position should be closed right now, or null when it should be kept.
   * Each rule is checked on its own so the reason stays visible in one place.
   */
  private exitReason(state: BotState, mint: Pubkey, pos: OpenPosition, nowSlot: number): string | null {
    const s = this.settings;
    const holding = state.positions.get(mint);
    if (holding === undefined || holding.token_amount <= 0n) return null;
    if (this.sellPending(state, mint)) return null;
    const curve = state.curves.get(mint);
    // A finished curve is flattened by the harness; nothing to send.
    if (curve === undefined || curve.complete) return null;
    const price = priceFromReserves(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (!Number.isFinite(price) || pos.entryPrice <= 0) return null;
    const gain = price / pos.entryPrice - 1;
    const held = nowSlot - pos.openedSlot;
    const tape = this.tapes.get(mint);
    if (gain >= s.takeProfit) return 'take-profit';
    if (gain <= s.stopLoss) return 'stop-loss';
    if (held >= s.holdLimitSlots && gain < s.holdWaiverGain) return 'hold-limit';
    if (held >= s.staleSlots) return 'stale';
    if (tape !== undefined && tape.creatorExited) return 'creator-sold';
    return null;
  }

  /** Sell every position whose exit rule has fired. */
  private planExits(state: BotState, nowSlot: number): OrderInput[] {
    const s = this.settings;
    const orders: OrderInput[] = [];
    for (const [mint, pos] of this.open) {
      if (this.exitReason(state, mint, pos, nowSlot) === null) continue;
      const holding = state.positions.get(mint);
      if (holding === undefined) continue;
      orders.push({
        side: 'sell',
        client_id: state.clientId(),
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: s.maxSlippageBps,
      });
    }
    return orders;
  }

  // -- entries ---------------------------------------------------------------

  /** True when a curve passes every entry filter right now. */
  private worthy(state: BotState, tape: CurveTape, nowSlot: number): boolean {
    const s = this.settings;
    if (tape.complete || tape.createdSlot === null || tape.creator === null) return false;
    const age = nowSlot - tape.createdSlot;
    if (age < s.minAgeSlots || age > s.maxAgeSlots) return false;
    const curve = state.curves.get(tape.mint);
    if (curve === undefined || curve.complete) return false;
    const reserveSol = toSol(curve.real_quote_reserves);
    if (reserveSol < s.reserveSolRange[0] || reserveSol > s.reserveSolRange[1]) return false;
    if (!tape.latestTradeWasBuy) return false;
    if (tape.buyers.size > s.maxBuyers) return false;
    if (tape.creatorSpent > toLamports(s.maxCreatorBuySol)) return false;
    if (tape.creatorExited) return false;
    // Fresh flow: net buying inside the flow window must clear the bar.
    let net = 0n;
    const flowCutoff = nowSlot - s.flowWindowSlots;
    for (const tick of tape.flow) if (tick.slot > flowCutoff) net += tick.lamports;
    if (net < toLamports(s.minNetFlowSol)) return false;
    // Price shape: still near its recent high, not a moonshot off launch.
    const price = priceFromReserves(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (!Number.isFinite(price) || price <= 0) return false;
    let high = 0;
    const highCutoff = nowSlot - s.highWindowSlots;
    for (const tick of tape.peaks) if (tick.slot > highCutoff && tick.price > high) high = tick.price;
    if (high <= 0 || price < s.minHighFraction * high) return false;
    if (!Number.isFinite(tape.launchPrice) || tape.launchPrice <= 0) return false;
    if (price > s.maxLaunchMultiple * tape.launchPrice) return false;
    return true;
  }

  /** The buy size for a worthy curve, or null when it cannot be bought. */
  private entrySize(state: BotState, tape: CurveTape): bigint | null {
    const s = this.settings;
    const cap = state.maxBuyLamports(tape.mint);
    const stake = toLamports(s.stakeSol);
    const size = stake < cap ? stake : cap;
    if (size < toLamports(s.minBuySol)) return null;
    return size;
  }

  /** Open positions on every worthy curve, within caps and cash. */
  private planEntries(
    state: BotState,
    nowSlot: number,
    already: number,
    spend: SpendPlan,
  ): OrderInput[] {
    const s = this.settings;
    const orders: OrderInput[] = [];
    const batchCap = state.hello.caps.max_orders_per_batch;
    const txFee = state.txFeeLamports();
    let buysPlanned = 0;
    for (const tape of this.tapes.values()) {
      if (orders.length + already >= batchCap) break;
      if (orders.length >= s.maxEntriesPerBatch) break;
      if (this.open.has(tape.mint) || this.touched.has(tape.mint)) continue;
      if (this.buyPending(state, tape.mint)) continue;
      if (state.committedPositionCount() + buysPlanned >= state.hello.caps.max_open_positions) break;
      if (!this.worthy(state, tape, nowSlot)) continue;
      const size = this.entrySize(state, tape);
      if (size === null) continue;
      if (state.freeCashLamports() - spend.reserved < size + txFee) continue;
      spend.reserved += size + txFee;
      buysPlanned += 1;
      orders.push(this.buyOrder(state, tape.mint, size, nowSlot));
    }
    return orders;
  }

  // -- pace probe ------------------------------------------------------------

  /**
   * When the bot's own coin count lags the prorated pace, open one tiny probe on
   * the most liquid curve that saw buying in this batch, and manage it like any
   * other position. This is what keeps the run above the 20-coin guardrail on
   * a short final window.
   */
  private planProbe(
    state: BotState,
    batch: Batch,
    already: number,
    spend: SpendPlan,
  ): OrderInput[] {
    const s = this.settings;
    const elapsed = batch.slot - this.firstSlot;
    if (elapsed <= 0) return [];
    // Prorated pace, capped at the target: the pace line rises to 24 coins
    // by the end of the window and never beyond it, however long the replay
    // runs — without the cap a longer window would make the probe chase an
    // ever-growing coin count and drown the run in tiny losing probes.
    const target = Math.min(
      s.paceCoinTarget,
      Math.floor((s.paceCoinTarget * elapsed) / s.windowSlots),
    );
    if (this.touched.size >= target) return [];
    if (already >= state.hello.caps.max_orders_per_batch) return [];
    if (state.committedPositionCount() >= state.hello.caps.max_open_positions) return [];
    const traded = new Set<Pubkey>();
    const bought = new Set<Pubkey>();
    for (const event of batch.events) {
      if (event.event !== 'TradeEvent') continue;
      traded.add(event.mint);
      if (event.is_buy) bought.add(event.mint);
    }
    const minBuy = toLamports(s.minBuySol);
    const minReserve = toLamports(s.reserveSolRange[0]);
    let best: Pubkey | null = null;
    let bestReserve = 0n;
    for (const mint of traded) {
      if (!bought.has(mint)) continue;
      if (this.open.has(mint) || this.touched.has(mint)) continue;
      if (this.buyPending(state, mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (curve.real_quote_reserves < minReserve) continue;
      if (state.maxBuyLamports(mint) < minBuy) continue;
      if (curve.real_quote_reserves > bestReserve) {
        bestReserve = curve.real_quote_reserves;
        best = mint;
      }
    }
    if (best === null) return [];
    const cap = state.maxBuyLamports(best);
    const probe = toLamports(s.probeSol);
    const size = probe < cap ? probe : cap;
    if (size < minBuy) return [];
    const txFee = state.txFeeLamports();
    if (state.freeCashLamports() - spend.reserved < size + txFee) return [];
    spend.reserved += size + txFee;
    return [this.buyOrder(state, best, size, batch.slot)];
  }

  // -- order construction ----------------------------------------------------

  /** Build a buy order and remember the entry until its fill confirms it. */
  private buyOrder(state: BotState, mint: Pubkey, size: bigint, nowSlot: number): OrderInput {
    const order: OrderInput = {
      side: 'buy',
      client_id: state.clientId(),
      mint,
      quote_lamports: size,
      max_slippage_bps: this.settings.maxSlippageBps,
    };
    const curve = state.curves.get(mint);
    const price =
      curve === undefined
        ? Number.NaN
        : priceFromReserves(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (Number.isFinite(price)) {
      this.awaiting.set(order.client_id as string, { mint, entryPrice: price, openedSlot: nowSlot });
    }
    // When the price is unusable the fill is still tracked: reconcile() picks
    // the position up from the account at the then-current price.
    return order;
  }
}

// ---------------------------------------------------------------------------
// Factory: the object runBot expects
// ---------------------------------------------------------------------------

export function createScalpBot(settings: ScalpSettings = SCALP_SETTINGS) {
  const scalper = new FlowScalper(settings);
  return {
    onBatch: (state: BotState, batch: Batch) => scalper.onBatch(state, batch),
  };
}
