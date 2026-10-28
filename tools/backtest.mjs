// Backtest behind the agent's strategy: Coinbase 15m candles for BTC, ETH and SOL over
// 90 days, mean-reversion variants on 15m and 1h bars, chosen on the first 60 days and
// checked on the last 30. Run: node tools/backtest.mjs  (candles cache in your temp dir)
import { writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const DAYS = 90, G = 900;
async function load(p) {
  const f = join(tmpdir(), `halter-bt-${p}.json`);
  if (existsSync(f)) return JSON.parse(readFileSync(f, "utf8"));
  const out = new Map();
  let end = Math.floor(Date.now() / 1000);
  const stop = end - DAYS * 86400;
  while (end > stop) {
    const start = end - 300 * G;
    const r = await fetch(`https://api.exchange.coinbase.com/products/${p}/candles?granularity=${G}&start=${new Date(start * 1000).toISOString()}&end=${new Date(end * 1000).toISOString()}`, { headers: { "user-agent": "halter-bt" } });
    const j = await r.json();
    if (!Array.isArray(j)) throw new Error(JSON.stringify(j));
    for (const c of j) out.set(c[0], { t: c[0], l: c[1], h: c[2], o: c[3], c: c[4] });
    end = start;
    await new Promise((r) => setTimeout(r, 250));
  }
  const arr = [...out.values()].sort((a, b) => a.t - b.t);
  writeFileSync(f, JSON.stringify(arr));
  return arr;
}
const resample = (cs, k) => { const o = []; for (let i = 0; i + k <= cs.length; i += k) { const g = cs.slice(i, i + k); o.push({ t: g[0].t, o: g[0].o, c: g.at(-1).c, h: Math.max(...g.map((x) => x.h)), l: Math.min(...g.map((x) => x.l)) }); } return o; };
function atr(cs, n = 14) { let a = cs[0].h - cs[0].l; return cs.map((c, i) => { const tr = i ? Math.max(c.h - c.l, Math.abs(c.h - cs[i - 1].c), Math.abs(c.l - cs[i - 1].c)) : c.h - c.l; return (a = (a * (n - 1) + tr) / n); }); }
function bands(cs, n) { return cs.map((_, i) => { if (i < n) return null; const w = cs.slice(i - n + 1, i + 1).map((x) => x.c); const m = w.reduce((a, b) => a + b) / n; const sd = Math.sqrt(w.reduce((a, b) => a + (b - m) ** 2, 0) / n); return { m, sd }; }); }
function rsi(cs, n = 14) { let g = 0, l = 0; return cs.map((c, i) => { if (!i) return 50; const d = c.c - cs[i - 1].c; g = (g * (n - 1) + Math.max(d, 0)) / n; l = (l * (n - 1) + Math.max(-d, 0)) / n; return l === 0 ? 100 : 100 - 100 / (1 + g / l); }); }

function run(cs, P, from, to) {
  const A = atr(cs), B = bands(cs, P.n), R = rsi(cs), SLIP = 0.0003, RISK = 0.01;
  let eq = 1, pos = null; const trades = [];
  for (let i = P.n + 1; i < cs.length; i++) {
    const c = cs[i]; if (c.t < from || c.t >= to) { continue; }
    if (pos) {
      pos.bars++;
      let exit = null;
      if (pos.dir > 0 ? c.l <= pos.stop : c.h >= pos.stop) exit = pos.stop;
      else if (pos.dir > 0 ? c.h >= B[i].m : c.l <= B[i].m) exit = B[i].m;           // back to the mean
      else if (pos.bars >= P.maxBars) exit = c.c;
      if (exit !== null) { const ret = pos.dir * (exit - pos.entry) / pos.entry - 2 * SLIP; eq *= 1 + ret * pos.lev; trades.push({ t: c.t, ret: ret * pos.lev, r: ret * pos.lev / RISK }); pos = null; continue; }
    }
    if (!pos && B[i]) {
      const z = (c.c - B[i].m) / B[i].sd;
      const dir = z <= -P.k && R[i] < P.rsiLo ? 1 : z >= P.k && R[i] > 100 - P.rsiLo ? -1 : 0;
      if (dir) { const sd = P.stop * A[i] / c.c; const lev = Math.min(P.maxLev, RISK / sd); pos = { dir, entry: c.c, stop: c.c * (1 - dir * sd), lev, bars: 0 }; }
    }
  }
  const days = (to - from) / 86400;
  let peak = 1, dd = 0, e2 = 1; for (const t of trades) { e2 *= 1 + t.ret; peak = Math.max(peak, e2); dd = Math.max(dd, 1 - e2 / peak); }
  return { n: trades.length, perWk: +(trades.length / (days / 7)).toFixed(1), win: Math.round(trades.filter((t) => t.ret > 0).length / Math.max(1, trades.length) * 100), avgR: +(trades.reduce((s, t) => s + t.r, 0) / Math.max(1, trades.length)).toFixed(3), tot: +((eq - 1) * 100).toFixed(1), dd: +(dd * 100).toFixed(1) };
}
const P15 = Object.fromEntries(await Promise.all(["BTC-USD", "ETH-USD", "SOL-USD"].map(async (p) => [p, await load(p)])));
const end = P15["BTC-USD"].at(-1).t, split = end - 30 * 86400, start = P15["BTC-USD"][0].t;
const grid = [];
for (const tf of [1, 4]) for (const n of [20, 40]) for (const k of [2, 2.5]) for (const stop of [1.5, 2.5]) for (const rsiLo of [30, 100]) grid.push({ tf, n, k, stop, rsiLo, maxBars: tf === 1 ? 32 : 12, maxLev: 3 });
const rows = [];
for (const P of grid) {
  const r = {}; let insum = 0, outsum = 0;
  for (const [p, cs0] of Object.entries(P15)) { const cs = P.tf === 1 ? cs0 : resample(cs0, P.tf); const a = run(cs, P, start, split), b = run(cs, P, split, end + 1); r[p] = { in: a, out: b }; insum += a.tot; outsum += b.tot; }
  rows.push({ P, insum, outsum, r });
}
rows.sort((a, b) => b.insum - a.insum);
for (const x of rows.slice(0, 8)) {
  console.log(`tf ${x.P.tf * 15}m n${x.P.n} k${x.P.k} stop${x.P.stop} rsi${x.P.rsiLo} | IN-sample sum ${x.insum.toFixed(1)}% | OUT-of-sample sum ${x.outsum.toFixed(1)}%`);
  for (const [p, v] of Object.entries(x.r)) console.log(`   ${p.padEnd(8)} in ${JSON.stringify(v.in)}  out ${JSON.stringify(v.out)}`);
}
console.log("\nworst in-sample:", rows.at(-1).P, rows.at(-1).insum.toFixed(1), "| configs positive in-sample:", rows.filter((x) => x.insum > 0).length, "/", rows.length, "| positive out-of-sample:", rows.filter((x) => x.outsum > 0).length);
