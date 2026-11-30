import test from "node:test";
import assert from "node:assert/strict";
import { eventText, normalizeTradeNumbers, priceMoveText, track, tradeKey, updateTrackingHealth, watchdog, weekly } from "./track.js";
import { activeSpyderKeys, notifySpyderEntry, recordSpyderHealth, spyderTrack } from "./spyder.js";
import { closedCandles1m } from "./data.js";
import { addIdea, ideaTrack } from "./ideas.js";

function fakeKv(entries) {
  const values = new Map(entries);
  return {
    values,
    env: { TRADES: {
      async get(k, type) { const v = values.get(k); return v == null ? null : type === "json" ? JSON.parse(v) : v; },
      async put(k, v) { values.set(k, v); },
      async delete(k) { values.delete(k); },
    } },
  };
}

function candleFeed({ hitAt, missingAt } = {}) {
  return async (url) => {
    const u = new URL(url), start = Number(u.searchParams.get("start")), end = Number(u.searchParams.get("end"));
    if (u.searchParams.get("interval") !== "1") return { ok: true, async json() { return { retCode: 0, result: { list: [] } }; } };
    const list = [];
    for (let t = start; t <= end; t += 60_000) {
      if (t !== missingAt) list.push([String(t), "10.1", t === hitAt ? "11.1" : "10.2", "10.01", "10.1"]);
    }
    return { ok: true, async json() { return { retCode: 0, result: { list: list.reverse() } }; } };
  };
}

test("reports direction-adjusted unleveraged price moves without claiming net profit", () => {
  const trade = { sym: "BTCUSDT", tf: "1h", side: "LONG", entry: 100, sl: 90, tps: [110, 120, 130] };
  assert.match(eventText(trade, { type: "TP1", price: 110, t: Date.now() }), /Price move: <b>\+10\.00%<\/b>.*before fees/);
  assert.match(eventText(trade, { type: "SL", price: 90, t: Date.now() }), /Price move: <b>-10\.00%<\/b>/);
  assert.match(eventText({ ...trade, side: "SHORT", sl: 110, tps: [90, 80, 70] }, { type: "TP1", price: 90, t: Date.now() }), /\+10\.00%/);
  assert.match(eventText(trade, { type: "BE", price: 100, t: Date.now() }), /Breakeven before fees/);
  assert.equal(priceMoveText({ ...trade, entry: 0 }, 100), "");
  assert.equal(priceMoveText(trade, undefined), "");
});

