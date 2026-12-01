import { track, watchdog, weekly, eventText, loadOpen, isLive } from "./track.js";
import { radar } from "./radar.js";
import { whaleWatch } from "./whalewatch.js";
import { ideaTrack, ideaStats } from "./ideas.js";
import { TF_MS, buildRow, findSignals, confirmations, trendScore } from "./signals.js";
import { renderChart } from "./chart.js";
import { caption, esc } from "./caption.js";
import { spyderCheck, spyderTrack, spyderStats, spyderSample, notifySpyderEntry, recordSpyderHealth, activeSpyderKeys, SPYDER_MAX_DAY, SPYDER_MAX_OPEN } from "./spyder.js";
import { tickersWithCache, klines, openInterest, isTelegramTrade } from "./data.js";
import { addOpenKey, openKeys } from "./open-index.js";
import { entryExpiry, monitorEntries, queueEntry } from "./entry-monitor.js";
import { marketReportSchedule } from "./market-schedule.js";
export { BybitDemoExecution } from "./bybit-demo-executor.js";

// Per-timeframe strategies, picked from the backtest (bot/README.md).
const STRAT = { "1h": {}, "4h": { ema: true, fib: { minLeg: 4 } }, "1d": {} };
const SKIP = /^(XAU|XAG|XAUT|XPT|XPD|CL|BZ|COPPER|NATGAS|SOXL|SPY|MU|SKHYNIX|SNDK|KORU|SPCX|SOXS|CRCL|ORCL|TSLA|NVDA|AAPL|MSTR|COIN|HOOD)$/;
// Telegram rate limit (429): wait the requested time (max 20s) and retry once.
async function tgFetch(url, init) {
  let r = await fetch(url, init);
  if (r.status === 429) {
    const wait = Math.min(20, +(await r.clone().json().catch(() => ({}))).parameters?.retry_after || 3);
    await new Promise((res) => setTimeout(res, wait * 1000 + 300));
    r = await fetch(url, init);
  }
  return r;
}

async function tg(env, text, chart, replyTo) {
  const base = `https://api.telegram.org/bot${env.TG_TOKEN}`, rep = replyTo ? { reply_to_message_id: replyTo, allow_sending_without_reply: true } : {};
  if (chart) {
    const fd = new FormData();
    fd.append("chat_id", env.TG_CHAT); fd.append("parse_mode", "HTML"); fd.append("caption", text);
    Object.entries(rep).forEach(([k, v]) => fd.append(k, String(v)));
    fd.append("photo", new Blob([chart], { type: "image/png" }), "chart.png");
    const r = await tgFetch(base + "/sendPhoto", { method: "POST", body: fd });
    if (r.ok) return (await r.json()).result.message_id;
  }
  const r = await tgFetch(base + "/sendMessage", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id: env.TG_CHAT, parse_mode: "HTML", text, disable_web_page_preview: true, ...rep }) });
  if (!r.ok) throw new Error("telegram " + r.status + " " + (await r.text()));
  return (await r.json()).result.message_id;
}

