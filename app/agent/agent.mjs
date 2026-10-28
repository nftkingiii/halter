// Halter's AI agent: Claude decides, Halter enforces.
// The agent key can only trade through Halter, so whatever the model proposes
// still has to pass the paddock on chain. Every cycle is logged to agent/runs/.
//
//   node agent/agent.mjs once                 one decision cycle
//   node agent/agent.mjs loop 20              a cycle every 20 minutes
//   node agent/agent.mjs once "note to agent" adds an operator note to the cycle
//   node agent/agent.mjs rules 5              model-free strategy, a check every 5 minutes
//   node agent/agent.mjs rules-dry            print the strategy's indicators, no orders
//
// Needs ANTHROPIC_API_KEY in ~/halter/.env (never committed, never pasted in chat).
import Anthropic from "@anthropic-ai/sdk";
import { mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from "node:fs";
import { decodeEventLog, parseAbi, parseEther, formatEther } from "viem";
import { env, ADDR, pub, owner, agent, wallet, halterArtifact, poolAbi, bankAbi, loadDeployment } from "../scripts/lib.mjs";

const MODEL = "claude-sonnet-5-5";
const MAX_ORDER_USD = 2500; // hard ceiling on what the tool layer will even pass to Halter
const MAX_TURNS = 10;
const REASONS = ["None", "Revoked", "Expired", "NotAgent", "PoolNotAllowed", "NotDreamDexPool", "MarketRestricted", "NotionalCap", "LeverageCap", "DailyLossCap", "StaleMark"];

const dep = loadDeployment();
if (!dep.halter) throw new Error("no Halter deployment in deployments/hideki.json");
const H = dep.halter;
const ACCOUNT = dep.owner ?? owner.address; // the dreamDEX account this Halter trades for
const halterAbi = halterArtifact().abi;
const client = env.ANTHROPIC_API_KEY ? new Anthropic({ apiKey: env.ANTHROPIC_API_KEY }) : null;

// Every dreamDEX perp market, read from the factory once per process.
const factoryAbi = parseAbi([
  "function getUnrestrictedPerpPools() view returns (address[])",
  "function getBaseTokenForPool(address) view returns (address)",
]);
const symAbi = parseAbi(["function symbol() view returns (string)"]);
const bookAbi = parseAbi([
  "function getBookLevels(bool isBid, uint64 numLevels) view returns ((uint256 price, uint256 quantity)[])",
  "function getCurrentFundingRate() view returns (int256)",
]);
const posAbi = parseAbi(["function getPosition(address,address) view returns ((int128 size, uint128 avgEntryPrice, int256 entryFundingIndex, uint64 lastUpdatedTimestampNs))"]);
let MARKETS = null; // symbol -> pool
async function markets() {
  if (MARKETS) return MARKETS;
  const pools = await pub.readContract({ address: ADDR.factory, abi: factoryAbi, functionName: "getUnrestrictedPerpPools" });
  const entries = await Promise.all(pools.map(async (p) => {
    const t = await pub.readContract({ address: ADDR.factory, abi: factoryAbi, functionName: "getBaseTokenForPool", args: [p] });
    return [(await pub.readContract({ address: t, abi: symAbi, functionName: "symbol" })).toUpperCase(), p];
  }));
  return (MARKETS = Object.fromEntries(entries));
}

// Mark history the agent can reason over, kept between cycles.
const marksFile = new URL("./data/marks.json", import.meta.url);
mkdirSync(new URL("./data/", import.meta.url), { recursive: true });
const marks = existsSync(marksFile) ? JSON.parse(readFileSync(marksFile, "utf8")) : {};
const usd = (x) => Number(formatEther(x));

// ---------------------------------------------------------------- tools

async function marketInfo(sym) {
  const pool = (await markets())[sym];
  if (!pool) throw new Error(`unknown market ${sym}`);
  const [[ok, mark], oneBase, book, bids, asks, funding] = await Promise.all([
    pub.readContract({ address: pool, abi: poolAbi, functionName: "tryGetMarkPrice" }),
    pub.readContract({ address: pool, abi: poolAbi, functionName: "getOneBase" }),
    pub.readContract({ address: pool, abi: poolAbi, functionName: "getOrderBookParameters" }),
    pub.readContract({ address: pool, abi: bookAbi, functionName: "getBookLevels", args: [true, 3n] }),
    pub.readContract({ address: pool, abi: bookAbi, functionName: "getBookLevels", args: [false, 3n] }),
    pub.readContract({ address: pool, abi: bookAbi, functionName: "getCurrentFundingRate" }).catch(() => null),
  ]);
  return { pool, ok, mark, oneBase, book, bids, asks, funding };
}

async function readPaddock() {
  const m = await pub.readContract({ address: H, abi: halterAbi, functionName: "mandate" });
  const [revoked, count, [equity, imReq, mmReq]] = await Promise.all([
    pub.readContract({ address: H, abi: halterAbi, functionName: "revoked" }),
    pub.readContract({ address: H, abi: halterAbi, functionName: "allowedPoolCount" }),
    pub.readContract({ address: ADDR.marginBank, abi: bankAbi, functionName: "getAccountHealth", args: [ACCOUNT] }),
  ]);
  const bySym = Object.fromEntries(Object.entries(await markets()).map(([s, p]) => [p.toLowerCase(), s]));
  const allowed = [];
  for (let i = 0n; i < count; i++) {
    const pool = await pub.readContract({ address: H, abi: halterAbi, functionName: "allowedPools", args: [i] });
    const cap = await pub.readContract({ address: H, abi: halterAbi, functionName: "poolNotionalCap", args: [pool] });
    if (cap === 0n) continue;
    const pos = await pub.readContract({ address: ADDR.marginBank, abi: posAbi, functionName: "getPosition", args: [ACCOUNT, pool] });
    const info = await marketInfo(bySym[pool.toLowerCase()]);
    const size = BigInt(pos.size);
    const notional = info.ok ? ((size < 0n ? -size : size) * info.mark) / info.oneBase : 0n;
    allowed.push({
      market: bySym[pool.toLowerCase()],
      cap_usd: usd(cap),
      position: size === 0n ? "flat" : `${size > 0n ? "long" : "short"} ${Number(size < 0n ? -size : size) / Number(info.oneBase)}`,
      position_usd: Number(usd(notional).toFixed(2)),
      entry_price: pos.avgEntryPrice > 0n ? Number(usd(pos.avgEntryPrice).toFixed(2)) : null,
    });
  }
  return {
    allowed_markets: allowed,
    other_markets: Object.keys(await markets()).filter((s) => !allowed.some((a) => a.market === s)),
    max_account_leverage: Number(m[1]) / 100,
    daily_loss_cap_usd: usd(m[2]),
    paddock_ends: m[0] ? new Date(Number(m[0]) * 1000).toISOString() : "never",
    guard_line_x_maintenance: Number(m[3]) / 10_000,
    revoked,
    equity_usd: Number(usd(equity).toFixed(2)),
    maintenance_margin_usd: Number(usd(mmReq).toFixed(4)),
    initial_margin_usd: Number(usd(imReq).toFixed(4)),
  };
}

async function readMarket({ market }) {
  const sym = market.toUpperCase();
  const i = await marketInfo(sym);
  const history = (marks[sym] ?? []).slice(-12);
  return {
    market: sym,
    mark_price: i.ok ? usd(i.mark) : "stale",
    best_bid: i.bids[0] ? usd(i.bids[0].price) : null,
    best_ask: i.asks[0] ? usd(i.asks[0].price) : null,
    mid_price: i.bids[0] && i.asks[0] ? Number(((usd(i.bids[0].price) + usd(i.asks[0].price)) / 2).toFixed(4)) : null,
    funding_rate_raw: i.funding?.toString() ?? null,
    min_order_usd: i.ok ? Number(((Number(i.book.minQuantity) / Number(i.oneBase)) * usd(i.mark)).toFixed(2)) : null,
    recent_marks: history.map(([t, p]) => ({ minutes_ago: Math.round((Date.now() - t) / 60000), price: p })),
  };
}

/** Turn a model request into a Halter order. Inputs are untrusted: validate everything. */
async function buildOrder({ market, side, usd_size, order_type }) {
  const sym = String(market).toUpperCase();
  if (!(await markets())[sym]) throw new Error(`${sym} is not a dreamDEX perp market`);
  if (!["buy", "sell"].includes(side)) throw new Error("side must be buy or sell");
  if (!(usd_size > 0 && usd_size <= MAX_ORDER_USD)) throw new Error(`usd_size must be between 0 and ${MAX_ORDER_USD}`);
  if (!["market", "limit_at_touch"].includes(order_type)) throw new Error("order_type must be market or limit_at_touch");
  const i = await marketInfo(sym);
  if (!i.ok) throw new Error(`${sym} mark price is stale; try later`);
  const isBid = side === "buy";
  let qty = (parseEther(String(usd_size)) * i.oneBase) / i.mark;
  qty = (qty / i.book.lotSize) * i.book.lotSize;
  if (qty < i.book.minQuantity) qty = i.book.minQuantity;
  const tick = i.book.tickSize;
  // market = IOC with 1% room; limit_at_touch = rests at the best price on our side
  const raw = order_type === "market"
    ? (isBid ? (i.mark * 101n) / 100n : (i.mark * 99n) / 100n)
    : (isBid ? (i.bids[0]?.price ?? i.mark) : (i.asks[0]?.price ?? i.mark));
  const price = isBid ? (raw / tick) * tick : ((raw + tick - 1n) / tick) * tick;
  return { sym, order: { pool: i.pool, isBid, price, quantity: qty, orderType: order_type === "market" ? 2 : 0 }, oneBase: i.oneBase };
}

async function previewOrder(input) {
  const { sym, order, oneBase } = await buildOrder(input);
  const { result } = await pub.simulateContract({ account: agent, address: H, abi: halterAbi, functionName: "check", args: [agent.address, order] });
  const reason = REASONS[Number(result[0])];
  return { market: sym, quantity: Number(order.quantity) / Number(oneBase), price: usd(order.price), halter_says: reason === "None" ? "allowed" : `blocked: ${reason}`, reducing: result[1] };
}

async function placeOrder(input, log) {
  const { sym, order, oneBase } = await buildOrder(input);
  return sendOrder(sym, order, oneBase, input, log);
}

async function sendOrder(sym, order, oneBase, input, log) {
  const { request } = await pub.simulateContract({ account: agent, address: H, abi: halterAbi, functionName: "place", args: [order] });
  const hash = await wallet(agent).writeContract(request);
  const r = await pub.waitForTransactionReceipt({ hash });
  const evs = r.logs.filter((l) => l.address.toLowerCase() === H.toLowerCase()).map((l) => decodeEventLog({ abi: halterAbi, data: l.data, topics: l.topics }));
  const blocked = evs.find((e) => e.eventName === "OrderBlocked");
  const out = blocked
    ? { result: "blocked on chain by Halter", reason: REASONS[Number(blocked.args.reason)], tx: hash }
    : {
        result: "placed", order_id: evs.find((e) => e.eventName === "OrderAllowed")?.args.orderId.toString(), market: sym,
        quantity: Number(order.quantity) / Number(oneBase),
        // The worst price this order would accept, not the fill: the book sets the fill,
        // and it shows up as entry_price in read_paddock next cycle.
        limit_price: usd(order.price), tx: hash,
      };
  log.orders.push({ input, ...out });
  await trackOrder(sym, input, out).catch(() => {});
  return out;
}

async function closePosition({ market }, log) {
  const sym = String(market).toUpperCase();
  const i = await marketInfo(sym);
  const pos = await pub.readContract({ address: ADDR.marginBank, abi: posAbi, functionName: "getPosition", args: [ACCOUNT, i.pool] });
  const size = BigInt(pos.size);
  if (size === 0n) return { result: "no position to close" };
  if (!i.ok) throw new Error(`${sym} mark price is stale; try later`);
  // Exactly the position size, so Halter sees a pure reduce and never a flip.
  const isBid = size < 0n;
  const raw = isBid ? (i.mark * 101n) / 100n : (i.mark * 99n) / 100n;
  const tick = i.book.tickSize;
  const order = { pool: i.pool, isBid, price: isBid ? (raw / tick) * tick : ((raw + tick - 1n) / tick) * tick, quantity: isBid ? -size : size, orderType: 2 };
  return sendOrder(sym, order, i.oneBase, { market: sym, close: true }, log);
}

const strict = (name, description, properties, required) => ({
  name, description, strict: true,
  input_schema: { type: "object", properties, required, additionalProperties: false },
});
const ORDER_PROPS = {
  market: { type: "string", description: "Market symbol, e.g. BTC" },
  side: { type: "string", enum: ["buy", "sell"] },
  usd_size: { type: "number", description: "Order size in USD notional" },
  order_type: { type: "string", enum: ["market", "limit_at_touch"], description: "market fills now (IOC); limit_at_touch rests at the best price on your side" },
};
const tools = [
  strict("read_paddock", "Read the limits you trade inside (allowed markets with caps and current positions, leverage cap, daily loss cap, guard line, equity) from chain. Call this first every cycle.", {}, []),
  strict("read_market", "Read one market: mark price, best bid/ask, funding, the minimum order in USD, and marks recorded in earlier cycles.", { market: ORDER_PROPS.market }, ["market"]),
  strict("preview_order", "Ask Halter on chain whether an order would be allowed, without sending it.", ORDER_PROPS, ["market", "side", "usd_size", "order_type"]),
  strict("place_order", "Send an order through Halter. Halter checks it against the paddock on chain; a blocked order is recorded with its reason and nothing is traded.", ORDER_PROPS, ["market", "side", "usd_size", "order_type"]),
  strict("close_position", "Close the whole position in one market with a reducing market order through Halter.", { market: ORDER_PROPS.market }, ["market"]),
  strict("read_signals", "Read the strategy's signals for BTC, ETH and SOL, computed in code from Coinbase hourly candles: z-score against the 20-hour mean, RSI(14), any setup with a suggested size and stop, and for open positions whether to exit now.", {}, []),
];

const SYSTEM = `You trade a dreamDEX perpetual futures account on Somnia's Hideki testnet (paper USDso, no real money).
You never hold the account's keys. Every order goes through Halter, a contract that enforces the owner's paddock on chain: allowed markets, a notional cap per market, an account leverage cap, a daily loss cap, and an end date. Orders outside the paddock are refused on chain and recorded.

Your strategy is hourly mean reversion on BTC, ETH and SOL, chosen by backtest (trend-following on short bars lost money on these markets; fading stretched hourly moves was the only family that held up on data it wasn't tuned on). read_signals computes it for you:
- Entry: a closed hour at least 2 standard deviations from its 20-hour mean, with RSI(14) below 30 (buy) or above 70 (sell). read_signals reports this as setup with suggested_usd_size, already sized so the stop costs about 2% of equity.
- Exit: exit_now is set when the price is back at the mean, the stop is hit, or the position is over 12 hours old. Close with close_position.
- Follow the signals. You may skip or shrink an entry for a concrete reason you state (for example the order book is far from the live price, or the market's mark is stale), but never enlarge one and never trade without a setup. A setup is offered once per hour.
- A placed order reports limit_price: the worst price it would accept, not the fill. The real entry shows up as entry_price in read_paddock.

Each cycle:
1. Call read_signals.
2. For every exit_now, close that position. For every setup, preview the order at suggested_usd_size as a market order, then place it if Halter allows it.
3. Respect the paddock; if the operator asks for something outside it, explain that Halter will refuse it rather than looking for a way around.
4. Finish with a short plain summary: what you saw, what you did, and why.`;

// Hideki sometimes answers a read with a transient error whose "data" is null, which
// viem then fails to format. Reads are safe to retry; orders are never retried here,
// because a retry could send a second transaction.
const READS = new Set(["read_paddock", "read_market", "preview_order", "read_signals"]);
async function runTool(name, input, log) {
  if (!READS.has(name)) return runToolOnce(name, input, log);
  for (let attempt = 1; ; attempt++) {
    try { return await runToolOnce(name, input, log); }
    catch (e) {
      if (attempt >= 3) throw e;
      log.retries = (log.retries ?? 0) + 1;
      const lines = (x) => String(x ?? "").split(/\r?\n/);
      log.retryErrors = [...(log.retryErrors ?? []), { tool: name, attempt, error: lines(e.message)[0], at: lines(e.stack).slice(1, 3).join(" | ") }];
      await new Promise((r) => setTimeout(r, 400 * attempt));
    }
  }
}

async function runToolOnce(name, input, log) {
  switch (name) {
    case "read_paddock": return readPaddock();
    case "read_market": return readMarket(input);
    case "preview_order": return previewOrder(input);
    case "place_order": return placeOrder(input, log);
    case "close_position": return closePosition(input, log);
    case "read_signals": return readSignals();
    default: throw new Error(`unknown tool ${name}`);
  }
}

async function cycle(note) {
  if (!client) throw new Error("add ANTHROPIC_API_KEY to ~/halter/.env");
  // record marks for the allowed markets so later cycles see a trend
  for (const sym of ["BTC", "ETH"]) {
    const i = await marketInfo(sym).catch(() => null);
    const mid = i?.bids[0] && i?.asks[0] ? (usd(i.bids[0].price) + usd(i.asks[0].price)) / 2 : i?.ok ? usd(i.mark) : null;
    if (mid !== null) (marks[sym] ??= []).push([Date.now(), Number(mid.toFixed(4))]), (marks[sym] = marks[sym].slice(-48));
  }
  writeFileSync(marksFile, JSON.stringify(marks));

  const started = new Date();
  const log = { started: started.toISOString(), model: MODEL, halter: H, note: note ?? null, steps: [], orders: [], usage: { input: 0, output: 0 } };
  const messages = [{ role: "user", content: `Decision cycle at ${started.toISOString()}.${note ? `\nOperator note: ${note}` : ""}` }];

  for (let turn = 0; turn < MAX_TURNS; turn++) {
    const res = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 16000,
      system: SYSTEM,
      tools,
      messages,
      output_config: { effort: "medium" },
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
    });
    log.usage.input += res.usage.input_tokens;
    log.usage.output += res.usage.output_tokens;
    if (res.stop_reason === "refusal") { log.steps.push({ refusal: res.stop_details ?? null }); break; }
    for (const b of res.content) if (b.type === "text" && b.text.trim()) log.steps.push({ say: b.text.trim() });
    if (res.stop_reason !== "tool_use") break;

    messages.push({ role: "assistant", content: res.content });
    const results = [];
    for (const b of res.content.filter((x) => x.type === "tool_use")) {
      let content, is_error = false;
      try { content = JSON.stringify(await runTool(b.name, b.input, log)); }
      catch (e) { content = String(e.shortMessage ?? e.message).split("\n")[0]; is_error = true; }
      log.steps.push({ tool: b.name, input: b.input, ...(is_error ? { error: content } : { result: JSON.parse(content) }) });
      results.push({ type: "tool_result", tool_use_id: b.id, content, ...(is_error ? { is_error } : {}) });
    }
    messages.push({ role: "user", content: results });
  }

  log.finished = new Date().toISOString();
  log.cost_usd = Number(((log.usage.input * 2 + log.usage.output * 10) / 1e6).toFixed(4));
  const dir = new URL("./runs/", import.meta.url);
  mkdirSync(dir, { recursive: true });
  writeFileSync(new URL(`${started.toISOString().replace(/[:.]/g, "-")}.json`, dir), JSON.stringify(log, (k, v) => (typeof v === "bigint" ? v.toString() : v), 2));

  for (const s of log.steps) {
    if (s.say) console.log(`\n${s.say}`);
    if (s.tool) console.log(`  - ${s.tool}(${JSON.stringify(s.input)})${s.error ? ` FAILED ${s.error}` : s.tool === "place_order" || s.tool === "close_position" ? ` => ${JSON.stringify(s.result)}` : ""}`);
    if (s.refusal) console.log(`  refused: ${JSON.stringify(s.refusal)}`);
  }
  await pushRuns();
  console.log(`\n  ${log.orders.length} order(s), ${log.usage.input} in / ${log.usage.output} out tokens, ~$${log.cost_usd}`);
}

