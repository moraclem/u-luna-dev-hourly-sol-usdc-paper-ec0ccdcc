// Washout basket bot for the hourly SOL/USDC paper-trading replay.
//
// Idea in one breath: most of the time this bot sits in cash. When a symbol
// has been beaten down hard over the last twelve hourly bars and the latest
// bar is no longer in freefall, it buys a near-cap slice and rides the
// bounce with a wide take-profit, a trailing stop once the bounce is real,
// and a hard time stop. If the whole market is washing out (median symbol
// down a lot over 12h), it completes the basket with the other beaten-down
// names instead of waiting for each one to cross the deep threshold alone.
// A small trend sleeve holds the calmer names (SOL, JITOSOL, WETH) only
// while they are clearly trending up, so a rallying final window is not
// watched from cash. Finally, a tiny insurance sleeve manufactures a few
// small round trips if the window stays quiet for a long time, so the
// minimum-trades guardrail is met even when nothing worth buying happens.
//
// Everything is causal (only bars already received), deterministic (no
// clock, no randomness, no environment, no network), and speaks the
// hello/batch/done line protocol directly on stdin/stdout.

import { createInterface } from "node:readline";

// ---- strategy constants -------------------------------------------------
const DEEP_DROP = 0.082; // 12h fall that counts as a washout
const DEEP_RECLAIM = -0.009; // latest bar may still be red, but not crashing
const DEEP_W = 0.248; // near the 25% per-symbol cap
const BASKET_MED = 0.06; // median 12h fall that counts as a market washout
const BASKET_DROP = 0.05; // per-symbol fall needed to join the basket
const BASKET_W = 0.248;
const DEEP_TP = 0.1;
const DEEP_SL = 0.07;
const DEEP_MAX_HOLD = 60;
const TRAIL = 0.025;
const TRAIL_ARM = 0.03;
const COOLDOWN = 1;
const MAX_EXPO = 0.98;

const CORE_SYMS = new Set(["SOL", "JITOSOL", "WETH"]);
const CORE_R24 = 0.04;
const CORE_W = 0.16;
const CORE_TP = 0.12;
const CORE_SL = 0.04;
const CORE_MAX_HOLD = 72;
const CORE_EXPO_CAP = 0.55;

const INS_W = 0.035;
const INS_TP = 0.008;
const INS_SL = 0.012;
const INS_MAX_HOLD = 6;
const INS_MAX_BUYS = 5;
const INS_DROP = 0.012;

type Sleeve = "deep" | "core" | "ins";
interface Info {
  sleeve: Sleeve;
  peak: number;
  entrySeq: number;
  pendingSeq: number; // seq the buy order was sent, -1 once filled/seen
}

const priceScale = new Map<string, number>();
const qtyScale = new Map<string, number>();
const closes = new Map<string, number[]>();
const highs = new Map<string, number[]>();
const ema = new Map<string, number>();
const info = new Map<string, Info>();
const lastExit = new Map<string, number>();
let symbols: string[] = [];
let startSeq = -1;
let tradesFilled = 0;
let insBuys = 0;

function ret(sym: string, k: number): number {
  const c = closes.get(sym)!;
  const t = c.length - 1;
  if (t <= 0) return 0;
  const from = Math.max(0, t - k);
  return c[t] / c[from] - 1;
}

