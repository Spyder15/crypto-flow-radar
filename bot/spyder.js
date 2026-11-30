// Spyder Strategy, experimental and paper-tracked, running inside the main worker (free plan allows only 5 crons per account).
// Signals are checked on the 1H candles the main scan already fetched (no extra data calls). State lives in the TRADES KV under the "sp:" prefix.
import { klines, closedCandles1m, isTelegramTrade } from "./data.js";
import { renderChart } from "./chart.js";
import { spyderSignal, evaluate } from "./spyder-strategy.js";
import { openKeys, removeOpenKey } from "./open-index.js";
import { queueEntry } from "./entry-monitor.js";
import { delayedNotice, normalizeTradeNumbers, priceMoveText } from "./track.js";

const HOUR = 36e5, RR = 1;
export const SPYDER_MAX_DAY = 8, SPYDER_MAX_OPEN = 12;
const fmt = (x) => (x >= 100 ? x.toFixed(2) : x >= 1 ? x.toFixed(3) : x >= 0.01 ? x.toFixed(5) : x.toPrecision(4));
const R = (x) => (x > 0 ? "+" : "") + x.toFixed(1) + "R";
const FOOT = "<i>🧪 Experimental Spyder strategy. Paper-tracked, backtest was negative after fees. Not financial advice.</i>";
const base = (s) => s.replace(/USDT$/, "");

const entryText = (t, touched = false) => [
  `${t.side === "LONG" ? "🟢" : "🔴"} <b>#${base(t.sym)} · SPYDER ${t.side}</b>  <i>1H · body sweep</i>`, "━━━━━━━━━━━━━━",
  `📍 <b>${touched ? "Entry touched" : "Entry"}</b> <code>${fmt(t.entry)}</code>  |  🛑 <b>Stop</b> <code>${fmt(t.sl)}</code> (${t.riskPct.toFixed(1)}%)`,
  `🎯 <b>Target</b> <code>${fmt(t.tp)}</code> (${t.rr}R)`, "", FOOT,
].join("\n");
const eventText = (t, ev) => delayedNotice(t.cursor) + [
  ev.type === "TP" ? `🏆 <b>SPYDER #${base(t.sym)} ${t.side}: TARGET HIT</b>  (${R(t.r)})` : `🛑 <b>SPYDER #${base(t.sym)} ${t.side}: STOP LOSS</b>  (${R(-1)})`,
  `Level <code>${fmt(ev.price)}</code>. Trade closed.`, priceMoveText(t, ev.price), "", FOOT,
].join("\n");

const chartSig = (t, track) => ({ sym: t.sym, side: t.side, tf: "1h", kind: "BODY SWEEP", entry: t.entry, sl: t.sl, tps: [t.tp, t.tp, t.tp], single: true, rr: t.rr, passed: 0, track });
async function chartFor(d, t, track) { try { return await renderChart({ d }, chartSig(t, track)); } catch (e) { console.log("spyder chart failed", e.message); return null; } }

export async function activeSpyderKeys(env) {
  const keys = await openKeys(env, "sp:o:index", "sp:o:");
  const active = [];
  for (const key of keys) {
    const stored = await env.TRADES.get(key, "json");
    if (isTelegramTrade(stored)) active.push(key);
  }
  return { keys: active, calls: keys.length + 1 };
}

// d = closed 1H candles of one coin (oldest first). Returns the estimated KV subrequests used.
export async function spyderCheck(env, sym, d) {
  if (!isTelegramTrade({ sym })) return 0;
  const s = spyderSignal(d); if (!s) return 0;
  const seen = `sp:s:${sym}:${s.t}`; let calls = 1;
  if (await env.TRADES.get(seen)) return calls;
  const active = await activeSpyderKeys(env), keys = active.keys;
  calls += active.calls; if (keys.some((key) => key.startsWith(`sp:o:${sym}:`))) return calls;
  const risk = Math.abs(s.entry - s.sl), t = { sym, tf: "1h", side: s.side, entry: s.entry, sl: s.sl, rr: RR, tp: s.side === "LONG" ? s.entry + RR * risk : s.entry - RR * risk, riskPct: (risk / s.entry) * 100, t0: s.t + HOUR, cursor: 0 };
  const expiresAt = s.t + 2 * HOUR;
  if (await queueEntry(env, {
    ...t, tps: [t.tp, t.tp, t.tp], strategy: "spyder",
    signalT0: s.t, expiresAt, zoneTop: null, zoneBot: null,
  })) await env.TRADES.put(seen, "1", { expirationTtl: Math.max(60, Math.ceil((expiresAt - Date.now()) / 1000)) });
  return calls + 4;
}

export async function notifySpyderEntry(candidate, candle, send) {
  const t = { ...candidate, t0: candle.t, cursor: candle.t, tp: candidate.tps[0], rr: RR };
  const k = await klines(t.sym, "1h"), d = k.slice(0, -1).map((x) => ({ t: +x[0], o: +x[1], h: +x[2], l: +x[3], c: +x[4] }));
  t.msg = await send(entryText(t, true), null, await chartFor(d, t, null));
  return t;
}

