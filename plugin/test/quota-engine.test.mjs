import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { antigravityUsage } from "../../dev/demo/provider-failures.mjs";

register("./ts-resolve-hooks.mjs", import.meta.url);

const { parseUsageReports } = await import("../server/core/quota.mjs");
const { resolveQuota } = await import("../shared/steer-state.ts");
const { quotaAdmission, activationQuotaAdmission } = await import("../server/steer-admission.ts");
const { quotaAvailableForCleanup } = await import("../server/cold-sweep.ts");
const { shapeQuotaView } = await import("../server/quota-rpc.ts");
const { resolveWorkerPick, workerListRows, workerModelLine } = await import("../server/core/models.mjs");
const { createZerosubStateCache, normalizeZerosubState, recordZerosubCooldown, withZerosubCooldowns } =
  await import("../server/core/zerosub.mjs");

const now = Date.parse("2026-12-09T12:00:00Z");
const iso = (ms) => new Date(ms).toISOString();
const sampledAt = now - 60_000;
const exhaustedPct = 90;
const config = {
  quota: { exhaustedPct },
  profiles: { sol: { provider: "codex", model: "sol" }, fallback: { provider: "claude", model: "sonnet" } },
  workers: { priority: ["sol", "fallback"] },
};
const catalog = [
  { provider: "codex", enabled: true, status: "ready", models: [{ id: "sol" }] },
  { provider: "claude", enabled: true, status: "ready", models: [{ id: "sonnet" }] },
];
const agent = { id: "steer", provider: "codex", model: "sol" };
const observed = (quota, zerosub = null) =>
  ({ config, zerosub, quota, quotaSampledAt: sampledAt, nowMs: now, workspaces: [], providers: catalog });

test("one quota policy drives worker, steer, cleanup and RPC with per-pool freshness", () => {
  for (const [entry, limited, known] of [
    [{ sessionPct: 99, resetsAt: iso(now - 10_000), weeklyPct: 15 }, false, true],
    [{ sessionPct: 10, weeklyPct: 99, weeklyResetAt: iso(now + 60_000) }, true, true],
    [{ sessionPct: 10, weeklyPct: 99, weeklyResetAt: iso(now - 60_000) }, false, true],
    [{ sessionPct: 99, sampledAt: iso(now - 21 * 60_000) }, false, false],
    [{ sessionPct: 99, sampledAt: null, limitUntil: iso(now + 60_000) }, true, false],
  ]) {
    const snapshot = { codex: entry };
    const options = { quotaSnapshot: snapshot, quotaSampledAt: sampledAt, now };
    const admission = quotaAdmission(agent, null, observed(snapshot));
    const pick = resolveWorkerPick(config, catalog, options);
    const face = resolveQuota({ ...options, nowMs: now, agentId: agent.id, pool: "codex", poolSampledAtMs: sampledAt, exhaustedPct });
    const quota = shapeQuotaView({ snapshot, sampledAt: iso(sampledAt), nowMs: now, config }).pools[0];
    assert.equal(pick.profile.name, limited ? "fallback" : "sol");
    assert.equal(admission.allowed, !limited);
    assert.equal(face.limited, limited);
    assert.equal(quota.state === "exhausted", limited);
    assert.equal(quotaAvailableForCleanup("codex", snapshot, { nowMs: now, sampledAt, exhaustedPct }),
      limited ? false : known ? true : null);
    assert.match(workerModelLine(config, { providers: catalog }, options), limited ? /claude\/sonnet/ : /codex\/sol/);
  }
});

