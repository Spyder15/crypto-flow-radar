import test from "node:test";
import assert from "node:assert/strict";
import { bybitSymbol, klines1m } from "./data.js";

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
    await assert.rejects(klines1m("xyz:TSM", 1), /retCode 10001/);
    assert.equal(requests, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
