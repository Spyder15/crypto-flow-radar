// Trade tracking: KV holds open trades; the minute cron walks closed one-minute candles and posts TP/SL updates.
import { fmt } from "./chart.js";
import { isBybitSymbol, klines, closedCandles1m } from "./data.js";
import { openKeys, removeOpenKey } from "./open-index.js";

// 15m and sub-6/8 signals only came from manual format tests; keep them out of the stats
export const isLive = (t) => t.tf !== "15m" && t.passed >= 6;
const DAY = 864e5, MAX_AGE = { "1h": 7 * DAY, "4h": 14 * DAY, "1d": 30 * DAY };
const TF_MS = { "1h": 3600e3, "4h": 4 * 3600e3, "1d": DAY };
export const tradeKey = (t) => `o:${t.sym}:${t.tf}:${t.t0}`;

export function normalizeTradeNumbers(trade) {
  const out = { ...trade };
  for (const key of ["entry", "sl", "tp", "rr", "riskPct", "t0", "cursor", "stage", "passed", "r", "closedAt"]) {
    if (out[key] == null) continue;
    const value = typeof out[key] === "string" && out[key].trim() === "" ? NaN : Number(out[key]);
    if (!Number.isFinite(value)) throw new Error(`Invalid numeric trade field: ${key}`);
    out[key] = value;
  }
  if (Array.isArray(out.tps)) {
    out.tps = out.tps.map((item) => typeof item === "string" && item.trim() === "" ? NaN : Number(item));
    if (!out.tps.every(Number.isFinite)) throw new Error("Invalid numeric trade field: tps");
  }
  return out;
}

// Stop level for each stage: 0 = original SL, 1 = breakeven after TP1, 2 = TP1 after TP2.
export const slAt = (t) => [t.sl, t.entry, t.tps[0]][t.stage];
const rOf = (t, price) => ((price - t.entry) * (t.side === "LONG" ? 1 : -1)) / Math.abs(t.entry - t.sl);

// Walks closed candles in order. A candle touching both stop and target counts the stop first (conservative).
export function evaluate(t, candles, candleMs = 60e3) {
  const L = t.side === "LONG", events = []; t.hits = t.hits || [];
  for (const c of candles) {
    if (t.closed) break;
    t.cursor = c.t;
    const stop = slAt(t);
    if (L ? c.l <= stop : c.h >= stop) {
      const type = t.stage === 0 ? "SL" : t.stage === 1 ? "BE" : "TP1STOP";
      t.closed = true; t.outcome = type; t.r = rOf(t, stop); t.closedAt = c.t + candleMs; events.push({ type, t: c.t, price: stop }); t.hits.push(events[events.length - 1]); break;
    }
    while (t.stage < 3 && (L ? c.h >= t.tps[t.stage] : c.l <= t.tps[t.stage])) {
      const price = t.tps[t.stage]; t.stage++;
      events.push({ type: "TP" + t.stage, t: c.t, price }); t.hits.push(events[events.length - 1]);
      if (t.stage === 3) { t.closed = true; t.outcome = "TP3"; t.r = rOf(t, price); t.closedAt = c.t + candleMs; break; }
    }
  }
  return events;
}

const R = (x) => typeof x !== "number" ? "" : (Math.abs(x) < 0.05 ? "0.0" : (x > 0 ? "+" : "") + x.toFixed(1)) + "R";
export function delayedNotice(candleTime, now = Date.now()) {
  if (!Number.isFinite(candleTime) || now - (candleTime + 60e3) <= 5 * 60e3) return "";
  return `⚠️ <b>DELAYED UPDATE</b> — candle closed ${new Date(candleTime + 60e3).toISOString()} UTC. Historical result, not a live action signal.\n\n`;
}
export function eventText(t, ev) {
  const L = t.side === "LONG", base = t.sym.replace(/USDT$/, ""), head = `${L ? "🟢" : "🔴"} <b>#${base} ${t.side}</b> · ${t.tf.toUpperCase()}`;
  const line = "━━━━━━━━━━━━━━", lv = `📍 Entry <code>${fmt(t.entry)}</code>`;
  const foot = "<b>— SPYDER Flow Radar</b> · <a href=\"https://crypto-flow-radar.live-scanner.workers.dev/live.html\">📊 Live results</a>";
  const notice = delayedNotice(ev.t);
  const body = {
    TP1: [`🎯 <b>TP1 HIT</b> ✅  (${R(rOf(t, t.tps[0]))})`, line, lv, ...(notice ? [] : [`🔒 <b>Move SL to breakeven</b> → <code>${fmt(t.entry)}</code>`, `Next: TP2 <code>${fmt(t.tps[1])}</code>`])],
    TP2: [`🎯 <b>TP2 HIT</b> ✅✅  (${R(rOf(t, t.tps[1]))})`, line, lv, ...(notice ? [] : [`🔒 <b>Move SL to TP1</b> → <code>${fmt(t.tps[0])}</code>`, `Next: TP3 <code>${fmt(t.tps[2])}</code>`])],
    TP3: [`🏆 <b>TP3 HIT: TRADE COMPLETE</b>  (${R(t.r)})`, line, lv, "All targets reached. Trade closed."],
    SL: [`🛑 <b>STOP LOSS HIT</b>  (${R(-1)})`, line, lv, `SL <code>${fmt(t.sl)}</code> was touched. Trade closed.`],
    BE: [`⚖️ <b>STOPPED AT BREAKEVEN</b>  (0.0R)`, line, lv, "TP1 had hit, price came back to entry. No loss. Trade closed."],
    TP1STOP: [`✅ <b>STOPPED AT TP1</b>  (${R(t.r)})`, line, lv, "TP2 had hit, price came back to TP1. Profit locked. Trade closed."],
  }[ev.type];
  return notice + [head, ...body, "", foot].join("\n");
}