function tweetLink(payload) {
  const supplied = typeof payload.url === "string" ? payload.url : typeof payload.link === "string" ? payload.link : "";
  if (/^https?:\/\//i.test(supplied)) return supplied;
  const username = (typeof payload.username === "string" ? payload.username : "Mundr1Priyanshu").replace(/^@/, "");
  const id = typeof payload.tweet_id === "string" ? payload.tweet_id : typeof payload.id === "string" ? payload.id : "";
  return id ? `https://x.com/${username}/status/${id}` : "https://x.com/" + username;
}

async function handleTweetWebhook(req, env) {
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { allow: "POST" } });
  let payload;
  try { payload = await req.json(); } catch (e) { return Response.json({ error: "invalid JSON" }, { status: 400 }); }
  const text = typeof payload.text === "string" ? payload.text : typeof payload.tweet_text === "string" ? payload.tweet_text : "";
  if (!text.trim()) return Response.json({ error: "text/tweet_text is required" }, { status: 400 });
  const username = (typeof payload.username === "string" ? payload.username : "").replace(/^@/, "");
  if (username && username.toLowerCase() !== "mundr1priyanshu") return Response.json({ error: "tweet from a different account" }, { status: 403 });

  const tweetId = typeof payload.tweet_id === "string" ? payload.tweet_id : typeof payload.id === "string" ? payload.id : "";
  const dedupeId = tweetId || `${text.slice(0, 120)}:${tweetLink(payload)}`;
  let dedupeKey = "";
  if (env.TRADES) {
    dedupeKey = "tweet:" + await crypto.subtle.digest("SHA-256", new TextEncoder().encode(dedupeId)).then((b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join(""));
    if (await env.TRADES.get(dedupeKey)) return Response.json({ ok: true, duplicate: true });
  }

  const link = tweetLink(payload);
  const message = [
    "<b>🐦 New tweet</b>",
    "",
    esc(text),
    "",
    `<a href="${esc(link)}">View original tweet on X</a>`,
  ].join("\n");
  const messageId = await tg(env, message);
  if (dedupeKey) await env.TRADES.put(dedupeKey, "1", { expirationTtl: 7 * 86400 });
  return Response.json({ ok: true, message_id: messageId });
}
const send = (env, s, chart) => tg(env, caption(s, env), chart);

async function activatePendingEntry(env, candidate, candle) {
  if (!isTelegramTrade(candidate)) return false;
  const day = new Date().toISOString().slice(0, 10);
  if (candidate.strategy === "spyder") {
    const count = +(await env.TRADES.get("sp:d:" + day)) || 0;
    if (count >= SPYDER_MAX_DAY) return false;
    const { keys } = await activeSpyderKeys(env);
    if (keys.length >= SPYDER_MAX_OPEN || keys.some((key) => key.startsWith(`sp:o:${candidate.sym}:`))) return false;
    const trade = await notifySpyderEntry(candidate, candle, (text, reply, chart) => tg(env, text, chart, reply));
    const key = `sp:o:${trade.sym}:${trade.t0}`;
    await env.TRADES.put("sp:d:" + day, String(count + 1), { expirationTtl: 2 * 86400 });
    await env.TRADES.put(key, JSON.stringify(trade), { expirationTtl: 20 * 86400 });
    await addOpenKey(env, "sp:o:index", "sp:o:", key);
    return true;
  }

  const count = +(await env.TRADES.get("d:" + day)) || 0;
  if (count >= (+env.MAX_DAY || 12)) return false;
  const keys = await openKeys(env, "o:index", "o:");
  for (const key of keys.filter((key) => key.startsWith(`o:${candidate.sym}:`))) {
    if (isTelegramTrade(await env.TRADES.get(key, "json"))) return false;
  }
  const signal = { ...candidate, entryTouched: true, pendingNotice: false };
  let chart = null;
  try {
    const row = buildRow(candidate.sym, await klines(candidate.sym, candidate.tf), null);
    if (row) chart = await renderChart(row, signal);
  } catch (e) { console.log("chart failed", e.message); }
  const msg = await tg(env, caption(signal, env), chart, candidate.pendingMessageId);
  const trade = {
    sym: signal.sym, side: signal.side, tf: signal.tf, kind: signal.kind, lvl: signal.lvl,
    entry: signal.entry, sl: signal.sl, tps: signal.tps, riskPct: signal.riskPct,
    passed: signal.passed, t0: candle.t, stage: 0, cursor: candle.t, msg,
  };
  const key = `o:${signal.sym}:${signal.tf}:${candle.t}`;
  await env.TRADES.put("d:" + day, String(count + 1), { expirationTtl: 2 * 86400 });
  await env.TRADES.put(key, JSON.stringify(trade), { expirationTtl: 33 * 86400 });
  await addOpenKey(env, "o:index", "o:", key);
  let extraCalls = 0;
  if (env.BYBIT_DEMO_EXECUTOR) {
    extraCalls++;
    const signalId = `${signal.sym}:${signal.tf}:${candidate.signalT0}:${signal.side}`;
    let result;
    try {
      result = await env.BYBIT_DEMO_EXECUTOR
        .getByName("bybit-demo-account")
        .execute(signal, signalId);
    } catch (error) {
      result = {
        state: "unknown",
        reason: error instanceof Error ? error.message : "demo executor unavailable",
      };
    }
    const detail = result.state === "placed"
      ? `Order accepted; fill is not confirmed. Qty ${esc(result.qty)}, risk ≈ $${Number(result.riskUsd).toFixed(2)}. SL and TP1 attached.`
      : result.reason || "No order placed";
    await tg(env, `🧪 <b>Bybit DEMO · ${esc(result.state.replaceAll("_", " "))}</b>\n${esc(detail)}\n<i>Demo only. Telegram signal TP/SL tracking remains candle-based.</i>`, null, msg);
  }
  return { sent: true, extraCalls };
}

