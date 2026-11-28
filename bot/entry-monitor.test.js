import test from "node:test";
import assert from "node:assert/strict";
import { monitorEntries, queueEntry, resolveEntry } from "./entry-monitor.js";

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
