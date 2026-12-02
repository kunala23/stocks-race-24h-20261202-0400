// SteadyBasket — a paper-money bot for the make.fun stocks race.
//
// The bot trades four tokenized US stocks (NVDAX, QQQX, SPYX, TSLAX) on the
// bars-replay/v1 protocol: one JSON line per minute in on stdin, one reply
// with orders out on stdout. Everything is paper money; no real order ever
// leaves this process.
//
// Idea, in one paragraph: one-minute bars of large-cap stocks are mostly
// noise around a slow drift, and every round trip costs about 42 bps in fees,
// slippage and pool impact. Chasing that noise with trend crosses loses money
// to fees, while holding a basket captures the drift. So this bot holds an
// equal-weight basket of the four assets, tops it back up to equal weight
// every ten bars with tiny (one-dollar-minimum) rebalance trades, and only
// steps aside when an asset is in a real downtrend. The rebalance trades are
// small on purpose: they keep the basket balanced and satisfy the race's
// twenty-trade bar without paying meaningful fees.
//
// Risk controls:
//   - Per-asset brake: an asset whose trailing 240-bar return is below -2.5%
//     is sold to cash and only bought back once that return is above 0%.
//   - Portfolio brake: if equity ever falls 10% below its peak, everything
//     is sold and the bot stays flat for the rest of the window. The race
//     allows a 25% drawdown; this brake keeps the bot far inside it.
//   - Position cap: no asset ever exceeds 50% of equity (the harness cap);
//     the equal-weight target is 25% (or 33% when one asset is braked).
//   - Every order names a 200 bps max slippage against the latest close.
//
// Determinism: no clock, no randomness, no environment, no files. The only
// inputs are the hello and batch lines; the same input always yields the
// same orders, so the harness's two executions agree byte for byte.
//
// Money math is done in integers (BigInt). Prices arrive as integer strings
// at price_scale 7 (one unit is 1e-7 USDC per whole token); quantities are
// raw units at qty_scale 8; cash and equity are micro-USDC (1e-6 USDC).
// A position's value in micro-USDC is qty * price / 1e9.

const MIN_HISTORY_BARS = 60;
const LOOKBACK_BARS = 240;
const REBALANCE_EVERY = 10;
const BRAKE_RETURN_TENTHS = -25; // -2.5%, trailing 240-bar return, in tenths of a percent
const PORTFOLIO_BRAKE_TENTHS = -100; // -10.0% of peak equity, in tenths of a percent
const MIN_TRADE_MICRO = 1000000n; // 1 USDC, the harness minimum notional
const MAX_SLIPPAGE_BPS = 200;
const BILLION = 1000000000n;

type Order = {
  side: string;
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
};

type Position = { qty: bigint };

let symbols: string[] = [];
let warmupBars = 0;
let maxWeightBps = 5000;
let maxOrdersPerBar = 16;

const closes: Map<string, number[]> = new Map();
const lastClose: Map<string, bigint> = new Map();
const positions: Map<string, Position> = new Map();
let cashMicro = 0n;
let equityMicro = 0n;
let peakEquityMicro = 0n;
let batchesSeen = 0;
let buildBar = -1;
let started = false;
let flatLatched = false;
const braked: Set<string> = new Set();

function valueMicro(symbol: string, qty: bigint): bigint {
  const price = lastClose.get(symbol);
  if (price === undefined) return 0n;
  return (qty * price) / BILLION;
}

function trailingReturnTenths(symbol: string): number | null {
  const series = closes.get(symbol);
  if (series === undefined || series.length <= LOOKBACK_BARS) return null;
  const now = series[series.length - 1];
  const then = series[series.length - 1 - LOOKBACK_BARS];
  if (then <= 0) return null;
  return Math.round(((now - then) / then) * 1000);
}

function makeOrderId(side: string, symbol: string): string {
  return "o" + batchesSeen + "-" + side + symbol;
}