export async function run(env, { force = false, batch = 0, minConf, tf: tfArg, test = false } = {}) {
  const tf = tfArg || env.TF || "1h", ms = TF_MS[tf], size = +env.BATCH || 25, min = minConf || (test ? 4 : +env.MIN_CONF || 7);
  const sinceClose = Date.now() % ms; // time since the last candle closed
  if (!force && sinceClose > 10 * 60e3) return { skipped: true };
  if (env.ONLY_SPYDER === "1" && tf !== "1h") return { skipped: true }; // Spyder strategy only runs on 1H
  const wanted = (env.SYMBOLS || "").split(",").map((x) => x.trim().toUpperCase()).filter(Boolean);
  const tk = await tickersWithCache(env.TRADES), fund = {}; tk.forEach((t) => { fund[t.symbol] = t.fund; });
  const list = wanted.length ? wanted.map((symbol) => ({ symbol })).slice(batch * size, (batch + 1) * size) : tk.filter((t) => !SKIP.test(t.symbol.replace(/USDT$/, "")) && t.vol > 0).sort((a, b) => b.vol - a.vol).slice(batch * size, (batch + 1) * size);
  if (batch === 4) (env.INCLUDE || "").split(",").map((x) => x.trim().toUpperCase()).filter(Boolean).forEach((symbol) => list.push({ symbol })); // extra symbols ride in the last batch
  const sent = [], errors = []; let calls = 1; // free plan: max 50 subrequests per run
  const allowedList = list.filter((t) => isTelegramTrade({ sym: t.symbol }));
  for (const t of allowedList) {
    let k; calls++; try { k = await klines(t.symbol, tf); } catch (e) { errors.push(e.message); continue; }
    const r = buildRow(t.symbol, k, fund[t.symbol] ?? null); if (!r) continue;
    if (tf === "1h" && !test && env.TRADES && calls + 14 <= 48) { try { calls += await spyderCheck(env, t.symbol, r.d); } catch (e) { errors.push("spyder " + e.message); } } // experimental Spyder strategy on the same 1H candles
    if (env.ONLY_SPYDER === "1") continue; // this deployment runs only the Spyder strategy
    let oi;
    for (const s of findSignals(r, tf, { ...(STRAT[tf] || {}), waitForFvg: true })) {
      let ck = confirmations(r, s.side, tf, 0), passed = Object.values(ck).filter(Boolean).length;
      if (passed + 1 < min) continue; // even with the OI check it cannot reach the minimum
      if (calls + 4 > 48) { errors.push("subrequest budget reached"); break; }
      if (oi === undefined) { calls++; try { oi = await openInterest(t.symbol, tf); } catch (e) { oi = null; } }
      ck = confirmations(r, s.side, tf, trendScore(r, s.side, oi)); passed = Object.values(ck).filter(Boolean).length;
      if (passed < min) continue;
      Object.assign(s, { ck, passed });
      const t0 = s.setupT0 ?? s.closeT, seen = `s:${s.sym}:${tf}:${s.kind}:${t0}`;
      if (test && sent.length >= 2) break; // test mode: at most 2 samples
      if (env.TRADES && !test && (await env.TRADES.get(seen))) continue; // already posted for this candle
      if (env.TRADES && !test) {
        const matches = (await openKeys(env, "o:index", "o:")).filter((key) => key.startsWith(`o:${s.sym}:`));
        let alreadyOpen = false;
        for (const key of matches) if (isTelegramTrade(await env.TRADES.get(key, "json"))) { alreadyOpen = true; break; }
        if (alreadyOpen) { errors.push(s.sym + " skipped: trade already open"); continue; }
      }
      if (test) {
        calls += 2; let chart = null; try { chart = await renderChart(r, s); } catch (e) { console.log("chart failed", e.message); }
        try { await tg(env, "🧪 <b>TEST (not tracked)</b>\n" + caption(s, env), chart); }
        catch (e) { errors.push(s.sym + " send failed: " + e.message); continue; }
        sent.push(`${s.sym} ${s.side} ${s.kind} ${passed}/8 test`);
        continue;
      }
      if (!env.TRADES) {
        calls += 2; let chart = null;
        try { chart = await renderChart(r, s); } catch (e) { console.log("chart failed", e.message); }
        try { await send(env, s, chart); sent.push(`${s.sym} ${s.side} ${s.kind} ${passed}/8`); }
        catch (e) { errors.push(s.sym + " send failed: " + e.message); }
        continue;
      }
      if (calls + 9 > 48) { errors.push("subrequest budget reached"); break; }
      const expiresAt = entryExpiry(s, ms);
      const ttl = Math.max(60, Math.ceil((expiresAt - Date.now()) / 1000) + 60);
      const observedPrice = +k[k.length - 1][4];
      let queued = false;
      try {
        queued = await queueEntry(env, {
          ...s, strategy: "main", signalT0: t0, expiresAt,
        }, async () => {
          calls += 2;
          let chart = null;
          try { chart = await renderChart(r, s); } catch (e) { console.log("chart failed", e.message); }
          return tg(env, caption({
            ...s, pendingNotice: true, observedPrice, expiresAt,
          }, env), chart);
        });
      } catch (e) {
        errors.push(`${s.sym} pending alert failed: ${e instanceof Error ? e.message : String(e)}`);
        continue;
      }
      if (queued) {
        await env.TRADES.put(seen, "1", { expirationTtl: ttl });
        calls += 7;
        sent.push(`${s.sym} ${s.side} ${s.kind} ${passed}/8 waiting for entry`);
      } else errors.push(`${s.sym} pending-entry queue full or expired`);
    }
  }
  console.log("sent", sent, "errors", errors);
  return { batch, scanned: allowedList.length, sent, errors: errors.slice(0, 5) };
}