test("the observed Gemini usage timeout does not erase a later hard provider failure", () => {
  const gemini = { ...agent, provider: "antigravity", model: "gemini-4-hydrogen" };
  const failedAt = "2030-01-01T10:01:00Z";
  const evidence = { quotaLimit: { at: failedAt, provider: gemini.provider, model: gemini.model } };
  const timeout = observed(parseUsageReports([antigravityUsage.timeout]));
  const before = { ...timeout, nowMs: Date.parse(failedAt) };
  assert.deepEqual(timeout.quota, {});
  assert.equal(quotaAdmission(gemini, null, before).confirmation, "unknown");
  assert.equal(quotaAdmission(gemini, null, before).allowed, true);
  assert.equal(quotaAdmission(gemini, evidence, before).allowed, false);
  assert.equal(quotaAdmission(gemini, evidence, before).reason, "provider limit");

  const available = parseUsageReports([antigravityUsage.available]);
  assert.equal(available.antigravity.sessionWindow, "5-hour");
  assert.equal(available.antigravity.weeklyPct, 1.03676);
  const known = { ...before, quota: available, nowMs: Date.parse(antigravityUsage.available.fetchedAt) };
  assert.equal(quotaAdmission(gemini, evidence, known).confirmation, null);
  assert.equal(quotaAdmission(gemini, evidence, known).allowed, true);
});

test("primary window metadata survives every quota projection", () => {
  const resetsAt = iso(now + 300 * 60_000);
  const zerosub = normalizeZerosubState({
    accounts: [{ id: "window-account", family: "codex", usage: { fetchedAt: iso(sampledAt), windows: [
      { id: "primary", label: "Primary", minutes: 300, usedPercent: 95, resetsAt },
    ] } }],
    agents: [{ agentId: agent.id, accountId: "window-account" }],
  }, { now });
  const expected = { id: "primary", label: "Primary", minutes: 300, usedPct: 95, resetsAt };
  assert.deepEqual(zerosub.accounts[0].windows[0], expected);
  const { rows } = resolveQuota({ nowMs: now, agentId: agent.id, zerosub, exhaustedPct });
  assert.deepEqual(rows[0], { ...expected, scope: "account", stale: false });
  // Shape the RPC with a fixed clock, like a host reading the same snapshot.
  assert.deepEqual(shapeQuotaView({ snapshot: null, sampledAt: null, nowMs: now, config, zerosub })
    .accounts[0].windows[0], { ...expected, stale: false });
});

test("proxy aliases share account eligibility and qualified models match bare catalog IDs", () => {
  const model = "anthropic/claude-opus-5-5";
  const proxyConfig = {
    profiles: { proxy: { provider: "claude-api", model } },
    workers: { priority: ["proxy"] },
  };
  const proxyCatalog = [{ provider: "claude-api", enabled: true, status: "ready", models: [{ id: "claude-opus-5-5" }] }];
  const zerosub = normalizeZerosubState({ accounts: [
    { id: "00-wrong-model", family: "auth2api", models: ["claude-sonnet-5-5"] },
    { id: "01-direct", family: "claude", auth: "subscription" },
    { id: "02-proxy", family: "claude", auth: "api", models: [{ id: "claude-opus-5-5", credentials: "unused" }] },
  ] }, { now });
  assert.deepEqual(zerosub.accounts[2].models, ["claude-opus-5-5"]);
  assert.equal(resolveWorkerPick(proxyConfig, proxyCatalog, { zerosub, now }).zerosubAccount, "02-proxy");
  const unavailable = resolveWorkerPick(proxyConfig, proxyCatalog, { zerosub: { accounts: zerosub.accounts.slice(0, 2) }, now });
  assert.match(unavailable.skipped[0].reason, /provider=claude-api, model=anthropic\/claude-opus-5-5, account=00-wrong-model/);
  const target = { ...agent, provider: "claude", model };
  const snapshot = observed(null, { ...zerosub, agentAccount: { [target.id]: "01-direct" } });
  const denied = quotaAdmission(target, null, snapshot);
  assert.equal(denied.allowed, false);
  assert.match(denied.reason, /provider=claude, model=anthropic\/claude-opus-5-5, account=01-direct/);
  assert.equal(activationQuotaAdmission(denied, "depleted").allowed, false);
});

