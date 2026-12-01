const SLIPPAGE = 0.05;

export function newPaper(candidate, quote, entry) {
  return { ...entry, opened: candidate.entryTime, spread: quote.ask - quote.bid,
    filled: 0, realized: 0, notified: false };
}

function exit(paper, price, fraction) {
  const direction = paper.side === "LONG" ? 1 : -1;
  const execution = price - direction * SLIPPAGE;
  paper.realized += fraction * direction * (execution - paper.entry) / paper.risk;
}

export function advancePaper(paper, bar) {
  const long = paper.side === "LONG";
  const halfSpread = paper.spread / 2;
  const open = bar.o + (long ? -halfSpread : halfSpread);
  const adverse = long ? bar.l - halfSpread : bar.h + halfSpread;
  const favorable = long ? bar.h - halfSpread : bar.l + halfSpread;
  const stop = paper.filled ? paper.entry : paper.stop;
  if (long ? open <= stop : open >= stop) {
    exit(paper, open, (5 - paper.filled) / 5);
    return "stop";
  }
  if (bar.t - paper.opened >= 12 * 60 * 60_000) {
    exit(paper, open, (5 - paper.filled) / 5);
    return "timeout";
  }
  if (long ? adverse <= stop : adverse >= stop) {
    exit(paper, stop, (5 - paper.filled) / 5);
    return "stop";
  }
  while (paper.filled < 5) {
    const target = paper.targets[paper.filled];
    if (!(long ? favorable >= target : favorable <= target)) break;
    exit(paper, target, 0.2);
    paper.filled++;
    if (paper.filled === 1 && (long ? adverse <= paper.entry : adverse >= paper.entry)) {
      exit(paper, paper.entry, 0.8);
      return "breakeven";
    }
  }
  return paper.filled === 5 ? "targets" : null;
}

export function signalText(paper) {
  const targets = paper.targets.map((p, i) => `🎯 TP${i + 1}: ${p.toFixed(2)}`).join("\n");
  return `🧪 DEMO ONLY — XAUUSD ${paper.side}\nM1 price action · M5 EMA 9/21\n` +
    `Data: biquote (mid-price candles, not your MT5 broker)\n\n` +
    `Indicative entry: ${paper.entry.toFixed(2)}\nSL: ${paper.stop.toFixed(2)}\n${targets}\n\n` +
    "Sweep → structure break → FVG retest; EMA trend aligned.\n" +
    "Paper model: 20% each TP, remaining SL to entry after TP1; 12h timeout if market open.\n" +
    "Experimental; no order placed. Check your broker price.";
}

export function resultText(paper, outcome) {
  return `🧪 DEMO XAUUSD ${paper.side}: ${outcome.toUpperCase()}\n` +
    `Estimated result: ${paper.realized >= 0 ? "+" : ""}${paper.realized.toFixed(2)}R; ` +
    `${paper.filled}/5 targets reached.\n` +
    "Mid-price M1 bars with fixed assumed spread and slippage; not a broker fill or actual P&L.";
}