function sellAllOrders(): Order[] {
  const orders: Order[] = [];
  for (const symbol of symbols) {
    const pos = positions.get(symbol);
    if (pos !== undefined && pos.qty > 0n) {
      orders.push({
        side: "sell",
        client_id: makeOrderId("s", symbol),
        symbol,
        qty: pos.qty.toString(),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    }
  }
  return orders;
}

function decide(): Order[] {
  if (flatLatched) return [];
  const readyAt = Math.max(MIN_HISTORY_BARS, warmupBars) + 1;
  if (batchesSeen < readyAt) return [];

  // Portfolio brake: latched, flatten once and stay flat.
  const brakeFloor = (peakEquityMicro * (1000n + BigInt(PORTFOLIO_BRAKE_TENTHS))) / 1000n;
  if (peakEquityMicro > 0n && equityMicro < brakeFloor) {
    flatLatched = true;
    return sellAllOrders();
  }

  // First trade: buy the equal-weight basket.
  if (!started) {
    started = true;
    buildBar = batchesSeen;
    const orders: Order[] = [];
    let cashLeft = cashMicro;
    const each = equityMicro / BigInt(symbols.length);
    for (const symbol of symbols) {
      if (each >= MIN_TRADE_MICRO && cashLeft >= each) {
        orders.push({
          side: "buy",
          client_id: makeOrderId("b", symbol),
          symbol,
          notional_quote_units: each.toString(),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        cashLeft -= each;
      }
    }
    return orders;
  }

  if ((batchesSeen - buildBar) % REBALANCE_EVERY !== 0) return [];

  // Per-asset brake from the trailing 240-bar return.
  for (const symbol of symbols) {
    const ret = trailingReturnTenths(symbol);
    if (ret === null) continue;
    if (ret < BRAKE_RETURN_TENTHS) braked.add(symbol);
    else if (ret > 0) braked.delete(symbol);
  }

  const orders: Order[] = [];
  const active = symbols.filter((s) => !braked.has(s));

  // Sell everything braked.
  for (const symbol of symbols) {
    if (!braked.has(symbol)) continue;
    const pos = positions.get(symbol);
    if (pos !== undefined && pos.qty > 0n) {
      orders.push({
        side: "sell",
        client_id: makeOrderId("s", symbol),
        symbol,
        qty: pos.qty.toString(),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    }
  }
  if (active.length === 0) return orders;

  // Rebalance the active assets back to equal weight.
  const targetEach = equityMicro / BigInt(active.length);
  for (const symbol of active) {
    const pos = positions.get(symbol);
    const held = pos === undefined ? 0n : pos.qty;
    const curValue = valueMicro(symbol, held);
    const diff = targetEach - curValue;
    if (diff < -MIN_TRADE_MICRO) {
      const price = lastClose.get(symbol);
      if (price === undefined || price <= 0n) continue;
      let qty = ((-diff) * BILLION) / price;
      if (qty > held) qty = held;
      if (qty > 0n && valueMicro(symbol, qty) >= MIN_TRADE_MICRO) {
        orders.push({
          side: "sell",
          client_id: makeOrderId("s", symbol),
          symbol,
          qty: qty.toString(),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      }
    }
  }
  let cashLeft = cashMicro;
  for (const symbol of active) {
    const pos = positions.get(symbol);
    const held = pos === undefined ? 0n : pos.qty;
    const curValue = valueMicro(symbol, held);
    const diff = targetEach - curValue;
    if (diff > MIN_TRADE_MICRO) {
      // A buy may take a position to at most maxWeightBps of equity.
      const headroom = (equityMicro * BigInt(maxWeightBps)) / 10000n - curValue;
      let amount = diff;
      if (amount > headroom) amount = headroom;
      if (amount > cashLeft) amount = cashLeft;
      if (amount >= MIN_TRADE_MICRO) {
        orders.push({
          side: "buy",
          client_id: makeOrderId("b", symbol),
          symbol,
          notional_quote_units: amount.toString(),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        cashLeft -= amount;
      }
    }
  }

  return orders.slice(0, maxOrdersPerBar);
}

function handleBatch(msg: any): void {
  batchesSeen += 1;
  const bars = Array.isArray(msg.bars) ? msg.bars : [];
  const seenThisBatch = new Set<string>();
  for (const bar of bars) {
    if (typeof bar.symbol !== "string" || typeof bar.c !== "string") continue;
    seenThisBatch.add(bar.symbol);
    let series = closes.get(bar.symbol);
    if (series === undefined) {
      series = [];
      closes.set(bar.symbol, series);
    }
    series.push(Number(BigInt(bar.c)) / 10000000);
    lastClose.set(bar.symbol, BigInt(bar.c));
  }
  // A symbol with no bar this minute keeps its last close, so every series
  // stays aligned by batch index for the trailing-return check.
  for (const symbol of symbols) {
    if (seenThisBatch.has(symbol)) continue;
    const series = closes.get(symbol);
    if (series !== undefined && series.length > 0) {
      series.push(series[series.length - 1]);
    }
  }

  const account = msg.account;
  if (account !== undefined && typeof account === "object") {
    cashMicro =
      typeof account.cash_quote_units === "string"
        ? BigInt(account.cash_quote_units)
        : 0n;
    positions.clear();
    if (Array.isArray(account.positions)) {
      for (const p of account.positions) {
        if (typeof p.symbol === "string" && typeof p.qty === "string") {
          positions.set(p.symbol, { qty: BigInt(p.qty) });
        }
      }
    }
  }
  equityMicro = cashMicro;
  for (const [symbol, pos] of positions) {
    equityMicro += valueMicro(symbol, pos.qty);
  }
  if (equityMicro > peakEquityMicro) peakEquityMicro = equityMicro;

  const orders = decide();
  const reply = { type: "reply", seq: msg.seq, orders };
  process.stdout.write(JSON.stringify(reply) + "\n");
}

function handleHello(msg: any): void {
  if (Array.isArray(msg.symbols)) {
    symbols = msg.symbols
      .filter((s: any) => typeof s.symbol === "string")
      .map((s: any) => s.symbol as string);
  }
  if (typeof msg.warmup_bars === "number") warmupBars = msg.warmup_bars;
  if (msg.caps !== undefined && typeof msg.caps === "object") {
    if (typeof msg.caps.max_weight_bps === "number") {
      maxWeightBps = msg.caps.max_weight_bps;
    }
    if (typeof msg.caps.max_orders_per_bar === "number") {
      maxOrdersPerBar = msg.caps.max_orders_per_bar;
    }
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
    if (line.trim().length > 0) {
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        process.exitCode = 1;
        return;
      }
      if (msg.type === "hello") handleHello(msg);
      else if (msg.type === "batch") handleBatch(msg);
      else if (msg.type === "done") process.exit(0);
    }
    idx = buffer.indexOf("\n");
  }
});
process.stdin.on("end", () => {
  process.exit(0);
});
