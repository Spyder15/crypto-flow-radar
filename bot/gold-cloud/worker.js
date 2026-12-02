import { DurableObject } from "cloudflare:workers";
import { newMonitor, processBars, warmupMonitor } from "./monitor.js";
import { parseCandles, parseQuote, pollDelay } from "./strategy.js";
import { boundedJson } from "./json-body.js";
import { confirmDelivery } from "./delivery.js";

async function getJson(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(8_000), cache: "no-store" });
  if (!response.ok) throw new Error("provider unavailable");
  return boundedJson(response, 256 * 1024);
}

async function send(token, chat, text) {
  try {
    const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chat, text }),
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) return false;
    return (await boundedJson(response, 16 * 1024)).ok === true;
  } catch {
    return false;
  }
}

export class GoldDemo extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.tail = Promise.resolve();
  }

  async poll(input) {
    const job = this.tail.then(() => this.run(input));
    this.tail = job.catch(() => {});
    return job;
  }

  async run(input) {
    if (!["shadow", "demo"].includes(input?.mode) ||
        (input.mode === "demo" && (!input.token || !input.chat))) throw new Error("invalid mode");
    const state = await this.ctx.storage.get("monitor") || newMonitor();
    const delay = pollDelay(Date.now());
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    const [candlePayload, quotePayload, historyPayload] = await Promise.all([
      getJson("https://biquote.io/api/XAUUSD/ohlc?interval=1m&limit=300"),
      getJson("https://biquote.io/api/XAUUSD?allowStale=false"),
      !state.anchored && !state.paper ?
        getJson("https://biquote.io/api/XAUUSD/ohlc?interval=5m&limit=300") : null,
    ]);
    const now = Date.now();
    const bars = parseCandles(candlePayload);
    const quote = parseQuote(quotePayload, now);
    if (historyPayload) warmupMonitor(state, bars, parseCandles(historyPayload, "5m"));
    if (input.mode === "demo" && !await confirmDelivery(state, this.ctx.storage, () =>
      send(input.token, input.chat,
        "✅ TEST: XAUUSD DEMO monitor connected. Signals are experimental, use biquote prices, and place no orders."))) {
      return { ok: false, mode: input.mode, delivery: "unconfirmed" };
    }
    const events = processBars(state, bars, quote, now, input.mode === "demo");
    await this.ctx.storage.put("monitor", state);
    let sent = 0, unconfirmed = 0;
    if (input.mode === "demo") {
      for (const event of events) {
        const ok = await send(input.token, input.chat, event.text);
        if (ok) sent++;
        else unconfirmed++;
        if (ok && event.type === "signal" && state.paper) {
          state.paper.notified = true;
          await this.ctx.storage.put("monitor", state);
        }
      }
    }
    return { ok: true, mode: input.mode, last: state.last, anchored: state.anchored,
      emaBars: state.engine.emaCount, paper: !!state.paper, blocked: state.blocked,
      candleDelayMs: now - (bars.at(-1).t + 60_000), diagnostics: state.diagnostics || null, sent, unconfirmed };
  }
}

export default {
  async fetch(request, env) {
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
    try {
      const input = await request.json();
      const result = await env.GOLD_MONITOR.getByName("xauusd-demo").poll(input);
      return Response.json(result);
    } catch {
      return Response.json({ ok: false, error: "gold monitor unavailable" }, { status: 503 });
    }
  },
};
