// Slow-Completion Chaser for the pump.fun 6h paper-trading replay
// (agent-fun/replay/v2, template pumpfun-replay, dataset pumpfun-forward-6h).
//
// Idea, from studying the dev window's chain data (not from any other entry):
// most pump.fun coins bleed slowly, but a few "slow completions" grind their
// real SOL reserves from ~25 SOL toward the 85 SOL completion line over
// 75-475 seconds while hundreds of trades print. A coin that completes pays
// ~14.7x its starting price, so a bot that buys small as real reserves
// cross 25 SOL, adds only once reserves pass 70 SOL, and cuts losers fast
// can bank the completions while keeping each loser to a small first buy.
// Guardrail round trips (20 distinct coins, >= 0.01 SOL each) are topped up
// with tiny immediate probes on the most liquid coin, which cost only fees.
//
// The bot is a pure function of the batches it is fed: no clock, no
// randomness, no I/O, no network. All money is BigInt lamports; prices are
// plain ratios of the recorded virtual reserves.

export interface OrderInput {
  side: 'buy' | 'sell';
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

export interface BatchEvent {
  event: string;
  mint?: string;
  slot?: number;
  block_time?: number | null;
  timestamp?: string;
  is_buy?: boolean;
  sol_amount?: string;
  virtual_sol_reserves?: string;
  virtual_token_reserves?: string;
  real_sol_reserves?: string;
  creator?: string;
  [key: string]: unknown;
}

export interface BatchMark {
  mint: string;
  virtual_token_reserves: string;
  virtual_quote_reserves: string;
  real_token_reserves: string;
  real_quote_reserves: string;
}

export interface BatchFill {
  client_id: string;
  mint: string;
  side: 'buy' | 'sell';
  status: 'filled' | 'failed' | 'rejected';
  quote_lamports: string;
  token_amount: string;
}

export interface BatchAccountPosition {
  mint: string;
  token_amount: string;
  cost_lamports: string;
}

export interface Batch {
  seq: number;
  slot: number;
  events: BatchEvent[];
  marks: BatchMark[];
  fills: BatchFill[];
  account: { cash_lamports: string; positions: BatchAccountPosition[] };
}

export interface Hello {
  seed: string;
  capital: { lamports: string };
  caps: { max_open_positions: number; max_order_bps_of_real_reserve: number; max_orders_per_batch: number };
  latency_slots: number;
  fees: { base_fee_lamports: string; priority_fee_lamports: string };
}

const LAMPORTS_PER_SOL = 1_000_000_000n;
const MIN_ROUND_TRIP = 10_000_000n; // 0.01 SOL
const TX_FEE = 105_000n; // base 5000 + priority 100000 lamports per order

export const PARAMS = {
  // chaser entry
  chaseMinRealSol: 25, // SOL of real reserves before first buy
  chaseMaxAgeSec: 3600, // only coins younger than this
  chaseFlowWinSec: 30, // net-flow lookback
  chaseHighWinSec: 300, // recent-high lookback
  chaseHighTol: 0.03, // price must sit within 3% of that high
  chaseActiveSec: 30, // coin must have traded in the last 30 s
  chaseFirstBuySol: 0.2, // first buy, capped by 1% of real reserves
  chaseMinFlowSol: 15, // min net buy flow (SOL) in the flow window to enter
  chaseCapSol: 0.2, // total SOL deployed per coin
  chaseAddRealSol: 70, // adds only once reserves pass 70 SOL
  chaseAddGrow: 0.1, // ...and grew 10% since the last buy
  chaseAddMinSec: 30, // ...and 30 s passed since the last buy
  chaseAddSol: 0.5,
  // chaser exits
  chaseTpX: 3.0, // bank a third at 3x average entry
  chaseTpFrac: 0.34,
  chaseSl: 0.05, // stop out 5% under entry, after a grace period
  chaseSlGraceSec: 30,
  chaseSlArmX: 1.5, // ...unless the coin already ran 1.5x
  chaseRealTrail: 0.3, // reserves fell 30% off peak, with no net inflow
  chasePriceTrail: 0.4, // price fell 40% off its peak
  chaseDeadSec: 300, // no trades for 5 minutes
  chaseMaxHoldSec: 3600, // 60 minutes, absolute cap
  // guardrail probes
  probeAfterSec: 10800, // start topping up after 3 h of the window
  probeEverySec: 120, // at most one probe per 2 minutes
  probeMinRealSol: 10, // probe only a liquid coin
  probeActiveSec: 60,
  probeSizeSol: 0.01,
  probeMaxTotal: 25,
  // shared limits
  chaseMaxPositions: 1, // one chaser position at a time
  maxPositions: 5,
  maxOrdersPerBatch: 16,
  buySlippageBps: 2000,
  sellSlippageBps: 2000,
} as const;

interface TapePoint {
  t: number;
  price: number;
  realSol: bigint;
  buy: bigint;
  sell: bigint;
}

interface Coin {
  createdAt: number;
  firstPrice: number;
  price: number;
  realSol: bigint;
  lastTradeAt: number;
  peakReal: bigint;
  peakPrice: number;
  tape: TapePoint[];
  enteredChase: boolean;
  probed: boolean;
  completed: boolean;
  /** Latest shifted real reserves from marks (held/pending mints only). */
  markReal: bigint | null;
}

interface Position {
  mint: string;
  tokens: bigint;
  cost: bigint;
  entryPrice: number;
  peakPrice: number;
  entrySlot: number;
  entryTime: number;
  lastAddSlot: number;
  lastAddTime: number;
  lastReal: bigint;
  tpDone: boolean;
  mode: 'chase' | 'probe';
  createdBatch: number;
  lastSellBatch: number;
}

function priceOf(virtualSol: string | undefined, virtualToken: string | undefined): number {
  if (virtualSol === undefined || virtualToken === undefined) return 0;
  const s = BigInt(virtualSol);
  const t = BigInt(virtualToken);
  if (t === 0n) return 0;
  return Number(s) / Number(t);
}

export class ChaserBot {
  private readonly p: typeof PARAMS;
  constructor(overrides: Partial<typeof PARAMS> = {}) {
    this.p = { ...PARAMS, ...overrides };
  }
  private coins = new Map<string, Coin>();
  private positions = new Map<string, Position>();
  private closedRoundTrips = new Set<string>();
  private active = new Set<string>(); // mints traded in the last 60 s
  private cash = 0n;
  private capital = 0n;
  private maxPositions = 5; // refined by hello() from the harness caps
  private maxOrderBps = 100;
  private startedAt: number | null = null;
  private lastProbeAt = -1e18;
  private probeCount = 0;
  private probeInFlight = false;
  private orderCounter = 0;
  private seenSeq = -1;
  private batchesSeen = 0;

