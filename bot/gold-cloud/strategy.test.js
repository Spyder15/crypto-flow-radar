import test from "node:test";
import assert from "node:assert/strict";
import { advanceEngine, newEngine, paperEntry, parseCandles, parseQuote, pollDelay } from "./strategy.js";

const start = Date.UTC(2026, 0, 1);
const minute = 60_000;

test("polls just after the minute close rather than almost one minute late", () => {
  assert.equal(pollDelay(start + 59_000), 4_000);
  assert.equal(pollDelay(start + 55_000), 8_000);
  assert.equal(pollDelay(start + 1_000), 2_000);
  assert.equal(pollDelay(start + 3_000), 0);
  assert.equal(pollDelay(start + 30_000), 0);
});

function sequence() {
  const bars = [];
  for (let i = 0; i < 110; i++) {
    const p = 90 + i * 0.05;
    bars.push({ t: start + i * minute, o: p, h: p + 1, l: p - 1, c: p });
  }
  for (let i = 0; i < 16; i++)
    bars.push({ t: start + (110 + i) * minute, o: 100, h: 102, l: 98, c: 100 });
  bars[115] = { ...bars[115], h: 110, c: 101 };
  bars[117] = { ...bars[117], l: 90, c: 99 };
  for (const [o, h, l, c] of [[96, 99, 89, 95], [104, 112, 103, 111], [102.2, 103, 101.8, 102.7]])
    bars.push({ t: start + bars.length * minute, o, h, l, c });
  return bars;
}

function evaluate(bars) {
  let state = newEngine();
  const signals = [];
  for (const bar of bars) {
    const next = advanceEngine(state, bar);
    state = next.state;
    if (next.candidate) signals.push(next.candidate);
  }
  return signals;
}

test("sweep, displacement and FVG require a later retest and closed M5 trend", () => {
  const bars = sequence();
  assert.deepEqual(evaluate(bars.slice(0, -1)), []);
  const [signal] = evaluate(bars);
  assert.equal(signal.side, "LONG");
  assert.equal(signal.entryTime, bars.at(-1).t + minute);
  assert.ok(signal.stop < 89);
});

test("opposite-direction mirror and missing-bar reset", () => {
  const bars = sequence();
  const mirrored = bars.map(b => ({ t: b.t, o: 200 - b.o, h: 200 - b.l, l: 200 - b.h, c: 200 - b.c }));
  assert.equal(evaluate(mirrored)[0].side, "SHORT");
  const gap = bars.map((b, i) => i === bars.length - 1 ? { ...b, t: b.t + minute } : b);
  assert.deepEqual(evaluate(gap), []);
});

test("rejects malformed, stale, open and duplicated provider data", () => {
  const quote = { symbol: "XAUUSD", bid: 100, ask: 100.1, timestamp: new Date(start).toISOString(),
    stale: false, marketState: "open" };
  assert.deepEqual(parseQuote(quote, start + 5_000), { bid: 100, ask: 100.1 });
  assert.throws(() => parseQuote(quote, start + 16_000), /stale/);
  assert.throws(() => parseQuote({ ...quote, marketState: "closed" }, start), /stale/);
  const row = { openTime: new Date(start).toISOString(), open: 100, high: 101, low: 99, close: 100, isOpen: false };
  assert.equal(parseCandles({ symbol: "XAUUSD", interval: "1m", bars: [row, { ...row, isOpen: true }] }).length, 1);
  assert.throws(() => parseCandles({ symbol: "XAUUSD", interval: "1m", bars: [row, row] }), /invalid/);
});

test("paper entries reject late, tiny and oversized stops", () => {
  const candidate = { side: "LONG", stop: 98, atr: 1, entryTime: start };
  assert.ok(paperEntry(candidate, { bid: 100, ask: 100.1 }, start + 2_000));
  assert.equal(paperEntry(candidate, { bid: 100, ask: 100.1 }, start + 16_000), null);
  assert.equal(paperEntry({ ...candidate, stop: 99.95 }, { bid: 100, ask: 100.1 }, start), null);
  assert.equal(paperEntry({ ...candidate, stop: 95 }, { bid: 100, ask: 100.1 }, start), null);
});
