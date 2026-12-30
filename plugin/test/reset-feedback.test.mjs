import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

// Exercise the entry's reset feedback with host APIs replaced by local fakes.
const source = readFileSync(new URL("../index.client.tsx", import.meta.url), "utf8");
const feedback = source.slice(source.indexOf("  function reportSteerResult("), source.indexOf("  const openSettings ="));
const javascript = ts.transpileModule(feedback, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

function harness({ transferError, composer = true, handoverResult } = {}) {
  const notices = [];
  const panels = [];
  const results = [];
  let transferred = 0;
  const { reportReset: report, steerActions } = new Function(
    "client", "transferStagedBrief", "factorySteerBrief", "workspaceResults", "handoverSteer",
    `${javascript}\nreturn { reportReset, steerActions };`)(
    { composers: () => composer ? [{ focus: async () => {} }] : [], rpc: async () => {},
      openPanel: (...args) => panels.push(args) },
    async () => { transferred++; if (transferError) throw new Error(transferError); },
    {}, () => ({ setResult: (result) => results.push(result) }), async () => handoverResult,
  );
  const toast = { show: (text) => notices.push(text), error: (text) => notices.push(text) };
  return { report, steerActions, notices, panels, results, toast, transferred: () => transferred };
}
const sourceSteer = { workspaceId: "workspace", agentId: "source" };
const staged = { epoch: 3, delivered: false, stageId: "stage", stagedTo: "target", to: "target" };

test("sent reset stores its result without extra feedback", async () => {
  const h = harness();
  await h.report(sourceSteer, { result: { ...staged, delivered: true }, afterReset: "continue" }, h.toast);
  assert.match(h.results[0].text, /brief was sent/);
  assert.deepEqual(h.notices, []);
  assert.deepEqual(h.panels, []);
});

test("staged reset shows a toast or opens Factory, and duplicate reset stays silent", async () => {
  for (const [afterReset, composer, message] of [
    ["wait", true, /Review the staged brief/],
    ["composer", false, /Review the staged brief/],
    ["composer", true, /placed in the destination composer/],
  ]) {
    const h = harness({ composer });
    await h.report(sourceSteer, { result: staged, afterReset }, h.toast);
    assert.match(h.notices[0], message);
    assert.match(h.results[0].text, message);
    assert.equal(h.transferred(), Number(afterReset === "composer" && composer));
    assert.deepEqual(h.panels, []);
  }
  const h = harness();
  await h.report(sourceSteer, { result: staged, afterReset: "wait" });
  assert.deepEqual(h.panels, [["factory", { workspaceId: "workspace", agentId: "target" }]]);
  await h.report(sourceSteer, { result: { ...staged, idempotent: true }, afterReset: "wait" }, h.toast);
  assert.equal(h.results.length, 1);
  assert.deepEqual(h.notices, []);
});

test("reset preserves staging, delivery and composer transfer errors", async () => {
  for (const [result, transferError] of [
    [{ ...staged, stagingError: "staging failed" }],
    [{ ...staged, deliveryError: "delivery failed" }],
    [staged, "composer transfer failed"],
    [{ ...staged, delivered: true, stagingError: "recording failed" }],
  ]) {
    const h = harness({ transferError });
    await h.report(sourceSteer, { result, afterReset: "composer" }, h.toast);
    assert.match(h.notices[0], /failed/);
    assert.match(h.results[0].text, /failed/);
  }
});

test("reset status recording warning preserves a valid composer transfer", async () => {
  const h = harness();
  await h.report(sourceSteer, { result: { ...staged, resetStatusError: "reset status write failed" }, afterReset: "composer" }, h.toast);
  assert.equal(h.transferred(), 1);
  assert.match(h.notices[0], /placed in the destination composer/);
  assert.match(h.notices[0], /reset status write failed/);
});

test("handover stores success and uses native feedback or Factory for pending work", async () => {
  const target = { slot: "B", agentId: "target" };
  const sent = { applied: true, to: "B", epoch: 3, delivered: true };
  const h = harness({ handoverResult: sent });
  await h.steerActions.handover(sourceSteer, target, h.toast);
  assert.match(h.results[0].text, /Steer B is now active/);
  assert.deepEqual(h.notices, []);
  assert.deepEqual(h.panels, []);

  const pending = harness({ handoverResult: { ...sent, delivered: false, workerHandoverPending: true } });
  await pending.steerActions.handover(sourceSteer, target, pending.toast);
  assert.deepEqual(pending.notices, ["Worker transfer is pending."]);
  await pending.steerActions.handover(sourceSteer, target);
  assert.deepEqual(pending.panels, [["factory", sourceSteer]]);
});
