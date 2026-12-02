// Market data from Bybit public API (Binance blocks Cloudflare Workers with 403).
const HOSTS = ["https://api.bybit.com", "https://api.bytick.com", "https://api.bybitglobal.com", "https://api.bybit.nl", "https://api.bybit.kz", "https://api.byhkbit.com"];
const PROXY = "https://bybit-proxy.spyder-radar.workers.dev";
const IV = { "15m": "15", "1h": "60", "4h": "240", "1d": "D" };
const OI_IV = { "15m": "15min", "1h": "1h", "4h": "4h", "1d": "1d" };
const TF_MS = { "15m": 15 * 60e3, "1h": 60 * 60e3, "4h": 4 * 60 * 60e3, "1d": 24 * 60 * 60e3 };
const TICKER_CACHE_KEY = "market:tickers:v1";
const TICKER_CACHE_MAX_AGE_MS = 60 * 60e3;
const TICKER_CACHE_REFRESH_MS = 15 * 60e3;
const TICKER_CACHE_TTL_SECONDS = 2 * 60 * 60;

export const isBybitSymbol = (symbol) => /USDT$/i.test(symbol);
export function isTelegramTrade(trade) {
  const symbol = trade?.sym ?? trade?.sy;
  const venue = typeof trade?.venue === "string" ? trade.venue.toLowerCase() : "";
  const source = typeof trade?.source === "string" ? trade.source.toLowerCase() : "";
  return typeof symbol === "string" && /^[a-z0-9]+usdt$/i.test(symbol)
    && !["hyperliquid", "hl"].includes(venue) && !["hyperliquid", "hl"].includes(source);
}
export function bybitSymbol(symbol) {
  const base = symbol.replace(/^(?:xyz|para):/i, "").toUpperCase();
  return base.endsWith("USDT") ? base : `${base}USDT`;
}

async function hyperliquidKlines(symbol, interval, start, end = Date.now()) {
  const body = JSON.stringify({ type: "candleSnapshot", req: { coin: symbol, interval, startTime: start, endTime: end } });
  const r = await fetch("https://api.hyperliquid.xyz/info", { method: "POST", headers: { "content-type": "application/json" }, body });
  if (!r.ok) throw new Error(`Hyperliquid ${symbol} ${interval} candles -> HTTP ${r.status}`);
  const rows = await r.json();
  if (!Array.isArray(rows)) throw new Error(`Hyperliquid ${symbol} ${interval} candles returned invalid data`);
  return rows.map((x) => ({ t: +x.t, o: +x.o, h: +x.h, l: +x.l, c: +x.c, v: +x.v }));
}

async function get(path) {
  let last = "";
  const hosts = /^\/v5\/market\/(?:tickers|kline|instruments-info)\?/.test(path) ? [PROXY, ...HOSTS] : HOSTS;
  for (let round = 0; round < 1; round++) { // one pass only: every failed host costs a subrequest (free plan limit 50 per run)
    for (const h of hosts) {
      try {
        const r = await fetch(h + path, { headers: { "user-agent": "Mozilla/5.0", accept: "application/json" } });
        if (r.ok) {
          const j = await r.json();
          if (j.retCode === 0) return j.result;
          last = "retCode " + j.retCode;
          if (j.retCode === 10001) break;
        } else last = String(r.status);
      } catch (e) { last = e.message; }
    }
  }
  throw new Error(`${path} -> ${last}`);
}

// All linear USDT perps with 24h turnover and funding in one call.
export async function tickers() {
  const res = await get("/v5/market/tickers?category=linear");
  return res.list.filter((t) => t.symbol.endsWith("USDT")).map((t) => ({ symbol: t.symbol, vol: +t.turnover24h, fund: t.fundingRate === "" ? null : +t.fundingRate * 100 }));
}

