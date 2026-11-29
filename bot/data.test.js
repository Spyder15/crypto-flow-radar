import test from "node:test";
import assert from "node:assert/strict";
import { bybitSymbol, klines1m, tickersWithCache } from "./data.js";

test("normalizes legacy venue-prefixed and bare symbols for Bybit linear markets", () => {
  assert.equal(bybitSymbol("xyz:TSM"), "TSMUSDT");
  assert.equal(bybitSymbol("para:TTWO"), "TTWOUSDT");
  assert.equal(bybitSymbol("xyz:MRVL"), "MRVLUSDT");
  assert.equal(bybitSymbol("SKY"), "SKYUSDT");
  assert.equal(bybitSymbol("BTCUSDT"), "BTCUSDT");
});

test("does not retry other Bybit hosts for an invalid-symbol response", async () => {
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async (url) => {
    requests++;
    assert.match(String(url), /symbol=TSMUSDT/);
    return {
      ok: true,
      async json() { return { retCode: 10001 }; },
    };
  };
  try {
    await assert.rejects(klines1m("TSMUSDT", 1), /retCode 10001/);
    assert.equal(requests, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("keeps legacy venue-prefixed markets on their Hyperliquid source", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), "https://api.hyperliquid.xyz/info");
    const body = JSON.parse(init.body);
    assert.equal(body.req.coin, "xyz:TSM");
    assert.equal(body.req.interval, "1m");
    return {
      ok: true,
      async json() { return [{ t: 60_000, o: "10", h: "11", l: "9", c: "10.5", v: "3" }]; },
    };
  };
  try {
    assert.deepEqual(await klines1m("xyz:TSM", 60_000), [
      { t: 60_000, o: 10, h: 11, l: 9, c: 10.5, v: 3 },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("caches a fresh Bybit ticker snapshot", async () => {
  const originalFetch = globalThis.fetch;
  const now = 1_800_000_000_000;
  let stored;
  globalThis.fetch = async () => ({
    ok: true,
    async json() {
      return { retCode: 0, result: { list: [{ symbol: "BTCUSDT", turnover24h: "123", fundingRate: "0.001" }] } };
    },
  });
  try {
    const result = await tickersWithCache({
      async put(key, value, options) { stored = { key, value, options }; },
    }, now);
    assert.deepEqual(result, [{ symbol: "BTCUSDT", vol: 123, fund: 0.1 }]);
    assert.equal(stored.key, "market:tickers:v1");
    assert.deepEqual(JSON.parse(stored.value), { fetchedAt: now, tickers: result });
    assert.equal(stored.options.expirationTtl, 7200);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("uses a cached ticker snapshot after a transient Bybit failure for at most one hour", async () => {
  const originalFetch = globalThis.fetch;
  const now = 1_800_000_000_000;
  const tickers = [{ symbol: "BTCUSDT", vol: 123, fund: 0.1 }];
  let requests = 0;
  globalThis.fetch = async () => {
    requests++;
    return { ok: false, status: 403 };
  };
  try {
    const result = await tickersWithCache({
      async get(key, type) {
        assert.equal(key, "market:tickers:v1");
        assert.equal(type, "json");
        return { fetchedAt: now - 59 * 60e3, tickers };
      },
    }, now);
    assert.deepEqual(result, tickers);
    assert.ok(requests > 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("does not use a stale ticker snapshot after one hour", async () => {
  const originalFetch = globalThis.fetch;
  const now = 1_800_000_000_000;
  globalThis.fetch = async () => ({ ok: false, status: 403 });
  try {
    await assert.rejects(tickersWithCache({
      async get() {
        return { fetchedAt: now - 60 * 60e3 - 1, tickers: [{ symbol: "BTCUSDT", vol: 123, fund: 0.1 }] };
      },
    }, now), /403/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