test("provider sensitivity applies to all of its worker profiles in private or unknown scopes", () => {
  const protectedConfig = {
    profiles: { ...config.profiles, protected: { provider: "codex", model: "other", sensitive: true } },
    workers: config.workers,
  };
  for (const repoPublic of [false, null]) {
    const opts = { repoPublic };
    const pick = resolveWorkerPick(protectedConfig, catalog, opts);
    assert.equal(pick.profile.name, "fallback");
    assert.equal(workerListRows(protectedConfig, catalog, pick, opts)[0].startable, false);
    assert.match(workerModelLine(protectedConfig, { providers: catalog }, opts), /claude\/sonnet/);
  }
  const pick = resolveWorkerPick(protectedConfig, catalog, { repoPublic: true });
  assert.equal(pick.profile.name, "sol");
  assert.match(workerModelLine(protectedConfig, { providers: catalog }, { repoPublic: true }), /sanitized technical tasks/);
});

test("cache deduplicates reads, caches misses, expires and invalidates without late overwrite", async () => {
  let clock = 0;
  let loads = 0;
  const resolvers = [];
  const cache = createZerosubStateCache(() => {
    loads += 1;
    return new Promise((resolve) => resolvers.push(resolve));
  }, { now: () => clock });
  const first = cache.read("paseo", {});
  assert.equal(cache.read("paseo", {}), first);
  await Promise.resolve();
  assert.equal(loads, 1);
  resolvers.shift()(null);
  await first;
  assert.equal(await cache.read("paseo", {}), null);
  assert.equal(loads, 1);

  clock += 7000;
  const outdated = cache.read("paseo", {});
  await Promise.resolve();
  cache.invalidate("paseo");
  const replacement = cache.read("paseo", {});
  await Promise.resolve();
  resolvers.pop()("new");
  assert.equal(await replacement, "new");
  resolvers.pop()("old");
  assert.equal(await outdated, "old");
  assert.equal(await cache.read("paseo", {}), "new");
  assert.equal(loads, 3);
});

test("a local failure overlays unchanged ZeroSub readings for picks and delivery until cooldown expires", () => {
  const account = { id: "cooling-account", family: "codex" };
  const raw = { accounts: [account], agentAccount: { [agent.id]: account.id } };
  recordZerosubCooldown(account.id, now + 60_000);
  const zerosub = withZerosubCooldowns(raw, now);
  assert.equal(account.cooldownUntil, undefined);
  const admission = quotaAdmission(agent, null, observed(null, zerosub));
  assert.equal(admission.allowed, false);
  assert.equal(admission.reason, "account cooldown");
  assert.equal(activationQuotaAdmission(admission, "depleted").allowed, false);
  assert.equal(resolveWorkerPick(config, catalog, { now, zerosub }).profile.name, "fallback");
  assert.equal(resolveWorkerPick(config, catalog, { now: now + 60_000, zerosub: withZerosubCooldowns(raw, now + 60_000) }).profile.name, "sol");
});

test("classifyProfileFailure catches Claude model mismatch, auth, and rate limits", async () => {
  const { classifyProfileFailure } = await import("../server/core/quota.mjs");
  const claudeModelErr = "Error during compaction: There's an issue with the selected model (anthropic/claude-opus-5-5). It may not exist or you may not have access to it. Run --model to pick a different model.";
  assert.equal(classifyProfileFailure(claudeModelErr), "model");
  assert.equal(classifyProfileFailure("HTTP 400 Bad Request: invalid model"), "model");
  assert.equal(classifyProfileFailure("401 Unauthorized: invalid API key"), "auth");
  assert.equal(classifyProfileFailure("You've hit your 5-hour limit"), "limit");
  assert.equal(classifyProfileFailure("429 Too Many Requests"), "limit");
});

