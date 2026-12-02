import { advanceEngine, newEngine, paperEntry } from "./strategy.js";
import { advancePaper, newPaper, resultText, signalText } from "./paper.js";

const MINUTE = 60_000;
const FIVE_MINUTES = 5 * MINUTE;

export function newMonitor() {
  return { engine: newEngine(), last: null, anchored: false, paper: null, blocked: false };
}

export function warmupMonitor(state, bars, fiveMinuteBars) {
  if (state.anchored || state.paper || bars.length < 250 ||
      bars.some((bar, i) => i && bar.t !== bars[i - 1].t + MINUTE)) return false;
  const firstFull = Math.ceil(bars[0].t / FIVE_MINUTES) * FIVE_MINUTES;
  const history = fiveMinuteBars.filter(bar => bar.t < firstFull);
  let start = history.length - 1;
  while (start > 0 && history[start].t === history[start - 1].t + FIVE_MINUTES) start--;
  const contiguous = history.slice(start);
  if (contiguous.length < 100 || contiguous.at(-1).t !== firstFull - FIVE_MINUTES) return false;

  const groups = new Map();
  for (const bar of bars) {
    const bucket = Math.floor(bar.t / FIVE_MINUTES) * FIVE_MINUTES;
    if (!groups.has(bucket)) groups.set(bucket, []);
    groups.get(bucket).push(bar);
  }
  let checked = 0;
  for (const bar of fiveMinuteBars) {
    const group = groups.get(bar.t);
    if (!group || group.length !== 5) continue;
    checked++;
    const actual = [group[0].o, Math.max(...group.map(b => b.h)), Math.min(...group.map(b => b.l)), group[4].c];
    if (actual.some((value, i) => Math.abs(value - [bar.o, bar.h, bar.l, bar.c][i]) > 1e-6)) return false;
  }
  if (checked < 20) return false;
  const engine = newEngine();
  for (const bar of contiguous) {
    engine.emaFast = engine.emaFast === null ? bar.c : engine.emaFast + 2 / 10 * (bar.c - engine.emaFast);
    engine.emaSlow = engine.emaSlow === null ? bar.c : engine.emaSlow + 2 / 22 * (bar.c - engine.emaSlow);
    engine.emaCount++;
    engine.lastM5 = bar.t;
  }
  state.engine = engine;
  state.last = null;
  state.anchored = true;
  return true;
}

export function processBars(state, bars, quote, now, demo) {
  const events = [];
  if (!bars.length || bars.at(-1).t + MINUTE > now) throw new Error("no closed candles");
  for (const bar of bars) {
    if (state.last !== null && bar.t <= state.last) continue;
    if (state.last !== null && bar.t !== state.last + MINUTE) {
      state.anchored = true;
      if (state.paper) {
        state.blocked = true;
        if (state.paper.notified) {
          events.push({ type: "warning", text: "⚠️ DEMO XAUUSD tracking paused: price history missing. Manage any manual trade yourself." });
          state.paper.notified = false;
        }
      }
    }
    if (state.paper && !state.blocked) {
      const outcome = advancePaper(state.paper, bar);
      if (outcome) {
        if (state.paper.notified) events.push({ type: "result", text: resultText(state.paper, outcome) });
        state.paper = null;
      }
    }
    const next = advanceEngine(state.engine, bar);
    state.engine = next.state;
    state.last = bar.t;
    if (demo && next.candidate) {
      state.diagnostics ||= { candidates: 0, stale: 0, risk: 0, busy: 0, accepted: 0 };
      state.diagnostics.candidates++;
      if (!state.anchored || state.paper || state.blocked) {
        state.diagnostics.busy++;
        continue;
      }
      const entry = paperEntry(next.candidate, quote, now);
      if (entry) {
        state.diagnostics.accepted++;
        state.paper = newPaper(next.candidate, quote, entry);
        events.push({ type: "signal", text: signalText(state.paper) });
      } else if (now < next.candidate.entryTime || now - next.candidate.entryTime > 15_000) {
        state.diagnostics.stale++;
      } else {
        state.diagnostics.risk++;
      }
    }
  }
  return events;
}
