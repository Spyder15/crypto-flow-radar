import Lib from "../../smc-screener/lib.js";
import { fmt } from "../chart.js";
import { klines, linearInstruments, tickers } from "../data.js";

const FOUR_HOURS = 4 * 60 * 60e3;
const PINNED = ["ETHUSDT", "SOLUSDT", "BNBUSDT", "SUIUSDT"];
const EXCLUDED = /^(BTC|USDC|USDE|FDUSD|TUSD|DAI|XAU|XAG|XAUT|XPT|XPD|CL|BZ|COPPER|NATGAS|SOXL|SPY|MU|SKHYNIX|SNDK|KORU|SPCX|SOXS|CRCL|ORCL|TSLA|NVDA|AAPL|MSTR|COIN|HOOD)$/;
const TTL = 2 * 86400;
const manifestKey = (close) => `market-report:manifest:${close}`;
const sentKey = (close, type) => `market-report:sent:${close}:${type}`;

export function selectAltcoins(rows, instruments) {
  const cryptoSymbols = new Set(instruments.filter((x) =>
    x.status === "Trading" && x.contractType === "LinearPerpetual"
    && x.quoteCoin === "USDT" && x.settleCoin === "USDT"
    && (x.symbolType === "" || x.symbolType === "innovation")
    && !x.underlyingTicker && !x.marketRegion
  ).map((x) => x.symbol));
  const eligible = rows.filter((x) => /^[A-Z0-9]+USDT$/.test(x.symbol)
    && cryptoSymbols.has(x.symbol) && !EXCLUDED.test(x.symbol.slice(0, -4))
    && Number.isFinite(x.vol) && x.vol > 0);
  const available = new Set(eligible.map((x) => x.symbol));
  const top = eligible.slice().sort((a, b) => b.vol - a.vol).slice(0, 20).map((x) => x.symbol);
  return [...new Set([...PINNED.filter((x) => available.has(x)), ...top])];
}

export function analyzeCandles(raw, closeTime) {
  const candles = Lib.parseKlines(raw).filter((c) => c.t + FOUR_HOURS <= closeTime).slice(-260);
  if (candles.length < 200 || candles.at(-1)?.t !== closeTime - FOUR_HOURS) throw new Error("Missing recent closed 4H candles");
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    if (![c.t, c.o, c.h, c.l, c.c].every(Number.isFinite) || c.o <= 0 || c.c <= 0 || c.l <= 0
      || c.h < Math.max(c.o, c.c) || c.l > Math.min(c.o, c.c) || c.h < c.l
      || (i && c.t - candles[i - 1].t !== FOUR_HOURS)) throw new Error("Invalid or incomplete 4H candle history");
  }
  const closes = candles.map((c) => c.c), e50 = Lib.ema(closes, 50), e200 = Lib.ema(closes, 200);
  const prior = candles.slice(-21, -1), last = candles.at(-1);
  return {
    candles, e50, e200, close: last.c, closeTime,
    low: Math.min(...prior.map((c) => c.l)),
    high: Math.max(...prior.map((c) => c.h)),
  };
}

export function marketCaption(symbol, a) {
  const base = symbol.slice(0, -4), e50 = a.e50.at(-1), e200 = a.e200.at(-1);
  const above = (x, y) => x > y ? "above" : x < y ? "below" : "equal to";
  return [
    `📊 <b>#${base} · 4H MARKET UPDATE</b>`,
    "━━━━━━━━━━━━━━",
    `📍 Closed: <code>${fmt(a.close)}</code>  |  ${new Date(a.closeTime).toISOString().replace(".000Z", " UTC")}`,
    `📉 Previous 20-candle low: <code>${fmt(a.low)}</code>`,
    `📈 Previous 20-candle high: <code>${fmt(a.high)}</code>`,
    `📐 EMA50: <code>${fmt(e50)}</code>  |  EMA200: <code>${fmt(e200)}</code>`,
    "",
    `🧠 <b>Market context</b>`,
    `▸ EMA50 is ${above(e50, e200)} EMA200; the close is ${above(a.close, e50)} EMA50.`,
    "▸ The previous 20-candle extremes are reference levels, not guaranteed support or resistance.",
    "",
    "<i>Bybit USDT perpetual · Closed-candle analysis, not a trade signal or financial advice.</i>",
    "<b>— SPYDER Flow Radar</b>",
  ].join("\n");
}