  hello(h: Hello): void {
    this.capital = BigInt(h.capital.lamports);
    this.cash = this.capital;
    this.maxPositions = Math.min(h.caps.max_open_positions, this.p.maxPositions);
    this.maxOrderBps = h.caps.max_order_bps_of_real_reserve;
  }

  private clientId(seq: number): string {
    this.orderCounter += 1;
    return `c${seq}-${this.orderCounter}`;
  }

  /** Net buy-minus-sell SOL (lamports) and distinct-trade count in a window. */
  private windowFlow(coin: Coin, now: number, winSec: number): { net: bigint; high: number } {
    let net = 0n;
    let high = 0;
    for (const p of coin.tape) {
      if (p.t <= now - winSec) continue;
      net += p.buy - p.sell;
      if (p.price > high) high = p.price;
    }
    return { net, high };
  }

  private pruneTape(coin: Coin, now: number): void {
    const cut = now - this.p.chaseHighWinSec;
    let i = 0;
    while (i < coin.tape.length && coin.tape[i]!.t <= cut) i += 1;
    if (i > 0) coin.tape.splice(0, i);
  }

  onBatch(batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const now = batch.events.length > 0
      ? Number(batch.events[batch.events.length - 1]!.block_time ?? 0)
      : 0;
    if (this.startedAt === null && now > 0) this.startedAt = now;
    if (batch.seq <= this.seenSeq) return orders; // never answer a batch twice
    this.seenSeq = batch.seq;
    this.batchesSeen += 1;

    // ---- 1. absorb events into per-coin state ----
    const touched = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent' && e.mint) {
        const price = priceOf(e.virtual_sol_reserves, e.virtual_token_reserves);
        const t = Number(e.block_time ?? 0);
        this.coins.set(e.mint, {
          createdAt: t,
          firstPrice: price,
          price,
          realSol: 0n,
          lastTradeAt: t,
          peakReal: 0n,
          peakPrice: price,
          tape: [{ t, price, realSol: 0n, buy: 0n, sell: 0n }],
          enteredChase: false,
          probed: false,
          completed: false,
          markReal: null,
        });
        touched.add(e.mint);
      } else if (e.event === 'TradeEvent' && e.mint) {
        let coin = this.coins.get(e.mint);
        const t = Number(e.block_time ?? 0);
        const price = priceOf(e.virtual_sol_reserves, e.virtual_token_reserves);
        const realSol = BigInt(e.real_sol_reserves ?? '0');
        const amt = BigInt(e.sol_amount ?? '0');
        if (!coin) {
          coin = {
            createdAt: t,
            firstPrice: price,
            price,
            realSol,
            lastTradeAt: t,
            peakReal: realSol,
            peakPrice: price,
            tape: [],
            enteredChase: false,
            probed: false,
            completed: false,
            markReal: null,
          };
          this.coins.set(e.mint, coin);
        }
        coin.price = price;
        coin.realSol = realSol;
        coin.lastTradeAt = t;
        if (realSol > coin.peakReal) coin.peakReal = realSol;
        if (price > coin.peakPrice) coin.peakPrice = price;
        coin.tape.push({ t, price, realSol, buy: e.is_buy ? amt : 0n, sell: e.is_buy ? 0n : amt });
        touched.add(e.mint);
      }
      // CompleteEvent: the harness closes the position itself; reconciliation
      // below (account positions) picks that up. Never enter or add after it.
      else if (e.event === 'CompleteEvent' && e.mint) {
        const coin = this.coins.get(e.mint);
        if (coin) {
          coin.completed = true;
          this.active.delete(e.mint);
        }
      }
    }
    // Marks carry reserves shifted by the bot's own impact: they say what a
    // fill would meet, so they feed order sizing only. Entry/exit decisions
    // use the recorded prices from TradeEvents, which the bot's own trades
    // cannot inflate.
    for (const m of batch.marks ?? []) {
      const coin = this.coins.get(m.mint);
      if (!coin) continue;
      coin.markReal = BigInt(m.real_quote_reserves ?? '0');
    }
    for (const mint of touched) {
      const coin = this.coins.get(mint)!;
      this.pruneTape(coin, now);
      this.active.add(mint);
    }
    // drop mints that went quiet over a minute ago from the active set
    for (const mint of [...this.active]) {
      const coin = this.coins.get(mint);
      if (!coin || now - coin.lastTradeAt > 60) this.active.delete(mint);
    }