const TITLES = { TP1: "TP1 HIT | SL TO BREAKEVEN", TP2: "TP2 HIT | SL TO TP1", TP3: "TP3 HIT | TRADE COMPLETE", SL: "STOP LOSS HIT", BE: "STOPPED AT BREAKEVEN", TP1STOP: "STOPPED AT TP1" };
// Extra info for chartConfig as of event `i` of this run: hit markers, stop level then, result title.
export function trackInfo(t, events, i) {
  const hits = t.hits.slice(0, t.hits.length - events.length + i + 1), ev = events[i];
  const tp = hits.filter((h) => h.type[0] === "T" && h.type.length === 3).length;
  const closed = !["TP1", "TP2"].includes(ev.type);
  return {
    title: TITLES[ev.type], tpHit: tp, slCur: closed ? null : [t.entry, t.tps[0]][tp - 1],
    marks: hits.map((e) => ({ t: e.t, y: e.price, text: /^TP\d$/.test(e.type) ? "✔ " + e.type : "✖ " + (e.type === "SL" ? "SL" : e.type === "BE" ? "BE" : "TP1 STOP") })),
  };
}

export async function loadOpen(env) {
  const keys = await openKeys(env, "o:index", "o:");
  const out = [];
  for (const key of keys) {
    const stored = await env.TRADES.get(key, "json");
    if (stored) out.push([key, normalizeTradeNumbers(stored)]);
    else await removeOpenKey(env, "o:index", "o:", key);
  }
  return out;
}

export async function recordClosed(env, t) {
  const list = (await env.TRADES.get("closed", "json")) || [];
  list.push({ sym: t.sym, side: t.side, tf: t.tf, kind: t.kind, outcome: t.outcome, r: t.r ?? null, opened: t.t0, closed: t.closedAt || Date.now(), passed: t.passed, msg: t.msg });
  await env.TRADES.put("closed", JSON.stringify(list.slice(-300)));
}

export async function weekly(env, days = 7, now = Date.now()) {
  const all = ((await env.TRADES.get("closed", "json")) || []).filter((x) => now - x.closed <= days * DAY && x.r !== null && isLive(x));
  const open = (await loadOpen(env)).filter(([, t]) => !t.closed && isLive(t)).length;
  const wins = all.filter((x) => x.r > 0.05), loss = all.filter((x) => x.r < -0.05), be = all.length - wins.length - loss.length;
  const tot = all.reduce((a, x) => a + x.r, 0), dec = wins.length + loss.length;
  const rows = all.slice(-12).map((x) => `${x.r > 0.05 ? "✅" : x.r < -0.05 ? "🛑" : "⚖️"} #${x.sym.replace(/USDT$/, "")} ${x.side} ${x.outcome}  ${R(x.r)}`);
  return [
    `📈 <b>${days === 1 ? "DAILY SUMMARY" : "WEEKLY REPORT"}</b>  <i>last ${days === 1 ? "24 hours" : days + " days"}</i>`, "━━━━━━━━━━━━━━",
    `Closed trades: <b>${all.length}</b>   Open: <b>${open}</b>`,
    `✅ Wins: ${wins.length}   🛑 Losses: ${loss.length}   ⚖️ Breakeven: ${be}`,
    dec ? `Win rate (excl. BE): <b>${((wins.length / dec) * 100).toFixed(0)}%</b>` : "Win rate: n/a",
    `Net result: <b>${R(tot)}</b>  <i>(each trade exits at its final stop/target)</i>`,
    ...(rows.length ? ["", ...rows] : ["", "No closed trades in this period."]),
    "", "<i>Small sample, no proven edge. Not financial advice.</i>", "<b>— SPYDER Flow Radar</b> · <a href=\"https://crypto-flow-radar.live-scanner.workers.dev/live.html\">📊 Live results</a>",
  ].join("\n");
}