export function marketChart(symbol, a) {
  const d = a.candles.slice(-90), start = a.candles.length - d.length;
  const line = (value, color, label) => ({
    type: "line", yMin: value, yMax: value, borderColor: color, borderWidth: 1.5, borderDash: [6, 4],
    label: { enabled: true, display: true, content: label, backgroundColor: color, position: "start" },
  });
  return {
    version: "3", backgroundColor: "#0b1220", width: 1100, height: 700, format: "png",
    chart: {
      type: "candlestick",
      data: { datasets: [
        { type: "candlestick", label: symbol, data: d.map((c) => ({ x: c.t, o: c.o, h: c.h, l: c.l, c: c.c })),
          color: { up: "#22c55e", down: "#ef4444", unchanged: "#94a3b8" } },
        ...[["EMA50", a.e50, "#38bdf8"], ["EMA200", a.e200, "#f59e0b"]].map(([label, values, color]) => ({
          type: "line", label, data: d.map((c, i) => ({ x: c.t, y: values[start + i] })),
          borderColor: color, borderWidth: 1.4, pointRadius: 0, fill: false,
        })),
      ] },
      options: {
        animation: false,
        plugins: {
          title: { display: true, text: `${symbol} | 4H CLOSED-CANDLE MARKET UPDATE`, color: "#fff" },
          legend: { display: true, labels: { color: "#cbd5e1" } },
          annotation: { annotations: {
            low: line(a.low, "#22c55e", "Previous 20-candle low"),
            high: line(a.high, "#ef4444", "Previous 20-candle high"),
          } },
        },
        scales: {
          x: { type: "time", time: { unit: "hour" }, ticks: { color: "#cbd5e1", maxTicksLimit: 9 } },
          y: { position: "right", ticks: { color: "#cbd5e1" } },
        },
      },
    },
  };
}

async function sendPhoto(credentials, text, image) {
  const form = new FormData();
  form.append("chat_id", credentials.chat);
  form.append("parse_mode", "HTML");
  form.append("caption", text);
  form.append("photo", new Blob([image], { type: "image/png" }), "market.png");
  const response = await fetch(`https://api.telegram.org/bot${credentials.token}/sendPhoto`, { method: "POST", body: form });
  if (!response.ok) throw new Error(`Telegram photo HTTP ${response.status}`);
  const body = await response.json();
  if (!body.ok) throw new Error("Telegram photo rejected");
}

async function sendText(credentials, text) {
  const response = await fetch(`https://api.telegram.org/bot${credentials.token}/sendMessage`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: credentials.chat, parse_mode: "HTML", text, disable_web_page_preview: true }),
  });
  if (!response.ok) throw new Error(`Telegram message HTTP ${response.status}`);
  const body = await response.json();
  if (!body.ok) throw new Error("Telegram message rejected");
}

async function publishCoin(env, credentials, symbol, close) {
  const key = sentKey(close, symbol);
  if (await env.TRADES.get(key)) return "already sent";
  const a = analyzeCandles(await klines(symbol, "4h"), close);
  const image = await fetch("https://quickchart.io/chart", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(marketChart(symbol, a)),
  });
  if (!image.ok) throw new Error(`Chart HTTP ${image.status}`);
  await sendPhoto(credentials, marketCaption(symbol, a), await image.arrayBuffer());
  await env.TRADES.put(key, "1", { expirationTtl: TTL });
  return "sent";
}

