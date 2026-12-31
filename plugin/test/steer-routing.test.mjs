import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
register("./ts-resolve-hooks.mjs", import.meta.url);
const { decideSteerDelivery, managedSteerRouteCandidate, noSuitableSteerPolicy, readRoutingSnapshot, steerRouteCandidate, planSteerRoutes } = await import("../server/steer-routing.ts");
const { quotaAdmission, steerQuotaAdmission, readPrivacyAdmission } = await import("../server/steer-admission.ts");
const { AGENTS_KEY } = await import("../server/core/agent-state.mjs");
const { LABEL, METADATA_KEY } = await import("../server/core/paseo.mjs");
const { CONTINUED_FROM_LABEL } = await import("../server/core/zerosub.mjs");
const { hasActiveAgentWork } = await import("../server/agent-context.ts");

const NOW = Date.parse("2026-11-26T17:00:00Z");
const agent = { id: "a", provider: "claude", model: "m" };
const account = (id, usedPct) => ({ id, family: "claude", sampledAt: new Date(NOW).toISOString(),
  windows: [{ id: "5h", usedPct, resetsAt: new Date(NOW + 3600_000).toISOString() }] });

const creationInput = () => ({
  state: null, cycleKey: "scope:3", now: NOW, steers: [], eligibleLiveSteerIds: [],
  create: { keyScope: "owner/repo", repo: "owner/repo", scopeId: "owner/repo", slot: "C", workspaceId: "ws",
    profile: { provider: "codex", model: "m" }, metadata: {}, keyParts: ["ws", "e3"] },
});

test("the comparator ranks all five executable routes on their evidence", async () => {
  const standby = { ...agent, id: "b" };
  const snapshot = await readRoutingSnapshot({
    getConfig: async () => ({ routing: { noSuitableSteer: "create" } }),
    zerosub: { accounts: [account("limited", 100), account("open", 20)], agentAccount: { a: "limited", b: "open" }, pending: {} },
    now: () => new Date(NOW).toISOString(),
  }, []);
  const option = managedSteerRouteCandidate(snapshot, creationInput(), 4);
  assert.equal(option.candidate.id, option.decision.state.idempotencyKey);
  const current = { ...agent, id: "current" };
  const destination = quotaAdmission(standby, {}, snapshot);
  const candidates = [
    steerRouteCandidate({ agent: current, entry: {}, snapshot, preferenceRank: 3, evidence: { uncachedInputTokens: 300 } }),
    steerRouteCandidate({ agent: standby, entry: {}, snapshot, kind: "handover", preferenceRank: 1, evidence: { uncachedInputTokens: 200 } }),
    steerRouteCandidate({ agent, entry: {}, snapshot, kind: "move", preferenceRank: 2,
      move: { supported: true, eligible: true, admission: destination }, evidence: { uncachedInputTokens: 100, preparationTurns: 1 } }),
    steerRouteCandidate({ agent: current, entry: {}, snapshot, kind: "renewal", preferenceRank: 0,
      renewal: { supported: true, eligible: true, preparation: "rewind" }, evidence: { uncachedInputTokens: 400 } }),
    option.candidate,
  ];
  assert.equal(quotaAdmission(agent, {}, snapshot).allowed, false);
  assert.deepEqual(planSteerRoutes(snapshot, candidates).ranked.map(({ kind }) => kind),
    ["move", "handover", "continue", "renewal", "create"]);
  for (const [strategy, kind] of [["balanced", "handover"], ["preference", "renewal"]]) {
    snapshot.config.routing.strategy = strategy;
    assert.equal(planSteerRoutes(snapshot, candidates).selected.kind, kind);
  }
  assert.equal(planSteerRoutes(snapshot, [option.candidate]).selected.kind, "create");
});

