import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

registerHooks({
  load(url, context, nextLoad) {
    if (url === "cloudflare:workers") {
      return { format: "module", source: "export class DurableObject {}", shortCircuit: true };
    }
    if (url.endsWith("/smc-screener/whales.json")) {
      return { format: "module", source: "export default [];", shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});
const { default: worker } = await import("./worker.js");

test("scheduled radar and manual radar endpoint do not send messages", async () => {
  const oldFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url) => {
    requests.push(String(url));
    throw new Error("Unexpected network request");
  };
  const env = {
    RUN_KEY: "test-key", CRYPTO_EXTRAS: "1",
    TRADES: {
      async get(key) { return key.endsWith(":index") ? [] : null; },
      async list() { return { keys: [], list_complete: true }; },
      async put() {},
    },
  };
  try {
    const pending = [];
    worker.scheduled({ cron: "* * * * *", scheduledTime: Date.UTC(2026, 11, 3, 1, 5) },
      env, { waitUntil(promise) { pending.push(promise); } });
    await Promise.all(pending);
    const response = await worker.fetch(new Request("https://example.test/__radar", {
      headers: { authorization: "Bearer test-key" },
    }), env);
    assert.equal(response.status, 404);
    assert.deepEqual(requests, []);
  } finally { globalThis.fetch = oldFetch; }
});
