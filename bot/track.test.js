import test from "node:test";
import assert from "node:assert/strict";
import { eventText, normalizeTradeNumbers } from "./track.js";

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