// Checks open Spyder trades against closed one-minute candles.
export async function spyderTrack(env, send, maxCalls = 20) {
  const now = Date.now(), done = [], errors = []; let calls = 1, checkedAll = true;
  const keys = await openKeys(env, "sp:o:index", "sp:o:"), start = keys.length ? Math.floor(now / 60e3) % keys.length : 0;
  for (const name of keys.slice(start).concat(keys.slice(0, start))) {
    if (calls + 2 > maxCalls) { checkedAll = false; break; }
    const stored = await env.TRADES.get(name, "json"); calls++;
    if (!stored) { await removeOpenKey(env, "sp:o:index", "sp:o:", name); continue; }
    if (!isTelegramTrade(stored)) continue;
    let t;
    try { t = normalizeTradeNumbers(stored); } catch (e) { errors.push(`${name}: ${e.message}`); continue; }
    if (!(t.cursor > 0)) { errors.push(`${name}: missing verified tracking cursor`); continue; }
    const expiresAt = t.t0 + 7 * 864e5, expired = now > expiresAt;
    let page; try { calls++; page = await closedCandles1m(t.sym, Math.max(t.t0, t.cursor + 1), Math.min(now, expiresAt)); } catch (e) { errors.push(e.message); continue; }
    const was = t.cursor || 0, ev = evaluate(t, page.candles);
    if (page.gap && !t.closed) errors.push(page.gap);
    if (ev) {
      try {
        let chart = null;
        try { calls += 2; const k = await klines(t.sym, "1h"), d = k.slice(0, -1).map((x) => ({ t: +x[0], o: +x[1], h: +x[2], l: +x[3], c: +x[4] })); chart = await chartFor(d, t, { title: ev.type === "TP" ? "TARGET HIT" : "STOP LOSS HIT", tpHit: 0, slCur: null, marks: [{ t: t.cursor, y: ev.price, text: ev.type === "TP" ? "✔ TARGET" : "✖ SL" }] }); } catch (e) { /* text only */ }
        calls++; await send(eventText(t, ev), t.msg, chart);
      } catch (e) { errors.push("notify " + e.message); continue; } }
    if (!t.closed && expired && page.complete) { t.outcome = "EXPIRED"; t.r = null; t.expiredAt = expiresAt; }
    calls++;
    if (t.closed || t.outcome === "EXPIRED") { await record(env, t); await env.TRADES.delete(name); await removeOpenKey(env, "sp:o:index", "sp:o:", name); calls += 2; done.push(`${t.sym} ${t.outcome}`); }
    else if (ev || (page.gap && t.cursor > was) || t.cursor - was >= 6 * 36e5) await env.TRADES.put(name, JSON.stringify(t), { expirationTtl: 20 * 86400 }); // persist on events, a gap, or every ~6h (KV writes)
  }
  console.log("spyder track", JSON.stringify({ done, errors }));
  return { done, errors: errors.slice(0, 5), calls, checkedAll };
}

export async function recordSpyderHealth(env, result, now = Date.now()) {
  const key = "health:spyder", previous = await env.TRADES.get(key, "json");
  if (result.errors.length) {
    if (!previous || now - previous.updated >= 25 * 60e3) {
      await env.TRADES.put(key, JSON.stringify({ since: previous?.since || now, updated: now, errors: result.errors.slice(0, 3) }), { expirationTtl: 2 * 86400 });
    }
  } else if (previous && result.checkedAll) await env.TRADES.delete(key);
}

async function record(env, t) {
  const list = (await env.TRADES.get("sp:closed", "json")) || [];
  list.push({ sym: t.sym, side: t.side, outcome: t.outcome, r: t.r, opened: t.t0, closed: t.closed ? t.cursor + 60e3 : t.expiredAt || Date.now(), msg: t.msg });
  await env.TRADES.put("sp:closed", JSON.stringify(list.slice(-300)));
}

export async function spyderStats(env) {
  const all = ((await env.TRADES.get("sp:closed", "json")) || []).filter((x) => x.r !== null), w = all.filter((x) => x.r > 0).length, net = all.reduce((a, x) => a + x.r, 0);
  return { closed: all.length, wins: w, losses: all.length - w, winRate: all.length ? Math.round((100 * w) / all.length) + "%" : "-", netR: +net.toFixed(1) };
}

// Format preview only: three fake-level messages (entry with chart, target hit, stop loss), nothing is saved or tracked.
export async function spyderSample(send) {
  const k = await klines("XAUUSDT", "1h"), d = k.slice(0, -1).map((x) => ({ t: +x[0], o: +x[1], h: +x[2], l: +x[3], c: +x[4] }));
  const e = d[d.length - 1].c, sl = e * 1.0025, tp = e - RR * (sl - e), t = { sym: "XAUUSDT", side: "SHORT", entry: e, sl, rr: RR, tp, riskPct: 0.25 };
  const tag = "<b>🧪 SAMPLE (format preview)</b>\n\n", id = await send(tag + entryText(t), null, await chartFor(d, t, null));
  const hit = { title: "TARGET HIT", tpHit: 0, slCur: null, marks: [{ t: d[d.length - 1].t, y: tp, text: "✔ TARGET" }] };
  await send(tag + eventText({ ...t, r: RR }, { type: "TP", price: tp }), id, await chartFor(d, t, hit));
  await send(tag + eventText(t, { type: "SL", price: sl }), id, await chartFor(d, t, { ...hit, title: "STOP LOSS HIT", marks: [{ t: d[d.length - 1].t, y: sl, text: "✖ SL" }] }));
  return { sent: 3 };
}