    // ---- 2. reconcile the authoritative account ----
    this.cash = BigInt(batch.account.cash_lamports);
    const held = new Map<string, BatchAccountPosition>();
    for (const p of batch.account.positions) held.set(p.mint, p);
    for (const [mint, pos] of [...this.positions]) {
      const h = held.get(mint);
      if (!h) {
        // position closed (sold, completed, or written off)
        if (pos.cost >= MIN_ROUND_TRIP) this.closedRoundTrips.add(mint);
        if (pos.mode === 'probe') this.probeInFlight = false;
        this.positions.delete(mint);
      } else {
        pos.tokens = BigInt(h.token_amount);
        pos.cost = BigInt(h.cost_lamports);
        if (pos.tokens === 0n) {
          if (pos.cost >= MIN_ROUND_TRIP) this.closedRoundTrips.add(mint);
          if (pos.mode === 'probe') this.probeInFlight = false;
          this.positions.delete(mint);
        }
      }
    }
    // drop placeholders whose buy never landed (rejected/failed fills report
    // in the first batch after they resolve, so 5 batches is plenty)
    for (const [mint, pos] of [...this.positions]) {
      if (pos.tokens === 0n && this.batchesSeen - pos.createdBatch > 5) {
        if (pos.mode === 'probe') this.probeInFlight = false;
        this.positions.delete(mint);
      }
    }
    // a position the harness reports but we do not track (should not happen):
    // adopt it as a chase position at the current price so exits still apply.
    for (const [mint, h] of held) {
      if (!this.positions.has(mint)) {
        const coin = this.coins.get(mint);
        const price = coin ? coin.price : 0;
        const tokens = BigInt(h.token_amount);
        const cost = BigInt(h.cost_lamports);
        this.positions.set(mint, {
          mint,
          tokens,
          cost,
          entryPrice: tokens > 0n ? Number(cost) / Number(tokens) : price,
          peakPrice: price,
          entrySlot: batch.slot,
          entryTime: now,
          lastAddSlot: batch.slot,
          lastAddTime: now,
          lastReal: coin ? coin.realSol : 0n,
          tpDone: false,
          mode: 'chase',
          createdBatch: this.batchesSeen,
          lastSellBatch: -100,
        });
      }
    }