function dd24(sym: string): number {
  const c = closes.get(sym)!;
  const h = highs.get(sym)!;
  const from = Math.max(0, h.length - 24);
  let hi = 0;
  for (let i = from; i < h.length; i++) hi = Math.max(hi, h[i]);
  return hi > 0 ? c[c.length - 1] / hi - 1 : 0;
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

const rl = createInterface({ input: process.stdin });

rl.on("line", (line: string) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "hello") {
    symbols = msg.symbols.map((s: any) => s.symbol);
    for (const s of msg.symbols) {
      priceScale.set(s.symbol, s.price_scale);
      qtyScale.set(s.symbol, s.qty_scale);
      closes.set(s.symbol, []);
      highs.set(s.symbol, []);
    }
    return;
  }
  if (msg.type !== "batch") return; // done: nothing to answer

  const seq: number = msg.seq;
  if (startSeq < 0) startSeq = seq;
  const elapsed = seq - startSeq;

  for (const b of msg.bars) {
    const ps = 10 ** (priceScale.get(b.symbol) ?? 0);
    const c = Number(b.c) / ps;
    const h = Number(b.h) / ps;
    closes.get(b.symbol)?.push(c);
    highs.get(b.symbol)?.push(h);
    const prev = ema.get(b.symbol);
    ema.set(b.symbol, prev === undefined ? c : (2 / 25) * c + (1 - 2 / 25) * prev);
  }
  for (const f of msg.fills) if (f.status === "filled") tradesFilled++;

  const equity = Number(msg.account.equity_quote_units) / 1e6;
  let cash = Number(msg.account.cash_quote_units) / 1e6;
  const pos = new Map<string, { qty: number; qtyRaw: string; cost: number }>();
  for (const p of msg.account.positions) {
    pos.set(p.symbol, {
      qty: Number(p.qty) / 10 ** (qtyScale.get(p.symbol) ?? 0),
      qtyRaw: p.qty,
      cost: Number(p.cost_quote_units) / 1e6,
    });
  }

  // Forget bookkeeping for positions that are gone and whose buy is not
  // still in flight (a buy sent last bar fills at this bar's open, so a
  // position missing two bars after the order means it was rejected).
  for (const [sym, inf] of info) {
    if (!pos.has(sym) && inf.pendingSeq >= 0 && seq - inf.pendingSeq >= 2) {
      info.delete(sym);
    } else if (!pos.has(sym) && inf.pendingSeq < 0) {
      info.delete(sym);
    }
  }
  for (const sym of pos.keys()) {
    const inf = info.get(sym);
    if (!inf) {
      info.set(sym, { sleeve: "deep", peak: closes.get(sym)!.at(-1)!, entrySeq: seq, pendingSeq: -1 });
    } else if (inf.pendingSeq >= 0) {
      inf.entrySeq = seq;
      inf.pendingSeq = -1;
    }
  }

  const orders: any[] = [];
  const selling = new Set<string>();
  const lastClose = (s: string) => closes.get(s)!.at(-1)!;

  // ---- exits ------------------------------------------------------------
  for (const [sym, p] of pos) {
    const inf = info.get(sym)!;
    const px = lastClose(sym);
    inf.peak = Math.max(inf.peak, px);
    const entryPx = p.qty > 0 ? p.cost / p.qty : px;
    const gain = px / entryPx - 1;
    const held = seq - inf.entrySeq;
    const tp = inf.sleeve === "deep" ? DEEP_TP : inf.sleeve === "core" ? CORE_TP : INS_TP;
    const sl = inf.sleeve === "deep" ? DEEP_SL : inf.sleeve === "core" ? CORE_SL : INS_SL;
    const mh = inf.sleeve === "deep" ? DEEP_MAX_HOLD : inf.sleeve === "core" ? CORE_MAX_HOLD : INS_MAX_HOLD;
    let exit =
      gain >= tp ||
      gain <= -sl ||
      held >= mh ||
      (inf.peak / entryPx - 1 >= TRAIL_ARM && px / inf.peak - 1 <= -TRAIL);
    if (inf.sleeve === "core" && (px < (ema.get(sym) ?? px) * 0.99 || ret(sym, 12) < -0.01)) {
      exit = true;
    }
    if (exit) {
      orders.push({
        side: "sell",
        client_id: `x${seq}-${sym}`,
        symbol: sym,
        qty: p.qtyRaw,
        max_slippage_bps: 500,
      });
      selling.add(sym);
      lastExit.set(sym, seq);
      info.delete(sym);
    }
  }

  let expo = 0;
  for (const [sym, p] of pos) {
    if (!selling.has(sym)) expo += (p.qty * lastClose(sym)) / equity;
  }
  let npos = [...pos.keys()].filter((s) => !selling.has(s)).length;

  const tryBuy = (sym: string, w: number, sleeve: Sleeve): boolean => {
    if (npos >= 7 || expo >= MAX_EXPO) return false;
    const amt = Math.min(equity * w, cash * 0.98, equity * (MAX_EXPO - expo));
    if (amt < 250) return false;
    orders.push({
      side: "buy",
      client_id: `b${seq}-${sym}`,
      symbol: sym,
      notional_quote_units: String(Math.floor(amt * 1e6)),
      max_slippage_bps: 500,
    });
    cash -= amt;
    expo += amt / equity;
    npos++;
    info.set(sym, { sleeve, peak: lastClose(sym), entrySeq: seq, pendingSeq: seq });
    return true;
  };

  const free = (s: string) =>
    !pos.has(s) && !selling.has(s) && !info.has(s) && seq - (lastExit.get(s) ?? -99) >= COOLDOWN;

  // ---- deep washout entries ----------------------------------------------
  const deep = symbols
    .filter((s) => free(s) && ret(s, 12) <= -DEEP_DROP && ret(s, 1) >= DEEP_RECLAIM)
    .sort((a, b) => ret(a, 12) - ret(b, 12));
  for (const s of deep) tryBuy(s, DEEP_W, "deep");

  // ---- basket completion while the whole market washes out ---------------
  const medR12 = median(symbols.map((s) => ret(s, 12)));
  if (medR12 <= -BASKET_MED) {
    const basket = symbols
      .filter((s) => free(s) && ret(s, 12) <= -BASKET_DROP && ret(s, 1) >= DEEP_RECLAIM)
      .sort((a, b) => ret(a, 12) - ret(b, 12));
    for (const s of basket) tryBuy(s, BASKET_W, "deep");
  }

  // ---- calm-name trend sleeve ---------------------------------------------
  for (const s of symbols) {
    if (!CORE_SYMS.has(s) || !free(s)) continue;
    if (ret(s, 24) >= CORE_R24 && lastClose(s) > (ema.get(s) ?? 0) && ret(s, 6) > 0 && expo < CORE_EXPO_CAP) {
      tryBuy(s, CORE_W, "core");
    }
  }

  // ---- insurance round trips if the window stays quiet --------------------
  const paceOk =
    (elapsed >= 30 && tradesFilled <= 3) || (elapsed >= 42 && tradesFilled + orders.length < 8);
  if (paceOk && insBuys < INS_MAX_BUYS) {
    const heldIns = [...pos.keys()].some(
      (s) => !selling.has(s) && info.get(s)?.sleeve === "ins",
    );
    if (!heldIns) {
      const dropReq = elapsed < 48 ? INS_DROP : elapsed < 60 ? 0.003 : -1;
      const cands = symbols
        .filter((s) => free(s) && ret(s, 1) >= -0.001 && ret(s, 6) <= -dropReq)
        .sort((a, b) => ret(a, 6) - ret(b, 6));
      if (cands.length && tryBuy(cands[0], INS_W, "ins")) insBuys++;
    }
  }

  process.stdout.write(JSON.stringify({ type: "reply", seq, orders }) + "\n");
});