export async function linearInstruments() {
  const instruments = [];
  let cursor = "";
  const seen = new Set();
  do {
    const result = await get(`/v5/market/instruments-info?category=linear&limit=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    if (!Array.isArray(result.list) || typeof result.nextPageCursor !== "string") throw new Error("Invalid Bybit instrument data");
    instruments.push(...result.list);
    cursor = result.nextPageCursor;
    if (cursor && (seen.has(cursor) || seen.size >= 10)) throw new Error("Invalid Bybit instrument pagination");
    if (cursor) seen.add(cursor);
  } while (cursor);
  return instruments;
}

function validTickerSnapshot(snapshot) {
  return !!snapshot
    && typeof snapshot === "object"
    && Number.isSafeInteger(snapshot.fetchedAt)
    && Array.isArray(snapshot.tickers)
    && snapshot.tickers.length > 0
    && snapshot.tickers.every((ticker) =>
      ticker
      && typeof ticker.symbol === "string"
      && ticker.symbol.endsWith("USDT")
      && Number.isFinite(ticker.vol)
      && (ticker.fund === null || Number.isFinite(ticker.fund)));
}

export async function tickersWithCache(kv, now = Date.now()) {
  try {
    const fresh = await tickers();
    if (kv && fresh.length > 0) {
      try {
        const cached = await kv.get(TICKER_CACHE_KEY, "json");
        const age = validTickerSnapshot(cached) ? now - cached.fetchedAt : Infinity;
        if (age < 0 || age >= TICKER_CACHE_REFRESH_MS) {
          await kv.put(TICKER_CACHE_KEY, JSON.stringify({ fetchedAt: now, tickers: fresh }), { expirationTtl: TICKER_CACHE_TTL_SECONDS });
        }
      } catch (error) {
        console.error("Bybit ticker cache refresh failed", error instanceof Error ? error.message : String(error));
      }
    }
    return fresh;
  } catch (fetchError) {
    if (!kv) throw fetchError;

    let snapshot;
    try {
      snapshot = await kv.get(TICKER_CACHE_KEY, "json");
    } catch (error) {
      console.error("Bybit ticker cache read failed", error instanceof Error ? error.message : String(error));
      throw fetchError;
    }

    const age = validTickerSnapshot(snapshot) ? now - snapshot.fetchedAt : Infinity;
    if (age >= 0 && age <= TICKER_CACHE_MAX_AGE_MS) {
      console.warn(`Bybit ticker request failed (${fetchError instanceof Error ? fetchError.message : String(fetchError)}); using ${Math.floor(age / 60e3)}m-old cached snapshot`);
      return snapshot.tickers;
    }
    if (snapshot != null) {
      console.error(`Bybit ticker cache is invalid or older than 1h; current request failed (${fetchError instanceof Error ? fetchError.message : String(fetchError)})`);
    }
    throw fetchError;
  }
}

// Same row layout as Binance klines (oldest first, last = forming candle).
export async function klines(symbol, tf, start) {
  if (!isBybitSymbol(symbol)) {
    const candles = await hyperliquidKlines(symbol, tf, start ?? Date.now() - (TF_MS[tf] || 60 * 60e3) * 400);
    return candles.map((x) => [x.t, String(x.o), String(x.h), String(x.l), String(x.c), String(x.v), 0, String(x.v * x.c)]);
  }
  const res = await get(`/v5/market/kline?category=linear&symbol=${bybitSymbol(symbol)}&interval=${IV[tf]}&limit=${tf === "15m" ? 1000 : 400}`);
  return res.list.slice().reverse().map((x) => [+x[0], x[1], x[2], x[3], x[4], x[5], 0, x[6]]);
}

// Open interest history (oldest first) for the trend score's OI check.
export async function openInterest(symbol, tf) {
  const res = await get(`/v5/market/open-interest?category=linear&symbol=${bybitSymbol(symbol)}&intervalTime=${OI_IV[tf]}&limit=5`);
  return res.list.slice().reverse().map((x) => +x.openInterest);
}

// 15m candles since `start` (ms), oldest first, for TP/SL tracking. Includes the forming candle; caller filters.
export async function klines15(symbol, start) {
  if (!isBybitSymbol(symbol)) return hyperliquidKlines(symbol, "15m", start);
  const res = await get(`/v5/market/kline?category=linear&symbol=${bybitSymbol(symbol)}&interval=15&start=${start}&limit=1000`);
  return res.list.slice().reverse().map((x) => ({ t: +x[0], o: +x[1], h: +x[2], l: +x[3], c: +x[4] }));
}

export async function klines1m(symbol, start, end) {
  if (!isBybitSymbol(symbol)) return hyperliquidKlines(symbol, "1m", start, end);
  const res = await get(`/v5/market/kline?category=linear&symbol=${bybitSymbol(symbol)}&interval=1&start=${start}${end == null ? "" : `&end=${end}`}&limit=1000`);
  return res.list.slice().reverse().map((x) => ({ t: +x[0], o: +x[1], h: +x[2], l: +x[3], c: +x[4] }));
}

// Return only the contiguous prefix of one bounded page of closed candles.
export async function closedCandles1m(symbol, start, now = Date.now()) {
  const minute = 60e3;
  const first = Math.ceil(start / minute) * minute;
  const latest = Math.floor(now / minute) * minute - minute;
  if (first > latest) return { candles: [], complete: true };
  const pageSize = isBybitSymbol(symbol) ? 1000 : 500;
  const last = Math.min(latest, first + (pageSize - 1) * minute);
  const candles = await klines1m(symbol, first, last);
  if (candles.some((c, i) => !Number.isSafeInteger(c.t) || c.t < first || c.t > last || c.t % minute ||
    (i > 0 && c.t <= candles[i - 1].t) || ![c.o, c.h, c.l, c.c].every(Number.isFinite) ||
    c.l > Math.min(c.o, c.c) || c.h < Math.max(c.o, c.c) || c.l > c.h)) {
    throw new Error(`${symbol}: incomplete or invalid one-minute candle history`);
  }
  const expected = (last - first) / minute + 1;
  const gap = Array.from({ length: expected }, (_, i) => i).find((i) => candles[i]?.t !== first + i * minute);
  if (gap != null) return { candles: candles.slice(0, gap), complete: false, gap: `${symbol}: incomplete one-minute candle history at ${new Date(first + gap * minute).toISOString()}` };
  return { candles, complete: last === latest };
}