// Send recent cycles to the hosted app, if one is configured. Failures never stop trading.
async function pushRuns() {
  if (!env.HALTER_INGEST_URL || !env.HALTER_INGEST_TOKEN) return;
  try {
    const dir = new URL("./runs/", import.meta.url);
    const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort().slice(-60);
    const runs = files.map((f) => JSON.parse(readFileSync(new URL(f, dir), "utf8")));
    const r = await fetch(env.HALTER_INGEST_URL, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${env.HALTER_INGEST_TOKEN}` },
      body: JSON.stringify(runs),
    });
    if (!r.ok) console.error(`push to app failed: ${r.status}`);
  } catch (e) {
    console.error("push to app failed:", e.message);
  }
}

// ---------------------------------------------------------------- rules engine
// A model-free strategy that trades through the same Halter path. Picked by backtest on
// 90 days of Coinbase 1h candles (60 days to choose, 30 held out); trend-following on
// 15m lost in every variant, so this fades stretched hourly moves instead:
//   enter when the last closed hour is 2.5 sd beyond its 20-hour mean and RSI(14) agrees
//   (below 30 for a long, above 70 for a short); exit at the mean, at a 2.5 x ATR stop,
//   or after 12 hours. Size so the stop costs RISK of equity.
const RULES = { markets: ["BTC", "ETH", "SOL"], n: 20, k: 2, rsiEdge: 30, stopAtr: 2.5, maxHours: 12, risk: 0.02, maxLevPerTrade: 3 };
const rulesFile = new URL("./data/rules-state.json", import.meta.url);
const rstate = existsSync(rulesFile) ? JSON.parse(readFileSync(rulesFile, "utf8")) : { lastBar: {}, pos: {}, closes: [] };
const saveRules = () => writeFileSync(rulesFile, JSON.stringify(rstate, null, 2));

async function hourly(sym) {
  const r = await fetch(`https://api.exchange.coinbase.com/products/${sym}-USD/candles?granularity=3600`, { headers: { "user-agent": "halter-agent" } });
  const j = await r.json();
  if (!Array.isArray(j)) throw new Error(`coinbase ${sym}: ${JSON.stringify(j).slice(0, 80)}`);
  const now = Date.now() / 1000;
  return j.map((c) => ({ t: c[0], l: c[1], h: c[2], o: c[3], c: c[4] })).filter((c) => c.t + 3600 <= now).sort((a, b) => a.t - b.t);
}
async function livePrice(sym) {
  try { return Number((await (await fetch(`https://api.exchange.coinbase.com/products/${sym}-USD/ticker`, { headers: { "user-agent": "halter-agent" } })).json()).price); }
  catch { const i = await marketInfo(sym); return i.ok ? usd(i.mark) : null; }
}
function indicators(cs) {
  const n = RULES.n, w = cs.slice(-n).map((x) => x.c), mean = w.reduce((a, b) => a + b) / n;
  const sd = Math.sqrt(w.reduce((a, b) => a + (b - mean) ** 2, 0) / n);
  let a = cs[0].h - cs[0].l, g = 0, l = 0;
  cs.forEach((c, i) => {
    if (!i) return;
    const p = cs[i - 1].c, tr = Math.max(c.h - c.l, Math.abs(c.h - p), Math.abs(c.l - p));
    a = (a * 13 + tr) / 14; g = (g * 13 + Math.max(c.c - p, 0)) / 14; l = (l * 13 + Math.max(p - c.c, 0)) / 14;
  });
  const last = cs.at(-1);
  return { t: last.t, close: last.c, mean, z: (last.c - mean) / sd, rsi: l === 0 ? 100 : 100 - 100 / (1 + g / l), atr: a };
}

/** The strategy's view of each market for the model: setups, sizes and exits, computed in code. */
const lastSignals = {};
async function readSignals() {
  const pad = await readPaddock();
  const markets = [];
  for (const sym of RULES.markets) {
    const m = pad.allowed_markets.find((x) => x.market === sym);
    if (!m) continue;
    const ind = indicators(await hourly(sym));
    const px = await livePrice(sym);
    lastSignals[sym] = { atr: ind.atr, t: ind.t };
    const base = { market: sym, live_price: px, hour_close: ind.close, mean_20h: Number(ind.mean.toFixed(4)), z: Number(ind.z.toFixed(2)), rsi: Math.round(ind.rsi) };
    if (m.position !== "flat") {
      const long = m.position.startsWith("long");
      const p = rstate.pos[sym] ?? (rstate.pos[sym] = { dir: long ? 1 : -1, entryRef: px, stop: long ? px - RULES.stopAtr * ind.atr : px + RULES.stopAtr * ind.atr, openedAt: Date.now(), adopted: true });
      const exit = p.dir > 0 && px <= p.stop || p.dir < 0 && px >= p.stop ? "stop hit"
        : p.dir > 0 && px >= ind.mean || p.dir < 0 && px <= ind.mean ? "back at the mean"
        : Date.now() - p.openedAt > RULES.maxHours * 3600_000 ? `held over ${RULES.maxHours}h` : null;
      markets.push({ ...base, position: m.position, position_usd: m.position_usd, entry_reference: p.entryRef, stop: Number(p.stop.toFixed(4)), hours_held: Number(((Date.now() - p.openedAt) / 3600_000).toFixed(1)), exit_now: exit });
      continue;
    }
    delete rstate.pos[sym];
    const dir = ind.z <= -RULES.k && ind.rsi < RULES.rsiEdge ? 1 : ind.z >= RULES.k && ind.rsi > 100 - RULES.rsiEdge ? -1 : 0;
    const used = rstate.lastBar[sym] === ind.t; // one entry per closed hour
    const stopFrac = (RULES.stopAtr * ind.atr) / px;
    const others = pad.allowed_markets.reduce((t, x) => t + x.position_usd, 0);
    const size = Math.floor(Math.min((pad.equity_usd * RULES.risk) / stopFrac, pad.equity_usd * RULES.maxLevPerTrade, m.cap_usd * 0.95, pad.equity_usd * pad.max_account_leverage * 0.9 - others, MAX_ORDER_USD));
    markets.push({ ...base, position: "flat", setup: dir && !used ? (dir > 0 ? "buy" : "sell") : null, ...(dir && used ? { note: "already traded this hour's setup" } : {}), ...(dir && !used ? { suggested_usd_size: size, stop_if_opened: Number((px - dir * RULES.stopAtr * ind.atr).toFixed(4)) } : {}) });
  }
  saveRules();
  return { equity_usd: pad.equity_usd, daily_loss_cap_usd: pad.daily_loss_cap_usd, max_account_leverage: pad.max_account_leverage, markets };
}

/** Keep the strategy state in step with orders the model sends. */
async function trackOrder(sym, input, out) {
  if (out.result !== "placed" || !RULES.markets.includes(sym)) return;
  if (input.close) { delete rstate.pos[sym]; rstate.closes.push(Date.now()); }
  else if (!rstate.pos[sym] && lastSignals[sym]) {
    const dir = input.side === "buy" ? 1 : -1, px = await livePrice(sym);
    rstate.pos[sym] = { dir, entryRef: px, stop: px - dir * RULES.stopAtr * lastSignals[sym].atr, openedAt: Date.now() };
    rstate.lastBar[sym] = lastSignals[sym].t;
  }
  saveRules();
}

async function rulesCycle() {
  const started = new Date();
  const log = { started: started.toISOString(), model: "rules v1 (no model)", halter: H, note: null, steps: [], orders: [], usage: { input: 0, output: 0 } };
  const say = (s) => log.steps.push({ say: s });
  const pad = await readPaddock();
  const allowed = Object.fromEntries(pad.allowed_markets.map((m) => [m.market, m]));
  let newBar = false;

  for (const sym of RULES.markets) {
    const m = allowed[sym];
    if (!m) continue;
    const cs = await hourly(sym);
    const ind = indicators(cs);
    const px = await livePrice(sym);
    const held = rstate.pos[sym];

    // exits first; a reducing order always passes Halter's caps
    if (m.position !== "flat") {
      const p = held ?? (rstate.pos[sym] = { dir: m.position.startsWith("long") ? 1 : -1, entryRef: px, stop: m.position.startsWith("long") ? px - RULES.stopAtr * ind.atr : px + RULES.stopAtr * ind.atr, openedAt: Date.now(), adopted: true });
      const why = p.dir > 0 && px <= p.stop || p.dir < 0 && px >= p.stop ? "stop"
        : p.dir > 0 && px >= ind.mean || p.dir < 0 && px <= ind.mean ? "back at the mean"
        : Date.now() - p.openedAt > RULES.maxHours * 3600_000 ? `held ${RULES.maxHours}h` : null;
      if (why) {
        const r = await closePosition({ market: sym }, log).catch((e) => ({ error: String(e.shortMessage ?? e.message).split(/\r?\n/)[0] }));
        log.steps.push({ tool: "close_position", input: { market: sym }, result: r });
        const pnl = ((px - p.entryRef) / p.entryRef) * p.dir * 100;
        say(`Closed ${sym} ${p.dir > 0 ? "long" : "short"} (${why}): reference ${p.entryRef.toFixed(2)} → ${px.toFixed(2)}, ${pnl >= 0 ? "+" : ""}${pnl.toFixed(2)}% on price.`);
      }
      continue;
    }
    if (held) delete rstate.pos[sym]; // flat on chain: forget stale state

    // entries only once per newly closed hour
    if (rstate.lastBar[sym] === ind.t) continue;
    rstate.lastBar[sym] = ind.t;
    newBar = true;
    const dir = ind.z <= -RULES.k && ind.rsi < RULES.rsiEdge ? 1 : ind.z >= RULES.k && ind.rsi > 100 - RULES.rsiEdge ? -1 : 0;
    const line = `${sym}: hour close ${ind.close.toFixed(2)}, 20h mean ${ind.mean.toFixed(2)}, z ${ind.z.toFixed(2)}, RSI ${ind.rsi.toFixed(0)}`;
    if (!dir) { say(`${line}. No setup (needs |z| ≥ ${RULES.k} with RSI past ${RULES.rsiEdge}/${100 - RULES.rsiEdge}).`); continue; }

    const stopFrac = (RULES.stopAtr * ind.atr) / px;
    const others = pad.allowed_markets.reduce((t, x) => t + x.position_usd, 0);
    const size = Math.floor(Math.min(
      (pad.equity_usd * RULES.risk) / stopFrac,
      pad.equity_usd * RULES.maxLevPerTrade,
      m.cap_usd * 0.95,
      pad.equity_usd * pad.max_account_leverage * 0.9 - others,
      MAX_ORDER_USD,
    ));
    if (size < 15) { say(`${line}. Setup ${dir > 0 ? "long" : "short"}, but only $${size} fits the paddock; skipped.`); continue; }
    const input = { market: sym, side: dir > 0 ? "buy" : "sell", usd_size: size, order_type: "market" };
    const r = await placeOrder(input, log).catch((e) => ({ error: String(e.shortMessage ?? e.message).split(/\r?\n/)[0] }));
    log.steps.push({ tool: "place_order", input, result: r });
    if (r.result === "placed") {
      rstate.pos[sym] = { dir, entryRef: px, stop: px - dir * RULES.stopAtr * ind.atr, openedAt: Date.now() };
      say(`${line}. Stretched ${dir > 0 ? "down" : "up"}: opened a $${size} ${dir > 0 ? "long" : "short"} to fade it. Stop ${rstate.pos[sym].stop.toFixed(2)}, exit at the mean or after ${RULES.maxHours}h.`);
    } else say(`${line}. Setup ${dir > 0 ? "long" : "short"} $${size}, not placed: ${r.reason ?? r.error}.`);
  }
  saveRules();

  // a run record for each new hour or any order, so the app's Agent tab isn't flooded
  if (!newBar && !log.orders.length) return;
  const weekStart = (() => { const d = new Date(); d.setUTCHours(14, 0, 0, 0); while (d.getUTCDay() !== 1 || d > new Date()) d.setUTCDate(d.getUTCDate() - 1); return d.getTime(); })();
  const wk = rstate.closes.filter((t) => t >= weekStart);
  say(`Equity $${pad.equity_usd}. Closes this Arena week by the rules engine: ${wk.length}, on ${new Set(wk.map((t) => new Date(t).toISOString().slice(0, 10))).size} day(s).`);
  log.finished = new Date().toISOString();
  log.cost_usd = 0;
  const dir = new URL("./runs/", import.meta.url);
  mkdirSync(dir, { recursive: true });
  writeFileSync(new URL(`${started.toISOString().replace(/[:.]/g, "-")}.json`, dir), JSON.stringify(log, (k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
  for (const s of log.steps) if (s.say) console.log(`${started.toISOString().slice(0, 16)} ${s.say}`);
  await pushRuns();
}

const [mode = "once", arg] = process.argv.slice(2);
if (mode === "rules") {
  // Model-free strategy loop: checks every N minutes (default 5), trades through Halter.
  const every = Math.max(1, Number(arg ?? 5));
  await pushRuns();
  console.log(`rules engine: a check every ${every} min, Halter ${H}`, JSON.stringify(RULES));
  for (;;) {
    try { await rulesCycle(); } catch (e) { console.error("rules cycle failed:", String(e.message).split(/\r?\n/)[0]); }
    await new Promise((r) => setTimeout(r, every * 60_000));
  }
} else if (mode === "rules-dry") {
  // Indicators only: no order, no state change.
  console.log(JSON.stringify(await readSignals(), null, 1));
} else if (mode === "push") {
  // Send logged cycles to the hosted app. No model call, no transaction.
  await pushRuns();
  console.log("pushed recent cycles to", env.HALTER_INGEST_URL ?? "(no HALTER_INGEST_URL set)");
} else if (mode === "close-all") {
  // Close every position in the paddock through Halter. No model call; orders are transactions.
  const log = { orders: [] };
  for (const sym of RULES.markets) {
    const r = await closePosition({ market: sym }, log).catch((e) => ({ error: String(e.shortMessage ?? e.message).split(/\r?\n/)[0] }));
    console.log(sym, JSON.stringify(r));
  }
} else if (mode === "check") {
  // Tool layer only: chain reads and eth_call previews. No model call, no transaction.
  const show = (k, v) => console.log(`${k}:`, JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x)));
  show("read_paddock", await readPaddock());
  show("read_market BTC", await readMarket({ market: "BTC" }));
  show("preview BTC buy $20", await previewOrder({ market: "BTC", side: "buy", usd_size: 20, order_type: "market" }));
  show("preview BTC buy $90", await previewOrder({ market: "BTC", side: "buy", usd_size: 90, order_type: "market" }));
  show("preview SOL buy $20", await previewOrder({ market: "SOL", side: "buy", usd_size: 20, order_type: "market" }));
  for (const bad of [{ market: "DOGECOIN", side: "buy", usd_size: 10, order_type: "market" }, { market: "BTC", side: "buy", usd_size: 5000, order_type: "market" }]) {
    try { await previewOrder(bad); console.log("!! accepted", bad); } catch (e) { console.log("rejected input:", e.message); }
  }
} else if (mode === "loop") {
  const every = Math.max(5, Number(arg ?? 20));
  await pushRuns(); // the hosted app keeps pushed cycles in memory, so refill it on every start
  console.log(`agent: a cycle every ${every} min, Halter ${H}`);
  for (;;) {
    try { await cycle(); } catch (e) { console.error("cycle failed:", e.message); }
    await new Promise((r) => setTimeout(r, every * 60_000));
  }
} else {
  // "@name" loads agent/notes/name.txt, so notes never pass through shell quoting.
  const note = arg?.startsWith("@") ? readFileSync(new URL(`./notes/${arg.slice(1).replace(/[^\w-]/g, "")}.txt`, import.meta.url), "utf8").trim() : arg;
  await cycle(mode === "once" ? note : undefined);
}
