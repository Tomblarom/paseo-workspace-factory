import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./ts-resolve-hooks.mjs", import.meta.url);

// Shared modules import each other through `.js` specifiers, so
// they must load dynamically after the resolve hook is registered.
const {
  validateFactorySettings,
  configFromSettings,
} = await import("../shared/settings-validate.ts");

const { CLEANUP_DEFAULTS } = await import("../shared/idle-cleanup.ts");

function validSettings() {
  return {
    profiles: {
      "factory-default": { provider: "codex", model: "gpt-6.2-sol", thinking: "high", mode: "full-access" },
      spare: { provider: "codex", model: "gpt-6.2-sol", thinking: null, mode: null },
    },
    slots: { A: "factory-default", B: "spare" },
    prepare: ["A", "B"],
    initialActive: "A",
    workerPriority: ["spare"],
  };
}

test("validateFactorySettings accepts a complete document", () => {
  assert.deepEqual(validateFactorySettings(validSettings()), []);
  assert.deepEqual(
    validateFactorySettings({
      profiles: { d: { provider: "p", model: "m", thinking: null, mode: null } },
      slots: { A: "d" },
      prepare: ["A"],
      initialActive: "A",
      workerPriority: ["d"],
    }),
    [],
  );
});

test("validateFactorySettings reports structural problems", () => {
  assert.match(JSON.stringify(validateFactorySettings(null)), /object/);
  const empty = validSettings();
  empty.profiles = {};
  assert.match(JSON.stringify(validateFactorySettings(empty)), /unknown profile/);

  const badSlot = validSettings();
  badSlot.slots = { ab: "factory-default" };
  assert.match(JSON.stringify(validateFactorySettings(badSlot)), /single capital letter/);

  const badRef = validSettings();
  badRef.slots = { A: "missing" };
  assert.match(JSON.stringify(validateFactorySettings(badRef)), /unknown profile/);

  const badWorker = validSettings();
  badWorker.workerPriority = ["missing"];
  assert.match(JSON.stringify(validateFactorySettings(badWorker)), /workerPriority/);

  const badProfile = validSettings();
  badProfile.profiles["factory-default"] = { provider: "", model: "m", thinking: null, mode: null };
  assert.match(JSON.stringify(validateFactorySettings(badProfile)), /provider is required/);

  const badThinking = validSettings();
  badThinking.profiles["factory-default"] = { provider: "p", model: "m", thinking: 42, mode: null };
  assert.match(JSON.stringify(validateFactorySettings(badThinking)), /thinking must be a string or null/);
});

test("configFromSettings builds the effective config from settings only", () => {
  const settings = {
    ...validSettings(),
    githubOwner: "octocat",
    checkoutRoot: "/tmp/x",
    quota: { exhaustedPct: 95, warnPct: 75 },
  };
  const snapshot = JSON.parse(JSON.stringify(settings));
  const config = configFromSettings(settings);
  assert.deepEqual(settings, snapshot);
  assert.equal(config.version, 1);
  assert.deepEqual(config.github, { owner: "octocat", cloneProtocol: "https", upstreamRemote: "upstream" });
  assert.equal(config.checkoutRoot, "/tmp/x");
  assert.equal(config.workspaceTitle, "Main");
  assert.equal(config.profiles["factory-default"].provider, "codex");
  assert.deepEqual(config.steers.slots, { A: "factory-default", B: "spare" });
  assert.equal(config.workers.defaultProfile, "spare");
  assert.deepEqual(config.workers.priority, ["spare"]);
  assert.deepEqual(config.quota, { exhaustedPct: 95, warnPct: 75 });
});

test("quota settings default to warn 93 and exhausted 95", async () => {
  const { schema } = (await import("../shared/settings.ts")).factoryConfigSettings;
  assert.deepEqual(schema.parse({}).quota, { exhaustedPct: 95, warnPct: 93 });
  assert.deepEqual(schema.parse({ quota: {} }).quota, { exhaustedPct: 95, warnPct: 93 });
  assert.deepEqual(schema.parse({ quota: { warnPct: 75, exhaustedPct: 90 } }).quota, { exhaustedPct: 90, warnPct: 75 });
});