export function marketCapCaption(data, now = Date.now(), source = "CoinGecko") {
  const total = source === "CoinPaprika" ? data?.market_cap_usd : data?.total_market_cap?.usd;
  const dominance = source === "CoinPaprika" ? data?.bitcoin_dominance_percentage : data?.market_cap_percentage?.btc;
  const updated = (source === "CoinPaprika" ? data?.last_updated : data?.updated_at) * 1000;
  if (!Number.isFinite(total) || !(total > 0) || !Number.isFinite(dominance) || dominance < 0 || dominance > 100
    || !Number.isFinite(updated) || updated > now + 5 * 60e3 || now - updated > 2 * 60 * 60e3) throw new Error("Missing or stale global market data");
  const dollars = (x) => "$" + (x / 1e12).toFixed(3) + "T";
  return [
    "🌐 <b>CRYPTO MARKET CAP SNAPSHOT</b>", "━━━━━━━━━━━━━━",
    `Total crypto: <b>${dollars(total)}</b>`,
    `Crypto excluding BTC: <b>${dollars(total * (1 - dominance / 100))}</b>`,
    `BTC dominance: <b>${dominance.toFixed(2)}%</b>`,
    `Source updated: ${new Date(updated).toISOString().replace(".000Z", " UTC")}`,
    "", `<i>Source: ${source}. Ex-BTC includes stablecoins; snapshot only, not a chart or financial advice.</i>`,
    "<b>— SPYDER Flow Radar</b>",
  ].join("\n");
}

async function publishMarketCap(env, credentials, close) {
  const key = sentKey(close, "global");
  if (await env.TRADES.get(key)) return "already sent";
  let caption;
  try {
    const response = await fetch("https://api.coingecko.com/api/v3/global");
    if (!response.ok) throw new Error("CoinGecko unavailable");
    caption = marketCapCaption((await response.json()).data);
  } catch {
    const response = await fetch("https://api.coinpaprika.com/v1/global");
    if (!response.ok) throw new Error(`CoinPaprika HTTP ${response.status}`);
    caption = marketCapCaption(await response.json(), Date.now(), "CoinPaprika");
  }
  await sendText(credentials, caption);
  await env.TRADES.put(key, "1", { expirationTtl: TTL });
  return "sent";
}

async function makeManifest(env, close) {
  const key = manifestKey(close);
  const previous = await env.TRADES.get(key, "json");
  if (previous) return previous;
  const [rows, instruments] = await Promise.all([tickers(), linearInstruments()]);
  const symbols = selectAltcoins(rows, instruments);
  if (symbols.length < 20) throw new Error("Not enough Bybit altcoin tickers");
  const manifest = { close, symbols };
  await env.TRADES.put(key, JSON.stringify(manifest), { expirationTtl: TTL });
  return manifest;
}

export async function runReport(env, credentials, close, batch) {
  const result = { sent: [], errors: [] };
  const run = async (label, fn) => {
    try { if (await fn() === "sent") result.sent.push(label); }
    catch (error) {
      console.error("market report failed", label, String(error.message).replaceAll(credentials.token, "[redacted]"));
      result.errors.push(label);
    }
  };
  if (batch === -1) {
    await run("manifest", async () => { await makeManifest(env, close); return "ready"; });
    await run("BTCUSDT", () => publishCoin(env, credentials, "BTCUSDT", close));
    await run("global", () => publishMarketCap(env, credentials, close));
  } else {
    const manifest = await env.TRADES.get(manifestKey(close), "json");
    if (!manifest || manifest.close !== close || !Array.isArray(manifest.symbols)) return { ...result, errors: ["manifest unavailable"] };
    for (const symbol of manifest.symbols.slice(batch * 5, batch * 5 + 5)) {
      await run(symbol, () => publishCoin(env, credentials, symbol, close));
    }
  }
  return result;
}

export default {
  async fetch(request, env) {
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
    let data;
    try { data = await request.json(); } catch { return new Response("Invalid request", { status: 400 }); }
    if (typeof data.token !== "string" || !data.token || typeof data.chat !== "string" || !data.chat
      || !Number.isSafeInteger(data.close) || data.close % FOUR_HOURS !== 0
      || !Number.isInteger(data.batch) || data.batch < -1 || data.batch > 4
      || Date.now() - data.close < 0 || Date.now() - data.close > 30 * 60e3) return new Response("Invalid request", { status: 400 });
    const result = await runReport(env, { token: data.token, chat: data.chat }, data.close, data.batch);
    return Response.json(result);
  },
};
