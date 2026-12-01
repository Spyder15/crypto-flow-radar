const BASE_URL = "https://api-demo.bybit.com";
const RECV_WINDOW = "5000";
const ENTRY_TOLERANCE_PCT = 0.05;
const MIN_TP1_R = 0.8;
const MAX_RISK_USD = 100;
const MAX_OPEN_POSITIONS = 3;

const hex = (bytes) => [...new Uint8Array(bytes)]
  .map((value) => value.toString(16).padStart(2, "0"))
  .join("");

async function hmac(secret, message) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message)));
}

function queryString(params) {
  return Object.entries(params)
    .filter(([, value]) => value != null)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
    .join("&");
}

async function readJson(response) {
  let payload;
  try { payload = await response.json(); }
  catch { throw new Error(`Bybit Demo returned HTTP ${response.status} with invalid JSON`); }
  if (!response.ok || payload?.retCode !== 0) {
    const message = typeof payload?.retMsg === "string" ? payload.retMsg.slice(0, 160) : `HTTP ${response.status}`;
    throw new Error(`Bybit Demo request failed: ${message}`);
  }
  return payload.result;
}

async function publicGet(path, params) {
  const query = queryString(params);
  const response = await fetch(`${BASE_URL}${path}?${query}`, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(8_000),
  });
  return readJson(response);
}

async function privateRequest(env, method, path, params, body) {
  const timestamp = String(Date.now());
  const query = method === "GET" ? queryString(params || {}) : "";
  const bodyText = method === "POST" ? JSON.stringify(body) : "";
  const signedPayload = `${timestamp}${env.BYBIT_DEMO_API_KEY}${RECV_WINDOW}${method === "GET" ? query : bodyText}`;
  const signature = await hmac(env.BYBIT_DEMO_API_SECRET, signedPayload);
  const headers = {
    accept: "application/json",
    "content-type": "application/json",
    "X-BAPI-API-KEY": env.BYBIT_DEMO_API_KEY,
    "X-BAPI-SIGN": signature,
    "X-BAPI-TIMESTAMP": timestamp,
    "X-BAPI-RECV-WINDOW": RECV_WINDOW,
    "X-BAPI-SIGN-TYPE": "2",
  };
  const response = await fetch(`${BASE_URL}${path}${query ? `?${query}` : ""}`, {
    method,
    headers,
    body: method === "POST" ? bodyText : undefined,
    signal: AbortSignal.timeout(8_000),
  });
  return readJson(response);
}

function decimalPlaces(step) {
  const text = String(step).toLowerCase();
  if (text.includes("e-")) return Number(text.split("e-")[1]);
  return (text.split(".")[1] || "").length;
}

function stepPrice(value, tickSize, direction) {
  const ticks = value / tickSize;
  const rounded = direction === "down" ? Math.floor(ticks) : Math.ceil(ticks);
  return Number((rounded * tickSize).toFixed(decimalPlaces(tickSize)));
}

function stepQuantity(value, step) {
  const steps = Math.floor((value + Number.EPSILON) / step);
  return Number((steps * step).toFixed(decimalPlaces(step)));
}

export function planDemoOrder(signal, market, riskUsd = MAX_RISK_USD) {
  const isBuy = signal?.side === "LONG";
  if (!isBuy && signal?.side !== "SHORT") return { state: "skipped", reason: "invalid signal direction" };
  const entry = Number(signal.entry), stop = Number(signal.sl), target = Number(signal.tps?.[0]);
  const bid = Number(market.ticker?.bid1Price), ask = Number(market.ticker?.ask1Price);
  const price = isBuy ? ask : bid;
  const tickSize = Number(market.instrument?.priceFilter?.tickSize);
  const qtyStep = Number(market.instrument?.lotSizeFilter?.qtyStep);
  const minQty = Number(market.instrument?.lotSizeFilter?.minOrderQty);
  const maxQty = Number(market.instrument?.lotSizeFilter?.maxMarketOrderQty);
  const minNotional = Number(market.instrument?.lotSizeFilter?.minNotionalValue || 0);
  if (![entry, stop, target, price, tickSize, qtyStep, minQty, maxQty, riskUsd].every(Number.isFinite) ||
      entry <= 0 || stop <= 0 || target <= 0 || price <= 0 ||
      tickSize <= 0 || qtyStep <= 0 || minQty <= 0 || maxQty <= 0 || riskUsd <= 0) {
    return { state: "skipped", reason: "invalid market or signal levels" };
  }

  const distancePct = Math.abs(price - entry) / entry * 100;
  if (distancePct > ENTRY_TOLERANCE_PCT) {
    return { state: "skipped", reason: `quote outside ${ENTRY_TOLERANCE_PCT}% entry tolerance` };
  }

  const sl = stepPrice(stop, tickSize, isBuy ? "down" : "up");
  const tp = stepPrice(target, tickSize, isBuy ? "down" : "up");
  const riskPerUnit = Math.abs(price - sl);
  const rewardPerUnit = isBuy ? tp - price : price - tp;
  if (!(riskPerUnit > 0) || !(rewardPerUnit > 0) ||
      rewardPerUnit / riskPerUnit < MIN_TP1_R) {
    return { state: "skipped", reason: `less than ${MIN_TP1_R}R remains to TP1` };
  }

  const boundedRisk = Math.min(riskUsd, MAX_RISK_USD);
  const qty = Math.min(stepQuantity(boundedRisk / riskPerUnit, qtyStep), maxQty);
  if (qty < minQty || qty * price < minNotional) {
    return { state: "skipped", reason: "risk-sized quantity is below exchange minimum" };
  }
  const actualRisk = qty * riskPerUnit;
  if (actualRisk > boundedRisk + 1e-8) {
    return { state: "skipped", reason: "rounded quantity exceeds the risk cap" };
  }
  return {
    state: "ready",
    side: isBuy ? "Buy" : "Sell",
    positionSide: isBuy,
    symbol: signal.sym,
    qty: qty.toFixed(decimalPlaces(qtyStep)),
    stopLoss: sl.toFixed(decimalPlaces(tickSize)),
    takeProfit: tp.toFixed(decimalPlaces(tickSize)),
    price,
    riskUsd: actualRisk,
    rewardRisk: rewardPerUnit / riskPerUnit,
  };
}