export async function updateTrackingHealth(env, errors, now = Date.now()) {
  const prevOk = +(await env.TRADES.get("health:track:ok")) || 0;
  const previous = await env.TRADES.get("health:track", "json");
  let calls = 2;
  const writeError = errors.length && (!previous || previous.ok || now - previous.at >= 25 * 60e3);
  const writeSuccess = !errors.length && (previous?.ok === false || now - prevOk > 25 * 60e3);
  if (writeError || writeSuccess) {
    await env.TRADES.put("health:track", JSON.stringify({ at: now, ok: !errors.length, errors: errors.slice(0, 3) }), { expirationTtl: 2 * 86400 });
    calls++;
    if (writeSuccess) { await env.TRADES.put("health:track:ok", String(now), { expirationTtl: 2 * 86400 }); calls++; }
  }
  return calls;
}

// Cron entry: checks a rotating subset of open trades against new one-minute candles.
export async function track(env, notify, maxCalls = 36) {
  const now = Date.now(), done = [], errors = []; let calls = 1;
  const keys = await openKeys(env, "o:index", "o:"), start = keys.length ? Math.floor(now / 60e3) % keys.length : 0;
  const ordered = keys.slice(start).concat(keys.slice(0, start));
  for (const key of ordered) {
    if (calls + 2 > maxCalls) break;
    const stored = await env.TRADES.get(key, "json"); calls++;
    if (!stored) { await removeOpenKey(env, "o:index", "o:", key); calls += 2; continue; }
    let t;
    try { t = normalizeTradeNumbers(stored); } catch (e) { errors.push(`${key}: ${e.message}`); continue; }
    if (t.closed && !t.pending?.length) { await env.TRADES.delete(key); await removeOpenKey(env, "o:index", "o:", key); calls += 3; continue; }
    if (!isBybitSymbol(t.sym) && !t.sourceReconciled) {
      if (now - t.t0 > (MAX_AGE[t.tf] || 7 * DAY)) { errors.push(`${key}: expired legacy trade requires manual history reconciliation`); continue; }
      if (t.sourceReconcileFailed) { errors.push(`${key}: original-market history is unavailable; stale alerts suppressed`); continue; }
      const candleMs = TF_MS[t.tf];
      if (!candleMs) { errors.push(`${key}: unsupported historical timeframe ${t.tf}`); continue; }
      let raw;
      try { calls++; raw = await klines(t.sym, t.tf, t.t0); }
      catch (e) { errors.push(`${key}: historical reconcile: ${e.message}`); continue; }
      const all = raw.map((k) => ({ t: +k[0], o: +k[1], h: +k[2], l: +k[3], c: +k[4] }));
      const expectedStart = Math.floor(t.t0 / candleMs) * candleMs;
      if (!all.length || all[0].t > expectedStart) {
        t.sourceReconcileFailed = true;
        await env.TRADES.put(key, JSON.stringify(t), { expirationTtl: 33 * 86400 }); calls++;
        errors.push(`${key}: original-market history does not cover entry; stale alerts suppressed`);
        continue;
      }
      t.stage = 0; t.hits = []; t.cursor = 0; t.closed = false;
      delete t.outcome; delete t.r; delete t.closedAt; delete t.pending;
      const candles = all.filter((c) => c.t >= t.t0 && c.t + candleMs <= now);
      const events = evaluate(t, candles, candleMs);
      t.sourceReconciled = true;
      for (const [i, ev] of events.entries()) {
        if (now - (ev.t + candleMs) > 5 * 60e3) {
          console.log("suppressed stale historical trade alert", t.sym, ev.type, new Date(ev.t + candleMs).toISOString());
          continue;
        }
        try { calls += 2; t.msg = (await notify(t, ev, trackInfo(t, events, i))) || t.msg; }
        catch (e) { errors.push("notify " + e.message); (t.pending = t.pending || []).push(ev); }
      }
      if (t.closed) {
        await recordClosed(env, t); calls += 2;
        if (t.pending?.length) { await env.TRADES.put(key, JSON.stringify(t), { expirationTtl: 33 * 86400 }); calls++; }
        else { await env.TRADES.delete(key); await removeOpenKey(env, "o:index", "o:", key); calls += 3; }
      } else {
        t.cursor = candles.length ? candles[candles.length - 1].t : t.cursor;
        await env.TRADES.put(key, JSON.stringify(t), { expirationTtl: 33 * 86400 }); calls++;
      }
      continue;
    }
    if (t.pending?.length) { // alerts that failed to send earlier: retry text-only
      const left = [];
      for (const ev of t.pending) { try { calls++; t.msg = (await notify(t, ev, null)) || t.msg; } catch (e) { errors.push("retry " + e.message); left.push(ev); } }
      t.pending = left.length ? left : undefined;
      if (t.closed) {
        if (t.pending) { await env.TRADES.put(key, JSON.stringify(t), { expirationTtl: 33 * 86400 }); calls++; }
        else { await env.TRADES.delete(key); await removeOpenKey(env, "o:index", "o:", key); calls += 3; }
        continue;
      }
      await env.TRADES.put(key, JSON.stringify(t), { expirationTtl: 33 * 86400 });
      calls++;
    }
    if (!(t.cursor > 0)) { errors.push(`${key}: missing verified tracking cursor`); continue; }
    const expiresAt = t.t0 + (MAX_AGE[t.tf] || 7 * DAY), expired = now > expiresAt;
    calls++; let page;
    try { page = await closedCandles1m(t.sym, Math.max(t.t0, t.cursor + 1), Math.min(now, expiresAt)); } catch (e) { errors.push(e.message); continue; }
    const was = t.cursor || 0, events = evaluate(t, page.candles);
    if (page.gap && !t.closed) errors.push(page.gap);
    for (const [i, ev] of events.entries()) {
      try { calls += 2; t.msg = (await notify(t, ev, trackInfo(t, events, i))) || t.msg; } catch (e) { errors.push("notify " + e.message); (t.pending = t.pending || []).push(ev); }
    }
    if (!t.closed && expired && page.complete) {
      t.closed = true; t.outcome = "EXPIRED"; t.r = null; t.closedAt = expiresAt;
    }
    if (t.closed) {
      await recordClosed(env, t);
      calls += 2;
      if (t.pending?.length) { await env.TRADES.put(key, JSON.stringify(t), { expirationTtl: 33 * 86400 }); calls++; }
      else { await env.TRADES.delete(key); await removeOpenKey(env, "o:index", "o:", key); calls += 3; }
    } else if (events.length || (page.gap && t.cursor > was) || t.cursor - was >= 6 * 36e5) { await env.TRADES.put(key, JSON.stringify(t), { expirationTtl: 33 * 86400 }); calls++; } // evaluate is idempotent: only persist on events, a gap, or every ~6h (KV writes)
    if (events.length) done.push(`${t.sym} ${events.map((e) => e.type).join(",")}`);
  }
  calls += await updateTrackingHealth(env, errors, now);
  return { open: done, errors: errors.slice(0, 5), calls };
}

