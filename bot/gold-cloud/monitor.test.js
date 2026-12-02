import test from "node:test";
import assert from "node:assert/strict";
import { processBars, newMonitor, warmupMonitor } from "./monitor.js";
import { advancePaper, newPaper } from "./paper.js";

const start = Date.UTC(2026, 0, 1);
const minute = 60_000;

function sequence(gap = false) {
  const bars = [{ t: start, o: 89, h: 90, l: 88, c: 89 }];
  for (let i = 0; i < 110; i++) {
    const p = 90 + i * 0.05;
    bars.push({ t: start + (i + 1 + Number(gap)) * minute, o: p, h: p + 1, l: p - 1, c: p });
  }
  for (let i = 0; i < 16; i++)
    bars.push({ t: start + (111 + i + Number(gap)) * minute, o: 100, h: 102, l: 98, c: 100 });
  bars[116] = { ...bars[116], h: 110, c: 101 };
  bars[118] = { ...bars[118], l: 90, c: 99 };
  for (const [o, h, l, c] of [[96, 99, 89, 95], [104, 112, 103, 111], [102.2, 103, 101.8, 102.7]])
    bars.push({ t: start + (bars.length + Number(gap)) * minute, o, h, l, c });
  return bars;
}

test("no signal before an observed reset; shadow never posts", () => {
  const bars = sequence();
  const state = newMonitor();
  assert.deepEqual(processBars(state, bars, { bid: 102.7, ask: 102.72 }, bars.at(-1).t + minute, true), []);
  assert.equal(state.anchored, false);
  const gap = sequence(true);
  const shadow = newMonitor();
  assert.deepEqual(processBars(shadow, gap, { bid: 102.7, ask: 102.72 }, gap.at(-1).t + minute, false), []);
  assert.equal(shadow.anchored, true);
});

test("fresh demo setup is persisted once and labels the price source", () => {
  const bars = sequence(true);
  const state = newMonitor();
  const now = bars.at(-1).t + minute;
  const events = processBars(state, bars, { bid: 90, ask: 90.02 }, now, true);
  assert.equal(events.length, 1);
  assert.match(events[0].text, /DEMO ONLY/);
  assert.match(events[0].text, /biquote/);
  assert.equal(state.paper.notified, false);
  assert.deepEqual(state.diagnostics, { candidates: 1, stale: 0, risk: 0, busy: 0, accepted: 1 });
  assert.deepEqual(processBars(state, bars, { bid: 90, ask: 90.02 }, now, true), []);
});

test("records why eligible setups are skipped without sending a stale or unsafe signal", () => {
  const bars = sequence(true);
  const stale = newMonitor();
  const fresh = newMonitor();
  const now = bars.at(-1).t + minute;
  assert.deepEqual(processBars(stale, bars, { bid: 90, ask: 90.02 }, now + 16_000, true), []);
  assert.deepEqual(stale.diagnostics, { candidates: 1, stale: 1, risk: 0, busy: 0, accepted: 0 });
  assert.deepEqual(processBars(fresh, bars, { bid: 200, ask: 200.02 }, now, true), []);
  assert.deepEqual(fresh.diagnostics, { candidates: 1, stale: 0, risk: 1, busy: 0, accepted: 0 });
});

test("paper stop wins ambiguous candle and timeout uses open", () => {
  const entry = { side: "LONG", entry: 100, stop: 99, risk: 1, targets: [101, 102, 103, 104, 105] };
  const paper = newPaper({ entryTime: start }, { bid: 100, ask: 100 }, entry);
  assert.equal(advancePaper(paper, { t: start, o: 100, h: 102, l: 98, c: 100 }), "stop");
  assert.ok(paper.realized < -1);
  const timed = newPaper({ entryTime: start }, { bid: 100, ask: 100 }, entry);
  assert.equal(advancePaper(timed, { t: start + 12 * 60 * minute, o: 100.5, h: 102, l: 98, c: 99 }), "timeout");
});

test("missing paper history blocks new signals and warns only once", () => {
  const state = newMonitor();
  state.last = start;
  state.paper = { notified: true };
  const bars = [{ t: start + 10 * minute, o: 100, h: 101, l: 99, c: 100 }];
  const events = processBars(state, bars, { bid: 100, ask: 100.1 }, bars[0].t + minute, true);
  assert.equal(state.blocked, true);
  assert.equal(events[0].type, "warning");
  assert.deepEqual(processBars(state, bars, { bid: 100, ask: 100.1 }, bars[0].t + minute, true), []);
});

test("a gap inside the returned candles blocks paper tracking", () => {
  const state = newMonitor();
  state.last = start;
  state.paper = newPaper({ entryTime: start }, { bid: 100, ask: 100 },
    { side: "LONG", entry: 100, stop: 99, risk: 1, targets: [101, 102, 103, 104, 105] });
  state.paper.notified = true;
  const bars = [
    { t: start + minute, o: 100, h: 100.5, l: 99.5, c: 100 },
    { t: start + 3 * minute, o: 100, h: 102, l: 98, c: 100 },
  ];
  const events = processBars(state, bars, { bid: 100, ask: 100.1 }, bars.at(-1).t + minute, true);
  assert.equal(state.blocked, true);
  assert.ok(state.paper);
  assert.deepEqual(events.map(event => event.type), ["warning"]);
});

test("warmup requires long, consistent five-minute and minute histories", () => {
  const first = start + 5 * minute * 120;
  const bars = Array.from({ length: 300 }, (_, i) =>
    ({ t: first + i * minute, o: 100, h: 101, l: 99, c: 100 }));
  const history = Array.from({ length: 180 }, (_, i) =>
    ({ t: start + i * 5 * minute, o: 100, h: 101, l: 99, c: 100 }));
  const state = newMonitor();
  assert.equal(warmupMonitor(state, bars, history), true);
  assert.equal(state.anchored, true);
  processBars(state, bars, { bid: 100, ask: 100.1 }, bars.at(-1).t + minute, false);
  assert.equal(state.engine.emaCount, 180);
  assert.equal(state.engine.emaFast, 100);
  assert.equal(state.engine.emaSlow, 100);
  const mismatch = history.map(bar => ({ ...bar }));
  mismatch[130].c = 99.5;
  assert.equal(warmupMonitor(newMonitor(), bars, mismatch), false);
  assert.equal(warmupMonitor(newMonitor(), bars, history.slice(30)), false);
  const missing = bars.filter((_, i) => i !== 250);
  assert.equal(warmupMonitor(newMonitor(), missing, history), false);
});