test("native routes require positive capability and eligibility evidence, plus quota on the execution account", async () => {
  const snapshot = await readRoutingSnapshot({ zerosub: { accounts: [account("limited", 100), account("ready", 10)],
    agentAccount: { a: "limited", open: "ready" } },
    now: () => new Date(NOW).toISOString() }, []);
  const target = { ...agent, id: "open" };
  const args = { agent: target, entry: {}, snapshot, row: { warmth: "cold" } };
  assert.equal(steerRouteCandidate(args).kind, "continue");
  const admission = quotaAdmission(target, {}, snapshot);
  for (const kind of ["move", "renewal"]) {
    const evidence = { admission, preparation: "rewind" };
    const make = (native) => steerRouteCandidate({ ...args, kind, [kind]: native });
    assert.equal(make().eligible, false);
    assert.equal(make({ ...evidence, supported: false, eligible: true }).eligible, false);
    assert.equal(make({ ...evidence, supported: true, eligible: false }).eligible, false);
    assert.equal(make({ ...evidence, supported: true, eligible: true }).eligible, true);
  }
  const depleted = steerRouteCandidate({ ...args, agent, kind: "renewal", renewal: { supported: true, eligible: true, preparation: "rewind" } });
  assert.equal(depleted.eligible, false);
  assert.equal(depleted.reason, "quota exhausted");
  const move = steerRouteCandidate({ ...args, kind: "move", move: { supported: true, eligible: true, admission: depleted.admission } });
  assert.equal(move.eligible, false);
  assert.equal(steerRouteCandidate({ ...args, kind: "move",
    move: { supported: true, eligible: true, admission: { ...admission, accountId: null } } }).eligible, false);
});

test("only create policy can reserve a comparator candidate, and reuse or reconciliation takes precedence", async () => {
  const snapshot = await readRoutingSnapshot({}, []);
  assert.equal(noSuitableSteerPolicy(snapshot.config), "wait");
  for (const policy of ["wait", "stay", "create"]) {
    snapshot.config = { routing: { noSuitableSteer: policy } };
    assert.equal(noSuitableSteerPolicy(snapshot.config), policy);
    assert.equal(!!managedSteerRouteCandidate(snapshot, creationInput())?.candidate, policy === "create");
  }
  const input = creationInput();
  const reusable = { ...agent, title: "Steer B", status: "idle" };
  const reused = managedSteerRouteCandidate(snapshot, { ...input, steers: [reusable], eligibleLiveSteerIds: [agent.id] });
  assert.equal(reused.decision.action, "reuse");
  assert.equal(reused.candidate, null);

  const { decision: { state } } = managedSteerRouteCandidate(snapshot, input);
  const pending = managedSteerRouteCandidate(snapshot, { ...input, state, steers: [reusable], eligibleLiveSteerIds: [agent.id] });
  assert.equal(pending.decision.action, "reconcile");
  assert.equal(pending.decision.state.idempotencyKey, state.idempotencyKey);
  assert.equal(pending.candidate, null);
});

test("automatic delivery keeps the chat even when cold, large, or recovering", () => {
  for (const provider of ["claude", "claude-api", "codex", "unknown"]) {
    for (const context of [{ warmth: "cold" }, { warmth: "warm", large: true }, { recovery: true }, { warmth: "warm", retry: true }]) {
      assert.equal(decideSteerDelivery({ provider, ...context, settings: null, keepChatHistory: true }), "send");
    }
  }
  const context = { warmth: "cold", settings: null };
  assert.equal(decideSteerDelivery({ ...context, provider: "claude", manual: true, keepChatHistory: true }), "clear");
  // "messages" allows only a reset that leaves the messages in the tab.
  assert.equal(decideSteerDelivery({ ...context, provider: "claude", keepChatHistory: "messages" }), "clear");
  for (const provider of ["codex", "agy", "copilot"]) {
    assert.equal(decideSteerDelivery({ ...context, provider, keepChatHistory: "messages" }), "send");
  }
  assert.equal(decideSteerDelivery({ ...context, provider: "claude-api", keepChatHistory: false }), "clear");
  assert.equal(decideSteerDelivery({ ...context, provider: "codex", keepChatHistory: false }), "rewind");
});

test("one live observation supplies config, account quota and preparation to all candidates", async () => {
  const calls = { config: 0, zerosub: 0, cleanup: 0, resume: 0, history: 0 };
  const config = { quota: { exhaustedPct: 90 } };
  const zerosub = { accounts: [account("source", 95), account("other", 20)], agentAccount: { a: "source", b: "other" }, pending: {} };
  const read = await readRoutingSnapshot({
    getConfig: async () => { calls.config++; return config; },
    getZerosub: async () => { calls.zerosub++; return zerosub; },
    getCleanupSettings: async () => { calls.cleanup++; return null; },
    getResumeSettings: async () => { calls.resume++; return null; },
    keepChatHistory: async () => { calls.history++; return false; },
    now: () => new Date(NOW).toISOString(),
  }, []);
  // Later mutable supplier values cannot alter an existing decision snapshot.
  config.quota.exhaustedPct = 100;
  zerosub.accounts[0].windows[0].usedPct = 0;
  const candidates = [
    steerRouteCandidate({ agent, entry: {}, snapshot: read, row: { warmth: "warm" } }),
    steerRouteCandidate({ agent: { ...agent, id: "b" }, entry: {}, snapshot: read, kind: "handover", row: { warmth: "cold" } }),
  ];
  const plan = planSteerRoutes(read, candidates);
  assert.equal(plan.selected.agentId, "b");
  assert.equal(plan.selected.preparation, "clear");
  assert.equal(plan.excluded[0].reason, "quota exhausted");
  assert.deepEqual(calls, { config: 1, zerosub: 1, cleanup: 1, resume: 1, history: 1 });
});