// Self-check (cron): warns on Telegram if tracking has been failing for 45+ min or alerts sit undelivered. One warning per 3 hours.
export async function watchdog(env, notify, now = Date.now()) {
  const lastOk = +(await env.TRADES.get("health:track:ok")) || 0, h = await env.TRADES.get("health:track", "json");
  const spyderHealth = await env.TRADES.get("health:spyder", "json");
  const open = await loadOpen(env), stuck = open.filter(([, t]) => t.pending?.length).length;
  const issues = [];
  if (open.length && lastOk && now - lastOk > 45 * 60e3) issues.push(`Trade tracking has not succeeded for ${Math.round((now - lastOk) / 60e3)} min. Last errors: ${(h?.errors || []).join(" | ").slice(0, 300) || "n/a"}`);
  if (stuck) issues.push(`${stuck} trade(s) have TP/SL alerts that failed to send and are awaiting retry.`);
  if (spyderHealth?.since && now - spyderHealth.since >= 15 * 60e3) issues.push(`Spyder tracking has an unresolved error for ${Math.round((now - spyderHealth.since) / 60e3)} min: ${(spyderHealth.errors || []).join(" | ").slice(0, 300) || "unknown error"}`);
  if (!issues.length || (await env.TRADES.get("health:warned"))) return { issues };
  await env.TRADES.put("health:warned", "1", { expirationTtl: 3 * 3600 });
  await notify("⚠️ <b>Radar health warning</b>\n" + issues.map((x) => "• " + x.replace(/[&<>]/g, "")).join("\n"));
  return { issues, warned: true };
}