export async function executeBybitDemo(env, signal, signalId, orderLinkId, reservedSymbols = []) {
  if (env.BYBIT_DEMO_EXECUTION !== "1") {
    return { state: "disabled", reason: "demo execution is disabled" };
  }
  if (!env.BYBIT_DEMO_API_KEY || !env.BYBIT_DEMO_API_SECRET) {
    return { state: "not_configured", reason: "Bybit DEMO API secrets are missing" };
  }
  if (!/^[A-Z0-9]+USDT$/.test(signal?.sym || "")) {
    return { state: "skipped", reason: "signal is not a Bybit USDT market" };
  }

  const duplicate = await privateRequest(env, "GET", "/v5/order/history", {
    category: "linear", symbol: signal.sym, orderLinkId, limit: 1,
  });
  if (duplicate.list?.length) {
    const previous = duplicate.list[0];
    return {
      state: previous.orderStatus === "Rejected" ? "rejected" : "already_submitted",
      orderId: previous.orderId,
      reason: `signal already has Bybit order status ${previous.orderStatus || "unknown"}`,
    };
  }

  const [tickerResult, instrumentResult, positionResult, orderResult] = await Promise.all([
    publicGet("/v5/market/tickers", { category: "linear", symbol: signal.sym }),
    publicGet("/v5/market/instruments-info", { category: "linear", symbol: signal.sym }),
    privateRequest(env, "GET", "/v5/position/list", { category: "linear", settleCoin: "USDT", limit: 200 }),
    privateRequest(env, "GET", "/v5/order/realtime", { category: "linear", settleCoin: "USDT", limit: 50 }),
  ]);
  const ticker = tickerResult.list?.find((item) => item.symbol === signal.sym);
  const instrument = instrumentResult.list?.find((item) => item.symbol === signal.sym && item.status === "Trading");
  if (!ticker || !instrument) return { state: "skipped", reason: "market is unavailable on Bybit DEMO" };

  const positions = (positionResult.list || []).filter((item) => Number(item.size) > 0);
  if (positions.some((item) => item.symbol === signal.sym)) {
    return { state: "skipped", reason: "a Bybit DEMO position is already open for this symbol" };
  }
  const activeOrders = (orderResult.list || []).filter((item) => item.reduceOnly !== true);
  const activeSymbols = new Set([
    ...positions.map((item) => item.symbol),
    ...activeOrders.map((item) => item.symbol),
  ]);
  const reserved = [...new Set(reservedSymbols.filter((symbol) => !activeSymbols.has(symbol)))];
  if (activeSymbols.has(signal.sym) || reserved.includes(signal.sym)) {
    return { state: "skipped", reason: "a Bybit DEMO order is already pending for this symbol" };
  }
  if (positions.length + activeOrders.length + reserved.length >= MAX_OPEN_POSITIONS) {
    return { state: "skipped", reason: `maximum ${MAX_OPEN_POSITIONS} pending/open demo positions reached` };
  }

  const riskUsd = Number(env.RISK_USD) || MAX_RISK_USD;
  const plan = planDemoOrder(signal, { ticker, instrument }, riskUsd);
  if (plan.state !== "ready") return plan;

  const body = {
    category: "linear",
    symbol: plan.symbol,
    side: plan.side,
    orderType: "Market",
    qty: plan.qty,
    positionIdx: 0,
    orderLinkId,
    tpslMode: "Full",
    takeProfit: plan.takeProfit,
    stopLoss: plan.stopLoss,
    tpOrderType: "Market",
    slOrderType: "Market",
    tpTriggerBy: "MarkPrice",
    slTriggerBy: "MarkPrice",
    slippageToleranceType: "Percent",
    slippageTolerance: String(ENTRY_TOLERANCE_PCT),
  };
  const result = await privateRequest(env, "POST", "/v5/order/create", null, body);
  return {
    state: "placed",
    orderId: result.orderId,
    orderLinkId: result.orderLinkId || orderLinkId,
    qty: plan.qty,
    riskUsd: plan.riskUsd,
    rewardRisk: plan.rewardRisk,
    signalId,
  };
}

export { MAX_OPEN_POSITIONS };