    const openCount = this.positions.size;
    let newPositionsThisBatch = 0;
    const room = (): boolean =>
      openCount + newPositionsThisBatch < this.maxPositions &&
      orders.length < this.p.maxOrdersPerBatch;

    const maxBuyFor = (coin: Coin, wantSol: number): bigint => {
      const base = coin.markReal ?? coin.realSol;
      const cap = (base * BigInt(this.maxOrderBps)) / 10000n;
      const want = BigInt(Math.floor(wantSol * 1e9));
      return want < cap ? want : cap;
    };

    const tryBuy = (mint: string, coin: Coin, wantSol: number, mode: 'chase' | 'probe'): boolean => {
      if (!room()) return false;
      const amt = maxBuyFor(coin, wantSol);
      if (amt < MIN_ROUND_TRIP) return false;
      if (amt + TX_FEE > this.cash) return false;
      orders.push({
        side: 'buy',
        client_id: this.clientId(batch.seq),
        mint,
        quote_lamports: amt.toString(),
        max_slippage_bps: this.p.buySlippageBps,
      });
      this.cash -= amt + TX_FEE;
      newPositionsThisBatch += 1;
      // placeholder so exits/adds see the position before the fill lands
      if (!this.positions.has(mint)) {
        this.positions.set(mint, {
          mint,
          tokens: 0n,
          cost: 0n,
          entryPrice: coin.price,
          peakPrice: coin.price,
          entrySlot: batch.slot,
          entryTime: now,
          lastAddSlot: batch.slot,
          lastAddTime: now,
          lastReal: coin.realSol,
          tpDone: false,
          mode,
          createdBatch: this.batchesSeen,
          lastSellBatch: -100,
        });
      }
      return true;
    };

    // ---- 3. exits, then adds, then entries, then probes ----
    const sellAll = (mint: string, pos: Position): void => {
      if (this.batchesSeen - pos.lastSellBatch <= 2) return; // a sell is already in flight
      if (pos.tokens <= 0n) return;
      orders.push({
        side: 'sell',
        client_id: this.clientId(batch.seq),
        mint,
        token_amount: pos.tokens.toString(),
        max_slippage_bps: this.p.sellSlippageBps,
      });
      pos.lastSellBatch = this.batchesSeen;
    };
    for (const [mint, pos] of [...this.positions]) {
      const coin = this.coins.get(mint);
      if (!coin) continue;
      if (pos.tokens === 0n) continue; // fill not landed yet
      const price = coin.price;
      if (price <= 0) continue;
      if (pos.peakPrice < price) pos.peakPrice = price;
      const gain = price / pos.entryPrice - 1;
      const holdSec = now - pos.entryTime;
      if (pos.mode === 'probe') {
        // a probe is sold on the first batch after its buy lands
        sellAll(mint, pos);
        continue;
      }
      // take a third off the table at 3x average entry
      if (gain >= this.p.chaseTpX - 1 && !pos.tpDone) {
        const third = (pos.tokens * 34n) / 100n;
        if (third > 0n && this.batchesSeen - pos.lastSellBatch > 2) {
          orders.push({
            side: 'sell',
            client_id: this.clientId(batch.seq),
            mint,
            token_amount: third.toString(),
            max_slippage_bps: this.p.sellSlippageBps,
          });
          pos.tpDone = true;
          pos.lastSellBatch = this.batchesSeen;
        }
        continue;
      }
      // stop out under entry after the grace period (unless it already ran)
      if (
        holdSec >= this.p.chaseSlGraceSec &&
        price <= pos.entryPrice * (1 - this.p.chaseSl) &&
        pos.peakPrice / pos.entryPrice - 1 < this.p.chaseSlArmX
      ) {
         sellAll(mint, pos);
        continue;
      }
      // reserves fell off their peak with no net inflow: the run is over
      const flow = this.windowFlow(coin, now, this.p.chaseFlowWinSec);
      if (coin.realSol < (coin.peakReal * BigInt(Math.round((1 - this.p.chaseRealTrail) * 1000))) / 1000n && flow.net <= 0n) {
         sellAll(mint, pos);
        continue;
      }
      // price fell off its peak
      if (price <= pos.peakPrice * (1 - this.p.chasePriceTrail)) {
         sellAll(mint, pos);
        continue;
      }
      // dead coin, or absolute hold cap
      if (now - coin.lastTradeAt >= this.p.chaseDeadSec || holdSec >= this.p.chaseMaxHoldSec) {
         sellAll(mint, pos);
        continue;
      }
      // add: reserves passed 70 SOL and grew 10% since the last buy
      if (
        pos.cost < BigInt(Math.floor(this.p.chaseCapSol * 1e9)) &&
        now - pos.lastAddTime >= this.p.chaseAddMinSec &&
        coin.realSol >= BigInt(this.p.chaseAddRealSol) * LAMPORTS_PER_SOL &&
        coin.realSol >= (pos.lastReal * 110n) / 100n
      ) {
        const headroom = BigInt(Math.floor(this.p.chaseCapSol * 1e9)) - pos.cost;
        const amt = maxBuyFor(coin, this.p.chaseAddSol) < headroom
          ? maxBuyFor(coin, this.p.chaseAddSol)
          : headroom;
        if (amt >= MIN_ROUND_TRIP && amt + TX_FEE <= this.cash && orders.length < this.p.maxOrdersPerBatch) {
          orders.push({
            side: 'buy',
            client_id: this.clientId(batch.seq),
            mint,
            quote_lamports: amt.toString(),
            max_slippage_bps: this.p.buySlippageBps,
          });
          this.cash -= amt + TX_FEE;
          pos.lastAddSlot = batch.slot;
          pos.lastAddTime = now;
          pos.lastReal = coin.realSol;
        }
      }
    }

