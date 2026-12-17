// Pump.fun 6H Paper Sprint (Dec 17) — Deterministic Flow Momentum Bot
// Runtime: Node.js (native TypeScript type stripping), zero imports.
// Protocol: agent-fun/replay/v2 NDJSON over stdin/stdout.

// ============================================================================
// Constants & Types
// ============================================================================

const LAMPORTS_PER_SOL = 1_000_000_000n;
const MIN_REAL_RESERVES_LAMPORTS = 5_000_000_000n; // 5 SOL
const TICKET_LAMPORTS = 150_000_000n; // 0.15 SOL
const MIN_ORDER_LAMPORTS = 10_000_000n; // 0.01 SOL
const PROBE_LAMPORTS = 10_000_000n; // 0.01 SOL
const BUY_MAX_SLIPPAGE_BPS = 1500;
const SELL_MAX_SLIPPAGE_BPS = 5000;

const MAX_PRICE_HISTORY = 400;
const MAX_RECENT_TRADES = 40;

const EXIT_TAKE_PROFIT_RATIO = 1.25;
const EXIT_STOP_LOSS_RATIO = 0.88;
const EXIT_FEE_FACTOR = 0.987;
const EXIT_MAX_HOLD_SEC = 1800;

const ENTRY_MIN_AGE_SLOTS = 500;
const ENTRY_MOMENTUM_LOOKBACK_SLOTS = 1000;
const ENTRY_MIN_MOMENTUM = 0.15;
const ENTRY_MAX_MOMENTUM = 0.50;
const ENTRY_FLOW_LOOKBACK_TRADES = 20;
const ENTRY_MIN_NET_FLOW_SOL = 3.0;

const PROBE_BASE_TARGET = 4;
const PROBE_MAX_TARGET = 24;
const PROBE_PACE_INTERVAL_SEC = 900;

type PriceSample = {
  slot: number;
  price: number;
};

type TradeSample = {
  isBuy: boolean;
  quoteSol: number;
};

type MintState = {
  virtualTokenReserves: bigint;
  virtualQuoteReserves: bigint;
  realQuoteReserves: bigint;
  complete: boolean;
  createdSlot: number | null;
  priceHistory: PriceSample[];
  recentTrades: TradeSample[];
};

type Position = {
  tokenAmount: bigint;
  costLamports: bigint;
};

type Caps = {
  maxOpenPositions: number;
  maxOrderBpsOfRealReserve: number;
  maxOrdersPerBatch: number;
};

type BuyOrder = {
  side: "buy";
  client_id: string;
  mint: string;
  quote_lamports: string;
  max_slippage_bps: number;
};

type SellOrder = {
  side: "sell";
  client_id: string;
  mint: string;
  token_amount: string;
  max_slippage_bps: number;
};

type Order = BuyOrder | SellOrder;

// ============================================================================
// Helpers
// ============================================================================

function toBigInt(value: unknown, fallback: bigint = 0n): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isFinite(value)) {
    return BigInt(Math.trunc(value));
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length > 0) {
      try {
        return BigInt(trimmed);
      } catch {
        return fallback;
      }
    }
  }
  return fallback;
}