test("the cleanup settings schema accepts defaults and rejects each invalid field", async () => {
  const { schema } = (await import("../shared/settings.ts")).factoryCleanupSettings;
  assert.deepEqual(schema.parse({}), CLEANUP_DEFAULTS);
  assert.equal(schema.parse({ mode: "clear", clearAcknowledged: true }).clearAcknowledged, true);
  assert.equal(schema.safeParse(null).success, false);
  const bad = {
    ...CLEANUP_DEFAULTS,
    mode: "fresh",
    profile: "turbo",
    idleMinutes: 2,
    minContextTokens: 10,
    providers: [],
    roles: ["advisor"],
    clearAcknowledged: 1,
    rewindFresh: "yes",
    dailyCap: 0,
  };
  const result = schema.safeParse(bad);
  assert.equal(result.success, false);
  assert.deepEqual(result.error.issues.map(({ path }) => path[0]).sort(), [
    "clearAcknowledged", "dailyCap", "idleMinutes", "minContextTokens", "mode", "profile", "providers", "rewindFresh", "roles",
  ]);
});

test("factory-cleanup v1 -> v2 drops compactAtMinutes and defaults the profile", async () => {
  const { factoryCleanupSettings, migrateFactoryCleanup } = await import("../shared/settings.ts");
  assert.equal(factoryCleanupSettings.version, 2);
  const v1 = { ...CLEANUP_DEFAULTS, compactAtMinutes: 50 };
  delete v1.profile;
  const migrated = migrateFactoryCleanup(v1, 1);
  assert.equal("compactAtMinutes" in migrated, false);
  assert.equal(migrated.mode, v1.mode);
  const parsed = factoryCleanupSettings.schema.parse(migrated);
  assert.equal(parsed.profile, "balanced");
  assert.deepEqual(factoryCleanupSettings.schema.parse({}), { ...CLEANUP_DEFAULTS });
  assert.equal(migrateFactoryCleanup({ a: 1 }, 2).a, 1);
});

test("the cleanup settings schema preserves explicit rewindFresh and defaults old documents to off", async () => {
  const { factoryCleanupSettings } = await import("../shared/settings.ts");
  assert.equal(CLEANUP_DEFAULTS.rewindFresh, false);
  assert.equal(factoryCleanupSettings.schema.parse({ rewindFresh: true }).rewindFresh, true);
  assert.equal(factoryCleanupSettings.schema.parse({}).rewindFresh, false);
  // Stored v2 documents without the new key parse with the default.
  const stored = { ...CLEANUP_DEFAULTS };
  delete stored.rewindFresh;
  assert.equal(factoryCleanupSettings.schema.parse(stored).rewindFresh, false);
});

test("removed settings keys are ignored silently (old installs)", async () => {
  const { factoryCleanupSettings, factoryConfigSettings } = await import("../shared/settings.ts");
  // Old factory-config documents with the removed quotaSampleMinutes copy.
  const oldConfig = { ...validSettings(), quota: { exhaustedPct: 95, warnPct: 75 }, quotaSampleMinutes: 10 };
  assert.deepEqual(validateFactorySettings(oldConfig), []);
  const parsedConfig = factoryConfigSettings.schema.parse(oldConfig);
  assert.equal("quotaSampleMinutes" in parsedConfig, false);
  // Old factory-cleanup documents with the removed seedAfterClear key.
  const oldCleanup = { ...CLEANUP_DEFAULTS, seedAfterClear: true };
  const parsedCleanup = factoryCleanupSettings.schema.parse(oldCleanup);
  assert.equal("seedAfterClear" in parsedCleanup, false);
});
