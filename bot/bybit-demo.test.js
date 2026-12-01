import test from "node:test";
import assert from "node:assert/strict";
import { executeBybitDemo, planDemoOrder } from "./bybit-demo.js";

const signal = (overrides = {}) => ({
  sym: "BTCUSDT",
  side: "LONG",
  entry: 100,
  sl: 99,
  tps: [101, 102, 103],
  ...overrides,
});
const market = (overrides = {}) => ({
  ticker: { bid1Price: "99.99", ask1Price: "100.01" },
  instrument: {
    status: "Trading",
    priceFilter: { tickSize: "0.01" },
    lotSizeFilter: { qtyStep: "0.001", minOrderQty: "0.001", maxMarketOrderQty: "100000", minNotionalValue: "5" },
  },
  ...overrides,
});

test("demo order plan floors size within the $100 risk cap", () => {
  const plan = planDemoOrder(signal(), market(), 100);
  assert.equal(plan.state, "ready");
  assert.ok(Number(plan.qty) * Math.abs(100.01 - Number(plan.stopLoss)) <= 100);
  assert.equal(plan.takeProfit, "101.00");
});

test("demo order plan blocks prices outside entry tolerance and weak TP1 reward", () => {
  const far = planDemoOrder(signal(), market({ ticker: { bid1Price: "100.2", ask1Price: "100.2" } }));
  assert.equal(far.state, "skipped");
  assert.match(far.reason, /entry tolerance/);

  const weak = planDemoOrder(signal({ tps: [100.79, 102, 103] }), market({
    ticker: { bid1Price: "99.99", ask1Price: "100" },
  }));
  assert.equal(weak.state, "skipped");
  assert.match(weak.reason, /0.8R/);
});

test("does not call any endpoint without demo API credentials", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => assert.fail("must not request an exchange without credentials");
  try {
    const result = await executeBybitDemo({ BYBIT_DEMO_EXECUTION: "1" }, signal(), "signal", "SPYDER123");
    assert.equal(result.state, "not_configured");
  } finally { globalThis.fetch = originalFetch; }
});

test("orders only through Bybit DEMO and attaches stop plus TP1", async () => {
  const originalFetch = globalThis.fetch, requests = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    requests.push({ url, init });
    const path = url.pathname;
    let result = { list: [] };
    if (path.endsWith("/market/tickers")) {
      result = { list: [{ symbol: "BTCUSDT", bid1Price: "99.99", ask1Price: "100.01" }] };
    } else if (path.endsWith("/market/instruments-info")) {
      result = { list: [{
        symbol: "BTCUSDT", status: "Trading",
        priceFilter: { tickSize: "0.01" },
        lotSizeFilter: { qtyStep: "0.001", minOrderQty: "0.001", maxMarketOrderQty: "100000", minNotionalValue: "5" },
      }] };
    } else if (path.endsWith("/order/create")) {
      result = { orderId: "demo-order-1", orderLinkId: "SPYDER123" };
    }
    return Response.json({ retCode: 0, retMsg: "OK", result });
  };
  try {
    const result = await executeBybitDemo({
      BYBIT_DEMO_EXECUTION: "1",
      BYBIT_DEMO_API_KEY: "test-key",
      BYBIT_DEMO_API_SECRET: "test-secret",
      RISK_USD: "100",
    }, signal(), "signal", "SPYDER123");
    assert.equal(result.state, "placed");
    assert.ok(requests.length >= 5);
    assert.ok(requests.every(({ url }) => url.origin === "https://api-demo.bybit.com"));
    const orderRequest = requests.find(({ url }) => url.pathname.endsWith("/order/create"));
    const order = JSON.parse(orderRequest.init.body);
    assert.equal(order.takeProfit, "101.00");
    assert.equal(order.stopLoss, "99.00");
    assert.equal(order.tpslMode, "Full");
    assert.equal(order.slippageTolerance, "0.05");
    assert.ok(orderRequest.init.headers["X-BAPI-SIGN"]);
  } finally { globalThis.fetch = originalFetch; }
});