async function notifyUpdate(env, t, ev, info) {
  let chart = null;
  if (info) {
    try { const k = await klines(t.sym, t.tf); const r = buildRow(t.sym, k, null); if (r) chart = await renderChart(r, { ...t, track: info }); }
    catch (e) { console.log("chart failed", e.message); }
  }
  return tg(env, eventText(t, ev), chart, t.msg);
}

// Constant-time compare via SHA-256 digests so key length/prefix does not leak through timing.
async function safeEq(a, b) {
  const h = async (x) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(x)));
  const [x, y] = await Promise.all([h(a), h(b)]);
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}

export default {
  scheduled(e, env, ctx) {
    if (e.cron === "* * * * *") {
      const m = new Date(e.scheduledTime).getUTCMinutes();
      const whaleAlertsEnabled = env.ENABLE_WHALE_ALERTS === "1";
      const report = marketReportSchedule(e.scheduledTime);
      if (env.GOLD_DEMO && ["shadow", "demo"].includes(env.GOLD_DEMO_MODE) &&
          (env.GOLD_DEMO_MODE === "shadow" || (env.TG_TOKEN && env.TG_CHAT))) {
        ctx.waitUntil((async () => {
          const response = await env.GOLD_DEMO.fetch("https://gold-demo.internal/", {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify(env.GOLD_DEMO_MODE === "demo" ?
              { mode: "demo", token: env.TG_TOKEN, chat: env.TG_CHAT } : { mode: "shadow" }),
          });
          if (!response.ok) throw new Error("gold monitor unavailable");
          console.log("gold demo", JSON.stringify(await response.json()));
        })().catch(() => console.error("gold demo monitor failed")));
      }
      if (report && env.MARKET_REPORT && env.TG_TOKEN && env.TG_CHAT) {
        ctx.waitUntil((async () => {
          const response = await env.MARKET_REPORT.fetch("https://market-report.internal/", {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ ...report, token: env.TG_TOKEN, chat: env.TG_CHAT }),
          });
          if (!response.ok) throw new Error(`Market report HTTP ${response.status}`);
          console.log("market report", JSON.stringify(await response.json()));
        })().catch((e) => console.error("market report failed", String(e.message).replaceAll(env.TG_TOKEN, "[redacted]"))));
      }
      ctx.waitUntil((async () => {
        const p = await monitorEntries(env, (entry, candle) => activatePendingEntry(env, entry, candle));
        const t = await track(env, (trade, ev, info) => notifyUpdate(env, trade, ev, info), Math.max(4, 36 - p.calls));
        const s = await spyderTrack(env, (text, reply, chart) => tg(env, text, chart, reply), 12);
        await recordSpyderHealth(env, s);
        console.log("entry monitor", JSON.stringify(p), "track", JSON.stringify(t), "spyder track", JSON.stringify(s));
      })().catch((e) => console.log("minute monitor failed", e.message)));
      // Whale wallet alerts are disabled by default; enable explicitly via ENABLE_WHALE_ALERTS=1 if desired.
      if (m % 5 === 0 && m % 15 !== 0 && whaleAlertsEnabled) ctx.waitUntil(whaleWatch(env, (text) => tg(env, text)).catch(() => {}));
      if (m % 15 === 7) ctx.waitUntil(watchdog(env, (text) => tg(env, text)).catch(() => {}));
      if (m % 15 === 10 && env.CRYPTO_EXTRAS !== "0") ctx.waitUntil(ideaTrack(env, (text) => tg(env, text)).catch(() => {}));
      if (m === 5 && env.CRYPTO_EXTRAS !== "0") ctx.waitUntil(radar(env, (text) => tg(env, text)).catch(() => {}));
    }
    else if (e.cron === "30 18 * * *") { // 00:00 IST: daily summary, plus the weekly report when a new week starts in IST (Sunday 18:30 UTC)
      const sunday = new Date(e.scheduledTime).getUTCDay() === 0;
      ctx.waitUntil((async () => { await tg(env, await weekly(env, 1)); if (sunday) await tg(env, await weekly(env, 7)); })());
    }
    else ctx.waitUntil(run(env, { tf: e.cron === "1-5 * * * *" ? "1h" : e.cron === "1-5 */4 * * *" ? "4h" : "1d", batch: Math.max(0, (new Date(e.scheduledTime).getUTCMinutes() % 15) - 1) })); // minute 1..5 of each candle close = batch 0..4
  },
  // Manual checks (need ?key=RUN_KEY): /__run?tf=1h|4h|1d&batch=0..4&min=N scans now, /__track checks open trades, /__weekly posts the report, /__ping tests Telegram, /__run?...&test=1 posts up to 2 sample signals (min conf 4, not tracked, not counted).
  async fetch(req, env) {
    const u = new URL(req.url);
    const given = (req.headers.get("authorization") || "").replace(/^Bearer /i, "") || u.searchParams.get("key") || "";
    const ok = !!env.RUN_KEY && given.length > 0 && (await safeEq(given, env.RUN_KEY));
    if (u.pathname === "/__tweet") {
      if (!ok) return new Response("Unauthorized", { status: 401 });
      try { return await handleTweetWebhook(req, env); }
      catch (e) { console.log("tweet webhook failed", e.message); return Response.json({ error: "Telegram send failed" }, { status: 502 }); }
    }
    if (ok && u.pathname === "/__radar") return Response.json(await radar(env, (text) => tg(env, text)));
    if (ok && u.pathname === "/__sample") {
      const site = "https://crypto-flow-radar.live-scanner.workers.dev/radar.html", w = (a) => `<a href="https://hypurrscan.io/address/${a}">0x5b5d…c060</a>`;
      await tg(env, ["<b>🧪 SAMPLE (format preview)</b>", "", "<b>🐋 Whale wallet moves</b>", "", `🟢 ${w("0x5b5d51203a0f9079f8aeb098a6523a13f298c060")} opened <b>SHORT BTC</b> $181.24M · entry 76366`, `➕ ${w("0xecb63caa47c7c4e77f60f1ce858cf28dc2b82b00")} added to <b>SHORT ETH</b> $8.55M → $21.39M`, `🔄 ${w("0xb83de012dba672c76a7dbbbf3e459cb59d7d6e36")} flipped to <b>LONG SOL</b> $3.20M · entry 182.4`, `🔴 ${w("0x7fdafde5cfb5465924316eced2d3715494c517d1")} closed <b>LONG HYPE</b> ($5.10M)`, "", `<a href="${site}">Live radar</a> · <i>wallets can hedge elsewhere; not advice</i>`].join("\n"));
      await tg(env, ["<b>🧪 SAMPLE (format preview)</b>", "", "<b>📡 Signal Radar</b>", "", "💸 <b>POWR</b> funding -0.928% — shorts crowded", "⚡ <b>BEAM</b> 3.1× normal hourly volume, price +7.61%", "🎯 <b>LONG BNB</b> (score 4) entry 714.63 · SL 710.25 · TP1 721.20 · TP2 727.77\n   <i>4.3× volume up · top wallets net long $9.0M</i>", "", `<a href="${site}">Open live radar</a> · <i>flags, not trade advice</i>`].join("\n"));
      return Response.json({ sent: 2 });
    }
    if (ok && u.pathname === "/__whales") return Response.json(await whaleWatch(env, (text) => tg(env, text)));
    if (ok && u.pathname === "/__spydersample") return Response.json(await spyderSample((text, reply, chart) => tg(env, text, chart, reply)));
    if (ok && u.pathname === "/__spyder") return Response.json({ stats: await spyderStats(env), track: await spyderTrack(env, (text, reply, chart) => tg(env, text, chart, reply), 40) });
    if (ok && u.pathname === "/__track") return Response.json(await track(env, (t, ev, info) => notifyUpdate(env, t, ev, info)));
    if (ok && u.pathname === "/__weekly") { await tg(env, await weekly(env, +u.searchParams.get("days") || 7)); return Response.json({ sent: true }); }
    if (u.pathname === "/api/ideas" && env.TRADES) return Response.json(await ideaStats(env), { headers: { "cache-control": "public, max-age=60", "access-control-allow-origin": "*" } });
    if (ok && u.pathname === "/__ideas") return Response.json(await ideaTrack(env, (text) => tg(env, text)));
    if (u.pathname === "/api/trades" && env.TRADES) {
      const pub = (t) => ({ sym: t.sym, side: t.side, tf: t.tf, kind: t.kind, entry: t.entry, sl: t.sl, tps: t.tps, stage: t.stage, t0: t.t0, passed: t.passed });
      const closed = ((await env.TRADES.get("closed", "json")) || []).filter(isLive);
      let open;
      try { open = (await loadOpen(env)).filter(([, t]) => isLive(t)).map(([, t]) => pub(t)); }
      catch (e) {
        if (!(e instanceof Error) || !e.message.includes("KV list() limit exceeded for the day")) throw e;
        console.error("Open trades unavailable until the KV list quota resets.");
        return Response.json({ open: [], closed, openUnavailable: true }, { headers: { "cache-control": "public, max-age=30", "access-control-allow-origin": "*" } });
      }
      return Response.json({ open, closed }, { headers: { "cache-control": "no-store", "access-control-allow-origin": "*" } });
    }
    if (ok && u.pathname === "/__run") {
      try { return Response.json(await run(env, { force: true, tf: u.searchParams.get("tf") || undefined, batch: +u.searchParams.get("batch") || 0, minConf: +u.searchParams.get("min") || 0, test: u.searchParams.get("test") === "1" })); } catch (e) { return new Response(String(e.message), { status: 500 }); }
    }
    if (ok && u.pathname === "/__ping") {
      const r = await fetch(`https://api.telegram.org/bot${env.TG_TOKEN}/sendMessage`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id: env.TG_CHAT, text: "✅ TEST: SPYDER Flow Radar connected. Real signals will appear here." }) });
      return new Response(await r.text(), { status: r.status });
    }
    return new Response("Not found", { status: 404 });
  },
};
