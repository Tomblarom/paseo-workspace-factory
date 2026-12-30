import assert from "node:assert/strict";
import test from "node:test";
import { attentionStatus } from "../shared/context-continuation.ts";

test("status reports a plain-language reason without exposing stored cleanup diagnostics", () => {
  const cold = { freshHint: null, reason: "cold", idleMinutes: 120 };
  assert.equal(attentionStatus(cold), "Idle chat · 2 h");
  assert.equal(attentionStatus({ ...cold, freshHint: "package boundary" }), "Chat refresh recommended");
  assert.equal(attentionStatus({ ...cold, reason: "limit", freshHint: "package boundary" }), "Usage limit reached");
  assert.equal(attentionStatus({ ...cold, reason: "daemon-restart" }), "Paseo restarted");
  assert.equal(attentionStatus({ ...cold, reason: "failed" }), "Last reply failed");
});
