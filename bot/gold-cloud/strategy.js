const M1 = 60_000;
const M5 = 5 * M1;

export function pollDelay(now) {
  const phase = now % M1;
  if (phase >= 55_000) return M1 - phase + 3_000;
  return phase < 3_000 ? 3_000 - phase : 0;
}

export function newEngine() {
  return {
    previous: null, recent: [], pivotHigh: null, pivotLow: null,
    atr: null, ranges: [], index: 0, direction: null, sweepIndex: null,
    extreme: null, shifted: false, zone: null, zoneIndex: null,
    group: [], emaFast: null, emaSlow: null, emaCount: 0, lastM5: null,
  };
}

function advanceM5(s, bar) {
  const bucket = Math.floor(bar.t / M5) * M5;
  if (s.group.length && Math.floor(s.group[0].t / M5) * M5 !== bucket) s.group = [];
  s.group.push(bar);
  if (s.group.length !== 5 || s.group[0].t !== bucket ||
      s.group.some((b, i) => b.t !== bucket + i * M1)) return;
  if (s.lastM5 === null || bucket !== s.lastM5 + M5) {
    s.emaFast = s.emaSlow = null;
    s.emaCount = 0;
  }
  const close = bar.c;
  s.emaFast = s.emaFast === null ? close : s.emaFast + 2 / 10 * (close - s.emaFast);
  s.emaSlow = s.emaSlow === null ? close : s.emaSlow + 2 / 22 * (close - s.emaSlow);
  s.emaCount++;
  s.lastM5 = bucket;
  s.group = [];
}

function clearSetup(s) {
  s.direction = s.sweepIndex = s.extreme = s.zone = s.zoneIndex = null;
  s.shifted = false;
}

export function advanceEngine(state, bar) {
  let s = state;
  if (s.previous !== null && bar.t !== s.previous.t + M1) s = newEngine();
  advanceM5(s, bar);
  s.recent.push(bar);
  if (s.recent.length > 11) s.recent.shift();
  if (s.recent.length === 11) {
    const middle = s.recent[5];
    if (s.recent.every((b, i) => i === 5 || middle.h > b.h)) s.pivotHigh = middle.h;
    if (s.recent.every((b, i) => i === 5 || middle.l < b.l)) s.pivotLow = middle.l;
  }
  const tr = s.previous === null ? bar.h - bar.l :
    Math.max(bar.h - bar.l, Math.abs(bar.h - s.previous.c), Math.abs(bar.l - s.previous.c));
  if (s.atr === null) {
    s.ranges.push(tr);
    if (s.ranges.length === 14) s.atr = s.ranges.reduce((a, b) => a + b, 0) / 14;
  } else s.atr = (s.atr * 13 + tr) / 14;
  if (s.direction !== null && s.index - s.sweepIndex > 15) clearSetup(s);
  const bull = s.pivotLow !== null && bar.l < s.pivotLow && bar.c > s.pivotLow;
  const bear = s.pivotHigh !== null && bar.h > s.pivotHigh && bar.c < s.pivotHigh;
  if (bull || bear) {
    clearSetup(s);
    s.direction = bull && bear ? null : bull ? "LONG" : "SHORT";
    if (s.direction) {
      s.sweepIndex = s.index;
      s.extreme = bull ? bar.l : bar.h;
    }
  }
  if (s.direction && s.atr && s.index > s.sweepIndex && !s.shifted) {
    const body = Math.abs(bar.c - bar.o);
    if (s.direction === "LONG" && s.pivotHigh !== null && bar.c > s.pivotHigh &&
        bar.c > bar.o && body >= 0.8 * s.atr) s.shifted = true;
    if (s.direction === "SHORT" && s.pivotLow !== null && bar.c < s.pivotLow &&
        bar.c < bar.o && body >= 0.8 * s.atr) s.shifted = true;
  }
  if (s.shifted && s.zone === null && s.recent.length >= 3) {
    const twoAgo = s.recent[s.recent.length - 3];
    if (s.direction === "LONG" && bar.l > twoAgo.h) s.zone = [twoAgo.h, bar.l];
    if (s.direction === "SHORT" && bar.h < twoAgo.l) s.zone = [bar.h, twoAgo.l];
    if (s.zone) s.zoneIndex = s.index;
  }
  let candidate = null;
  if (s.zone && s.index > s.zoneIndex) {
    const [bottom, top] = s.zone;
    const overlaps = bar.l <= top && bar.h >= bottom;
    const rejected = s.direction === "LONG" ? bar.c > bottom && bar.c > bar.o :
      bar.c < top && bar.c < bar.o;
    if (overlaps && rejected) {
      const side = s.direction;
      const stop = s.extreme + (side === "LONG" ? -0.2 : 0.2) * s.atr;
      const entryTime = bar.t + M1;
      const trendFresh = s.lastM5 !== null && entryTime < s.lastM5 + 2 * M5;
      const aligned = s.emaCount >= 21 && trendFresh &&
        (side === "LONG" ? s.emaFast > s.emaSlow : s.emaFast < s.emaSlow);
      if (aligned) candidate = { side, stop, atr: s.atr, entryTime };
      clearSetup(s);
    }
  }
  s.previous = bar;
  s.index++;
  return { state: s, candidate };
}

export function parseCandles(payload, interval = "1m") {
  const duration = interval === "1m" ? M1 : interval === "5m" ? M5 : 0;
  if (!duration || payload?.symbol !== "XAUUSD" || payload?.interval !== interval || !Array.isArray(payload.bars))
    throw new Error("invalid candle response");
  const bars = payload.bars.filter(b => b.isOpen === false).map(b => ({
    t: Date.parse(b.openTime), o: Number(b.open), h: Number(b.high),
    l: Number(b.low), c: Number(b.close),
  })).sort((a, b) => a.t - b.t);
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    if (![b.t, b.o, b.h, b.l, b.c].every(Number.isFinite) || b.t % duration ||
        Math.min(b.o, b.h, b.l, b.c) <= 0 || b.h < Math.max(b.o, b.c) ||
        b.l > Math.min(b.o, b.c) || b.l > b.h || (i && b.t <= bars[i - 1].t))
      throw new Error("invalid candle");
  }
  return bars;
}

export function parseQuote(quote, now) {
  const time = Date.parse(quote?.timestamp);
  const bid = Number(quote?.bid), ask = Number(quote?.ask);
  if (quote?.symbol !== "XAUUSD" || quote?.stale !== false || quote?.marketState !== "open" ||
      ![time, bid, ask].every(Number.isFinite) || bid <= 0 || ask < bid ||
      now - time < 0 || now - time > 15_000) throw new Error("invalid or stale quote");
  return { bid, ask };
}

export function paperEntry(candidate, quote, now) {
  if (now < candidate.entryTime || now - candidate.entryTime > 15_000) return null;
  const spread = quote.ask - quote.bid;
  const entry = candidate.side === "LONG" ? quote.ask + 0.05 : quote.bid - 0.05;
  const risk = candidate.side === "LONG" ? entry - candidate.stop : candidate.stop - entry;
  if (risk <= 2 * (spread + 0.1) || risk > 3 * candidate.atr) return null;
  return { ...candidate, entry, risk, targets: [1, 2, 3, 4, 5].map(i =>
    entry + risk * i * (candidate.side === "LONG" ? 1 : -1)) };
}
