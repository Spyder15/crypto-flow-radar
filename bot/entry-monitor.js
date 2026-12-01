import { closedCandles1m, isTelegramTrade } from "./data.js";

const MINUTE = 60e3;
const INDEX_PREFIX = "entry:index:";
const MAX_PENDING_PER_TF = 4;

const indexKey = (tf) => INDEX_PREFIX + tf;
export const entryExpiry = (signal, timeframeMs) => signal.pendingEntry
  ? signal.setupT0 + 41 * timeframeMs
  : signal.closeT + 2 * timeframeMs;
const exitsTouched = (s, candle) => s.side === "LONG"
  ? candle.l <= s.sl || candle.h >= s.tps[0]
  : candle.h >= s.sl || candle.l <= s.tps[0];
const invalidated = (s, candle) => s.zoneBot != null && s.zoneTop != null && (
  s.side === "LONG" ? candle.c < s.zoneBot : candle.c > s.zoneTop
);

export function resolveEntry(s, candles, now = Date.now()) {
  const bars = candles
    .filter((c) => c.t >= s.watchFrom && c.t + MINUTE <= now)
    .sort((a, b) => a.t - b.t);
  for (let i = 0; i < bars.length; i++) {
    const candle = bars[i], touched = candle.l <= s.entry && candle.h >= s.entry;
    if (invalidated(s, candle)) return { state: "cancel", reason: "invalidated" };
    if (!touched) {
      if (exitsTouched(s, candle)) return { state: "cancel", reason: "exit-before-entry" };
      continue;
    }
    if (exitsTouched(s, candle)) return { state: "cancel", reason: "entry-and-exit-same-minute" };
    if (now - (candle.t + MINUTE) > 2 * MINUTE) return { state: "cancel", reason: "stale-entry" };
    if (bars.slice(i + 1).some((next) => exitsTouched(s, next))) return { state: "cancel", reason: "exit-after-entry" };
    return { state: "trigger", candle };
  }
  return { state: "waiting" };
}

export async function queueEntry(env, candidate, notifyPending) {
  if (!isTelegramTrade(candidate)) return false;
  const idx = indexKey(candidate.tf);
  const keys = (await env.TRADES.get(idx, "json")) || [];
  const id = `entry:${candidate.strategy || "main"}:${candidate.sym}:${candidate.tf}:${candidate.signalT0}`;
  const key = "p:" + id;
  if (keys.includes(key) || keys.length >= MAX_PENDING_PER_TF || candidate.expiresAt <= Date.now()) return false;
  const armedAt = Date.now();
  const watchFrom = (Math.floor(armedAt / MINUTE) + 1) * MINUTE;
  const ttl = Math.max(60, Math.ceil((candidate.expiresAt - armedAt) / 1000));
  const entry = { ...candidate, key, armedAt, watchFrom };
  await env.TRADES.put(key, JSON.stringify(entry), { expirationTtl: ttl });
  await env.TRADES.put(idx, JSON.stringify([...keys, key]));
  if (notifyPending) {
    let messageId;
    try {
      messageId = await notifyPending(entry);
    } catch (error) {
      await removeEntry(env, entry);
      throw error;
    }
    try {
      await env.TRADES.put(key, JSON.stringify({ ...entry, pendingMessageId: messageId }), { expirationTtl: ttl });
    } catch (error) {
      console.error("Pending signal sent but its reply link could not be saved", error instanceof Error ? error.message : String(error));
    }
  }
  return true;
}

async function removeEntry(env, entry) {
  await env.TRADES.delete(entry.key);
  const idx = indexKey(entry.tf), keys = (await env.TRADES.get(idx, "json")) || [];
  const next = keys.filter((key) => key !== entry.key);
  if (next.length !== keys.length) await env.TRADES.put(idx, JSON.stringify(next));
}

export async function monitorEntries(env, notify, now = Date.now(), maxChecks = 8, maxCalls = 24) {
  const keys = [];
  for (const tf of ["1h", "4h", "1d"]) keys.push(...((await env.TRADES.get(indexKey(tf), "json")) || []));
  const start = keys.length ? Math.floor(now / MINUTE) % keys.length : 0;
  const order = keys.slice(start).concat(keys.slice(0, start));
  const result = { triggered: [], cancelled: [], errors: [], calls: 3 };
  for (const key of order.slice(0, maxChecks)) {
    if (result.calls >= maxCalls) break;
    const entry = await env.TRADES.get(key, "json"); result.calls++;
    if (!entry || entry.expiresAt <= now) {
      if (entry) result.cancelled.push(key);
      if (entry) await removeEntry(env, entry);
      else {
        const tf = key.split(":")[4], idx = indexKey(tf);
        const current = (await env.TRADES.get(idx, "json")) || [];
        await env.TRADES.put(idx, JSON.stringify(current.filter((k) => k !== key)));
      }
      result.calls += 3;
      continue;
    }
    if (!isTelegramTrade(entry)) {
      await removeEntry(env, entry); result.calls += 3;
      result.cancelled.push(`${entry.sym} (venue-disabled)`);
      continue;
    }
    const candles = []; let next = entry.watchFrom, complete = false, failed = false;
    while (!complete && result.calls < maxCalls) {
      try {
        result.calls++;
        const page = await closedCandles1m(entry.sym, next, now);
        if (page.gap) { result.errors.push(page.gap); failed = true; break; }
        candles.push(...page.candles);
        complete = page.complete;
        if (!complete) next = page.candles[page.candles.length - 1].t + MINUTE;
      } catch (e) { result.errors.push(`${entry.sym}: ${e.message}`); failed = true; break; }
    }
    if (failed) continue;
    if (!complete) break;
    const state = resolveEntry(entry, candles, now);
    if (state.state === "waiting") continue;
    if (state.state === "trigger") {
      if (result.calls + 12 > maxCalls) break;
      try {
        const sent = await notify(entry, state.candle);
        if (sent) result.triggered.push(entry.sym);
        else result.cancelled.push(entry.sym);
        const extraCalls = Number.isFinite(sent?.extraCalls) ? Math.max(0, sent.extraCalls) : 0;
        result.calls += 8 + extraCalls;
      } catch (e) { result.errors.push(`${entry.sym} notify: ${e.message}`); continue; }
    } else result.cancelled.push(`${entry.sym} (${state.reason})`);
    await removeEntry(env, entry); result.calls += 3;
  }
  return result;
}