    // ---- 4. chaser entries: real reserves crossing 25 SOL with live flow ----
    const chaseCount = [...this.positions.values()].filter((s) => s.mode === 'chase').length;
    if (room() && chaseCount < this.p.chaseMaxPositions) {
      const cands: { real: bigint; mint: string }[] = [];
      for (const mint of this.active) {
        const coin = this.coins.get(mint)!;
        if (this.positions.has(mint) || coin.enteredChase || coin.completed) continue;
        const age = now - coin.createdAt;
        if (age < 0 || age > this.p.chaseMaxAgeSec) continue;
        if (coin.realSol < BigInt(this.p.chaseMinRealSol) * LAMPORTS_PER_SOL) continue;
        if (now - coin.lastTradeAt > this.p.chaseActiveSec) continue;
        const flow = this.windowFlow(coin, now, this.p.chaseFlowWinSec);
        if (flow.net <= BigInt(Math.floor(this.p.chaseMinFlowSol * 1e9))) continue;
        const high = this.windowFlow(coin, now, this.p.chaseHighWinSec).high;
        if (high > 0 && coin.price < high * (1 - this.p.chaseHighTol)) continue;
        cands.push({ real: coin.realSol, mint });
      }
      cands.sort((a, b) => (a.real > b.real ? -1 : a.real < b.real ? 1 : 0));
      let opened = 0;
      for (const c of cands) {
        if (!room() || chaseCount + opened >= this.p.chaseMaxPositions) break;
        const coin = this.coins.get(c.mint)!;
        if (tryBuy(c.mint, coin, this.p.chaseFirstBuySol, 'chase')) {
          coin.enteredChase = true;
          opened += 1;
        }
      }
    }

    // ---- 5. guardrail probes: top the distinct-coin count up to 20 ----
    if (
      this.startedAt !== null &&
      now - this.startedAt >= this.p.probeAfterSec &&
      !this.probeInFlight &&
      now - this.lastProbeAt >= this.p.probeEverySec &&
      this.probeCount < this.p.probeMaxTotal &&
      this.closedRoundTrips.size < 20 &&
      room()
    ) {
      let best: { real: bigint; mint: string } | null = null;
      for (const mint of this.active) {
        const coin = this.coins.get(mint)!;
        if (this.positions.has(mint) || coin.probed) continue;
        if (this.closedRoundTrips.has(mint)) continue;
        if (coin.realSol < BigInt(this.p.probeMinRealSol) * LAMPORTS_PER_SOL) continue;
        if (now - coin.lastTradeAt > this.p.probeActiveSec) continue;
        if (!best || coin.realSol > best.real) best = { real: coin.realSol, mint };
      }
      if (best) {
        const coin = this.coins.get(best.mint)!;
        if (tryBuy(best.mint, coin, this.p.probeSizeSol, 'probe')) {
          coin.probed = true;
          this.probeInFlight = true;
          this.lastProbeAt = now;
          this.probeCount += 1;
        }
      }
    }

    return orders.slice(0, this.p.maxOrdersPerBatch);
  }
}
