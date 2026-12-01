import test from "node:test";
import assert from "node:assert/strict";
import { boundedJson } from "./json-body.js";

test("JSON responses are bounded by actual bytes", async () => {
  assert.deepEqual(await boundedJson(new Response('{"ok":true}'), 20), { ok: true });
  await assert.rejects(boundedJson(new Response('{"value":"too long"}'), 10), /too large/);
  await assert.rejects(boundedJson(new Response("{"), 10), SyntaxError);
});