test("a hard limit recorded in another workspace is shared by every candidate on that account/model", async () => {
  const workspaces = [{ metadata: { [AGENTS_KEY]: { old: {
    quotaLimit: { provider: "claude", model: "m", accountId: "source", at: new Date(NOW).toISOString() },
  } } } }];
  const snapshot = await readRoutingSnapshot({
    zerosub: { accounts: [account("source", 10)], agentAccount: { a: "source" }, pending: {} },
    now: () => new Date(NOW).toISOString(),
  }, workspaces);
  assert.equal(quotaAdmission(agent, {}, snapshot).reason, "provider limit");
  assert.equal(quotaAdmission({ ...agent, model: "different" }, {}, snapshot).allowed, true);
});

test("a bound account without usable telemetry never inherits or clears a limit from the provider pool", async () => {
  const snapshot = await readRoutingSnapshot({
    zerosub: { accounts: [], agentAccount: { a: "api" }, pending: {} },
    now: () => new Date(NOW).toISOString(),
  }, []);
  snapshot.quota = { claude: { sessionPct: 10, weeklyPct: 100 } };
  snapshot.quotaSampledAt = NOW;
  const prior = { quotaLimit: { provider: "claude", model: "m", at: new Date(NOW - 60000).toISOString() } };
  for (const accounts of [[], [{ id: "api", family: "claude", auth: "api", status: "ready", windows: [] }],
    [{ ...account("api", 99), sampledAt: new Date(NOW - 3600000).toISOString() }]]) {
    snapshot.zerosub.accounts = accounts;
    const admission = quotaAdmission(agent, {}, snapshot);
    assert.equal(admission.allowed, true);
    assert.equal(admission.accountId, "api");
    assert.equal(quotaAdmission({ ...agent, id: "unbound" }, {}, snapshot).reason, "quota exhausted");
    assert.equal(quotaAdmission(agent, { quotaLimit: { ...prior.quotaLimit, accountId: "sibling" } }, snapshot).allowed, true);
  }
  snapshot.quota.claude.weeklyPct = 10;
  assert.equal(quotaAdmission(agent, prior, snapshot).reason, "provider limit");
  snapshot.zerosub.accounts = [account("api", 99)];
  assert.equal(quotaAdmission(agent, {}, snapshot).reason, "quota exhausted");
});

test("a same-route success supersedes older inferred limits while current limit evidence still holds", async () => {
  const limit = { accountId: "api", provider: "claude", model: "m", at: new Date(NOW - 120000).toISOString(), resetAt: null };
  const snapshot = await readRoutingSnapshot({
    zerosub: { accounts: [{ id: "api", family: "claude", status: "ready", auth: "api", windows: [] }], agentAccount: { a: "api" }, pending: {} },
    now: () => new Date(NOW).toISOString(),
  }, []);
  const quotaSuccess = { accountId: "api", provider: "claude", model: "m", at: new Date(NOW - 60000).toISOString() };
  const shared = (quotaLimit) => ({ sibling: { quotaLimit } });
  assert.equal(quotaAdmission(agent, { quotaSuccess }, snapshot, shared(limit)).confirmation, "unknown");
  assert.equal(quotaAdmission(agent, { quotaSuccess: { ...quotaSuccess, accountId: "other" } }, snapshot, shared(limit)).allowed, false);
  assert.equal(quotaAdmission(agent, { quotaSuccess }, snapshot, shared({ ...limit, at: new Date(NOW).toISOString() })).allowed, false);
  assert.equal(quotaAdmission(agent, { quotaSuccess }, snapshot, shared({ ...limit, resetAt: new Date(NOW + 60000).toISOString() })).allowed, false);
  assert.equal(quotaAdmission(agent, { quotaSuccess, quotaLimit: limit }, snapshot).allowed, false);
  snapshot.zerosub.accounts = [account("api", 99)];
  assert.equal(quotaAdmission(agent, { quotaSuccess }, snapshot, shared(limit)).reason, "quota exhausted");
});

