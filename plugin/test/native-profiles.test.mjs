import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
register("./ts-resolve-hooks.mjs", import.meta.url);

const { factoryConfigSettings, migrateFactoryConfig } = await import("../shared/settings.ts");
const { createConfigLoader } = await import("../server/config.ts");
const { profileKey, profileLabel } = await import("../server/core/profile-reference.mjs");
const { resolveWorkerPick, resolveProfile, resolveSteerAdd } = await import("../server/core/models.mjs");

const host = { githubOwner: "example", checkoutRoot: "/checkout" };
const legacy = {
  ...host,
  profiles: Object.fromEntries(Array.from({ length: 9 }, (_, i) => [
    `preset-${i}`, { provider: i === 8 ? "muse" : "example", model: `model-${i}`, advisor: false, sensitive: i === 8 },
  ])),
  slots: { A: "preset-0", B: "preset-1", C: "preset-2", E: "preset-3", F: "preset-4", G: "preset-8" },
  prepare: ["A", "B"],
  initialActive: "A",
  steerPriority: ["preset-0", "preset-1", "preset-2", "preset-3"],
  workerPriority: ["preset-4", "preset-5", "preset-6", "preset-7"],
  advisorPriority: [],
};

const models = Array.from({ length: 9 }, (_, i) => ({ id: `model-${i}` }));
const catalog = ["example", "muse"].map((provider) => ({ provider, enabled: true, status: "ready", models, modes: [] }));
const preset = (id, name, model = "model-0") => ({ id, name, provider: "example", model });

function loader(values, readNative = () => []) {
  return createConfigLoader({ read: async () => ({ status: "ready", values }) }, undefined, {
    config: { get: async () => ({ config: { agentProfiles: readNative() } }) },
  });
}

test("v4 migration preserves the nine legacy profiles, six slot presets and the existing role orders", async () => {
  const values = factoryConfigSettings.schema.parse(migrateFactoryConfig(legacy, 4));
  const config = await loader(values).loadEffectiveConfig();
  assert.equal(Object.keys(config.profiles).length, 9);
  assert.deepEqual(config.steers.slots, legacy.slots);
  assert.deepEqual(config.steers.priority, legacy.steerPriority);
  assert.deepEqual(config.workers.priority, legacy.workerPriority);
  assert.deepEqual(config.advisors.priority, []);
  assert.equal(resolveWorkerPick(config, catalog).profile.name, "preset-4");
  assert.equal(resolveSteerAdd(config, catalog, { slot: "E" }).profile.name, "preset-0");
  assert.equal(config.profiles["preset-8"].sensitive, true);
  assert.equal(profileKey(config, "legacy:preset-4"), "preset-4");
});

test("native IDs follow renames and skip incomplete or deleted profiles without matching a legacy name", async () => {
  const values = factoryConfigSettings.schema.parse({
    ...legacy,
    agentProfilePriority: { workerPriority: [{ id: "p-1" }, { id: "incomplete" }, { id: "p-2" }] },
  });
  let profiles = [preset("p-1", "preset-4"), { id: "incomplete", name: "Draft", provider: "example" }, preset("p-2", "Reserve")];
  const configLoader = loader(values, () => profiles);
  const first = await configLoader.loadEffectiveConfig();
  const id = profileKey(first, "p-1");
  assert.equal(profileKey(first, "preset-4"), id);
  assert.equal(resolveWorkerPick(first, catalog).profile.nativeId, "p-1");
  profiles[0] = preset("p-1", "Renamed");
  const renamed = await configLoader.loadEffectiveConfig();
  assert.equal(profileKey(renamed, "Renamed"), id);
  assert.equal(profileLabel(renamed, id), "Renamed");
  assert.equal(resolveWorkerPick(renamed, catalog).profile.nativeId, "p-1");
  profiles = profiles.slice(1);
  const deleted = await configLoader.loadEffectiveConfig();
  assert.equal(profileKey(deleted, "p-1"), id);
  assert.throws(() => profileKey(deleted, "preset-4"), /Unknown Paseo profile/);
  const result = resolveWorkerPick(deleted, catalog);
  assert.equal(result.profile.nativeId, "p-2");
  assert.deepEqual(result.skipped.map(({ name }) => name), [id, profileKey(deleted, "incomplete")]);
  assert.match(result.skipped[0].reason, /Deleted or missing/);
  assert.match(result.skipped[1].reason, /Incomplete Paseo profile/);
});

