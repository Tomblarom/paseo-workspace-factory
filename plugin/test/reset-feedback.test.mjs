import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

// Exercise the entry's reset feedback with host APIs replaced by local fakes.
const source = readFileSync(new URL("../index.client.tsx", import.meta.url), "utf8");
const feedback = source.slice(source.indexOf("  async function briefResult("), source.indexOf("  const steerActions ="));
const javascript = ts.transpileModule(feedback, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

function harness({ transferError, composer = true } = {}) {
  const notices = [];
  let dismissed = 0;
  let transferred = 0;
  const report = new Function("client", "transferStagedBrief", "factorySteerBrief", "dismissFactoryResultPill", "reportSteerResult",
    `${javascript}\nreturn reportReset;`)(
    { composers: () => composer ? [{ focus: async () => {} }] : [], rpc: async () => {} },
    async () => { transferred++; if (transferError) throw new Error(transferError); },
    {}, () => { dismissed++; }, (...args) => notices.push(args),
  );
  return { report, notices, counts: () => ({ dismissed, transferred }) };
}
const sourceSteer = { workspaceId: "workspace", agentId: "source" };
const staged = { epoch: 3, delivered: false, stageId: "stage", stagedTo: "target", to: "target" };

test("successful reset places the brief and suppresses the result island", async () => {
  const h = harness();
  await h.report(sourceSteer, { result: staged, afterReset: "composer" });
  assert.deepEqual(h.counts(), { dismissed: 0, transferred: 1 });
  assert.deepEqual(h.notices, []);
});

test("sent, waiting, unavailable composer and repeated resets stay silent", async () => {
  for (const [result, afterReset, composer] of [
    [{ ...staged, delivered: true }, "send", true],
    [staged, "wait", true],
    [staged, "composer", false],
    [{ ...staged, idempotent: true }, "composer", true],
  ]) {
    const h = harness({ composer });
    await h.report(sourceSteer, { result, afterReset });
    assert.deepEqual(h.notices, []);
    assert.equal(h.counts().transferred, 0);
  }
});

test("reset preserves staging, delivery and composer transfer errors", async () => {
  for (const [result, transferError] of [
    [{ ...staged, stagingError: "staging failed" }],
    [{ ...staged, deliveryError: "delivery failed" }],
    [staged, "composer transfer failed"],
    [{ ...staged, delivered: true, stagingError: "recording failed" }],
  ]) {
    const h = harness({ transferError });
    await h.report(sourceSteer, { result, afterReset: "composer" });
    assert.equal(h.notices.length, 1);
    assert.equal(h.notices[0][0].agentId, "target");
    assert.equal(h.notices[0][1], "Continuation needs attention");
    assert.match(h.notices[0][2], /failed/);
  }
});


test("reset status recording warning preserves a valid composer transfer", async () => {
  const h = harness();
  await h.report(sourceSteer, { result: { ...staged, resetStatusError: "reset status write failed" }, afterReset: "composer" });
  assert.equal(h.counts().transferred, 1);
  assert.equal(h.notices.length, 1);
  assert.match(h.notices[0][2], /placed in the destination composer/);
  assert.match(h.notices[0][2], /reset status write failed/);
});
