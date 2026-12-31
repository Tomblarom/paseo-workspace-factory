import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
register("./ts-resolve-hooks.mjs", import.meta.url);

const { createSelectedSteer, selectedSteerProfile } = await import("../client/new-steer.ts");
const plan = { workspaceId: "workspace", slot: "B", creationId: "creation", revision: "settings" };
const disabled = { id: "advisor", fingerprint: null };
const lead = { id: "lead", fingerprint: "lead-plan" };
const backup = { id: "backup", fingerprint: "backup-plan" };
const created = { agentId: "steer-b", slot: "B", applied: true };

test("selection defaults to the first eligible priority and permits another eligible profile", () => {
  assert.equal(selectedSteerProfile([disabled, lead, backup]), lead);
  assert.equal(selectedSteerProfile([disabled, lead, backup], "backup"), backup);
  assert.equal(selectedSteerProfile([disabled], "advisor"), undefined);
});

test("a failed creation cannot hand over and retry uses the same creation confirmation", async () => {
  const attempt = { running: false };
  const requests = [];
  const create = async (input) => {
    requests.push(input);
    if (requests.length === 1) throw new Error("Creation failed");
    return created;
  };
  await assert.rejects(createSelectedSteer(plan, backup, "steer-a", attempt, create, () => assert.fail()), /Creation failed/);
  const sent = await createSelectedSteer(plan, backup, "steer-a", attempt, create, async (input) => {
    assert.equal(input.targetId, created.agentId);
    assert.deepEqual(input.confirmation, { rule: "keep", reset: false });
    return { detail: "Steer B is now active." };
  });
  assert.equal(sent.detail, "Steer B is now active.");
  assert.deepEqual(requests[0], requests[1]);
  assert.equal(requests[0].profile, "id:backup");
});

test("a second click is ignored and a handover retry reuses the created standby", async () => {
  const attempt = { running: false };
  const creation = Promise.withResolvers();
  let handovers = 0;
  let creates = 0;
  const create = () => { creates++; return creation.promise; };
  const handover = async (input) => {
    handovers++;
    assert.equal(input.targetId, created.agentId);
    if (handovers === 1) throw new Error("Steer is busy");
    return { detail: "Handed over." };
  };
  const first = createSelectedSteer(plan, lead, "steer-a", attempt, create, handover);
  assert.equal(await createSelectedSteer(plan, lead, "steer-a", attempt, create, handover), undefined);
  creation.resolve(created);
  await assert.rejects(first, /Steer B is ready as standby.*busy/);
  assert.deepEqual(await createSelectedSteer(plan, lead, "steer-a", attempt, create, handover), { detail: "Handed over." });
  assert.equal(creates, 1);
  assert.equal(handovers, 2);
});