test("Spyder entry uses compact levels while keeping its experimental warning", async () => {
  const oldFetch = globalThis.fetch;
  const candles = Array.from({ length: 100 }, (_, i) => [String(i * 3_600_000), "100", "102", "98", "101", "1", "101"]).reverse();
  globalThis.fetch = async (url) => String(url).includes("quickchart.io")
    ? { ok: true, async arrayBuffer() { return new ArrayBuffer(0); } }
    : { ok: true, async json() { return { retCode: 0, result: { list: candles } }; } };
  let text;
  try {
    const trade = await notifySpyderEntry(
      { sym: "BTCUSDT", side: "SHORT", entry: 100, sl: 105, tps: [95], riskPct: 5 },
      { t: 60_000 },
      async (caption) => { text = caption; return 123; },
    );
    assert.equal(trade.msg, 123);
    assert.match(text, /#BTC · SPYDER SHORT/);
    assert.match(text, /Entry touched<\/b> <code>100\.00<\/code>.*Stop<\/b> <code>105\.00<\/code>/);
    assert.match(text, /Target<\/b> <code>95\.000<\/code> \(1R\)/);
    assert.match(text, /Experimental Spyder strategy.*negative after fees/);
  } finally { globalThis.fetch = oldFetch; }
});

test("replays older closed candles and marks recovered trade results as delayed", async () => {
  const now = Math.floor(Date.now() / 60_000) * 60_000;
  const trade = { sym: "BTCUSDT", tf: "1h", side: "LONG", entry: 10, sl: 9, tps: [11, 12, 13], t0: now - 120 * 60_000, cursor: now - 120 * 60_000, stage: 0, passed: 6 };
  const key = tradeKey(trade), { env, values } = fakeKv([["o:index", JSON.stringify([key])], [key, JSON.stringify(trade)]]);
  const oldFetch = globalThis.fetch;
  globalThis.fetch = candleFeed({ hitAt: now - 90 * 60_000 });
  const messages = [];
  try {
    const result = await track(env, async (t, ev) => { messages.push(eventText(t, ev)); });
    assert.deepEqual(result.errors, []);
    assert.equal(messages.length, 1);
    assert.match(messages[0], /DELAYED UPDATE/);
    assert.doesNotMatch(messages[0], /Move SL/);
    assert.equal(JSON.parse(values.get(key)).stage, 1);
  } finally { globalThis.fetch = oldFetch; }
});

test("does not advance or send alerts when a historical candle is missing", async () => {
  const now = Math.floor(Date.now() / 60_000) * 60_000;
  const trade = { sym: "BTCUSDT", tf: "1h", side: "LONG", entry: 10, sl: 9, tps: [11, 12, 13], t0: now - 20 * 60_000, cursor: now - 20 * 60_000, stage: 0, passed: 6 };
  const key = tradeKey(trade), { env, values } = fakeKv([["o:index", JSON.stringify([key])], [key, JSON.stringify(trade)]]);
  const oldFetch = globalThis.fetch;
  globalThis.fetch = candleFeed({ missingAt: now - 19 * 60_000, hitAt: now - 18 * 60_000 });
  let notifications = 0;
  try {
    const result = await track(env, async () => { notifications++; });
    assert.match(result.errors[0], /incomplete one-minute/);
    assert.equal(notifications, 0);
    assert.equal(JSON.parse(values.get(key)).cursor, trade.cursor);
  } finally { globalThis.fetch = oldFetch; }
});

test("tracks the verified prefix before a gap without evaluating later candles", async () => {
  const now = Math.floor(Date.now() / 60_000) * 60_000;
  const trade = { sym: "BTCUSDT", tf: "1h", side: "LONG", entry: 10, sl: 9, tps: [11, 12, 13], t0: now - 30 * 60_000, cursor: now - 30 * 60_000, stage: 0, passed: 6 };
  const key = tradeKey(trade), { env, values } = fakeKv([["o:index", JSON.stringify([key])], [key, JSON.stringify(trade)]]);
  const oldFetch = globalThis.fetch;
  globalThis.fetch = candleFeed({ hitAt: now - 25 * 60_000, missingAt: now - 20 * 60_000 });
  let notifications = 0;
  try {
    const result = await track(env, async () => { notifications++; });
    assert.match(result.errors[0], /incomplete one-minute/);
    assert.equal(notifications, 1);
    const saved = JSON.parse(values.get(key));
    assert.equal(saved.stage, 1);
    assert.equal(saved.cursor, now - 21 * 60_000);
    globalThis.fetch = candleFeed({ hitAt: now - 25 * 60_000 });
    assert.deepEqual((await track(env, async () => { notifications++; })).errors, []);
    assert.equal(notifications, 1);
  } finally { globalThis.fetch = oldFetch; }
});

test("does not expire an open trade until its history through expiry is checked", async () => {
  const now = Math.floor(Date.now() / 60_000) * 60_000, expiry = now - 30 * 60_000;
  const trade = { sym: "BTCUSDT", tf: "1h", side: "LONG", entry: 10, sl: 9, tps: [11, 12, 13], t0: expiry - 7 * 86400_000, cursor: expiry - 10 * 60_000, stage: 0, passed: 6 };
  const key = tradeKey(trade), { env, values } = fakeKv([["o:index", JSON.stringify([key])], [key, JSON.stringify(trade)]]);
  const oldFetch = globalThis.fetch;
  try {
    globalThis.fetch = candleFeed({ missingAt: expiry - 9 * 60_000 });
    assert.match((await track(env, async () => assert.fail("must not notify"))).errors[0], /incomplete one-minute/);
    assert.equal(values.has(key), true);
    globalThis.fetch = candleFeed({ hitAt: now - 60_000 });
    assert.deepEqual((await track(env, async () => assert.fail("must not notify"))).errors, []);
    assert.equal(values.has(key), false);
    const closed = JSON.parse(values.get("closed"))[0];
    assert.equal(closed.outcome, "EXPIRED");
    assert.equal(closed.closed, expiry);
  } finally { globalThis.fetch = oldFetch; }
});

test("limits history to an ordered page and excludes the forming candle", async () => {
  const now = Math.floor(Date.now() / 60_000) * 60_000 + 20_000, first = Math.floor(now / 60_000) * 60_000 - 1200 * 60_000;
  const oldFetch = globalThis.fetch;
  globalThis.fetch = candleFeed();
  try {
    const page = await closedCandles1m("BTCUSDT", first, now);
    assert.equal(page.candles.length, 1000);
    assert.equal(page.candles[0].t, first);
    assert.equal(page.candles.at(-1).t, first + 999 * 60_000);
    assert.equal(page.complete, false);
    const rest = await closedCandles1m("BTCUSDT", first + 1000 * 60_000, now);
    assert.equal(rest.complete, true);
    assert.equal(rest.candles.at(-1).t, Math.floor(now / 60_000) * 60_000 - 60_000);
  } finally { globalThis.fetch = oldFetch; }
});

test("uses a 500-candle page for Hyperliquid history", async () => {
  const now = Math.floor(Date.now() / 60_000) * 60_000, first = now - 700 * 60_000;
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), "https://api.hyperliquid.xyz/info");
    const req = JSON.parse(init.body).req;
    assert.equal(req.coin, "para:TTWO");
    assert.equal(req.endTime - req.startTime, 499 * 60_000);
    const rows = [];
    for (let t = req.startTime; t <= req.endTime; t += 60_000) rows.push({ t, o: "10", h: "11", l: "9", c: "10", v: "1" });
    return { ok: true, async json() { return rows; } };
  };
  try {
    const page = await closedCandles1m("para:TTWO", first, now);
    assert.equal(page.candles.length, 500);
    assert.equal(page.complete, false);
  } finally { globalThis.fetch = oldFetch; }
});

