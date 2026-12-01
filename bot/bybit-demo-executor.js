import { DurableObject } from "cloudflare:workers";
import { executeBybitDemo } from "./bybit-demo.js";

const toHex = (bytes) => [...new Uint8Array(bytes)]
  .map((value) => value.toString(16).padStart(2, "0"))
  .join("");

async function orderLinkId(signalId) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(signalId));
  return "SPYDER" + toHex(digest).slice(0, 30);
}

export class BybitDemoExecution extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.tail = Promise.resolve();
    ctx.blockConcurrencyWhile(() => {
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS demo_executions (
          signal_id TEXT PRIMARY KEY,
          symbol TEXT NOT NULL,
          status TEXT NOT NULL,
          result_json TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        )
      `);
    });
  }

  execute(signal, signalId) {
    const job = this.tail.then(() => this.executeOne(signal, signalId));
    this.tail = job.catch(() => {});
    return job;
  }

  async executeOne(signal, signalId) {
    if (typeof signalId !== "string" || signalId.length < 1 || signalId.length > 200) {
      return { state: "error", reason: "invalid signal identifier" };
    }

    const existing = this.ctx.storage.sql.exec(
      "SELECT status, result_json FROM demo_executions WHERE signal_id = ?",
      signalId,
    ).toArray()[0];
    if (existing && existing.status !== "unknown") {
      return JSON.parse(existing.result_json);
    }

    const linkId = await orderLinkId(signalId);
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `INSERT INTO demo_executions (signal_id, symbol, status, result_json, updated_at)
       VALUES (?, ?, 'unknown', ?, ?)
       ON CONFLICT(signal_id) DO UPDATE SET
         status = 'unknown', updated_at = excluded.updated_at`,
      signalId,
      String(signal?.sym || ""),
      JSON.stringify({ state: "unknown", reason: "order submission may be unresolved" }),
      now,
    );

    const reservedRows = this.ctx.storage.sql.exec(
      `SELECT symbol FROM demo_executions
       WHERE status IN ('unknown', 'placed') AND updated_at >= ? AND signal_id != ?`,
      now - 120_000,
      signalId,
    ).toArray();
    const reservedSymbols = [...new Set(reservedRows.map((row) => row.symbol))];

    let result;
    try {
      result = await executeBybitDemo(this.env, signal, signalId, linkId, reservedSymbols);
    } catch (error) {
      result = {
        state: "unknown",
        reason: error instanceof Error ? error.message : "Bybit DEMO request failed",
      };
    }
    this.ctx.storage.sql.exec(
      `UPDATE demo_executions
       SET status = ?, result_json = ?, updated_at = ?
       WHERE signal_id = ?`,
      result.state,
      JSON.stringify(result),
      Date.now(),
      signalId,
    );
    return result;
  }
}