function toNum(value: unknown, fallback: number = 0): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function normalizeTimestampSec(raw: unknown): number {
  const n = toNum(raw, 0);
  if (n <= 0) return 0;
  // Normalize millisecond timestamps (>= 1e11) to integer seconds.
  return n >= 1e11 ? Math.floor(n / 1000) : Math.floor(n);
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// ============================================================================
// Bot State
// ============================================================================

const caps: Caps = {
  maxOpenPositions: 10,
  maxOrderBpsOfRealReserve: 10000,
  maxOrdersPerBatch: 10,
};

let baseFeeLamports = 0n;
let priorityFeeLamports = 0n;
let cashLamports = 0n;

let startTimeSec: number | null = null;
let nowSec = 0;
let currentSlot = 0;
let orderSeq = 0;

const mints = new Map<string, MintState>();
const positions = new Map<string, Position>();
const pendingBuys = new Set<string>();
const pendingSells = new Set<string>();
const boughtMints = new Set<string>();
const enteredMints = new Set<string>();
const probeMints = new Set<string>();
const entryTimeByMint = new Map<string, number>();

function nextClientId(): string {
  orderSeq += 1;
  return `o${orderSeq}`;
}

function txFeeLamports(): bigint {
  return baseFeeLamports + priorityFeeLamports;
}

function getOrCreateMint(mint: string): MintState {
  let state = mints.get(mint);
  if (!state) {
    state = {
      virtualTokenReserves: 0n,
      virtualQuoteReserves: 0n,
      realQuoteReserves: 0n,
      complete: false,
      createdSlot: null,
      priceHistory: [],
      recentTrades: [],
    };
    mints.set(mint, state);
  }
  return state;
}

function updateClock(slotRaw: unknown, blockTimeRaw?: unknown): void {
  const slot = Math.trunc(toNum(slotRaw, 0));
  if (slot > currentSlot) {
    currentSlot = slot;
  }
  if (blockTimeRaw !== undefined && blockTimeRaw !== null) {
    const sec = normalizeTimestampSec(blockTimeRaw);
    if (sec > 0) {
      if (startTimeSec === null) {
        startTimeSec = sec;
      }
      if (sec > nowSec) {
        nowSec = sec;
      }
    }
  }
}

function updateReservesAndPrice(
  state: MintState,
  slot: number,
  vTokenRaw: unknown,
  vQuoteRaw: unknown,
  rQuoteRaw: unknown,
): void {
  if (vTokenRaw !== undefined && vTokenRaw !== null) {
    state.virtualTokenReserves = toBigInt(vTokenRaw, state.virtualTokenReserves);
  }
  if (vQuoteRaw !== undefined && vQuoteRaw !== null) {
    state.virtualQuoteReserves = toBigInt(vQuoteRaw, state.virtualQuoteReserves);
  }
  if (rQuoteRaw !== undefined && rQuoteRaw !== null) {
    state.realQuoteReserves = toBigInt(rQuoteRaw, state.realQuoteReserves);
  }

  if (state.virtualTokenReserves > 0n && state.virtualQuoteReserves > 0n) {
    const price =
      Number(state.virtualQuoteReserves) / Number(state.virtualTokenReserves);
    if (Number.isFinite(price) && price > 0) {
      const sampleSlot = slot > 0 ? slot : currentSlot;
      const history = state.priceHistory;
      const last = history.length > 0 ? history[history.length - 1] : null;
      if (last && last.slot === sampleSlot) {
        last.price = price;
      } else if (!last || sampleSlot > last.slot) {
        history.push({ slot: sampleSlot, price });
        if (history.length > MAX_PRICE_HISTORY) {
          history.shift();
        }
      }
    }
  }
}

// ============================================================================
// Protocol Handlers: hello, events, marks, fills, account
// ============================================================================

function handleHello(msg: Record<string, any>): void {
  const c = msg.caps;
  if (c && typeof c === "object") {
    if (c.max_open_positions !== undefined) {
      caps.maxOpenPositions = Math.max(
        0,
        Math.trunc(toNum(c.max_open_positions, caps.maxOpenPositions)),
      );
    }
    if (c.max_order_bps_of_real_reserve !== undefined) {
      caps.maxOrderBpsOfRealReserve = Math.max(
        0,
        Math.trunc(
          toNum(c.max_order_bps_of_real_reserve, caps.maxOrderBpsOfRealReserve),
        ),
      );
    }
    if (c.max_orders_per_batch !== undefined) {
      caps.maxOrdersPerBatch = Math.max(
        0,
        Math.trunc(toNum(c.max_orders_per_batch, caps.maxOrdersPerBatch)),
      );
    }
  }

  const capital = msg.capital;
  if (capital && typeof capital === "object" && capital.lamports !== undefined) {
    cashLamports = toBigInt(capital.lamports, cashLamports);
  }

  const fees = msg.fees;
  if (fees && typeof fees === "object") {
    if (fees.base_fee_lamports !== undefined) {
      baseFeeLamports = toBigInt(fees.base_fee_lamports, 0n);
    }
    if (fees.priority_fee_lamports !== undefined) {
      priorityFeeLamports = toBigInt(fees.priority_fee_lamports, 0n);
    }
  }
}

function handleEvents(events: unknown, tradedThisBatch: Set<string>): void {
  if (!Array.isArray(events)) return;

  for (const ev of events) {
    if (!ev || typeof ev !== "object") continue;
    const mint = typeof ev.mint === "string" ? ev.mint : "";
    const slot = Math.trunc(toNum(ev.slot, 0));
    updateClock(slot, ev.block_time);
    if (!mint) continue;

    const kind = String(ev.type ?? ev.kind ?? ev.event ?? "");
    const state = getOrCreateMint(mint);

    if (kind === "CompleteEvent" || kind === "complete") {
      state.complete = true;
      continue;
    }

    if (kind === "CreateEvent" || kind === "create") {
      if (state.createdSlot === null && slot > 0) {
        state.createdSlot = slot;
      }
      updateReservesAndPrice(
        state,
        slot,
        ev.virtual_token_reserves,
        ev.virtual_quote_reserves,
        ev.real_quote_reserves,
      );
      continue;
    }

    const isTrade =
      kind === "TradeEvent" ||
      kind === "trade" ||
      (ev.is_buy !== undefined && ev.quote_amount !== undefined);

    if (isTrade) {
      updateReservesAndPrice(
        state,
        slot,
        ev.virtual_token_reserves,
        ev.virtual_quote_reserves,
        ev.real_quote_reserves,
      );
      const quoteLamports = toBigInt(ev.quote_amount, 0n);
      const quoteSol = Number(quoteLamports) / Number(LAMPORTS_PER_SOL);
      state.recentTrades.push({
        isBuy: Boolean(ev.is_buy),
        quoteSol,
      });
      if (state.recentTrades.length > MAX_RECENT_TRADES) {
        state.recentTrades.shift();
      }
      tradedThisBatch.add(mint);
    }
  }
}

function handleMarks(marks: unknown): void {
  if (!Array.isArray(marks)) return;

  for (const mark of marks) {
    if (!mark || typeof mark !== "object") continue;
    const mint = typeof mark.mint === "string" ? mark.mint : "";
    const slot = Math.trunc(toNum(mark.slot, 0));
    updateClock(slot);
    if (!mint) continue;

    const state = getOrCreateMint(mint);
    updateReservesAndPrice(
      state,
      slot,
      mark.virtual_token_reserves,
      mark.virtual_quote_reserves,
      mark.real_quote_reserves,
    );
  }
}

function handleFills(fills: unknown): void {
  if (!Array.isArray(fills)) return;

  for (const fill of fills) {
    if (!fill || typeof fill !== "object") continue;
    const mint = typeof fill.mint === "string" ? fill.mint : "";
    if (!mint) continue;
    const side = String(fill.side ?? "");
    const status = String(fill.status ?? "");

    if (side === "buy") {
      pendingBuys.delete(mint);
      if (status === "filled") {
        boughtMints.add(mint);
        entryTimeByMint.set(mint, nowSec);
      } else {
        // Failed buy: release entry and probe marks.
        enteredMints.delete(mint);
        probeMints.delete(mint);
        entryTimeByMint.delete(mint);
      }
    } else if (side === "sell") {
      pendingSells.delete(mint);
      if (status === "filled") {
        // Filled sell: clear active entry timestamp and probe flag (enteredMints remains permanent).
        entryTimeByMint.delete(mint);
        probeMints.delete(mint);
      }
    }
  }
}

function handleAccount(account: unknown): void {
  if (!account || typeof account !== "object") return;
  const acc = account as Record<string, any>;

  if (acc.cash_lamports !== undefined) {
    cashLamports = toBigInt(acc.cash_lamports, cashLamports);
  }

  positions.clear();
  if (Array.isArray(acc.positions)) {
    for (const p of acc.positions) {
      if (!p || typeof p !== "object") continue;
      const mint = typeof p.mint === "string" ? p.mint : "";
      if (!mint) continue;
      const tokenAmount = toBigInt(p.token_amount, 0n);
      const costLamports = toBigInt(p.cost_lamports, 0n);
      if (tokenAmount > 0n) {
        positions.set(mint, { tokenAmount, costLamports });
        if (!entryTimeByMint.has(mint)) {
          entryTimeByMint.set(mint, nowSec);
        }
      }
    }
  }

  for (const mint of Array.from(pendingSells)) {
    if (!positions.has(mint)) {
      pendingSells.delete(mint);
    }
  }
}

// ============================================================================
// Strategy Decisions: Exits, Entries & Probes
// ============================================================================

function getFreeCashLamports(): bigint {
  const perPending = TICKET_LAMPORTS + txFeeLamports();
  return cashLamports - BigInt(pendingBuys.size) * perPending;
}

function getReserveCapLamports(realQuoteReserves: bigint): bigint {
  return (realQuoteReserves * BigInt(caps.maxOrderBpsOfRealReserve)) / 10_000n;
}

function evaluateExits(orders: Order[]): void {
  const heldMints = Array.from(positions.keys()).sort(compareStrings);

  for (const mint of heldMints) {
    if (orders.length >= caps.maxOrdersPerBatch) break;
    if (pendingSells.has(mint)) continue;

    const pos = positions.get(mint);
    if (!pos || pos.tokenAmount <= 0n) continue;

    const ms = mints.get(mint);
    if (ms && ms.complete) continue;

    let shouldSell = false;

    // (a) Probe mints exit immediately on the next batch.
    if (probeMints.has(mint)) {
      shouldSell = true;
    }

    // (b) Estimated proceeds ratio take-profit (>= 1.25) or stop-loss (<= 0.88).
    if (
      !shouldSell &&
      ms &&
      ms.virtualTokenReserves > 0n &&
      ms.virtualQuoteReserves > 0n &&
      pos.costLamports > 0n
    ) {
      const denom = ms.virtualTokenReserves + pos.tokenAmount;
      if (denom > 0n) {
        const estProceeds =
          ((Number(ms.virtualQuoteReserves) * Number(pos.tokenAmount)) /
            Number(denom)) *
          EXIT_FEE_FACTOR;
        const ratio = estProceeds / Number(pos.costLamports);
        if (ratio >= EXIT_TAKE_PROFIT_RATIO || ratio <= EXIT_STOP_LOSS_RATIO) {
          shouldSell = true;
        }
      }
    }

    // (c) Max hold time (>= 1800 seconds since entry).
    if (!shouldSell) {
      const entrySec = entryTimeByMint.get(mint);
      if (
        entrySec !== undefined &&
        nowSec > 0 &&
        nowSec - entrySec >= EXIT_MAX_HOLD_SEC
      ) {
        shouldSell = true;
      }
    }

    if (shouldSell) {
      orders.push({
        side: "sell",
        client_id: nextClientId(),
        mint,
        token_amount: pos.tokenAmount.toString(),
        max_slippage_bps: SELL_MAX_SLIPPAGE_BPS,
      });
      pendingSells.add(mint);
    }
  }
}

function computeMomentum(ms: MintState): number | null {
  if (ms.virtualTokenReserves <= 0n || ms.virtualQuoteReserves <= 0n) {
    return null;
  }
  const currentPrice =
    Number(ms.virtualQuoteReserves) / Number(ms.virtualTokenReserves);
  if (!Number.isFinite(currentPrice) || currentPrice <= 0) return null;

  const targetSlot = currentSlot - ENTRY_MOMENTUM_LOOKBACK_SLOTS;
  let refPrice: number | null = null;
  for (let i = ms.priceHistory.length - 1; i >= 0; i -= 1) {
    if (ms.priceHistory[i].slot <= targetSlot) {
      refPrice = ms.priceHistory[i].price;
      break;
    }
  }
  if (refPrice === null || refPrice <= 0) return null;

  return currentPrice / refPrice - 1;
}

function computeRecentNetFlowSol(ms: MintState): number {
  const trades = ms.recentTrades;
  const start = Math.max(0, trades.length - ENTRY_FLOW_LOOKBACK_TRADES);
  let netSol = 0;
  for (let i = start; i < trades.length; i += 1) {
    netSol += trades[i].isBuy ? trades[i].quoteSol : -trades[i].quoteSol;
  }
  return netSol;
}

function evaluateEntries(tradedThisBatch: Set<string>, orders: Order[]): void {
  const candidates: Array<{ mint: string; momentum: number; ms: MintState }> = [];

  for (const mint of tradedThisBatch) {
    if (positions.has(mint)) continue;
    if (pendingBuys.has(mint) || pendingSells.has(mint)) continue;
    if (enteredMints.has(mint)) continue;

    const ms = mints.get(mint);
    if (!ms || ms.complete) continue;
    if (ms.realQuoteReserves < MIN_REAL_RESERVES_LAMPORTS) continue;
    if (
      ms.createdSlot !== null &&
      currentSlot - ms.createdSlot < ENTRY_MIN_AGE_SLOTS
    ) {
      continue;
    }

    const momentum = computeMomentum(ms);
    if (
      momentum === null ||
      momentum < ENTRY_MIN_MOMENTUM ||
      momentum > ENTRY_MAX_MOMENTUM
    ) {
      continue;
    }

    const netFlowSol = computeRecentNetFlowSol(ms);
    if (netFlowSol < ENTRY_MIN_NET_FLOW_SOL) continue;

    candidates.push({ mint, momentum, ms });
  }

  // Rank candidates by momentum descending, with mint ascending tiebreak.
  candidates.sort((a, b) => {
    if (b.momentum !== a.momentum) return b.momentum - a.momentum;
    return compareStrings(a.mint, b.mint);
  });

  const fee = txFeeLamports();

  for (const { mint, ms } of candidates) {
    if (orders.length >= caps.maxOrdersPerBatch) break;
    if (positions.size + pendingBuys.size >= caps.maxOpenPositions) break;

    const reserveCap = getReserveCapLamports(ms.realQuoteReserves);
    const quoteLamports =
      TICKET_LAMPORTS < reserveCap ? TICKET_LAMPORTS : reserveCap;
    if (quoteLamports < MIN_ORDER_LAMPORTS) continue;

    const freeCash = getFreeCashLamports();
    if (freeCash < quoteLamports + fee) continue;

    orders.push({
      side: "buy",
      client_id: nextClientId(),
      mint,
      quote_lamports: quoteLamports.toString(),
      max_slippage_bps: BUY_MAX_SLIPPAGE_BPS,
    });
    pendingBuys.add(mint);
    enteredMints.add(mint);
  }
}

function evaluateProbes(tradedThisBatch: Set<string>, orders: Order[]): void {
  if (orders.length >= caps.maxOrdersPerBatch) return;
  if (positions.size + pendingBuys.size >= caps.maxOpenPositions) return;

  const elapsedSec =
    startTimeSec !== null ? Math.max(0, nowSec - startTimeSec) : 0;
  const targetDistinct = Math.min(
    PROBE_MAX_TARGET,
    PROBE_BASE_TARGET + Math.floor(elapsedSec / PROBE_PACE_INTERVAL_SEC),
  );

  let distinctBoughtOrPending = boughtMints.size;
  for (const mint of pendingBuys) {
    if (!boughtMints.has(mint)) {
      distinctBoughtOrPending += 1;
    }
  }
  if (distinctBoughtOrPending >= targetDistinct) return;

  const fee = txFeeLamports();
  if (getFreeCashLamports() < PROBE_LAMPORTS + fee) return;

  for (const mint of tradedThisBatch) {
    if (positions.has(mint)) continue;
    if (pendingBuys.has(mint) || pendingSells.has(mint)) continue;
    if (boughtMints.has(mint)) continue;

    const ms = mints.get(mint);
    if (!ms || ms.complete) continue;
    if (ms.realQuoteReserves < MIN_REAL_RESERVES_LAMPORTS) continue;
    if (getReserveCapLamports(ms.realQuoteReserves) < PROBE_LAMPORTS) continue;

    orders.push({
      side: "buy",
      client_id: nextClientId(),
      mint,
      quote_lamports: PROBE_LAMPORTS.toString(),
      max_slippage_bps: BUY_MAX_SLIPPAGE_BPS,
    });
    pendingBuys.add(mint);
    probeMints.add(mint);
    break; // One probe per batch; does not consume enteredMints slot.
  }
}

function computeOrders(tradedThisBatch: Set<string>): Order[] {
  const orders: Order[] = [];
  evaluateExits(orders);
  evaluateEntries(tradedThisBatch, orders);
  evaluateProbes(tradedThisBatch, orders);
  return orders;
}

// ============================================================================
// Batch Dispatch & NDJSON I/O Loop
// ============================================================================

function handleBatch(msg: Record<string, any>): void {
  updateClock(msg.slot);

  const tradedThisBatch = new Set<string>();
  handleEvents(msg.events, tradedThisBatch);
  handleMarks(msg.marks);
  handleFills(msg.fills);
  handleAccount(msg.account);

  const orders = computeOrders(tradedThisBatch);
  const reply = {
    type: "reply",
    seq: msg.seq,
    orders,
  };
  process.stdout.write(`${JSON.stringify(reply)}\n`);
}

function handleLine(line: string): void {
  const trimmed = line.trim();
  if (!trimmed) return;

  const msg = JSON.parse(trimmed) as Record<string, any>;
  if (msg.type === "hello") {
    handleHello(msg);
  } else if (msg.type === "batch") {
    handleBatch(msg);
  } else if (msg.type === "done") {
    process.exit(0);
  }
}

let buffer = "";
process.stdin.setEncoding("utf8");

process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let idx = buffer.indexOf("\n");
  while (idx !== -1) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    handleLine(line);
    idx = buffer.indexOf("\n");
  }
});

process.stdin.on("end", () => {
  if (buffer.trim().length > 0) {
    handleLine(buffer);
    buffer = "";
  }
});