test("persists a long recovery page and continues from it on the next run", async () => {
  const now = Math.floor(Date.now() / 60_000) * 60_000;
  const trade = { sym: "BTCUSDT", tf: "1h", side: "LONG", entry: 10, sl: 9, tps: [11, 12, 13], t0: now - 1201 * 60_000, cursor: now - 1201 * 60_000, stage: 0, passed: 6 };
  const key = tradeKey(trade), { env, values } = fakeKv([["o:index", JSON.stringify([key])], [key, JSON.stringify(trade)]]);
  const oldFetch = globalThis.fetch;
  globalThis.fetch = candleFeed({ hitAt: now - 100 * 60_000 });
  let notifications = 0;
  try {
    assert.deepEqual((await track(env, async () => { notifications++; })).errors, []);
    assert.equal(notifications, 0);
    assert.equal(JSON.parse(values.get(key)).cursor, trade.cursor + 1000 * 60_000);
    assert.deepEqual((await track(env, async () => { notifications++; })).errors, []);
    assert.equal(notifications, 1);
    assert.equal(JSON.parse(values.get(key)).stage, 1);
  } finally { globalThis.fetch = oldFetch; }
});

test("does not guess where tracking should start if a trade has no cursor", async () => {
  const now = Date.now();
  const trade = { sym: "BTCUSDT", tf: "1h", side: "LONG", entry: 10, sl: 9, tps: [11, 12, 13], t0: now - 60_000, stage: 0, passed: 6 };
  const key = tradeKey(trade), { env } = fakeKv([["o:index", JSON.stringify([key])], [key, JSON.stringify(trade)]]);
  const result = await track(env, async () => assert.fail("must not notify"));
  assert.match(result.errors[0], /missing verified tracking cursor/);
});

test("Spyder tracking recovers and labels an older target", async () => {
  const now = Math.floor(Date.now() / 60_000) * 60_000;
  const trade = { sym: "BTCUSDT", tf: "1h", side: "LONG", entry: 10, sl: 9, tp: 11, rr: 1, t0: now - 30 * 60_000, cursor: now - 30 * 60_000 };
  const key = `sp:o:${trade.sym}:${trade.t0}`, { env, values } = fakeKv([["sp:o:index", JSON.stringify([key])], [key, JSON.stringify(trade)]]);
  const oldFetch = globalThis.fetch;
  globalThis.fetch = candleFeed({ hitAt: now - 20 * 60_000 });
  const messages = [];
  try {
    const result = await spyderTrack(env, async (text) => { messages.push(text); });
    assert.deepEqual(result.errors, []);
    assert.match(messages[0], /DELAYED UPDATE/);
    assert.match(messages[0], /Price move: <b>\+10\.00%<\/b>.*before fees/);
    const closed = JSON.parse(values.get("sp:closed"))[0];
    assert.equal(closed.outcome, "TP");
    assert.equal(closed.closed, now - 19 * 60_000);
  } finally { globalThis.fetch = oldFetch; }
});