test("execution takes a fresh observation, so a newly pending move prevents sending", async () => {
  let zerosub = { accounts: [account("source", 10)], agentAccount: { a: "source" }, pending: {} };
  const deps = { getZerosub: async () => zerosub, now: () => new Date(NOW).toISOString() };
  const observed = await readRoutingSnapshot(deps, []);
  assert.equal(quotaAdmission(agent, {}, observed).allowed, true);
  zerosub = { ...zerosub, agentAccount: { a: "other" }, pending: { a: "source" } };
  const current = await steerQuotaAdmission(agent, {}, deps);
  assert.equal(current.allowed, false);
  assert.equal(current.pendingMove, true);
  assert.equal(current.accountId, "source");
});

test("a durable unresolved move blocks admission even when native pending state disappeared", async () => {
  const snapshot = await readRoutingSnapshot({
    zerosub: { accounts: [account("target", 10)], agentAccount: { a: "target" }, pending: {} },
    now: () => new Date(NOW).toISOString(),
  }, []);
  const entry = { action: { accountMove: { phase: "uncertain", fromAccountId: "source", accountId: "target" } } };
  assert.equal(quotaAdmission(agent, entry, snapshot).allowed, false);
  assert.equal(quotaAdmission(agent, entry, snapshot).pendingMove, true);
  assert.equal(quotaAdmission(agent, entry, snapshot).accountId, "source");
  assert.equal(hasActiveAgentWork({ ...agent, status: "idle" }, entry), true);
  entry.action.accountMove.phase = "settled";
  assert.equal(quotaAdmission(agent, entry, snapshot).allowed, true);
  assert.equal(hasActiveAgentWork({ ...agent, status: "idle" }, entry), false);
});

test("explicit activation selects preparation on the requested steer, even when another is ready", async () => {
  const snapshot = await readRoutingSnapshot({ now: () => new Date(NOW).toISOString() }, []);
  const candidates = [
    steerRouteCandidate({ agent, entry: {}, snapshot, row: { warmth: "cold" } }),
    steerRouteCandidate({ agent: { ...agent, id: "b" }, entry: {}, snapshot, row: { warmth: "warm" } }),
  ];
  assert.equal(planSteerRoutes(snapshot, candidates).selected.agentId, "b");
  const explicit = planSteerRoutes(snapshot, candidates, { intent: { mode: "explicit", agentId: "a" } });
  assert.equal(explicit.selected.agentId, "a");
  assert.equal(explicit.selected.preparation, "clear");
  assert.equal(explicit.alternatives[0].agentId, "b");
});

test("preference routing ranks actual live tuples from host priorities rather than letters", async () => {
  const config = { profiles: { preferred: { provider: "claude", model: "preferred", thinking: "high", mode: "full" },
    fast: { provider: "claude", model: "fast" } }, steers: { priority: ["preferred", "fast"] }, routing: { strategy: "preference" } };
  const snapshot = await readRoutingSnapshot({ getConfig: async () => config, now: () => new Date(NOW).toISOString() }, []);
  const candidates = [
    steerRouteCandidate({ agent: { ...agent, id: "a", model: "fast" }, entry: {}, snapshot, preferenceRank: 0, row: { warmth: "warm" } }),
    steerRouteCandidate({ agent: { ...agent, id: "z", model: "preferred", effectiveThinkingOptionId: "high", modeId: "full" },
      entry: {}, snapshot, preferenceRank: 25, row: { warmth: "cold" } }),
  ];
  assert.equal(planSteerRoutes(snapshot, candidates).selected.agentId, "z");
  const changed = steerRouteCandidate({ agent: { ...agent, id: "z", model: "preferred", effectiveThinkingOptionId: "low", modeId: "full" },
    entry: {}, snapshot, row: { warmth: "cold" } });
  assert.equal(changed.evidence.preferenceRank, null, "native tuple changes are observed, never aligned to a preset");
  assert.equal(planSteerRoutes(snapshot, [candidates[0], changed]).selected.agentId, "a");
  const explicit = planSteerRoutes(snapshot, candidates, { intent: { mode: "explicit", agentId: "a" } });
  assert.equal(explicit.selected.agentId, "a");
});

