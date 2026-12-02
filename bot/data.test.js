import test from "node:test";
import assert from "node:assert/strict";
import { bybitSymbol, isTelegramTrade, klines1m, linearInstruments, openInterest, tickersWithCache } from "./data.js";

test("allows only unprefixed Bybit-style Telegram markets", () => {
  assert.equal(isTelegramTrade({ sym: "BTCUSDT" }), true);
  assert.equal(isTelegramTrade({ sy: "BTCUSDT", venue: "bybit" }), true);
  assert.equal(isTelegramTrade({ sym: "BTCUSDT", venue: "hyperliquid" }), false);
  assert.equal(isTelegramTrade({ sym: "BTCUSDT", source: "hl" }), false);
  assert.equal(isTelegramTrade({ sym: "xyz:BTCUSDT" }), false);
  assert.equal(isTelegramTrade({ sym: "para:TTWO" }), false);
  assert.equal(isTelegramTrade({ sym: "SKY" }), false);
});

test("uses the Bybit proxy for one-minute candles and preserves symbol and start", async () => {
  const originalFetch = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(new URL(url));
    return { ok: true, async json() { return { retCode: 0, result: { list: [["60000", "10", "11", "9", "10.5"]] } }; } };
  };
  try {
    assert.deepEqual(await klines1m("BTCUSDT", 60_000), [{ t: 60_000, o: 10, h: 11, l: 9, c: 10.5 }]);
    assert.equal(urls.length, 1);
    assert.equal(urls[0].hostname, "bybit-proxy.spyder-radar.workers.dev");
    assert.equal(urls[0].searchParams.get("symbol"), "BTCUSDT");
    assert.equal(urls[0].searchParams.get("start"), "60000");
    assert.equal(urls[0].searchParams.get("interval"), "1");
  } finally { globalThis.fetch = originalFetch; }
});

test("falls back to direct Bybit if the proxy fails", async () => {
  const originalFetch = globalThis.fetch;
  const hosts = [];
  globalThis.fetch = async (url) => {
    hosts.push(new URL(url).hostname);
    if (hosts.length === 1) return { ok: false, status: 502 };
    return { ok: true, async json() { return { retCode: 0, result: { list: [["60000", "10", "11", "9", "10.5"]] } }; } };
  };
  try {
    assert.deepEqual(await klines1m("BTCUSDT", 60_000), [{ t: 60_000, o: 10, h: 11, l: 9, c: 10.5 }]);
    assert.deepEqual(hosts, ["bybit-proxy.spyder-radar.workers.dev", "api.bybit.com"]);
  } finally { globalThis.fetch = originalFetch; }
});

test("fetches every Bybit instrument page through the proxy", async () => {
  const originalFetch = globalThis.fetch, urls = [];
  globalThis.fetch = async (url) => {
    const u = new URL(url); urls.push(u);
    return { ok: true, async json() { return { retCode: 0, result: {
      list: [{ symbol: urls.length === 1 ? "BTCUSDT" : "ETHUSDT" }],
      nextPageCursor: urls.length === 1 ? "next+cursor" : "",
    } }; } };
  };
  try {
    assert.deepEqual(await linearInstruments(), [{ symbol: "BTCUSDT" }, { symbol: "ETHUSDT" }]);
    assert.equal(urls[0].hostname, "bybit-proxy.spyder-radar.workers.dev");
    assert.equal(urls[1].searchParams.get("cursor"), "next+cursor");
  } finally { globalThis.fetch = originalFetch; }
});

test("rejects repeating instrument pagination cursors", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, async json() { return { retCode: 0, result: { list: [], nextPageCursor: "loop" } }; } });
  try { await assert.rejects(linearInstruments(), /pagination/); }
  finally { globalThis.fetch = originalFetch; }
});

test("keeps open interest on direct Bybit because the proxy does not support it", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    assert.equal(new URL(url).hostname, "api.bybit.com");
    return { ok: true, async json() { return { retCode: 0, result: { list: [{ openInterest: "2" }, { openInterest: "1" }] } }; } };
  };
  try {
    assert.deepEqual(await openInterest("BTCUSDT", "1h"), [1, 2]);
  } finally { globalThis.fetch = originalFetch; }
});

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
      async get() { return null; },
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

test("refreshes the cache only when needed while always returning live ticker data", async () => {
  const originalFetch = globalThis.fetch;
  const now = 1_800_000_000_000;
  const old = [{ symbol: "BTCUSDT", vol: 1, fund: 0 }];
  const fresh = [{ symbol: "BTCUSDT", vol: 123, fund: 0.1 }];
  let age = 14 * 60e3, writes = 0;
  globalThis.fetch = async () => ({
    ok: true,
    async json() { return { retCode: 0, result: { list: [{ symbol: "BTCUSDT", turnover24h: "123", fundingRate: "0.001" }] } }; },
  });
  const kv = {
    async get() { return { fetchedAt: now - age, tickers: old }; },
    async put() { writes++; },
  };
  try {
    assert.deepEqual(await tickersWithCache(kv, now), fresh);
    assert.equal(writes, 0);
    age = 15 * 60e3;
    assert.deepEqual(await tickersWithCache(kv, now), fresh);
    assert.equal(writes, 1);
    age = -1;
    await tickersWithCache(kv, now);
    assert.equal(writes, 2);
  } finally { globalThis.fetch = originalFetch; }
});

test("a cache read failure does not interrupt fresh data or consume a write", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    async json() { return { retCode: 0, result: { list: [{ symbol: "BTCUSDT", turnover24h: "123", fundingRate: "0.001" }] } }; },
  });
  try {
    const result = await tickersWithCache({
      async get() { throw new Error("unavailable"); },
      async put() { assert.fail("must not write when cache age is unknown"); },
    });
    assert.equal(result[0].vol, 123);
  } finally { globalThis.fetch = originalFetch; }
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