test("warns about persistent Spyder data errors and clears health after complete recovery", async () => {
  const { env, values } = fakeKv([["o:index", "[]"]]);
  const now = Date.now(), messages = [];
  await recordSpyderHealth(env, { errors: ["para:TTWO: incomplete history"], checkedAll: true }, now - 16 * 60_000);
  const warning = await watchdog(env, async (text) => { messages.push(text); }, now);
  assert.equal(warning.warned, true);
  assert.match(messages[0], /Spyder tracking has an unresolved error/);
  await recordSpyderHealth(env, { errors: [], checkedAll: false }, now);
  assert.equal(values.has("health:spyder"), true);
  await recordSpyderHealth(env, { errors: [], checkedAll: true }, now);
  assert.equal(values.has("health:spyder"), false);
});

test("throttles repeated tracking error writes and promptly records recovery", async () => {
  const now = Date.now(), { env, values } = fakeKv([["health:track:ok", String(now - 60_000)]]);
  let writes = 0;
  const put = env.TRADES.put;
  env.TRADES.put = async (...args) => { writes++; return put(...args); };
  await updateTrackingHealth(env, ["unavailable"], now);
  for (let i = 1; i < 20; i++) await updateTrackingHealth(env, ["unavailable"], now + i * 60_000);
  assert.equal(writes, 1);
  await updateTrackingHealth(env, [], now + 20 * 60_000);
  assert.equal(writes, 3);
  assert.equal(JSON.parse(values.get("health:track")).ok, true);
  assert.equal(+values.get("health:track:ok"), now + 20 * 60_000);
});

test("keeps an expired Spyder trade open while its pre-expiry history is missing", async () => {
  const now = Math.floor(Date.now() / 60_000) * 60_000, expiry = now - 30 * 60_000;
  const trade = { sym: "BTCUSDT", tf: "1h", side: "LONG", entry: 10, sl: 9, tp: 11, rr: 1, t0: expiry - 7 * 86400_000, cursor: expiry - 10 * 60_000 };
  const key = `sp:o:${trade.sym}:${trade.t0}`, { env, values } = fakeKv([["sp:o:index", JSON.stringify([key])], [key, JSON.stringify(trade)]]);
  const oldFetch = globalThis.fetch;
  try {
    globalThis.fetch = candleFeed({ missingAt: expiry - 9 * 60_000 });
    assert.match((await spyderTrack(env, async () => assert.fail("must not notify"))).errors[0], /incomplete one-minute/);
    assert.equal(values.has(key), true);
    globalThis.fetch = candleFeed();
    assert.deepEqual((await spyderTrack(env, async () => assert.fail("must not notify"))).errors, []);
    assert.equal(values.has(key), false);
    const closed = JSON.parse(values.get("sp:closed"))[0];
    assert.equal(closed.outcome, "EXPIRED");
    assert.equal(closed.closed, expiry);
  } finally { globalThis.fetch = oldFetch; }
});

test("keeps an expired Hyperliquid trade untracked without inventing an outcome", async () => {
  const now = Date.now();
  const trade = { sym: "SKY", tf: "1h", side: "SHORT", entry: 10, sl: 11, tps: [9, 8, 7], t0: now - 8 * 86400_000, cursor: 0, stage: 0, passed: 6 };
  const key = tradeKey(trade), { env, values } = fakeKv([["o:index", JSON.stringify([key])], [key, JSON.stringify(trade)]]);
  const result = await track(env, async () => assert.fail("must not notify"));
  assert.deepEqual(result.errors, []);
  assert.equal(values.has(key), true);
  assert.equal(values.has("closed"), false);
});

test("normalizes legacy numeric strings before tracking and formatting alerts", () => {
  const trade = normalizeTradeNumbers({
    sym: "SKY",
    tf: "4h",
    side: "SHORT",
    entry: 0.04448825,
    sl: "0.046159",
    tps: [0.0428174, "0.0403112", 0.0361341],
    stage: "0",
    t0: "1795190400000",
  });

  assert.equal(typeof trade.sl, "number");
  assert.equal(typeof trade.tps[1], "number");
  assert.doesNotThrow(() => eventText(trade, { type: "SL" }));
});

