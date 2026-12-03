import test from "node:test";
import assert from "node:assert/strict";
import { marketReportSchedule } from "../market-schedule.js";
import { analyzeCandles, marketCaption, marketCapCaption, marketChart, runReport, selectAltcoins } from "./worker.js";

const FOUR_HOURS = 4 * 60 * 60e3;
const close = Math.floor(Date.now() / FOUR_HOURS) * FOUR_HOURS;

function candles(end = close) {
  return Array.from({ length: 261 }, (_, i) => {
    const price = 100 + i;
    return [String(end - (260 - i) * FOUR_HOURS), String(price), String(price + 2), String(price - 2), String(price + 1), "10", "0", "1000"];
  });
}

function fakeKv() {
  const values = new Map();
  return { values, async get(key, type) { const value = values.get(key); return value == null ? null : type === "json" ? JSON.parse(value) : value; },
    async put(key, value) { values.set(key, value); } };
}

function instrument(symbol, overrides = {}) {
  return { symbol, status: "Trading", contractType: "LinearPerpetual", quoteCoin: "USDT", settleCoin: "USDT", symbolType: "", ...overrides };
}

test("schedules BTC and one retry after each 4H close", () => {
  assert.equal(marketReportSchedule(close + 5 * 60e3), null);
  assert.deepEqual(marketReportSchedule(close + 6 * 60e3), { close, batch: -1 });
  assert.equal(marketReportSchedule(close + 11 * 60e3), null);
  assert.deepEqual(marketReportSchedule(close + 12 * 60e3), { close, batch: -1 });
  assert.equal(marketReportSchedule(close + 17 * 60e3), null);
  assert.equal(marketReportSchedule(close + 18 * 60e3), null);
  assert.equal(marketReportSchedule(close + 60 * 60e3 + 6 * 60e3), null);
});
test("selects top Bybit altcoin turnover and includes requested available coins once", () => {
  const rows = Array.from({ length: 25 }, (_, i) => ({ symbol: `COIN${i}USDT`, vol: 1000 - i }));
  rows.push(...["ETH", "SOL", "BNB", "SUI"].map((s) => ({ symbol: s + "USDT", vol: 10 })));
  rows.push({ symbol: "BTCUSDT", vol: 9000 }, { symbol: "USDCUSDT", vol: 8000 },
    ...["QQQ", "SKHY", "NEW", "UNKNOWN", "FUTURE"].map((s) => ({ symbol: s + "USDT", vol: 7000 })));
  const metadata = rows.map((row) => instrument(row.symbol));
  Object.assign(metadata.find((x) => x.symbol === "QQQUSDT"), { symbolType: "ETF", underlyingTicker: "QQQ" });
  Object.assign(metadata.find((x) => x.symbol === "SKHYUSDT"), { symbolType: "stock", underlyingTicker: "SKHY" });
  Object.assign(metadata.find((x) => x.symbol === "NEWUSDT"), { symbolType: "new-unknown-type" });
  delete metadata.find((x) => x.symbol === "UNKNOWNUSDT").symbolType;
  Object.assign(metadata.find((x) => x.symbol === "FUTUREUSDT"), { contractType: "LinearFutures" });
  const chosen = selectAltcoins(rows, metadata);
  assert.equal(chosen.length, 24);
  assert.equal(new Set(chosen).size, chosen.length);
  for (const sym of ["ETHUSDT", "SOLUSDT", "BNBUSDT", "SUIUSDT", "COIN0USDT", "COIN19USDT"]) assert.ok(chosen.includes(sym));
  for (const sym of ["BTCUSDT", "USDCUSDT", "COIN20USDT", "QQQUSDT", "SKHYUSDT", "NEWUSDT", "UNKNOWNUSDT", "FUTUREUSDT"]) assert.ok(!chosen.includes(sym));
  assert.ok(selectAltcoins(rows, []).length === 0);
});

