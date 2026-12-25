// Dip-and-regime rotation bot for the agent-fun/bars-replay/v1 protocol.
//
// Idea: hourly Solana majors mean-revert around a slow trend. Buy names that
// have dipped below their own short-term mean while the slow trend is still
// intact, size inversely to realized volatility, keep the book mostly
// invested, and cut exposure when breadth collapses or drawdown builds.
// Deterministic: no clock, no randomness, no network, stdlib only.

type SymInfo = { symbol: string; priceScale: number; qtyScale: number };
type Order =
  | { side: "buy"; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: "sell"; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

const MAX_SLIPPAGE_BPS = 300;
const REBALANCE_EVERY = 8; // bars between portfolio rebalances
const TOP_N = 4; // names held at most after a rebalance
const MAX_WEIGHT = 0.23; // stay under the 25% house cap
const MIN_WEIGHT = 0.07;
const STOP_LOSS = 0.12; // exit if 8% under average cost
const TRAIL_STOP = 0.1; // exit if 10% under the peak seen while held
const COOLDOWN_BARS = 6; // bars to sit out after a stop exit
const MIN_TRADE_USDC = 60;

let quoteScale = 6;
let warmupBars = 0;
const symInfo = new Map<string, SymInfo>();
const closes = new Map<string, number[]>();
const peakWhileHeld = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
let peakEquity = 0;
let orderCounter = 0;
let lastRebalanceSeq = -1000;

function ema(values: number[], period: number): number {
  const n = values.length;
  const p = Math.min(period, n);
  const k = 2 / (p + 1);
  let seed = 0;
  for (let i = n - p; i < n; i++) seed += values[i];
  let out = seed / p;
  for (let i = n - p + 1; i < n; i++) out = values[i] * k + out * (1 - k);
  return out;
}

function mean(values: number[]): number {
  let s = 0;
  for (const v of values) s += v;
  return values.length ? s / values.length : 0;
}

function stdev(values: number[]): number {
  if (values.length < 2) return 0;
  const m = mean(values);
  let s = 0;
  for (const v of values) s += (v - m) * (v - m);
  return Math.sqrt(s / (values.length - 1));
}

// Wilder-style RSI over the last `period` close-to-close changes.
function rsi(values: number[], period: number): number {
  const n = values.length;
  const p = Math.min(period, n - 1);
  if (p <= 0) return 50;
  let gain = 0;
  let loss = 0;
  for (let i = n - p; i < n; i++) {
    const d = values[i] - values[i - 1];
    if (d > 0) gain += d;
    else loss -= d;
  }
  if (loss === 0) return 100;
  const rs = gain / p / (loss / p);
  return 100 - 100 / (1 + rs);
}

type Stats = {
  symbol: string;
  price: number;
  trend: number; // fast EMA vs slow EMA, as a fraction
  z: number; // z-score of log price vs its 24-bar mean
  rsi: number;
  vol: number; // stdev of hourly log returns, 24 bars
  ret72: number;
  score: number;
};

function statsFor(symbol: string): Stats | null {
  const hist = closes.get(symbol);
  if (!hist || hist.length < 20) return null;
  const price = hist[hist.length - 1];
  if (!(price > 0)) return null;
  const fast = ema(hist, 12);
  const slow = ema(hist, 48);
  const trend = slow > 0 ? fast / slow - 1 : 0;
  const logs = hist.slice(-24).map((v) => Math.log(v));
  const sd = stdev(logs);
  const z = sd > 0 ? (logs[logs.length - 1] - mean(logs)) / sd : 0;
  const rets: number[] = [];
  for (let i = Math.max(1, hist.length - 24); i < hist.length; i++) {
    rets.push(Math.log(hist[i] / hist[i - 1]));
  }
  const vol = Math.max(stdev(rets), 0.002);
  const back = hist[Math.max(0, hist.length - 73)];
  const ret72 = back > 0 ? price / back - 1 : 0;
  const r = rsi(hist, 14);
  // Dip quality: oversold (negative z, low RSI) inside a non-broken trend.
  const dip = Math.max(0, -z) * 1.2 + Math.max(0, (48 - r) / 48) * 1.5;
  const trendScore = Math.max(-1, Math.min(1, trend * 12)) * 1.4;
  const calm = Math.max(0, 0.03 - vol) * 6; // prefer names that are not exploding
  const score = dip + trendScore + calm + Math.max(-0.5, Math.min(0.5, ret72)) * 0.4;
  return { symbol, price, trend, z, rsi: r, vol, ret72, score };
}

function handleBatch(msg: any): Order[] {
  const seq: number = msg.seq;
  for (const bar of msg.bars ?? []) {
    const info = symInfo.get(bar.symbol);
    if (!info) continue;
    const price = Number(BigInt(bar.c)) / 10 ** info.priceScale;
    if (!(price > 0)) continue;
    const hist = closes.get(bar.symbol) ?? [];
    hist.push(price);
    if (hist.length > 400) hist.splice(0, hist.length - 400);
    closes.set(bar.symbol, hist);
  }

  const account = msg.account ?? {};
  const q = 10 ** quoteScale;
  const cash = Number(BigInt(account.cash_quote_units ?? "0")) / q;
  const equity = Number(BigInt(account.equity_quote_units ?? "0")) / q;
  if (equity > peakEquity) peakEquity = equity;
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

  const held = new Map<string, { qtyUnits: bigint; qty: number; avgCost: number; value: number }>();
  for (const pos of account.positions ?? []) {
    const info = symInfo.get(pos.symbol);
    if (!info) continue;
    const qtyUnits = BigInt(pos.qty);
    const qty = Number(qtyUnits) / 10 ** info.qtyScale;
    if (qty <= 0) continue;
    const cost = Number(BigInt(pos.cost_quote_units ?? "0")) / q;
    const hist = closes.get(pos.symbol);
    const price = hist && hist.length ? hist[hist.length - 1] : 0;
    held.set(pos.symbol, {
      qtyUnits,
      qty,
      avgCost: qty > 0 ? cost / qty : 0,
      value: qty * price,
    });
    const prevPeak = peakWhileHeld.get(pos.symbol) ?? 0;
    if (price > prevPeak) peakWhileHeld.set(pos.symbol, price);
  }
  for (const symbol of [...peakWhileHeld.keys()]) {
    if (!held.has(symbol)) peakWhileHeld.delete(symbol);
  }

  const orders: Order[] = [];
  const nextId = () => `o${seq}-${orderCounter++}`;
  const inWarmup = warmupBars > 0 && seq < warmupBars;
  if (inWarmup || equity <= 0) return orders;

  // --- risk exits, checked every bar ---
  const stopped = new Set<string>();
  for (const [symbol, pos] of held) {
    const hist = closes.get(symbol);
    if (!hist || !hist.length) continue;
    const price = hist[hist.length - 1];
    const peak = peakWhileHeld.get(symbol) ?? price;
    const underCost = pos.avgCost > 0 && price < pos.avgCost * (1 - STOP_LOSS);
    const underPeak = peak > 0 && price < peak * (1 - TRAIL_STOP) && price > pos.avgCost;
    if (underCost || underPeak) {
      orders.push({
        side: "sell",
        client_id: nextId(),
        symbol,
        qty: pos.qtyUnits.toString(),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      stopped.add(symbol);
      cooldownUntil.set(symbol, seq + COOLDOWN_BARS);
      peakWhileHeld.delete(symbol);
    }
  }
  if (orders.length >= 14) return orders.slice(0, 14);
  if (seq - lastRebalanceSeq < REBALANCE_EVERY) return orders;
  lastRebalanceSeq = seq;

  // --- desired book ---
  const all: Stats[] = [];
  for (const symbol of symInfo.keys()) {
    const s = statsFor(symbol);
    if (s) all.push(s);
  }
  if (!all.length) return orders;
  const breadth = all.filter((s) => s.trend > 0).length / all.length;
  let exposure = breadth >= 0.5 ? 0.97 : breadth >= 0.3 ? 0.9 : 0.75;
  if (drawdown > 0.14) exposure *= 0.4;
  else if (drawdown > 0.08) exposure *= 0.65;

  const candidates = all
    .filter((s) => (cooldownUntil.get(s.symbol) ?? -1) <= seq)
    .filter((s) => s.trend > -0.08) // do not catch a falling knife
    .sort((a, b) => b.score - a.score)
    .slice(0, TOP_N);

  const desired = new Map<string, number>(); // symbol -> target weight
  if (candidates.length) {
    const invVol = candidates.map((s) => 1 / s.vol);
    const totalInv = invVol.reduce((a, b) => a + b, 0);
    candidates.forEach((s, i) => {
      let w = (exposure * invVol[i]) / totalInv;
      w = Math.max(MIN_WEIGHT, Math.min(MAX_WEIGHT, w));
      desired.set(s.symbol, w);
    });
    // Rescale after clipping so the book still sums to the exposure target.
    const sum = [...desired.values()].reduce((a, b) => a + b, 0);
    if (sum > 0) {
      for (const [symbol, w] of desired) {
        desired.set(symbol, Math.min(MAX_WEIGHT, (w * exposure) / sum));
      }
    }
  }

  // Sells first (frees cash), then buys.
  let cashLeft = cash;
  for (const [symbol, pos] of held) {
    if (stopped.has(symbol) || orders.length >= 14) continue;
    const target = (desired.get(symbol) ?? 0) * equity;
    const excess = pos.value - target;
    if (excess < MIN_TRADE_USDC) continue;
    const info = symInfo.get(symbol);
    if (!info) continue;
    const sellFrac = Math.min(1, excess / Math.max(pos.value, 1e-9));
    const sellUnits =
      sellFrac >= 0.999
        ? pos.qtyUnits
        : BigInt(Math.floor(Number(pos.qtyUnits) * sellFrac));
    if (sellUnits <= 0n) continue;
    orders.push({
      side: "sell",
      client_id: nextId(),
      symbol,
      qty: sellUnits.toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    cashLeft += excess * 0.99;
    if (sellFrac >= 0.999) peakWhileHeld.delete(symbol);
  }

  for (const [symbol, weight] of desired) {
    if (orders.length >= 14) break;
    const current = held.get(symbol)?.value ?? 0;
    const want = weight * equity - current;
    if (want < MIN_TRADE_USDC) continue;
    const spend = Math.min(want, cashLeft * 0.98);
    if (spend < MIN_TRADE_USDC) continue;
    const units = BigInt(Math.floor(spend * q));
    if (units <= 0n) continue;
    orders.push({
      side: "buy",
      client_id: nextId(),
      symbol,
      notional_quote_units: units.toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    cashLeft -= spend;
  }

  return orders.slice(0, 14);
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let idx = buffer.indexOf("\n");
  while (idx >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    idx = buffer.indexOf("\n");
    if (!line) continue;
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.type === "hello") {
      quoteScale = msg.capital?.quote_scale ?? 6;
      warmupBars = msg.warmup_bars ?? 0;
      for (const s of msg.symbols ?? []) {
        symInfo.set(s.symbol, {
          symbol: s.symbol,
          priceScale: s.price_scale,
          qtyScale: s.qty_scale,
        });
        if (!closes.has(s.symbol)) closes.set(s.symbol, []);
      }
    } else if (msg.type === "batch") {
      let orders: Order[] = [];
      try {
        orders = handleBatch(msg);
      } catch {
        orders = [];
      }
      process.stdout.write(
        JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n",
      );
    } else if (msg.type === "done") {
      process.exit(0);
    }
  }
});
