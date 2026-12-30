import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
register("./ts-resolve-hooks.mjs", import.meta.url);

const { editPriority } = await import("../client/settings-routing.ts");
const { profilePriority, validateFactorySettings } = await import("../shared/settings-validate.ts");

test("role edits keep legacy entries until removed and use native IDs for ordering", () => {
  const values = { workerPriority: ["old"], profiles: { old: { provider: "example", model: "helper" } }, steerPriority: [], advisorPriority: [] };
  const id = { id: "p-1" };
  const added = editPriority("workerPriority", id, "add")(values);
  assert.deepEqual(profilePriority(added, "workerPriority"), [{ legacy: "old" }, id]);
  const reordered = editPriority("workerPriority", id, "up")(added);
  assert.deepEqual(profilePriority(reordered, "workerPriority"), [id, { legacy: "old" }]);
  assert.deepEqual(reordered.workerPriority, ["old"]);
  const removed = editPriority("workerPriority", { legacy: "old" }, "remove")(reordered);
  assert.deepEqual(profilePriority(removed, "workerPriority"), [id]);
  const empty = editPriority("workerPriority", id, "remove")(removed);
  assert.deepEqual(profilePriority(empty, "workerPriority"), []);
  assert.deepEqual(profilePriority(values, "workerPriority"), [{ legacy: "old" }]);
});

test("advisor classification cannot be combined with a worker or steer order", () => {
  const ref = { id: "p-1" };
  const current = { workerPriority: [], steerPriority: [], advisorPriority: [], prepare: [], agentProfilePriority: { workerPriority: [ref] } };
  const changed = editPriority("advisorPriority", ref, "add")(current);
  assert.match(validateFactorySettings(changed).join("\n"), /Advisor profiles cannot also be used/);
});

test("removing a priority row preserves sensitivity and adding appends", () => {
  const retired = { id: "retired" };
  const last = { id: "last" };
  const current = { agentProfilePriority: { workerPriority: [retired, last] }, sensitiveProfileIds: [retired.id] };
  const removed = editPriority("workerPriority", retired, "remove")(current);
  const added = editPriority("workerPriority", { id: "new" }, "add")(removed);
  assert.deepEqual(profilePriority(added, "workerPriority"), [last, { id: "new" }]);
  assert.deepEqual(added.sensitiveProfileIds, [retired.id]);
});
