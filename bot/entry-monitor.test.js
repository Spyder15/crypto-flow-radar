import test from "node:test";
import assert from "node:assert/strict";
import { entryExpiry, monitorEntries, queueEntry, resolveEntry } from "./entry-monitor.js";
import { findSignals } from "./signals.js";

const signal = (overrides = {}) => ({
  side: "LONG",
  entry: 100,
  sl: 95,
  tps: [105],
  watchFrom: 60_000,
  zoneTop: null,
  zoneBot: null,
  ...overrides,
});
const candle = (t, l, h, c = 100) => ({ t, l, h, c });

test("4H EMA retest can be queued until the next candle closes", async () => {
  const tfMs = 4 * 3_600_000, now = Date.now(), closeT = Math.floor(now / tfMs) * tfMs - tfMs;
  const d = [0, 1, 2].map((i) => ({ t: closeT - (2 - i) * tfMs, o: 100, h: 100.1, l: 98, c: 99 }));
  const row = { sym: "BTCUSDT", d, e50: [100, 100, 100], e200: [110, 110, 110], an: { adx: 25, ema: "FULL BEAR" }, fund: null, live: { atr: [2, 2, 2], setups: [] } };
  assert.equal(findSignals(row, "4h", { waitForFvg: true }).length, 0);
  const [signal] = findSignals(row, "4h", { ema: true, waitForFvg: true });
  assert.equal(signal.kind, "EMA RETEST");
  assert.equal(signal.side, "SHORT");
  const values = new Map(), env = { TRADES: {
    async get(k, type) { const v = values.get(k); return v == null ? null : type === "json" ? JSON.parse(v) : v; },
    async put(k, v) { values.set(k, v); },
  } };
  const expiresAt = entryExpiry(signal, tfMs);
  assert.equal(expiresAt, closeT + 2 * tfMs);
  assert.ok(expiresAt > now);
  assert.equal(await queueEntry(env, { ...signal, strategy: "main", signalT0: signal.closeT, expiresAt }), true);
});

test("FVG entry expiry retains the existing setup lifetime", () => {
  assert.equal(entryExpiry({ pendingEntry: true, setupT0: 100 }, 1000), 41_100);
});

test("triggers on a fresh closed candle that reaches entry", () => {
  assert.deepEqual(resolveEntry(signal(), [candle(60_000, 99, 101)], 120_000), {
    state: "trigger",
    candle: candle(60_000, 99, 101),
  });
});

test("cancels if stop or target was reached before entry", () => {
  assert.equal(resolveEntry(signal(), [candle(60_000, 94, 99)], 120_000).reason, "exit-before-entry");
});

test("cancels ambiguous entry and exit in the same one-minute candle", () => {
  assert.equal(resolveEntry(signal(), [candle(60_000, 99, 105)], 120_000).reason, "entry-and-exit-same-minute");
});

test("cancels if TP or SL is reached after entry before notification", () => {
  assert.equal(resolveEntry(signal(), [
    candle(60_000, 99, 101),
    candle(120_000, 94, 100),
  ], 180_000).reason, "exit-after-entry");
});

test("cancels stale entry touches and waits when entry is untouched", () => {
  assert.equal(resolveEntry(signal(), [candle(60_000, 99, 101)], 300_000).reason, "stale-entry");
  assert.equal(resolveEntry(signal(), [candle(60_000, 101, 102)], 120_000).state, "waiting");
});

test("cancels an invalidated FVG zone", () => {
  const s = signal({ zoneTop: 102, zoneBot: 98 });
  assert.equal(resolveEntry(s, [candle(60_000, 97, 101, 97)], 120_000).reason, "invalidated");
});

test("queues a candidate once under its timeframe index", async () => {
  const values = new Map();
  const env = { TRADES: {
    async get(key, type) {
      const value = values.get(key);
      return value == null ? null : type === "json" ? JSON.parse(value) : value;
    },
    async put(key, value) { values.set(key, value); },
  } };
  const candidate = { tf: "1h", sym: "BTCUSDT", strategy: "main", signalT0: 1, expiresAt: Date.now() + 60_000 };

  assert.equal(await queueEntry(env, candidate), true);
  assert.equal(await queueEntry(env, candidate), false);
  assert.equal(values.get("entry:index:1h").includes("BTCUSDT"), true);
});

test("saves the Telegram pending-message id for the later entry reply", async () => {
  const values = new Map(), env = { TRADES: {
    async get(key, type) {
      const value = values.get(key);
      return value == null ? null : type === "json" ? JSON.parse(value) : value;
    },
    async put(key, value) { values.set(key, value); },
    async delete(key) { values.delete(key); },
  } };
  const candidate = {
    tf: "1h", sym: "BTCUSDT", strategy: "main", signalT0: 1,
    expiresAt: Date.now() + 60_000,
  };
  let notified = false;
  assert.equal(await queueEntry(env, candidate, async (entry) => {
    notified = true;
    assert.equal(entry.sym, "BTCUSDT");
    return 1234;
  }), true);
  assert.equal(notified, true);
  const key = "p:entry:main:BTCUSDT:1h:1";
  assert.equal(JSON.parse(values.get(key)).pendingMessageId, 1234);
});

test("removes expired queue keys from the correct timeframe index", async () => {
  const key = "p:entry:main:BTCUSDT:1h:1", values = new Map([
    ["entry:index:1h", JSON.stringify([key])],
  ]);
  const env = { TRADES: {
    async get(name, type) {
      const value = values.get(name);
      return value == null ? null : type === "json" ? JSON.parse(value) : value;
    },
    async put(name, value) { values.set(name, value); },
    async delete(name) { values.delete(name); },
  } };

  await monitorEntries(env, async () => true);
  assert.deepEqual(JSON.parse(values.get("entry:index:1h")), []);
});

