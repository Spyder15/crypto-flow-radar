import test from "node:test";
import assert from "node:assert/strict";
import { caption } from "./caption.js";

test("compact signal caption retains trade levels, confirmations and escaped reasons", () => {
  const signal = {
    sym: "BTCUSDT", side: "LONG", tf: "4h", kind: "EMA RETEST", lvl: "EMA50",
    entry: 100, sl: 95, tps: [105, 110, 120], risk: 5, riskPct: 5,
    passed: 6, ck: { trend: true, ema: true }, reasons: ["Price > EMA50"], entryTouched: true,
  };
  const text = caption(signal, { RISK_USD: "100" });
  assert.match(text, /#BTC · LONG/);
  assert.match(text, /4H · EMA RETEST EMA50/);
  assert.match(text, /Entry touched<\/b> <code>100\.00<\/code>.*Stop<\/b> <code>95\.000<\/code>/);
  assert.match(text, /TP1<\/b> <code>105\.00<\/code> \(1R\).*TP2<\/b> <code>110\.00<\/code>/);
  assert.match(text, /TP3<\/b> <code>120\.00<\/code>/);
  assert.match(text, /Risk \$100: size ≈ 20\.000 BTC/);
  assert.match(text, /Confirmations 6\/8/);
  assert.match(text, /✅ Trend 5\/5/);
  assert.match(text, /▫️ ADX≥20/);
  assert.match(text, /Price &gt; EMA50/);
  assert.match(text, /No proven edge/);
});

test("pending signal caption shows observed price, zone and UTC expiry", () => {
  const signal = {
    sym: "NIGHTUSDT", side: "LONG", tf: "1h", kind: "BOS",
    entry: 0.04893, sl: 0.04841, tps: [0.04945, 0.05023, 0.05152],
    riskPct: 1.1, passed: 6, ck: {}, reasons: [],
    pendingNotice: true, observedPrice: 0.04907,
    zoneBot: 0.0489325, zoneTop: 0.04895697,
    expiresAt: Date.parse("2026-11-23T12:00:00Z"),
  };
  const text = caption(signal);
  assert.match(text, /Wait for entry/);
  assert.match(text, /Observed <code>0\.04907<\/code>/);
  assert.match(text, /Zone <code>0\.04893–0\.04896<\/code> · valid until 12:00 UTC/);
});