test("runtime privacy excludes sensitive coordinator and advisor routes for every visibility without substituting explicit intent", async () => {
  const config = { profiles: { restricted: { provider: "muse", model: "m", sensitive: true } } };
  for (const repoPublic of [false, null, true]) {
    const workspaces = [{ id: "ws" }];
    const sensitive = { id: "restricted", provider: "muse", model: "other", workspaceId: "ws",
      labels: { "wsf.steerRole": "advisor" } };
    const open = { ...agent, workspaceId: "ws" };
    const snapshot = await readRoutingSnapshot({ getConfig: async () => config, getScopePublic: async () => repoPublic }, workspaces, [sensitive, open]);
    const candidates = [sensitive, open].map((target) => steerRouteCandidate({ agent: target, entry: {}, snapshot }));
    assert.equal(candidates[0].eligible, false);
    assert.match(candidates[0].reason, repoPublic ? /verified sanitized brief/ : /private or unknown/);
    assert.equal(planSteerRoutes(snapshot, candidates).selected.agentId, open.id);
    const explicit = planSteerRoutes(snapshot, candidates, { intent: { mode: "explicit", agentId: sensitive.id } });
    assert.equal(explicit.selected, null);
    assert.equal(candidates[1].eligible, true);
  }
});

test("privacy uses native repository visibility only for the exact recorded GitHub scope", async () => {
  const workspace = { metadata: { [METADATA_KEY]: { scope: { id: "owner/repo", kind: "github", locator: "owner/repo" } } } };
  const paseo = { workspaces: { ref: () => ({ refresh: async () => structuredClone(workspace) }) } };
  const target = { provider: "muse", model: "runtime", workspaceId: "ws" };
  for (const privateFlag of [true, false, undefined]) {
    const gh = () => JSON.stringify({ full_name: "owner/repo", private: privateFlag });
    const decision = await readPrivacyAdmission(target, { paseo, gh });
    assert.equal(decision.allowed, false);
    assert.match(decision.reason, privateFlag === false ? /verified sanitized brief/ : /private or unknown/);
  }
  workspace.metadata[METADATA_KEY].scope.id = "different/repo";
  let called = false;
  const decision = await readPrivacyAdmission(target, { paseo, gh: () => { called = true; return "{}"; } });
  assert.match(decision.reason, /private or unknown/);
  assert.equal(called, false);
});

test("sensitivity follows the runtime provider rather than an unrelated slot preset", async () => {
  const config = { profiles: { open: { provider: "codex", model: "m", sensitive: false },
    restricted: { provider: "Muse", model: "configured" } }, steers: { slots: { A: "open" } } };
  const target = { provider: "muse", model: "changed", labels: { "wsf.slot": "A" } };
  const decision = await readPrivacyAdmission(target, { getConfig: async () => config, getScopePublic: async () => true });
  assert.equal(decision.allowed, false);
  assert.match(decision.reason, /verified sanitized brief/);
});

test("an advisor continuation inherits the restriction across providers even with conflicting role metadata", async () => {
  const origin = { id: "origin", provider: "codex", workspaceId: "ws",
    labels: { [LABEL.role]: "steer", [LABEL.scope]: "owner/repo", [LABEL.steerRole]: "coordinator" },
    metadata: { [LABEL.steerRole]: "advisor" } };
  const target = { id: "target", provider: "claude", workspaceId: "ws", labels: { [CONTINUED_FROM_LABEL]: origin.id } };
  const paseo = { agents: { list: async () => ({ entries: [origin, target], pageInfo: { hasMore: false } }) } };
  assert.match((await readPrivacyAdmission(target, { paseo })).reason, /advisor brief requires verified/);
  const snapshot = await readRoutingSnapshot({}, [], [target], [origin, target]);
  assert.match(steerRouteCandidate({ agent: target, entry: {}, snapshot }).reason, /advisor brief requires verified/);
  delete origin.metadata;
  assert.equal((await readPrivacyAdmission(target, { paseo })).allowed, true);
  origin.archivedAt = "2026-11-26";
  assert.match((await readPrivacyAdmission(target, { paseo })).reason, /continuation role is unknown/);
});

test("the current Paseo mode controls preference between otherwise identical live routes", async () => {
  const config = {
    profiles: { review: { provider: "claude", model: "m", mode: "review" }, write: { provider: "claude", model: "m", mode: "write" } },
    steers: { priority: ["review", "write"] },
    routing: { strategy: "preference" },
  };
  const snapshot = await readRoutingSnapshot({ getConfig: async () => config, now: () => new Date(NOW).toISOString() }, []);
  const write = steerRouteCandidate({ agent: { ...agent, currentModeId: "write", modeId: "review" }, entry: {}, snapshot });
  const review = steerRouteCandidate({ agent: { ...agent, id: "b", currentModeId: "review" }, entry: {}, snapshot });
  assert.equal(write.evidence.preferenceRank, 1);
  assert.equal(review.evidence.preferenceRank, 0);
  assert.equal(planSteerRoutes(snapshot, [write, review]).selected.agentId, "b");
});
