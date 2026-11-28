import test from "node:test";
import assert from "node:assert/strict";
import { eventText, normalizeTradeNumbers, track, tradeKey } from "./track.js";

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

test("reconciles legacy Hyperliquid exits without sending stale alerts", async () => {
  const now = Date.now();
  const candleMs = 4 * 60 * 60e3;
  const t0 = Math.floor((now - 12 * 60 * 60e3) / candleMs) * candleMs;
  const trade = {
    sym: "SKY", tf: "4h", side: "SHORT", entry: 10, sl: 11,
    tps: [9, 8, 7], t0, stage: 0, passed: 6, cursor: 0,
  };
  const key = tradeKey(trade);
  const values = new Map([
    ["o:index", JSON.stringify([key])],
    [key, JSON.stringify(trade)],
    ["closed", JSON.stringify([])],
  ]);
  const env = {
    TRADES: {
      async get(k, type) {
        const value = values.get(k);
        return value == null ? null : type === "json" ? JSON.parse(value) : value;
      },
      async put(k, value) { values.set(k, value); },
      async delete(k) { values.delete(k); },
    },
  };
  const originalFetch = globalThis.fetch;
  let notifications = 0;
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), "https://api.hyperliquid.xyz/info");
    const body = JSON.parse(init.body);
    assert.equal(body.req.coin, "SKY");
    return {
      ok: true,
      async json() {
        return [
          { t: t0, o: "10", h: "10.5", l: "8.9", c: "9", v: "1" },
          { t: t0 + candleMs, o: "9", h: "10.1", l: "8.8", c: "10", v: "1" },
        ];
      },
    };
  };
  try {
    await track(env, async () => { notifications++; });
    const closed = JSON.parse(values.get("closed"));
    assert.equal(notifications, 0);
    assert.equal(closed.length, 1);
    assert.equal(closed[0].outcome, "BE");
    assert.equal(closed[0].r, 0);
    assert.equal(closed[0].closed, t0 + 2 * candleMs);
    assert.equal(values.has(key), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