test("failed /compact with model error blocks follow-up delivery and preserves account health", async () => {
  const { scanCleanupEvidence } = await import("../shared/idle-cleanup.ts");
  const { decideTurnUpdate } = await import("../shared/auto-checkpoint.ts");
  const { handleTurnAfter } = await import("../server/turn-hook.ts");
  const { AGENTS_KEY } = await import("../server/core/agent-state.mjs");
  const { METADATA_KEY } = await import("../server/core/paseo.mjs");
  const { PROFILE_HEALTH_KEY } = await import("../server/core/quota.mjs");
  const { RESUME_PENDING_REASON } = await import("../shared/idle-cleanup.ts");

  const compactionErrText = "Error during compaction: There's an issue with the selected model (anthropic/claude-opus-5-5). It may not exist or you may not have access to it. Run --model to pick a different model.";
  const timelineEntries = [
    { turnId: "t-compact", item: { type: "user_message", clientMessageId: "msg-compact", text: "/compact Keep: task." } },
    { turnId: "t-compact", item: { type: "compaction", status: "completed", text: "[Compacted]" } },
    { turnId: "t-compact", item: { type: "assistant_message", text: compactionErrText } },
  ];
  const scan = scanCleanupEvidence(timelineEntries);
  assert.equal(scan.compactionSeen, true);
  assert.equal(scan.markerSeen, true);
  assert.equal(scan.compactionError, compactionErrText);

  const decision = decideTurnUpdate({
    agentId: "steer-e",
    slot: "E",
    role: "steer",
    activeSteer: "A",
    archived: false,
    turnId: "t-compact",
    outcome: "completed",
    error: null,
    block: null,
    lastAnswer: compactionErrText,
    turnUserText: "/compact Keep: task.",
    git: null,
    contextTokens: 1000,
    epoch: 1,
    checkpoint: null,
    previous: { pendingAction: { kind: "compact", at: iso(now - 5_000), messageId: "msg-compact", reason: RESUME_PENDING_REASON } },
    effect: { sessionChanged: null, ...scan },
    now: iso(now),
  });
  assert.equal(decision.effectFailed, true);
  assert.equal(decision.entryUpdate?.actionVerified, null);
  assert.match(decision.entryUpdate?.lastActionFailed?.error ?? "", /Error during compaction:/);

  const workspaceMeta = {
    [METADATA_KEY]: { scope: { id: "example/repo", kind: "github" }, repo: "example/repo", activeSteer: "A", epoch: 1 },
    [AGENTS_KEY]: {
      "steer-e": {
        action: {
          kind: "deliver", wakeId: "wake-1", renewal: "send", phase: "cleaning", queuedAt: iso(now - 5_000),
          epoch: 1, note: "hub escalation",
          cleanup: { kind: "compact", at: iso(now - 5_000), messageId: "msg-compact", reason: RESUME_PENDING_REASON },
        },
      },
    },
  };
  let delivered = 0;
  const steerAgent = {
    id: "steer-e", workspaceId: "ws-main", title: "Steer E", provider: "claude-api", model: "anthropic/claude-opus-5-5",
    status: "idle", labels: { "wsf.role": "steer", "wsf.scope": "example/repo", "wsf.slot": "E" },
  };
  const paseo = {
    projects: { list: async () => ({ projects: [] }) },
    agents: {
      list: async () => ({ entries: [{ agent: steerAgent }] }),
      ref: () => ({
        refresh: async () => ({ agent: steerAgent }),
        timeline: { refetch: async () => ({ entries: timelineEntries, hasOlder: false }) },
      }),
    },
    workspaces: {
      list: async () => ({ entries: [{ id: "ws-main", metadata: workspaceMeta }] }),
      ref: () => ({
        refresh: async () => ({ id: "ws-main", metadata: workspaceMeta }),
        setMetadata: async (patch) => Object.assign(workspaceMeta, patch),
      }),
    },
    providers: { snapshot: async () => ({ entries: [] }) },
  };
  const directAccount = { id: "claude-direct-ok", family: "claude", auth: "subscription" };
  const zerosub = { accounts: [directAccount], agentAccount: { "steer-e": directAccount.id }, pending: {} };

  await handleTurnAfter(
    { agentId: "steer-e", turnId: "t-compact", outcome: { kind: "completed" }, agent: steerAgent },
    { paseo },
    {
      now: () => iso(now),
      lock: async (_name, fn) => fn({ verify() {} }),
      getConfig: async () => ({ profiles: {
        broken: { provider: "claude-api", model: "anthropic/claude-opus-5-5" },
        healthy: { provider: "claude-api", model: "claude-opus-5-5" },
      } }),
      zerosub,
      delivery: { finishSteerDelivery: async () => { delivered += 1; } },
    },
  );
  assert.equal(delivered, 0, "queued follow-up brief must not be sent after a failed /compact");
  const saved = workspaceMeta[AGENTS_KEY]["steer-e"];
  assert.equal(saved.action.phase, "blocked");
  assert.equal(saved.routeFailure?.kind, "model");
  assert.equal(saved.routeFailure?.model, "anthropic/claude-opus-5-5");
  // Exact-model profile health: broken gateway-prefixed profile is marked, healthy bare profile is untouched.
  assert.equal(workspaceMeta[PROFILE_HEALTH_KEY]?.broken?.class, "model");
  assert.equal(workspaceMeta[PROFILE_HEALTH_KEY]?.healthy, undefined);
  // A model mismatch must NOT place a cooldown on the healthy underlying account.
  assert.equal(withZerosubCooldowns(zerosub, now).accounts[0].cooldownUntil, undefined);
});

