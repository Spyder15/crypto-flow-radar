import { fmt } from "./chart.js";
import { CHECKS } from "./signals.js";

export const esc = (x) => String(x).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));

export function caption(s, env = {}) {
  const L = s.side === "LONG", base = s.sym.replace(/USDT$/, "");
  const checks = CHECKS.map(([key, label]) => `${s.ck[key] ? "✅" : "▫️"} ${label}`);
  const pairs = []; for (let i = 0; i < checks.length; i += 2) pairs.push(checks.slice(i, i + 2).join("   "));
  const pending = s.pendingNotice && !s.entryTouched;
  const expiry = Number.isFinite(s.expiresAt)
    ? new Date(s.expiresAt).toISOString().slice(11, 16) + " UTC"
    : "";
  const zone = Number.isFinite(s.zoneBot) && Number.isFinite(s.zoneTop)
    ? `\nZone <code>${fmt(s.zoneBot)}–${fmt(s.zoneTop)}</code>`
    : "";
  return [
    `${L ? "🟢" : "🔴"} <b>#${esc(base)} · ${L ? "LONG" : "SHORT"}</b>  <i>${s.tf.toUpperCase()} · ${esc(s.kind)}${s.kind === "EMA RETEST" ? " " + esc(s.lvl) : ""}</i>`,
    "━━━━━━━━━━━━━━",
    `📍 <b>${s.entryTouched ? "Entry touched" : pending ? "Wait for entry" : "Entry"}</b> <code>${fmt(s.entry)}</code>  |  🛑 <b>Stop</b> <code>${fmt(s.sl)}</code> (${s.riskPct.toFixed(1)}%)`,
    ...(pending ? [`👀 Observed <code>${fmt(s.observedPrice)}</code>${zone}${expiry ? ` · valid until ${expiry}` : ""}`] : []),
    `🎯 <b>TP1</b> <code>${fmt(s.tps[0])}</code> (1R)  |  <b>TP2</b> <code>${fmt(s.tps[1])}</code>`,
    `🎯 <b>TP3</b> <code>${fmt(s.tps[2])}</code>`,
    ...(+env.RISK_USD > 0 ? [`💰 <i>Risk $${+env.RISK_USD}: size ≈ ${fmt(+env.RISK_USD / s.risk)} ${esc(base)} (≈ $${Math.round((+env.RISK_USD / s.risk) * s.entry)} notional)</i>`] : []),
    "━━━━━━━━━━━━━━",
    `📊 <b>Confirmations ${s.passed}/8</b>`,
    ...pairs,
    "🧠 <b>Why this trade</b>",
    ...s.reasons.map((x) => "▸ " + esc(x)),
    "",
    "<i>⚠️ Not financial advice. No proven edge; wins and losses both posted. Trade at your own risk.</i>",
    "<b>— SPYDER Flow Radar</b> · <a href=\"https://crypto-flow-radar.live-scanner.workers.dev/live.html\">📊 Live results</a>",
  ].join("\n");
}