test("native Muse defaults to sensitive and explicit markers protect other native profiles", async () => {
  const values = factoryConfigSettings.schema.parse({ ...host, sensitiveProfileIds: ["marked"] });
  const native = [{ ...preset("muse", "Public tasks"), provider: "muse" }, preset("marked", "Marked")];
  const config = await loader(values, () => native).loadEffectiveConfig();
  for (const id of ["muse", "marked"]) {
    const key = profileKey(config, id);
    for (const role of ["worker", "steer"]) {
      for (const repoPublic of [null, false, true]) {
        const result = resolveProfile(config, catalog, [key], { role, repoPublic });
        assert.equal(Boolean(result.profile), Boolean(repoPublic));
        if (!repoPublic) assert.match(result.skipped[0].reason, /sensitive profile/);
      }
    }
  }
  assert.throws(() => profileKey({ ...config, profileNames: { [profileKey(config, "marked")]: "Duplicate", [profileKey(config, "muse")]: "Duplicate" } }, "Duplicate"), /use the profile ID/);
});

test("an incomplete marked Paseo profile still blocks private brief delivery", async () => {
  const values = factoryConfigSettings.schema.parse({ ...legacy, sensitiveProfileIds: ["marked"] });
  const marked = { id: "marked", name: "Restricted draft", provider: "example" };
  const configLoader = loader(values, () => [marked]);
  const { readPrivacyAdmission } = await import("../server/steer-admission.ts");
  const decision = await readPrivacyAdmission({ provider: "example", model: "model-0" }, {
    getConfig: configLoader.loadEffectiveConfig, getScopePublic: async () => false,
  });
  assert.equal(decision.allowed, false);
  assert.match(decision.reason, /sensitive runtime.*private/);
});

test("an incomplete marked Paseo profile protects other worker profiles of its provider", async () => {
  const values = factoryConfigSettings.schema.parse({ ...legacy, sensitiveProfileIds: ["marked"] });
  const config = await loader(values, () => [{ id: "marked", name: "Restricted draft", provider: "example" }]).loadEffectiveConfig();
  const result = resolveWorkerPick(config, catalog, { repoPublic: false });
  assert.equal(result.profile, null);
  assert.match(result.skipped[0].reason, /sensitive profile/);
});

test("steer add cannot bypass a native provider sensitivity marker via an explicit legacy profile", async () => {
  const values = factoryConfigSettings.schema.parse({ ...legacy, sensitiveProfileIds: ["marked"] });
  const config = await loader(values, () => [preset("marked", "Restricted")]).loadEffectiveConfig();
  const { planSteerAdd } = await import("../server/core/steer-add.mjs");
  const plan = planSteerAdd(config, catalog, [], { slot: "A", profile: "legacy:preset-0", repoPublic: false });
  assert.equal(plan.op, null);
  assert.match(plan.skipped[0].reason, /sensitive profile/);
});

test("a profile catalog outage does not waive configured sensitivity while provider evidence is unknown", async () => {
  const values = factoryConfigSettings.schema.parse({ ...legacy, sensitiveProfileIds: ["marked"] });
  const config = await loader(values, () => { throw new Error("unavailable"); }).loadEffectiveConfig();
  const result = resolveWorkerPick(config, catalog, { repoPublic: false });
  assert.equal(result.profile, null);
  assert.match(result.skipped[0].reason, /sensitive profile/);
});

test("profile settings offer retry after an error without linking to host settings", () => {
  const source = readFileSync(new URL("../client/settings-profiles.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(source, /ExternalLink|Choose your host/);
  assert.match(source, /catalog.isError \|\| providers.isError[^]*?Retry loading profiles/);
});
