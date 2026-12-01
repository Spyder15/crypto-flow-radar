import test from "node:test";
import assert from "node:assert/strict";
import { confirmDelivery } from "./delivery.js";

test("connection test persists attempt before sending and is not repeated", async () => {
  let saved, calls = 0;
  const storage = { put: async (_, value) => { saved = structuredClone(value); } };
  const state = {};
  assert.equal(await confirmDelivery(state, storage, async () => {
    calls++;
    assert.equal(saved.deliveryCheck, "attempted");
    return true;
  }), true);
  assert.equal(saved.deliveryCheck, "confirmed");
  assert.equal(await confirmDelivery(state, storage, async () => { calls++; return true; }), true);
  assert.equal(calls, 1);
});

test("unconfirmed or interrupted connection tests do not retry automatically", async () => {
  let saved, calls = 0;
  const storage = { put: async (_, value) => { saved = structuredClone(value); } };
  const state = {};
  assert.equal(await confirmDelivery(state, storage, async () => { calls++; return false; }), false);
  assert.equal(saved.deliveryCheck, "attempted");
  assert.equal(await confirmDelivery(saved, storage, async () => { calls++; return true; }), false);
  assert.equal(calls, 1);
});