test("rejects new Hyperliquid entries and removes existing pending ones without fetching prices", async () => {
  const key = "p:entry:spyder:para:TTWO:1h:1";
  const entry = signal({ key, tf: "1h", sym: "para:TTWO", expiresAt: Date.now() + 60_000 });
  const values = new Map([["entry:index:1h", JSON.stringify([key])], [key, JSON.stringify(entry)]]);
  const env = { TRADES: {
    async get(k, type) { const v = values.get(k); return v == null ? null : type === "json" ? JSON.parse(v) : v; },
    async put(k, v) { values.set(k, v); },
    async delete(k) { values.delete(k); },
  } };
  assert.equal(await queueEntry(env, entry), false);
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => assert.fail("must not fetch disabled venue");
  try {
    const result = await monitorEntries(env, async () => assert.fail("must not notify"));
    assert.deepEqual(result.cancelled, ["para:TTWO (venue-disabled)"]);
    assert.equal(values.has(key), false);
    assert.deepEqual(JSON.parse(values.get("entry:index:1h")), []);
  } finally { globalThis.fetch = oldFetch; }
});

test("checks older pending-entry history before triggering a fresh touch", async () => {
  const now = Math.floor(Date.now() / 60_000) * 60_000;
  const key = "p:entry:main:BTCUSDT:1h:1";
  const entry = signal({ key, tf: "1h", sym: "BTCUSDT", watchFrom: now - 20 * 60_000, expiresAt: now + 60_000 });
  const values = new Map([["entry:index:1h", JSON.stringify([key])], [key, JSON.stringify(entry)]]);
  const env = { TRADES: {
    async get(k, type) { const v = values.get(k); return v == null ? null : type === "json" ? JSON.parse(v) : v; },
    async put(k, v) { values.set(k, v); },
    async delete(k) { values.delete(k); },
  } };
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = new URL(url), list = [];
    for (let t = +u.searchParams.get("start"); t <= +u.searchParams.get("end"); t += 60_000) {
      const low = t === now - 19 * 60_000 ? 94 : t === now - 60_000 ? 99 : 101;
      list.push([String(t), low === 94 ? "98" : "102", low === 94 ? "99" : "103", String(low), low === 94 ? "98" : "102"]);
    }
    return { ok: true, async json() { return { retCode: 0, result: { list: list.reverse() } }; } };
  };
  let notifications = 0;
  try {
    const result = await monitorEntries(env, async () => { notifications++; return true; }, now);
    assert.equal(notifications, 0);
    assert.deepEqual(result.cancelled, ["BTCUSDT (exit-before-entry)"]);
    assert.equal(values.has(key), false);
  } finally { globalThis.fetch = oldFetch; }
});

test("does not activate a pending entry when its candle history has a gap", async () => {
  const now = Math.floor(Date.now() / 60_000) * 60_000;
  const key = "p:entry:main:BTCUSDT:1h:1";
  const entry = signal({ key, tf: "1h", sym: "BTCUSDT", watchFrom: now - 2 * 60_000, expiresAt: now + 60_000 });
  const values = new Map([["entry:index:1h", JSON.stringify([key])], [key, JSON.stringify(entry)]]);
  const env = { TRADES: {
    async get(k, type) { const v = values.get(k); return v == null ? null : type === "json" ? JSON.parse(v) : v; },
    async put(k, v) { values.set(k, v); },
    async delete(k) { values.delete(k); },
  } };
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, async json() { return { retCode: 0, result: { list: [[String(now - 60_000), "100", "101", "99", "100"]] } }; } });
  try {
    const result = await monitorEntries(env, async () => assert.fail("must not notify"), now);
    assert.match(result.errors[0], /incomplete one-minute/);
    assert.equal(values.has(key), true);
  } finally { globalThis.fetch = oldFetch; }
});

test("waits for all history pages before activating a recent entry", async () => {
  const now = Math.floor(Date.now() / 60_000) * 60_000;
  const key = "p:entry:main:BTCUSDT:1h:1";
  const entry = signal({ key, tf: "1h", sym: "BTCUSDT", watchFrom: now - 1001 * 60_000, expiresAt: now + 60_000 });
  const values = new Map([["entry:index:1h", JSON.stringify([key])], [key, JSON.stringify(entry)]]);
  const env = { TRADES: {
    async get(k, type) { const v = values.get(k); return v == null ? null : type === "json" ? JSON.parse(v) : v; },
    async put(k, v) { values.set(k, v); },
    async delete(k) { values.delete(k); },
  } };
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = new URL(url), list = [];
    for (let t = +u.searchParams.get("start"); t <= +u.searchParams.get("end"); t += 60_000) {
      list.push([String(t), "102", "103", t === now - 60_000 ? "99" : "101", "102"]);
    }
    return { ok: true, async json() { return { retCode: 0, result: { list: list.reverse() } }; } };
  };
  let notifications = 0;
  try {
    await monitorEntries(env, async () => { notifications++; return true; }, now, 8, 5);
    assert.equal(notifications, 0);
    assert.equal(values.has(key), true);
    const result = await monitorEntries(env, async () => { notifications++; return true; }, now);
    assert.equal(notifications, 1);
    assert.deepEqual(result.triggered, ["BTCUSDT"]);
    assert.equal(values.has(key), false);
  } finally { globalThis.fetch = oldFetch; }
});