test("steerRouteFailure blocks broken model/auth routes and clears on model fix, account change, or completed turn", async () => {
  const { steerRouteFailure } = await import("../server/steer-admission.ts");
  const brokenSteer = { id: "steer-e", provider: "claude-api", model: "anthropic/claude-opus-5-5" };
  const entry = {
    outcome: "completed",
    lastTurnEndedAt: iso(now),
    lastActionFailed: { at: iso(now), error: "Error during compaction: issue with the selected model" },
    routeFailure: { at: iso(now), kind: "model", provider: "claude-api", model: "anthropic/claude-opus-5-5", accountId: "acc-1" },
  };
  assert.equal(steerRouteFailure(brokenSteer, entry, "acc-1"), "model");
  const denied = quotaAdmission(brokenSteer, entry, observed(null, { accounts: [{ id: "acc-1", family: "claude-api" }], agentAccount: { "steer-e": "acc-1" } }));
  assert.equal(denied.allowed, false);
  assert.match(denied.reason, /model failed \(provider=claude-api, model=anthropic\/claude-opus-5-5, account=acc-1\)/);

  // Stripping the broken gateway prefix is a real model change and must clear the block.
  assert.equal(steerRouteFailure({ ...brokenSteer, model: "claude-opus-5-5" }, entry, "acc-1"), null);
  // Moving to another account clears the block.
  assert.equal(steerRouteFailure(brokenSteer, entry, "acc-2"), null);
  // A later successful normal turn sets routeFailure: null and must stay clear even with an older lastActionFailed.
  assert.equal(steerRouteFailure(brokenSteer, { ...entry, routeFailure: null, lastTurnEndedAt: iso(now + 60_000) }, "acc-1"), null);
});

test("isolatedSteerEnv and daemonHome/daemonPasswordPath handle isolated ZeroSub homes safely", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { isolatedSteerEnv } = await import("../server/core/role-prompts.mjs");
  const { daemonHome, daemonPasswordPath } = await import("../server/core/runtime.mjs");

  const root = mkdtempSync(join(tmpdir(), "wsf-isolated-home-"));
  try {
    const host = join(root, "host");
    const isolated = join(root, "isolated");
    mkdirSync(join(host, ".config", "gh"), { recursive: true });
    mkdirSync(join(host, ".paseo"), { recursive: true });
    mkdirSync(isolated, { recursive: true });
    writeFileSync(join(host, ".gitconfig"), "[user]\nname = Test\n");
    writeFileSync(join(host, ".paseo", "config.json"), "{}");
    writeFileSync(join(host, ".paseo", "pw"), "secret");

    assert.deepEqual(isolatedSteerEnv({ HOME: isolated }, { host, sensitive: false }), {
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_GLOBAL: join(host, ".gitconfig"),
      GH_CONFIG_DIR: join(host, ".config", "gh"),
    });
    assert.deepEqual(isolatedSteerEnv({ HOME: isolated }, { host, sensitive: true }), {});
    assert.deepEqual(isolatedSteerEnv({ HOME: host }, { host, sensitive: false }), {});
    assert.equal(daemonHome({ home: isolated, fallback: host, override: "" }), join(host, ".paseo"));
    assert.equal(daemonPasswordPath("~/.paseo/pw", { home: isolated, fallback: host }), join(host, ".paseo", "pw"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
