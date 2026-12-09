import assert from "node:assert/strict";
import { test } from "node:test";
import {
  exportAllowlistedLedger,
  normalizeProviderUsage,
} from "../server/core/efficiency-metrics.mjs";

const codex = (input = 100, cacheRead = 40, output = 8) =>
  normalizeProviderUsage("codex", { input, cacheRead, output });
const claude = (usage) => normalizeProviderUsage("claude", usage);

const request = (providerRequestId, fields = {}) => ({
  runId: "run-1", packageId: "A", attemptId: "attempt-1", agentAlias: "agent-1",
  sessionAlias: "session-1", accountAlias: "account-1", provider: "codex",
  providerRequestId, startedAt: 0, endedAt: 10, usage: codex(),
  ...fields,
});
const delta = (start, end, epoch = "epoch-1") => ({ start, end, epoch, verified: true });

test("normalizes inclusive input and SDK aliases without charging writes or reasoning twice", () => {
  const expected = { U: 60, R: 40, W5: 0, W60: 0, O: 8, W: 0, writeTtlUnknown: false, invalid: false };
  assert.deepEqual(codex(), expected);
  assert.deepEqual(normalizeProviderUsage("openai", {
    inputTokens: 100, cachedInputTokens: 40, outputTokens: 8, reasoningOutputTokens: 5,
  }), expected);
  assert.deepEqual(normalizeProviderUsage("CODEX", {
    input_tokens: 100, cache_read_input_tokens: 40, output_tokens: 8, cacheWrite: 20,
  }), expected);
  for (const key of ["cache_read", "cacheReadInputTokens", "cached_input_tokens"]) {
    assert.deepEqual(normalizeProviderUsage("codex", { input: 100, [key]: 40, output: 8 }), expected);
  }
});

test("keeps explicit zero, missing, and invalid token observations distinct", () => {
  assert.deepEqual(codex(0, 0, 0), {
    U: 0, R: 0, W5: 0, W60: 0, O: 0, W: 0, writeTtlUnknown: false, invalid: false,
  });
  for (const value of [undefined, null, "", false, NaN, Infinity, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    const normalized = normalizeProviderUsage("codex", { input: 100, cachedInputTokens: value, output: value });
    assert.equal(normalized.U, null);
    assert.equal(normalized.R, null);
    assert.equal(normalized.O, null);
  }
  const impossible = codex(30, 40, 0);
  assert.equal(impossible.U, null);
  assert.equal(impossible.invalid, true);
  assert.equal(normalizeProviderUsage("unsupported", { input: 2, output: 1 }).invalid, true);
});

test("reconciles Claude exclusive input, verified TTL buckets, and cache write totals", () => {
  const expected = { U: 7, R: 17, W5: 9, W60: 4, O: 2, W: 13, writeTtlUnknown: false, invalid: false };
  const cacheCreation = { ephemeral_5m_input_tokens: 9, ephemeral_1h_input_tokens: 4 };
  assert.deepEqual(claude({
    input_tokens: 7, cache_read_input_tokens: 17, cache_creation_input_tokens: 13,
    cache_creation: cacheCreation, output_tokens: 2,
  }), expected);
  assert.deepEqual(claude({
    inputTokens: 7, cacheReadInputTokens: 17, cacheCreationInputTokens: 13,
    cacheCreation: { ephemeral1hInputTokens: 4 }, outputTokens: 2,
  }), expected);
  assert.deepEqual(claude({
    input: 7, cacheRead: 17, cache_creation: { W5: 9, W60: 4 }, output: 2,
  }), expected);
  const onlyTotal = claude({ input: 7, cacheRead: 17, cacheWrite: 13, output: 2 });
  assert.deepEqual(onlyTotal, { ...expected, W5: null, W60: null, writeTtlUnknown: true });
  assert.equal(claude({ cache_write: 0 }).W60, 0);
  const missing = claude({ cache_creation: { W5: 0 } });
  assert.equal(missing.W5, 0);
  assert.equal(missing.W60, null);
  assert.equal(missing.W, null);
  assert.equal(missing.writeTtlUnknown, false);
  for (const W of [8, 12, 14]) {
    const invalid = claude({ cacheWrite: W, cache_creation: cacheCreation });
    assert.equal(invalid.invalid, true);
    assert.equal(invalid.W, null);
  }
  assert.equal(claude({ cacheWrite: 3, cache_creation: { W5: 4 } }).invalid, true);
});

test("subtracts a distinct write bucket from inclusive API input when configured", () => {
  const options = { separatelyBilledWrites: true };
  const source = { input: 10, cacheRead: 3, cacheWrite: 2, cache_creation: { W5: 1, W60: 1 }, output: 4 };
  const usage = normalizeProviderUsage("openai", source, options);
  assert.deepEqual(usage, { U: 5, R: 3, W5: 1, W60: 1, O: 4, W: 2, writeTtlUnknown: false, invalid: false });
  assert.equal(normalizeProviderUsage("openai", { ...source, input: 4 }, options).invalid, true);
  assert.equal(normalizeProviderUsage("openai", { input: 10, cacheRead: 3 }, options).U, null);
  const flat = normalizeProviderUsage("openai", { ...source, cache_creation: undefined }, options);
  assert.deepEqual(flat, { ...usage, W5: null, W60: null, writeTtlUnknown: true });
});

test("ledger export recursively projects only approved values", () => {
  const event = request("req-1", {
    deliveryId: "delivery-1", parentDeliveryId: "parent-1", receiptId: "receipt-1",
    trigger: "worker-wake", route: "resume", outcome: "completed", briefChars: 0, enqueuedAt: 0,
    accountEmail: "someone@example.test", prompt: "private", filesystemPath: "/private",
    usage: { ...codex(), prompt: "private", extra: { text: "private" } },
    counterDelta: { ...delta(0, 3), context: "private" },
    ambiguous: false,
  });
  const [exported] = exportAllowlistedLedger([event]);
  assert.deepEqual(exported, request("req-1", {
    deliveryId: "delivery-1", parentDeliveryId: "parent-1", receiptId: "receipt-1",
    trigger: "worker-wake", route: "resume", outcome: "completed", briefChars: 0, enqueuedAt: 0,
    counterDelta: delta(0, 3), ambiguous: false,
  }));
  event.usage.U = 999;
  assert.equal(exported.usage.U, 60);
  assert.deepEqual(exportAllowlistedLedger([{
    accountAlias: "someone@example.test", agentAlias: "Firstname Lastname", sessionAlias: "/private",
    route: "private", outcome: "private", trigger: "private", briefChars: "private",
    usage: { U: { text: "private" }, R: 0, O: "private" },
  }]), [{ usage: { U: null, R: 0, W5: null, W60: null, O: null, W: null,
    writeTtlUnknown: false, invalid: false } }]);
});