test("uses contiguous closed candles and marks prior 20-bar range without making a trade signal", () => {
  const analysis = analyzeCandles(candles(), close);
  assert.equal(analysis.candles.at(-1).t, close - FOUR_HOURS);
  assert.equal(analysis.close, 360);
  assert.equal(analysis.low, 337);
  assert.equal(analysis.high, 360);
  const text = marketCaption("BTCUSDT", analysis);
  assert.match(text, /#BTC · 4H MARKET UPDATE/);
  assert.match(text, /not a trade signal/);
  assert.match(text, /EMA50 is above EMA200/);
  const chart = marketChart("BTCUSDT", analysis);
  assert.equal(chart.chart.options.plugins.annotation.annotations.low.yMin, analysis.low);
  assert.equal(chart.chart.options.plugins.annotation.annotations.high.yMin, analysis.high);
  const missing = candles().filter((_, i) => i !== 250);
  assert.throws(() => analyzeCandles(missing, close), /incomplete/);
  assert.throws(() => analyzeCandles(candles(close - 2 * FOUR_HOURS), close), /Missing recent/);
  const bad = candles(); bad[250][2] = "1";
  assert.throws(() => analyzeCandles(bad, close), /Invalid or incomplete/);
});

test("market cap reports a sourced, fresh snapshot and excludes BTC explicitly", () => {
  const now = Date.now(), input = { total_market_cap: { usd: 2e12 }, market_cap_percentage: { btc: 60 }, updated_at: now / 1000 };
  const text = marketCapCaption(input, now);
  assert.match(text, /Total crypto: <b>\$2\.000T/);
  assert.match(text, /excluding BTC: <b>\$0\.800T/);
  assert.match(text, /CoinGecko.*includes stablecoins/);
  assert.throws(() => marketCapCaption({ ...input, updated_at: (now - 3 * 60 * 60e3) / 1000 }, now), /stale/);
  assert.throws(() => marketCapCaption({ ...input, market_cap_percentage: { btc: 101 } }, now), /stale/);
  const paprika = { market_cap_usd: 2e12, bitcoin_dominance_percentage: 60, last_updated: now / 1000 };
  assert.match(marketCapCaption(paprika, now, "CoinPaprika"), /Source: CoinPaprika/);
  assert.throws(() => marketCapCaption({ ...paprika, last_updated: (now - 3 * 60 * 60e3) / 1000 }, now, "CoinPaprika"), /stale/);
  assert.throws(() => marketCapCaption({ ...paprika, market_cap_usd: Infinity }, now, "CoinPaprika"), /stale/);
});

test("publishes BTC only, even when old altcoin batches or manifests exist", async () => {
  const kv = fakeKv(), oldFetch = globalThis.fetch, sent = [];
  const rows = Array.from({ length: 20 }, (_, i) => ({ symbol: `COIN${i}USDT`, turnover24h: String(1000 - i), fundingRate: "" }));
  rows.push(...["ETH", "SOL", "BNB", "SUI"].map((s) => ({ symbol: s + "USDT", turnover24h: "10", fundingRate: "" })));
  globalThis.fetch = async (url, init) => {
    url = String(url);
    if (url.includes("/market/kline")) return { ok: true, async json() { return { retCode: 0, result: { list: candles().reverse() } }; } };
    if (url.includes("quickchart.io")) return { ok: true, async arrayBuffer() { return new ArrayBuffer(1); } };
    if (url.includes("api.telegram.org")) {
      sent.push(url.endsWith("/sendPhoto") ? init.body.get("caption") : JSON.parse(init.body).text);
      return { ok: true, async json() { return { ok: true, result: { message_id: sent.length } }; } };
    }
    throw new Error("unexpected request");
  };
  try {
    const env = { TRADES: kv }, credentials = { token: "test", chat: "test" };
    await kv.put(`market-report:manifest:${close}`, JSON.stringify({ close, symbols: rows.map((row) => row.symbol) }));
    assert.deepEqual((await runReport(env, credentials, close, -1)).sent, ["BTCUSDT"]);
    for (let batch = 0; batch <= 4; batch++) {
      assert.deepEqual(await runReport(env, credentials, close, batch), { sent: [], errors: [] });
    }
    assert.equal(sent.length, 1);
    assert.match(sent[0], /#BTC · 4H MARKET UPDATE/);
    await runReport(env, credentials, close, -1);
    await runReport(env, credentials, close, 0);
    assert.equal(sent.length, 1);
  } finally { globalThis.fetch = oldFetch; }
});
test("retries failed reports without reposting successful ones or logging the token", async () => {
  const kv = fakeKv(), oldFetch = globalThis.fetch, oldError = console.error, logs = [];
  let photoAttempts = 0, messages = 0;
  const rows = Array.from({ length: 20 }, (_, i) => ({ symbol: `COIN${i}USDT`, turnover24h: String(1000 - i) }));
  console.error = (...args) => logs.push(args.join(" "));
  globalThis.fetch = async (url) => {
    url = String(url);
    if (url.includes("/market/instruments-info")) return { ok: true, async json() { return { retCode: 0, result: { list: rows.map((x) => instrument(x.symbol)), nextPageCursor: "" } }; } };
    if (url.includes("/market/tickers")) return { ok: true, async json() { return { retCode: 0, result: { list: rows } }; } };
    if (url.includes("/market/kline")) return { ok: true, async json() { return { retCode: 0, result: { list: candles().reverse() } }; } };
    if (url.includes("quickchart.io")) return { ok: true, async arrayBuffer() { return new ArrayBuffer(1); } };
    if (url.includes("coingecko.com")) return { ok: true, async json() { return { data: { total_market_cap: { usd: 2e12 }, market_cap_percentage: { btc: 60 }, updated_at: Date.now() / 1000 } }; } };
    if (url.endsWith("/sendPhoto") && ++photoAttempts === 1) throw new Error(`Network failure at ${url}`);
    if (url.includes("api.telegram.org")) {
      messages++;
      return { ok: true, async json() { return { ok: true }; } };
    }
    throw new Error("unexpected request");
  };
  try {
    const env = { TRADES: kv }, credentials = { token: "example-secret", chat: "test" };
    assert.deepEqual(await runReport(env, credentials, close, -1), { sent: [], errors: ["BTCUSDT"] });
    assert.deepEqual(await runReport(env, credentials, close, -1), { sent: ["BTCUSDT"], errors: [] });
    assert.equal(messages, 1);
    assert.ok(logs.some((entry) => entry.includes("[redacted]")));
    assert.ok(logs.every((entry) => !entry.includes(credentials.token)));
  } finally { globalThis.fetch = oldFetch; console.error = oldError; }
});