test("rejects malformed numeric trade fields instead of hiding corruption", () => {
  assert.throws(() => normalizeTradeNumbers({ entry: "not-a-price" }), /Invalid numeric trade field: entry/);
});

test("does not fetch or send alerts for legacy Hyperliquid open trades", async () => {
  const now = Date.now();
  const trade = { sym: "SKY", tf: "4h", side: "SHORT", t0: now, passed: 6, pending: [{ type: "SL" }] };
  const spyder = { sym: "BTCUSDT", venue: "hyperliquid", t0: now, cursor: now };
  const key = tradeKey(trade), spKey = `sp:o:hl/BTCUSDT:${now}`;
  const { env, values } = fakeKv([
    ["o:index", JSON.stringify([key])], [key, JSON.stringify(trade)],
    ["sp:o:index", JSON.stringify([spKey])], [spKey, JSON.stringify(spyder)],
  ]);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => assert.fail("must not fetch disabled venue");
  try {
    assert.deepEqual((await track(env, async () => assert.fail("must not notify"))).errors, []);
    assert.deepEqual((await spyderTrack(env, async () => assert.fail("must not notify"))).errors, []);
    assert.equal(values.get(key), JSON.stringify(trade));
    assert.equal(values.get(spKey), JSON.stringify(spyder));
    assert.equal(values.has("closed"), false);
    assert.equal(values.has("sp:closed"), false);
    assert.deepEqual((await activeSpyderKeys(env)).keys, []);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("ignores Hyperliquid radar ideas without changing their saved records", async () => {
  const idea = { sy: "para:TTWO", long: true, t0: Date.now() };
  const { env, values } = fakeKv([["ideas_open", JSON.stringify([idea])]]);
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => assert.fail("must not fetch disabled venue");
  try {
    await addIdea(env, { sy: "xyz:TSM" });
    assert.deepEqual(await ideaTrack(env, async () => assert.fail("must not notify")), { open: 0, closed: 0 });
    assert.deepEqual(JSON.parse(values.get("ideas_open")), [idea]);
  } finally { globalThis.fetch = oldFetch; }
});

test("keeps Bybit radar results active when Hyperliquid ideas are paused", async () => {
  const now = Math.floor(Date.now() / 60_000) * 60_000;
  const paused = { sy: "para:TTWO", long: true, t0: now - 60_000 };
  const bybit = { sy: "BTCUSDT", long: true, entry: 10, sl: 9, t1: 11, t0: now - 60_000 };
  const { env, values } = fakeKv([["ideas_open", JSON.stringify([paused, bybit])]]);
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    assert.equal(new URL(url).searchParams.get("symbol"), "BTCUSDT");
    return { ok: true, async json() { return { retCode: 0, result: { list: [[String(now), "10", "11.1", "9.5", "10.5"]] } }; } };
  };
  let message = "";
  try {
    assert.deepEqual(await ideaTrack(env, async (text) => { message = text; }), { open: 0, closed: 1 });
    assert.match(message, /LONG BTC/);
    assert.deepEqual(JSON.parse(values.get("ideas_open")), [paused]);
    assert.equal(JSON.parse(values.get("ideas_closed"))[0].sy, "BTCUSDT");
  } finally { globalThis.fetch = oldFetch; }
});

test("excludes paused and historical Hyperliquid trades from Telegram summaries", async () => {
  const now = Date.now(), paused = { sym: "SKY", tf: "1h", passed: 6, t0: now };
  const { env } = fakeKv([
    ["o:index", JSON.stringify([tradeKey(paused)])], [tradeKey(paused), JSON.stringify(paused)],
    ["closed", JSON.stringify([
      { sym: "SKY", tf: "1h", passed: 6, closed: now, r: 5, side: "LONG", outcome: "TP3" },
      { sym: "BTCUSDT", tf: "1h", passed: 6, closed: now, r: -1, side: "LONG", outcome: "SL" },
    ])],
  ]);
  const summary = await weekly(env, 1, now);
  assert.match(summary, /Closed trades: <b>1<\/b>   Open: <b>0<\/b>/);
  assert.match(summary, /BTC/);
  assert.doesNotMatch(summary, /SKY/);
});
