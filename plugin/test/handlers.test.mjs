// Factory RPC responses, scope checks and caller authority.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

register("./ts-resolve-hooks.mjs", import.meta.url);

const handlers = await import("../server/handlers.ts");
const { createFactoryTools } = await import("../server/agent-tools.ts");
const { createCoordinatorTools } = await import("../server/coordinator-tools.ts");
const { createConfigLoader } = await import("../server/config.ts");
const { collectSteerStates } = await import("../server/steer-feed.ts");
const { factoryAssign, factoryAssignPreview, factorySwitch, factorySwitchPreview } = await import("../shared/factory.ts");
import { ASSIGNMENT_KEY } from "../server/core/assign.mjs";
import { CHECKPOINT_KEY } from "../server/core/steer.mjs";
import { LABEL, METADATA_KEY, PARENT_LABEL } from "../server/core/paseo.mjs";
import { AGENTS_KEY } from "../server/core/agent-state.mjs";
import { acquireLock, LockBusy, withLock, workspaceLockName } from "../server/core/lock.mjs";
import { PROFILE_HEALTH_KEY } from "../server/core/quota.mjs";
import { configureRuntime, runtime } from "../server/core/runtime.mjs";
import { formatStatus, scopeCandidates, scopeRows } from "../server/core/scopes-view.mjs";
import { formatWorkersText, workersReport, WORKERS_KEY } from "../server/core/supervision.mjs";

const ROOT = mkdtempSync(join(tmpdir(), "k12b-handlers-"));
test.after(() => rmSync(ROOT, { recursive: true, force: true }));

const SCOPE = "app";
const MAIN = "wks_app";

function makeWorld() {
  const dir = join(ROOT, "app");
  mkdirSync(dir, { recursive: true });
  const ws = {
    id: MAIN,
    projectId: "prj_app",
    workspaceDirectory: dir,
    workspaceKind: "local_checkout",
    title: "Main",
    name: "Main",
    metadata: {
      [METADATA_KEY]: {
        main: true,
        activeSteer: "A",
        epoch: 3,
        scope: { id: SCOPE, kind: "dir", locator: dir },
      },
      [WORKERS_KEY]: {
        "w-live": { task: "Check tests", startedBy: "A", startedAt: "2026-11-25T10:00:00Z", epoch: 3, state: "running", resumes: 0 },
        "w-stale": { task: "Old job", startedBy: "A", startedAt: "2026-11-25T09:00:00Z", epoch: 2, state: "done", resumes: 1 },
      },
    },
  };
  const steerA = {
    id: "steer-a", status: "idle", archivedAt: null, title: "Steer A", workspaceId: MAIN,
    provider: "codex", model: "gpt-6.2-sol",
    labels: { [LABEL.scope]: SCOPE, [LABEL.repo]: SCOPE, [LABEL.role]: "steer", [LABEL.slot]: "A" },
  };
  const steerB = {
    id: "steer-b", status: "running", archivedAt: null, title: "Steer B", workspaceId: MAIN,
    provider: "claude", model: "claude-sonnet",
    labels: { [LABEL.scope]: SCOPE, [LABEL.repo]: SCOPE, [LABEL.role]: "steer", [LABEL.slot]: "B" },
  };
  const workerLive = {
    id: "w-live", status: "idle", archivedAt: null, title: "Tests", workspaceId: MAIN,
    provider: "codex", model: "gpt-6.2-sol",
    labels: { [LABEL.scope]: SCOPE, [LABEL.role]: "worker", [LABEL.owner]: "A", [PARENT_LABEL]: "steer-a" },
  };
  const world = {
    projects: [{ projectId: "prj_app", projectRootPath: dir, projectDisplayName: SCOPE }],
    workspaces: [ws],
    agents: [steerA, steerB, workerLive],
    providers: [
      { provider: "codex", enabled: true, status: "ready", models: [{ id: "gpt-6.2-sol", thinkingOptions: [] }], modes: [{ id: "full-access" }] },
      { provider: "claude", enabled: true, status: "ready", models: [{ id: "claude-sonnet", thinkingOptions: [] }], modes: [{ id: "auto" }] },
    ],
    sent: [],
  };
  return world;
}

function fakePaseo(world) {
  const page = (entries) => ({ entries: structuredClone(entries), pageInfo: { hasMore: false } });
  const wsHandle = (id) => {
    const ws = () => world.workspaces.find((w) => w.id === id);
    return {
      refresh: async () => structuredClone(ws()),
      setMetadata: async (patch) => {
        Object.assign(ws().metadata, structuredClone(patch));
      },
      agents: {
        create: async (req) => {
          if (world.createAgent) return world.createAgent(id, req);
          const created = {
            id: `w-created-${world.agents.length + 1}`,
            workspaceId: id,
            status: "idle",
            archivedAt: null,
            title: req.title,
            provider: req.config.provider,
            model: req.config.model,
            labels: { ...req.labels, ...(req.parent ? { [PARENT_LABEL]: req.parent } : {}) },
            metadata: req.metadata,
          };
          world.agents.push(created);
          return { refresh: async () => ({ agent: structuredClone(created) }) };
        },
      },
    };
  };
  return {
    projects: { list: async () => ({ projects: structuredClone(world.projects) }) },
    workspaces: {
      list: async () => page(world.workspaces),
      ref: wsHandle,
    },
    agents: {
      list: async () => page(world.agents.map((agent) => ({ agent }))),
      ref: (id) => ({
        refresh: async () => ({ agent: structuredClone(world.agents.find((a) => a.id === id) ?? null) }),
        archive: async () => {
          const agent = world.agents.find((entry) => entry.id === id);
          if (world.archiveAgent) await world.archiveAgent(agent);
          agent.archivedAt = new Date().toISOString();
          return { archivedAt: agent.archivedAt };
        },
        send: async (text) => { world.sent.push([id, text]); },
        timeline: {
          refetch: async ({ projection } = {}) => {
            // Paseo rejects any other value with a validation error.
            assert.ok([undefined, "projected", "canonical"].includes(projection), `Invalid projection: ${projection}`);
            return world.timeline?.(id) ?? {
              entries: [{
                item: {
                  type: "assistant_message",
                  text: "Done.\n\n```text\nCHECKPOINT\ntask: From steer A\ntests: npm test\nblockers: none\nnext: Merge\n```",
                },
              }],
            };
          },
        },
        waitForFinish: async () => {},
      }),
    },
    providers: { snapshot: async () => ({ entries: structuredClone(world.providers) }) },
  };
}

const CONFIG = {
  version: 1,
  github: { owner: "example", cloneProtocol: "https", upstreamRemote: "upstream" },
  checkoutRoot: ROOT,
  workspaceTitle: "Main",
  profiles: {
    sol: { provider: "codex", model: "gpt-6.2-sol", thinking: null, mode: "full-access" },
    sonnet: { provider: "claude", model: "claude-sonnet", thinking: null, mode: "auto" },
  },
  steers: { slots: { A: "sol", B: "sonnet" }, prepare: ["A", "B"], initialActive: "A" },
  workers: { priority: ["sol", "sonnet"], defaultProfile: "sol" },
};

const loader = {
  loadEffectiveConfig: async () => structuredClone(CONFIG),
  loadPromptOptions: async () => ({ findingsInPrompts: false, factoryRoot: null }),
};

function toolWorld() {
  const world = makeWorld();
  const [main] = world.workspaces;
  main.metadata[METADATA_KEY].activeAgentId = 'steer-a';
  main.metadata[CHECKPOINT_KEY] = { task: 'Sample checkpoint', epoch: 3 };
  world.agents[1].status = 'idle';
  world.agents[1].metadata = { [LABEL.steerRole]: 'coordinator' };
  const dir = join(ROOT, 'destination');
  mkdirSync(dir, { recursive: true });
  const foreign = { ...main, id: 'wks_destination', workspaceDirectory: dir, metadata: {
    [METADATA_KEY]: { main: true, activeSteer: 'A', activeAgentId: 'steer-foreign', epoch: 1,
      scope: { id: 'destination', kind: 'dir', locator: dir } },
  } };
  world.workspaces.push(foreign);
  world.agents.push({ ...world.agents[0], id: 'steer-foreign', workspaceId: foreign.id, provider: 'claude',
    labels: { [LABEL.scope]: 'destination', [LABEL.role]: 'steer', [LABEL.slot]: 'A' } });
  const paseo = fakePaseo(world);
  const config = structuredClone(CONFIG);
  const liveLoader = { ...loader, loadEffectiveConfig: async () => config };
  const delivery = { getConfig: liveLoader.loadEffectiveConfig, getZerosub: async () => null, workerHandoverCli: () => {} };
  const factory = createFactoryTools(liveLoader, {}, delivery);
  const coordinator = createCoordinatorTools(liveLoader, {}, delivery);
  const execute = (tools, name, input, id = 'steer-a') => tools.find((tool) => tool.name === name).execute(input, {
    paseo, agent: { id, workspaceId: MAIN }, signal: new AbortController().signal,
  });
  return { world, main, foreign, paseo, config, liveLoader, delivery, factory, coordinator, execute };
}

test('a stale Factory status tool rejects a label-only tab in an enrolled workspace', async () => {
  const { world, factory, execute } = toolWorld();
  const owner = world.agents[0];
  world.agents.push({ ...owner, id: 'unregistered', title: 'Steer C', labels: { ...owner.labels, [LABEL.slot]: 'C', [LABEL.steerRole]: 'coordinator' } });
  await assert.rejects(execute(factory.steer, 'factory_status', {}, 'unregistered'), /registered|verified/i);
});

test('a registered ZeroSub continuation can use the tools without copied labels', async () => {
  const { world, factory, execute } = toolWorld();
  const original = world.agents[0];
  const continued = { ...original, id: 'continued', title: 'Continuation', labels: { 'zerosub.continued-from': original.id } };
  world.agents.push(continued);
  assert.match((await execute(factory.steer, 'factory_status', {}, continued.id)).text, /Steer A/);
  assert.match((await execute(factory.steer, 'factory_resume', {}, continued.id)).text, /Sample checkpoint/);
  const worker = world.agents.find(({ id }) => id === 'w-live');
  worker.labels[PARENT_LABEL] = continued.id;
  assert.match((await execute(factory.worker, 'factory_resume', {}, worker.id)).text, /Check tests/);
  original.metadata = { [LABEL.steerRole]: 'advisor' };
  await assert.rejects(execute(factory.steer, 'factory_status', {}, continued.id), /registered|verified/i);
  original.metadata = {};
  world.agents.push({ ...continued, id: 'competing-continuation' });
  await assert.rejects(execute(factory.steer, 'factory_status', {}, continued.id), /registered|verified/i);
});

test('structured tool status excludes raw workspace metadata', async () => {
  const { main, foreign, coordinator, execute } = toolWorld();
  main.metadata[METADATA_KEY].scope.kind = 'hub';
  foreign.metadata['other-plugin'] = { privateNote: 'fixture-must-not-leak' };
  const result = await execute(coordinator, 'factory_status', { scope: 'destination', json: true });
  assert.equal(result.structuredContent.workspace.id, foreign.id);
  assert.doesNotMatch(result.text, /fixture-must-not-leak/);
});

test('tool status shows the effective limit policy without exposing workspace metadata', async () => {
  const { main, config, execute, factory } = toolWorld();
  config.routing = { noSuitableSteer: 'create' };
  const status = (input) => execute(factory.steer, 'factory_status', input);
  assert.match((await status({})).text, /Limit policy: create/);
  main.metadata['wsf.onLimit'] = 'stay';
  assert.equal((await status({ json: true })).structuredContent.limitPolicy, 'stay');
  main.metadata['wsf.onLimit'] = 'offer';
  assert.match((await status({})).text, /Limit policy: create/);
});

test('a standby tool takeover carries the checkpoint into its new epoch', async () => {
  const { main, factory, execute, world } = toolWorld();
  world.agents.find(({ id }) => id === 'w-live').archivedAt = '2026-12-30T00:00:00Z';
  const handover = (args) => execute(factory.steer, 'factory_handover', args, 'steer-b');
  const preview = await handover({ to: 'B' });
  await handover({ to: 'B', confirm: preview.text.match(/Confirm with (\S+)$/)?.[1] });
  assert.equal(main.metadata[METADATA_KEY].epoch, 4);
  assert.deepEqual(main.metadata[CHECKPOINT_KEY], {
    task: 'Sample checkpoint', epoch: 4, carriedFrom: { epoch: 3, slot: 'A' },
  });
  assert.match((await execute(factory.steer, 'factory_status', {}, 'steer-b')).text, /carried from epoch 3/);
});

test('a worker resume rejects a stale native link to its registered steer', async () => {
  const { world, factory, execute } = toolWorld();
  world.agents[2].labels[PARENT_LABEL] = 'steer-b';
  await assert.rejects(execute(factory.worker, 'factory_resume', {}, 'w-live'), /registered|owner|parent/i);
  world.agents[2].labels[LABEL.owner] = 'B';
  await assert.rejects(execute(factory.worker, 'factory_resume', {}, 'w-live'), /registered|owner|parent/i);
});

test('scope assignment refuses foreign scopes, then queues local work only on confirmation', async () => {
  const { world, main, foreign, factory, execute, paseo } = toolWorld();
  const foreignAttempt = await execute(factory.steer, 'factory_assign', { scope: 'destination', task: 'Sample work' })
    .catch((error) => ({ isError: true, text: error.message }));
  assert.equal(foreignAttempt.isError, true);
  assert.equal(foreign.metadata[CHECKPOINT_KEY], undefined);
  const preview = await execute(factory.steer, 'factory_assign', { scope: SCOPE, task: 'Sample work' });
  assert.match(preview.text, /Confirm with [\da-f]{16}/);
  assert.equal(main.metadata[CHECKPOINT_KEY].task, 'Sample checkpoint');
  assert.deepEqual(world.sent, []);
  const ref = paseo.agents.ref;
  let sendOptions;
  paseo.agents.ref = (id) => ({ ...ref(id), send: async (packet, options) => {
    sendOptions = options;
    await ref(id).send(packet);
  } });
  const confirm = preview.text.match(/Confirm with ([\da-f]{16})/)?.[1];
  const result = await execute(factory.steer, 'factory_assign', { confirm });
  assert.equal(result.isError, false);
  assert.equal(main.metadata[CHECKPOINT_KEY].task, 'Sample work');
  assert.deepEqual(sendOptions, { activeTurnBehavior: 'queue' });
});

for (const kind of ['scope', 'coordinator']) {
  test(`${kind} handover requires an explicit confirmation before switching`, async () => {
    const { main, factory, coordinator, execute } = toolWorld();
    if (kind === 'coordinator') main.metadata[METADATA_KEY].scope.kind = 'hub';
    const tools = kind === 'scope' ? factory.steer : coordinator;
    const preview = await execute(tools, 'factory_handover', { to: 'B' });
    assert.match(preview.text, /Confirm with \S+/);
    assert.equal(main.metadata[METADATA_KEY].activeSteer, 'A');
  });
}

test('handover receipts belong to the previewing tab and its authority epoch', async () => {
  const { world, main, foreign, factory, coordinator, execute } = toolWorld();
  const local = await execute(factory.steer, 'factory_handover', { to: 'B' });
  const token = (response) => response.text.match(/Confirm with (\S+)$/)?.[1];
  await assert.rejects(execute(factory.steer, 'factory_handover', { to: 'B', confirm: token(local) }, 'steer-b'), /changed since/i);
  assert.equal(main.metadata[METADATA_KEY].activeSteer, 'A');

  main.metadata[METADATA_KEY].scope.kind = 'hub';
  const remoteA = world.agents.find(({ id }) => id === 'steer-foreign');
  world.agents.push({ ...remoteA, id: 'remote-standby', title: 'Steer B', labels: { ...remoteA.labels, [LABEL.slot]: 'B' } });
  const target = { scope: 'destination', to: 'B' };
  const remote = await execute(coordinator, 'factory_handover', target);
  main.metadata[METADATA_KEY].epoch += 2; // The same coordinator regained authority in a later epoch.
  await assert.rejects(execute(coordinator, 'factory_handover', { ...target, confirm: token(remote) }), /changed since/i);
  assert.equal(foreign.metadata[METADATA_KEY].epoch, 1);
});

test('assignment rejects a sensitive destination before consuming or replacing its checkpoint', async () => {
  const { main, foreign, config, coordinator, execute, world } = toolWorld();
  main.metadata[METADATA_KEY].scope.kind = 'hub';
  const preview = await execute(coordinator, 'factory_assign', { scope: 'destination', task: 'Sample work' });
  const confirm = preview.text.match(/Confirm with (\S+)$/)?.[1];
  config.profiles.sonnet.sensitive = true;
  await assert.rejects(execute(coordinator, 'factory_assign', { confirm }), /sensitive runtime/i);
  assert.equal(foreign.metadata[CHECKPOINT_KEY], undefined);
  assert.deepEqual(world.sent, []);
  config.profiles.sonnet.sensitive = false;
  const attempts = await Promise.allSettled([
    execute(coordinator, 'factory_assign', { confirm }), execute(coordinator, 'factory_assign', { confirm }),
  ]);
  assert.equal(attempts.filter(({ status }) => status === 'fulfilled').length, 1);
  assert.equal(world.sent.length, 1);
});

test('a scope steer can capture its previous checkpoint and preview a worker start', async () => {
  const { world, main, factory, execute } = toolWorld();
  const saved = await execute(factory.steer, 'factory_checkpoint', { fromAgent: 'steer-a', next: 'Continue the fixture' });
  assert.match(saved.text, /Saved the checkpoint/);
  assert.equal(main.metadata[CHECKPOINT_KEY].task, 'From steer A');
  assert.equal(main.metadata[CHECKPOINT_KEY].next, 'Continue the fixture');
  const list = await execute(factory.steer, 'factory_worker', { list: true });
  assert.match(list.text, /Worker priority/);
  const started = await execute(factory.steer, 'factory_worker', { task: 'Dry run', dryRun: true, model: 'codex/gpt-6.2-sol' });
  assert.match(started.text, /Dry-run/);
  assert.equal(world.agents.length, 4);
});

test('assignment confirmation rechecks caller privacy against the destination', async () => {
  const { main, foreign, config, coordinator, execute, liveLoader, paseo } = toolWorld();
  main.metadata[METADATA_KEY].scope.kind = 'hub';
  const preview = await execute(coordinator, 'factory_assign', { scope: 'destination', task: 'Sample work' });
  const confirm = preview.text.match(/Confirm with ([\da-f]{16})/)?.[1];
  assert.ok(confirm);
  config.profiles.sol.sensitive = true;
  await assert.rejects(handlers.confirmAssign({ hash: confirm, callerId: 'steer-a' }, { paseo }, liveLoader), /sensitive runtime/i);
  assert.equal(foreign.metadata[CHECKPOINT_KEY], undefined);
});

test('rollout keeps the terminal entry point until each continuing tab passes readiness', () => {
  const guide = readFileSync(new URL('../../docs/configuration.md', import.meta.url), 'utf8');
  assert.match(guide, /Keep the CLI-bearing build until every returning tab has successfully called its required Factory tools/);
  assert.match(guide, /A required tool disabled by provider policy blocks CLI removal/);
});

test("assignment suggests a nearby workspace scope for an obsolete folder-based address", async () => {
  const world = makeWorld();
  const [workspace] = world.workspaces;
  const scope = workspace.metadata[METADATA_KEY].scope;
  scope.kind = "workspace";
  scope.id = "topic-1";
  const old = { ...workspace, id: "wks_old", archivedAt: "2026-11-25T10:00:00Z",
    metadata: { [METADATA_KEY]: { ...workspace.metadata[METADATA_KEY], scope: { ...scope, id: "topic" } } } };
  world.workspaces.push(old);
  const before = structuredClone(world.workspaces);
  await assert.rejects(handlers.previewAssign({ repo: "topic", task: "Continue" }, { paseo: fakePaseo(world) }, loader),
    new RegExp(`Unknown scope "topic".*Nearby live workspace scopes: "topic-1" \\(workspace:${MAIN}\\)`));
  assert.deepEqual(world.workspaces, before);
});

test("assignment --to guards the expected active slot without moving authority", async () => {
  const world = makeWorld();
  const context = { paseo: fakePaseo(world) };
  const before = structuredClone(world.workspaces);
  const input = { repo: SCOPE, callerId: "steer-a", task: "Continue" };
  const preview = await handlers.previewAssign({ ...input, to: "a" }, context, loader);
  assert.equal(preview.slot, "A");
  await assert.rejects(handlers.applyAssign({ ...input, to: "B", fingerprint: preview.fingerprint }, context, loader),
    /Steer B is not active.*authorized domain\/hub steer to switch to B/);
  assert.deepEqual(world.workspaces, before);
  assert.deepEqual(world.sent, []);
});

test("plan RPC normalizes one live bootstrap letter without consulting configured slots", async () => {
  const world = makeWorld();
  const ws = world.workspaces[0];
  delete ws.metadata[METADATA_KEY];
  const steer = world.agents[0];
  steer.title = "Steer Z";
  steer.labels[LABEL.slot] = "Z";
  const context = { paseo: fakePaseo(world) };
  const entry = { local: [ws.workspaceDirectory] };
  await assert.rejects(handlers.getPlan({ ...entry, slots: ["A", "Z"] }, context, loader), /one live coordinator/);
  const { plans: [preview] } = await handlers.getPlan({ ...entry, slots: [" z "] }, context, loader, { getZerosub: async () => null });
  assert.equal(preview.status, "pending", JSON.stringify(preview.conflicts));
  assert.equal(preview.ops[0].params.metadata[METADATA_KEY].activeAgentId, steer.id);
});

test("the Factory workspace view reports unregistered status and previews adoption in that exact workspace", async () => {
  const world = makeWorld();
  const [ws] = world.workspaces;
  ws.metadata = {};
  ws.title = "Another workspace";
  const candidate = { ...world.agents[0], title: "Greeting", labels: {} };
  world.agents = [candidate];
  const context = { paseo: fakePaseo(world) };
  const status = await handlers.getStatus({ workspaceId: MAIN, workspaceView: true }, context, loader);
  assert.deepEqual(status, { repo: "Another workspace", workspace: { id: MAIN }, steers: [], workers: [], unregistered: true });
  await assert.rejects(handlers.getStatus({ workspaceId: MAIN }, context, loader), /not managed by the factory yet/);

  context.paseo.config = { get: async () => ({ config: { agentProfiles: [] } }) };
  const registration = () => handlers.getPlan({ workspaceId: MAIN, registerWorkspace: true }, context, loader, { getZerosub: async () => null });
  const { plans: [creation] } = await registration();
  assert.equal(creation.status, "pending", JSON.stringify(creation.conflicts));
  assert.deepEqual(creation.ops.map(({ kind }) => kind), ["paseo.agent.create", "paseo.workspace.metadata"]);
  assert.equal(creation.ops[0].params.config.provider, "codex/gpt-6.2-sol");

  candidate.title = "Steer B";
  const { plans: [preview] } = await registration();
  assert.equal(preview.status, "pending", JSON.stringify(preview.conflicts));
  assert.equal(preview.observed.mainWorkspace.id, MAIN);
  assert.deepEqual(preview.ops.map(({ kind }) => kind), ["paseo.agent.adopt", "paseo.workspace.metadata"]);
  assert.equal(preview.ops[0].params.agentId, candidate.id);
  assert.equal(preview.ops[1].params.metadata[METADATA_KEY].activeSteer, "B");
  assert.deepEqual(candidate.labels, {});
  assert.deepEqual(ws.metadata, {});
});

test("registration offers the Paseo profiles and binds the chosen one to the confirmed plan", async () => {
  const world = makeWorld();
  world.workspaces[0].metadata = {};
  world.agents = [];
  const paseo = fakePaseo(world);
  const native = [
    { id: "p-sonnet", name: "Backup", provider: "claude", model: "claude-sonnet" },
    { id: "p-sol", name: "Lead", provider: "codex", model: "gpt-6.2-sol" },
    { id: "p-advice", name: "Review", provider: "codex", model: "gpt-6.2-sol" },
  ];
  paseo.config = { get: async () => ({ config: { agentProfiles: native } }) };
  const config = structuredClone(CONFIG);
  config.nativeProfileIds = { "p-sol": "n-sol", "p-sonnet": "n-sonnet", "p-advice": "n-advice" };
  for (const { id, provider, model } of native) {
    config.profiles[config.nativeProfileIds[id]] = { provider, model, mode: null, thinking: null, nativeId: id, advisor: id === "p-advice" };
  }
  config.steers.priority = ["n-sol"];
  const nativeLoader = { ...loader, loadEffectiveConfig: async () => config };
  const plan = (input) => handlers.getPlan({ workspaceId: MAIN, registerWorkspace: true, ...input }, { paseo }, nativeLoader, { getZerosub: async () => null });
  const first = await plan();
  assert.deepEqual(first.profiles.map(({ id, reason }) => [id, reason]), [["p-sol", null], ["p-sonnet", null], ["p-advice", "Advisor only"]]);
  assert.equal(first.plans[0].creation.profileId, "p-sol");
  const chosen = await plan({ profileId: "p-sonnet" });
  assert.equal(chosen.plans[0].creation.profileId, "p-sonnet");
  assert.equal(chosen.plans[0].ops[0].params.config.provider, "claude/claude-sonnet");
  assert.notEqual(chosen.hash, first.hash);
  assert.equal((await plan({ profileId: "p-advice" })).plans[0].status, "conflict");
  await assert.rejects(plan({ profileId: "gone" }), /no longer available/);
  await assert.rejects(handlers.getPlan({ workspaceId: MAIN, profileId: "p-sol" }, { paseo }, nativeLoader), /no longer available/);
});

function activationWorld() {
  const world = makeWorld();
  const [workspace] = world.workspaces;
  const [active, target, worker] = world.agents;
  target.status = "idle";
  const alternative = { ...target, id: "steer-c", title: "Steer C", labels: { ...target.labels, [LABEL.slot]: "C" } };
  world.agents.push(alternative);
  const localLoader = { ...loader, loadEffectiveConfig: async () => ({ ...CONFIG, steers: { ...CONFIG.steers, activeMarker: "" } }) };
  const paseo = fakePaseo(world);
  const activate = (agentId = target.id, epoch = 3, workspaceId = workspace.id, { confirmQuota, ...extra } = {}) =>
    handlers.activateSteer({ workspaceId, agentId, epoch, confirmQuota }, { paseo }, localLoader, {
      workerHandoverCli: (args) => {
        if (args[3] !== "--label") return;
        const agent = world.agents.find(({ id }) => id === args[2]);
        assert.ok(agent);
        Object.assign(agent.labels, Object.fromEntries(args[4].split(",").map((item) => item.split("="))));
      },
      getZerosub: async () => ({
        agentAccount: { [target.id]: "b", [alternative.id]: "b" },
        accounts: [{ id: "b", sampledAt: extra.now?.() ?? new Date(Date.now()).toISOString(), maxUsedPct: 10 }],
      }),
      ...extra,
    });
  return { world, workspace, active, target, worker, alternative, paseo, activate };
}

test("activating the current running steer only restores its title marker", async () => {
  const { world, workspace, active, paseo } = activationWorld();
  active.status = "running";
  const before = structuredClone(workspace.metadata);
  const renames = [];
  const activate = () => handlers.activateSteer({
    workspaceId: workspace.id, agentId: active.id, epoch: 3,
  }, { paseo }, { ...loader, loadEffectiveConfig: async () => ({
    ...CONFIG, steers: { ...CONFIG.steers, activeMarker: "▷" },
  }) }, {
    lock: async (_name, fn) => fn({ verify() {} }),
    workerHandoverCli: (args) => {
      renames.push(args);
      active.title = args[4];
    },
    buildBrief: async () => assert.fail("marker repair needs no briefing"),
    getZerosub: async () => assert.fail("marker repair needs no quota check"),
  });
  assert.equal((await activate()).status, "sent");
  assert.equal(active.title, "▷ Steer A");
  assert.equal((await activate()).status, "sent");
  assert.equal(renames.length, 1);
  assert.deepEqual(workspace.metadata, before);
  assert.deepEqual(world.sent, []);
});

test("activation records the new open turn and settles transient contention after send", async () => {
  const { workspace, target, paseo, activate } = activationWorld();
  const { handleTurnBefore } = await import("../server/turn-hook.ts");
  let contend = false;
  let sends = 0;
  const lock = (name, run) => {
    if (contend) {
      contend = false;
      throw new LockBusy("turn metadata write");
    }
    return withLock(name, run);
  };
  const ref = paseo.agents.ref;
  paseo.agents.ref = (id) => ({
    ...ref(id),
    async send() {
      sends++;
      await handleTurnBefore({ agent: { id }, turnId: "activated-turn" }, { paseo }, { lock });
      assert.equal(workspace.metadata[AGENTS_KEY][id].openTurnId, "activated-turn");
      contend = true;
    },
  });
  assert.equal((await activate(target.id, 3, workspace.id, { lock })).status, "sent");
  assert.equal(workspace.metadata[AGENTS_KEY][target.id].action.phase, "done");
  assert.equal(sends, 1);
});

test("the next activation RPC after restart settles a confirmed send without repeating it", async (t) => {
  const { world, workspace, target, paseo, activate } = activationWorld();
  const started = Date.now();
  let blocked = false;
  let time = started;
  t.mock.method(Date, "now", () => time);
  const lock = async (name, run) => {
    if (blocked) {
      time = started + 2_500;
      throw new LockBusy("receipt lock held");
    }
    return withLock(name, run);
  };
  const messageIds = [];
  const ref = paseo.agents.ref;
  paseo.agents.ref = (id) => ({
    ...ref(id),
    async send(_text, { messageId }) {
      messageIds.push(messageId);
      if (messageIds.length === 1) blocked = true;
    },
  });
  const result = await activate(target.id, 3, workspace.id, { lock });
  assert.equal(result.status, "sent");
  assert.match(result.detail, /Message sent.*receipt is still pending/);
  const pending = workspace.metadata[AGENTS_KEY][target.id].action;
  assert.equal(pending.phase, "uncertain");
  assert.equal(pending.wakeId, messageIds[0]);
  const restarted = structuredClone(world);
  const connection = fakePaseo(restarted);
  const restartedRef = connection.agents.ref;
  connection.agents.ref = (id) => ({
    ...restartedRef(id),
    async send(_text, { messageId }) { messageIds.push(messageId); },
  });
  const reloaded = await import("../server/handlers.ts?activation-restart");
  const retry = () => reloaded.activateSteer({ workspaceId: workspace.id, agentId: target.id, epoch: 3 }, { paseo: connection }, loader,
    { lock: withLock, getZerosub: async () => null });
  assert.equal((await retry()).status, "sent");
  assert.equal((await retry()).status, "sent");
  assert.equal(restarted.workspaces[0].metadata[AGENTS_KEY][target.id].action.phase, "done");
  assert.equal(restarted.workspaces[0].metadata[METADATA_KEY].epoch, 4);
  assert.deepEqual(messageIds, [pending.wakeId]);
});

test("own-tab activation retries a lost delivery receipt with the same target, epoch, packet and message ID", async () => {
  const { world, workspace, active, target, worker, paseo, activate } = activationWorld();
  const meta = workspace.metadata;
  meta[`${METADATA_KEY}.checkpoint`] = { task: "Latest stored checkpoint", tests: [], blockers: [], epoch: 3 };
  meta[AGENTS_KEY] = { [active.id]: { quotaLimit: { provider: active.provider, model: active.model } } };
  const childMetadata = {
    [`${METADATA_KEY}.checkpoint`]: { task: "Delegated build" },
    [`${METADATA_KEY}.assignment`]: { by: active.id, requesterWorkspaceId: workspace.id, reportActionId: "build-report" },
  };
  world.workspaces.push({ ...workspace, id: "wks_assignment", metadata: childMetadata });
  const workers = structuredClone(meta[WORKERS_KEY]);
  let previousTimelineReads = 0;
  const sends = [];
  const ref = paseo.agents.ref;
  paseo.agents.ref = (id) => ({
    ...ref(id),
    ...(id === active.id ? { timeline: { refetch: async () => { previousTimelineReads++; throw new Error("unavailable"); } } } : {}),
    async send(text, options) {
      sends.push({ id, text, options });
      if (sends.length === 1) throw new Error("lost receipt after enqueue");
    },
  });

  assert.notEqual((await activate()).status, "sent");
  assert.match(sends[0].text, /task: Latest stored checkpoint/);
  assert.doesNotMatch(sends[0].text, /NONE RECORDED/, "the saved work is current for the new holder");
  const uncertain = meta[AGENTS_KEY][target.id].action;
  assert.equal(uncertain.phase, "uncertain");
  assert.equal(uncertain.kind, "activate");
  assert.equal(meta[METADATA_KEY].activeAgentId, target.id);
  assert.equal(meta[METADATA_KEY].epoch, 4);
  const pendingRows = collectSteerStates(world, {});
  assert.equal(pendingRows.find((row) => row.agentId === target.id).activationEpoch, 3);
  assert.equal(pendingRows.find((row) => row.agentId === active.id).activationEpoch, 4);

  // A different click at the new epoch must wait for the uncertain receipt.
  await assert.rejects(activate(active.id, 4), /awaiting reconciliation/);
  assert.equal((await activate()).status, "sent");
  assert.equal((await activate()).status, "sent");
  assert.equal(meta[METADATA_KEY].epoch, 4);
  assert.equal(meta[AGENTS_KEY][target.id].action.phase, "done");
  assert.deepEqual(meta[WORKERS_KEY], workers);
  assert.equal(worker.labels[LABEL.owner], target.labels[LABEL.slot]);
  assert.equal(previousTimelineReads, 0);
  assert.equal(sends.length, 2);
  assert.deepEqual(sends[0], sends[1]);
  assert.equal(sends[0].id, target.id);
  assert.equal(sends[0].options.messageId, uncertain.wakeId);
  assert.match(sends[0].text, /Latest stored checkpoint/);
  assert.match(sends[0].text, /Check tests/);
  assert.match(sends[0].text, /Delegated build/);
  assert.equal(childMetadata[`${METADATA_KEY}.assignment`].reportActionId, "build-report");
  assert.equal(collectSteerStates(world, {}).find((row) => row.agentId === target.id).activationEpoch, 4);
});

test("activation prepares the selected cold tab while another standby is ready", async () => {
  const { world, workspace, target, activate } = activationWorld();
  workspace.metadata[AGENTS_KEY] = { [target.id]: { lastTurnEndedAt: "2026-10-01T08:00:00Z" } };
  const prepared = [];
  const result = await activate(target.id, 3, workspace.id, {
    now: () => "2026-11-26T12:00:00Z",
    runCleanupFn: async (_paseo, id, kind) => { prepared.push([id, kind]); },
  });
  assert.equal(result.status, "pending");
  assert.deepEqual(prepared, [[target.id, "clear"]]);
  assert.deepEqual(world.sent, []);
  assert.equal(workspace.metadata[METADATA_KEY].activeAgentId, target.id);
  assert.equal(workspace.metadata[AGENTS_KEY][target.id].action.routing.intent.agentId, target.id);
});

test("cold activation settles transient contention after rewinding the selected tab", async () => {
  const { world, workspace, active, target, activate } = activationWorld();
  target.provider = active.provider;
  target.model = active.model;
  workspace.metadata[AGENTS_KEY] = { [target.id]: { lastTurnEndedAt: "2026-10-01T08:00:00Z" } };
  let rewinds = 0;
  let contend = false;
  const result = await activate(target.id, 3, workspace.id, {
    now: () => "2026-11-26T12:00:00Z",
    lock: async (name, run) => {
      if (contend) {
        contend = false;
        throw new LockBusy("rewind journal held");
      }
      return withLock(name, run);
    },
    rewindClient: async () => ({
      fetchAgentTimeline: async () => ({ entries: [{ item: { type: "user_message", messageId: "point" } }] }),
      rewindAgent: async () => { rewinds++; contend = true; },
    }),
  });
  assert.equal(result.status, "sent", result.detail);
  assert.equal(rewinds, 1);
  assert.equal(world.sent.length, 1);
  assert.equal(world.sent[0][0], target.id);
  const action = workspace.metadata[AGENTS_KEY][target.id].action;
  assert.equal(action.phase, "done");
  assert.equal(action.facts.refreshed.briefMessageId, action.wakeId);
});

test("own-tab activation takes a vacant slot's authority once and preserves delegated work", async () => {
  const { world, workspace, active, target, activate } = activationWorld();
  const meta = workspace.metadata;
  meta[METADATA_KEY].activeAgentId = active.id;
  active.archivedAt = "2026-11-26T11:59:00Z";
  const workers = structuredClone(meta[WORKERS_KEY]);
  const assignment = { by: active.id, requesterWorkspaceId: workspace.id, reportActionId: "build-report" };
  const assignmentKey = `${METADATA_KEY}.assignment`;
  world.workspaces.push({ ...workspace, id: "wks_assignment", metadata: { [assignmentKey]: assignment } });

  await assert.rejects(activate(target.id, 2), /authority changed/);
  assert.equal((await activate()).status, "sent");
  const receipt = meta[AGENTS_KEY][target.id].action;
  assert.equal(receipt.kind, "activate");
  assert.equal(receipt.phase, "done");
  assert.equal((await activate()).status, "sent");
  assert.deepEqual(meta[AGENTS_KEY][target.id].action, receipt);
  assert.equal(meta[METADATA_KEY].epoch, 4);
  assert.equal(meta[METADATA_KEY].activeAgentId, target.id);
  assert.equal(meta[METADATA_KEY].previousSteer, "A");
  assert.deepEqual(meta[WORKERS_KEY], workers);
  assert.deepEqual(world.workspaces[1].metadata[assignmentKey], assignment);
  assert.deepEqual(world.sent.map(([id]) => id), [target.id]);
});

test("overlapping activations of the same tab and epoch share one outcome", async () => {
  const { world, workspace, target, paseo, activate } = activationWorld();
  const workspaceRef = paseo.workspaces.ref;
  const writingAuthority = Promise.withResolvers();
  const allowWrite = Promise.withResolvers();
  paseo.workspaces.ref = (id) => {
    const handle = workspaceRef(id);
    return {
      ...handle,
      async setMetadata(patch) {
        if (patch[METADATA_KEY]?.epoch === 4) {
          writingAuthority.resolve();
          await allowWrite.promise;
        }
        await handle.setMetadata(patch);
      },
    };
  };

  const first = activate();
  await Promise.race([writingAuthority.promise, first]);
  const second = activate();
  const completed = Promise.allSettled([first, second]);
  await new Promise((resolve) => setImmediate(resolve));
  allowWrite.resolve();
  const outcomes = (await completed).map((result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
  assert.equal(outcomes[0].status, "sent");
  assert.deepEqual(outcomes[0], outcomes[1]);
  assert.equal(workspace.metadata[METADATA_KEY].epoch, 4);
  assert.deepEqual(world.sent.map(([id]) => id), [target.id]);
});

test("activation refuses a busy live controller and a holder that appears after discovery", async () => {
  const { world, workspace, active, target, activate } = activationWorld();
  active.pendingPermissions = [{ id: "open" }];
  await assert.rejects(activate(), /active steer is busy/);
  active.archivedAt = "2026-11-26T11:59:00Z";
  await assert.rejects(activate(target.id, 3, workspace.id, { lock: async (_name, run) => {
    active.archivedAt = null;
    return run({ verify() {} });
  } }), /Active steer changed since discovery/);
  assert.equal(workspace.metadata[METADATA_KEY].epoch, 3);
  assert.deepEqual(world.sent, []);
});

test("activation refuses stale epochs, other workspaces, and non-steer or ambiguous targets", async () => {
  const { world, workspace, active, target, worker, alternative, activate } = activationWorld();
  await assert.rejects(activate(target.id, 2), /authority changed/);
  await assert.rejects(activate(target.id, 3, "wks_other"), /Unknown workspace/);
  await assert.rejects(activate(worker.id), /no longer a live steer/);
  assert.equal((await activate(active.id)).status, "sent");
  assert.equal((await activate(alternative.id)).status, "sent");
  await assert.rejects(activate(target.id, 3), /authority changed/);
  world.agents.push({ ...target, id: "duplicate-b" });
  await assert.rejects(activate(target.id, 4), /Target scope app Steer B: expected agent one active holder, found 2/);
  assert.equal(workspace.metadata[METADATA_KEY].activeAgentId, alternative.id);
  assert.equal(workspace.metadata[METADATA_KEY].epoch, 4);
  assert.deepEqual(world.sent.map(([id]) => id), [alternative.id]);
});

test("activation refuses a limited target and pending permissions before changing authority", async () => {
  const { world, workspace, target, activate } = activationWorld();
  workspace.metadata[AGENTS_KEY] = { [target.id]: { quotaLimit: { provider: target.provider, model: target.model } } };
  await assert.rejects(activate(), /cannot be activated: provider limit/);
  target.pendingPermissions = [{ id: "open" }];
  await assert.rejects(activate(), /permission request/);
  target.labels[LABEL.steerRole] = "advisor";
  await assert.rejects(activate(), /Only a live coordinator steer/);
  assert.equal(workspace.metadata[METADATA_KEY].epoch, 3);
  assert.deepEqual(world.sent, []);
});

test("activation only admits an unknown or depleted route with matching confirmation", async () => {
  for (const quota of ["unknown", "depleted"]) {
    const { world, workspace, target, activate } = activationWorld();
    const getZerosub = async () => null;
    if (quota === "depleted") {
      workspace.metadata[AGENTS_KEY] = { [target.id]: { quotaLimit: { provider: target.provider, model: target.model } } };
    }
    await assert.rejects(activate(target.id, 3, workspace.id, { getZerosub }), /cannot be activated/);
    await assert.rejects(activate(target.id, 3, workspace.id, {
      getZerosub, confirmQuota: quota === "depleted" ? "unknown" : "depleted",
    }), /cannot be activated/);
    assert.equal(workspace.metadata[METADATA_KEY].epoch, 3);
    assert.deepEqual(world.sent, []);
    const result = await activate(target.id, 3, workspace.id, {
      getZerosub, confirmQuota: quota, isFactoryPaused: async () => true,
      runCleanupFn: async () => assert.fail("do not spend a turn on context cleanup"),
    });
    assert.equal(result.status, "sent", result.detail);
    assert.equal(workspace.metadata[METADATA_KEY].activeAgentId, target.id);
    assert.deepEqual(world.sent.map(([id]) => id), [target.id]);
  }
});

test("a paused Factory refuses a standby taking control from a running takeover turn", async () => {
  const { world, workspace, target, paseo } = activationWorld();
  target.status = "running";
  const input = { workspaceId: workspace.id, to: "B", callerId: target.id };
  const preview = await handlers.previewSwitch(input, { paseo }, loader);
  await assert.rejects(handlers.applySwitch({ ...input, fingerprint: preview.fingerprint }, { paseo }, loader,
    { isFactoryPaused: async () => true }), /Factory is paused/);
  assert.equal(workspace.metadata[METADATA_KEY].epoch, 3);
  assert.deepEqual(world.sent, []);
});

test("activation rechecks the scope epoch under the handover lock", async () => {
  const { world, workspace, target, alternative, activate } = activationWorld();
  const scope = workspace.metadata[METADATA_KEY];
  await assert.rejects(activate(target.id, 3, workspace.id, { lock: async (_name, run) => {
    Object.assign(scope, { activeSteer: "C", activeAgentId: alternative.id, epoch: 4 });
    return run({ verify() {} });
  } }), /Scope state changed since discovery/);
  assert.equal(scope.epoch, 4);
  assert.equal(scope.activeAgentId, alternative.id);
  assert.deepEqual(world.sent, []);
});

test("resume inspection without a destination stays available; advisor output cannot borrow a coordinator target", async () => {
  const world = makeWorld();
  const [active, advisor] = world.agents;
  advisor.labels[LABEL.steerRole] = "advisor";
  const [workspace] = world.workspaces;
  workspace.metadata[`${METADATA_KEY}.checkpoint`] = { task: "SYNTHETIC_PRIVATE_CHECKPOINT" };
  workspace.metadata[AGENTS_KEY] = { "w-live": { note: "SYNTHETIC_PRIVATE_LOG" } };
  const paseo = fakePaseo(world);

  const manual = await handlers.getResume({ workspaceId: MAIN }, { paseo }, loader, { getZerosub: async () => null });
  assert.match(manual.brief, /SYNTHETIC_PRIVATE_CHECKPOINT/);
  for (const provider of [advisor.provider, active.provider]) {
    advisor.provider = provider;
    for (const address of [{ agentId: advisor.id }, { agentId: active.id, callerId: advisor.id }]) {
      await assert.rejects(handlers.getResume({ workspaceId: MAIN, ...address }, { paseo }, loader), (error) => {
        assert.match(error.message, /advisor brief requires verified/);
        assert.doesNotMatch(error.message, /SYNTHETIC_/);
        return true;
      });
    }
  }
  const unclassified = { ...advisor, id: "native-advisor", title: "[Advisor] Technical question", labels: {} };
  world.agents.push(unclassified);
  await assert.rejects(handlers.getResume({ workspaceId: MAIN, agentId: active.id, callerId: unclassified.id },
    { paseo }, loader), /recipient has no verified Factory identity/);

  await assert.rejects(handlers.getResume({ workspaceId: MAIN, agentId: active.id }, { paseo }, {
    ...loader,
    loadPromptOptions: async () => {
      active.labels[LABEL.steerRole] = "advisor";
      return loader.loadPromptOptions();
    },
  }, { getZerosub: async () => null }), /advisor brief requires verified/);
});

test("Fresh RPC refuses a newly sensitive route immediately before rewind and restores the staged action", async () => {
  const world = makeWorld();
  const [ws] = world.workspaces;
  const { id: agentId } = world.agents[0];
  const stage = { kind: "stage", wakeId: "staged-id", phase: "staged", packet: "pending brief" };
  ws.metadata[AGENTS_KEY] = { [agentId]: { action: stage } };
  const paseo = fakePaseo(world);
  const config = structuredClone(CONFIG);
  const effectReads = [];
  let pages = 0;
  const deps = {
    getScopePublic: async (current) => { effectReads.push(current.metadata.visibility); return current.metadata.visibility; },
    rewindClient: async () => ({
      fetchAgentTimeline: async () => {
        if (++pages === 3) {
          config.profiles.sol.sensitive = true;
          ws.metadata.visibility = false;
        }
        return { entries: [{ item: { type: "user_message", messageId: "point" } }] };
      },
      rewindAgent: async () => assert.fail("rewind must be refused before dispatch"),
      sendMessage: async () => assert.fail("brief must not be sent"),
    }),
  };
  const liveLoader = { ...loader, loadEffectiveConfig: async () => structuredClone(config) };
  const preview = await handlers.previewFresh({ workspaceId: MAIN }, { paseo }, liveLoader, deps);
  assert.equal(preview.refreshMode, "rewind");
  await assert.rejects(handlers.applyFresh({ workspaceId: MAIN, fingerprint: preview.fingerprint, deliver: "stage" },
    { paseo }, liveLoader, deps), /sensitive runtime requires a public scope/);
  assert.deepEqual(effectReads, [false]);
  assert.deepEqual(ws.metadata[AGENTS_KEY][agentId].action, stage);
  assert.equal(world.agents.length, 3);
  assert.deepEqual(world.sent, []);
});

test("Fresh RPC rechecks runtime after a successful rewind before sending the brief", async () => {
  const world = makeWorld();
  const [active] = world.agents;
  const paseo = fakePaseo(world);
  let rewinds = 0;
  const deps = {
    getScopePublic: async () => true,
    rewindClient: async () => ({
      fetchAgentTimeline: async () => ({ entries: [{ item: { type: "user_message", messageId: "point" } }] }),
      rewindAgent: async () => { rewinds++; active.provider = "muse"; },
      sendMessage: async () => assert.fail("brief must not be sent to the new runtime"),
    }),
  };
  const preview = await handlers.previewFresh({ workspaceId: MAIN }, { paseo }, loader, deps);
  const result = await handlers.applyFresh({ workspaceId: MAIN, fingerprint: preview.fingerprint, deliver: "send" },
    { paseo }, loader, deps);
  assert.equal(rewinds, 1);
  assert.equal(result.applied, true);
  assert.equal(result.delivered, false);
  assert.match(result.deliveryError, /verified sanitized brief/);
  assert.equal(result.staged, false);
  assert.equal(result.packet, "");
  assert.equal(world.workspaces[0].metadata[AGENTS_KEY][active.id].action.phase, "staged");
  assert.match(world.workspaces[0].metadata[AGENTS_KEY][active.id].action.packet, /Steer refresh/);
  assert.equal(world.workspaces[0].metadata[METADATA_KEY].epoch, 3);
  assert.deepEqual(world.sent, []);
});

test("Fresh retries journal contention after rewind and returns the staged result", async () => {
  const world = makeWorld();
  const [workspace] = world.workspaces;
  const [active] = world.agents;
  const paseo = fakePaseo(world);
  const ref = paseo.workspaces.ref;
  paseo.workspaces.ref = (id) => {
    const workspace = ref(id);
    return { ...workspace, setMetadata: (patch) => workspace.setMetadata(JSON.parse(JSON.stringify(patch))) };
  };
  let rewinds = 0;
  let lockBusy = false;
  const deps = {
    lock: async (name, run) => {
      if (lockBusy) {
        lockBusy = false;
        throw new LockBusy(`Workspace lock ${name} is held by another process`);
      }
      return run({ verify() {} });
    },
    rewindClient: async () => ({
      fetchAgentTimeline: async () => ({ entries: [{ item: { type: "user_message", messageId: "point" } }] }),
      rewindAgent: async () => { rewinds++; lockBusy = true; },
      sendMessage: async () => assert.fail("the staged brief must not be sent"),
    }),
  };
  const preview = await handlers.previewFresh({ workspaceId: MAIN }, { paseo }, loader, deps);
  assert.equal(preview.refreshMode, "rewind");
  const result = await handlers.applyFresh({ workspaceId: MAIN, fingerprint: preview.fingerprint, deliver: "stage" },
    { paseo }, loader, deps);
  const action = workspace.metadata[AGENTS_KEY][active.id].action;
  assert.equal(rewinds, 1);
  assert.equal(result.applied, true);
  assert.equal(result.delivered, false);
  assert.equal(result.staged, true);
  assert.equal(result.stagingError, null);
  assert.equal(result.stageId, action.wakeId);
  assert.equal(action.phase, "staged");
  assert.equal(action.facts.refreshed.messageId, "point");
  assert.equal(workspace.metadata[METADATA_KEY].epoch, 3);
  assert.equal(world.agents.length, 3);
  assert.deepEqual(world.sent, []);
});

for (const deliver of ["stage", "send"]) {
  test(`post-boot settles a Fresh rewind after restart with delivery set to ${deliver}`, async () => {
    const world = makeWorld();
    const [workspace] = world.workspaces;
    const [active] = world.agents;
    const paseo = fakePaseo(world);
    let rewinds = 0;
    const deps = {
      lock: async (_name, run) => {
        if (rewinds) throw new Error("Factory journal unavailable");
        return run({ verify() {} });
      },
      rewindClient: async () => ({
        fetchAgentTimeline: async () => ({ entries: [{ item: { type: "user_message", messageId: "point" } }] }),
        rewindAgent: async () => { rewinds++; },
        sendMessage: async (id, text, options) => { world.sent.push([id, text, options]); },
      }),
    };
    const preview = await handlers.previewFresh({ workspaceId: MAIN }, { paseo }, loader, deps);
    const result = await handlers.applyFresh({ workspaceId: MAIN, fingerprint: preview.fingerprint, deliver },
      { paseo }, loader, deps);
    assert.equal(rewinds, 1);
    assert.equal(result.applied, true);
    assert.equal(result.refreshMode, "rewind");
    assert.equal(result.staged, false);
    assert.equal(result.delivered, deliver === "send");
    assert.match(result.stagingError, /Rewind applied.*Factory journal unavailable/);
    assert.equal(workspace.metadata[AGENTS_KEY][active.id].action.phase, "rewinding");
    const restarted = structuredClone(world);
    const postBoot = await import(`../server/supervise.ts?fresh-tab-restart-${deliver}`);
    const boot = await import(`../server/boot-check.ts?fresh-tab-restart-${deliver}`);
    assert.equal(postBoot.isBootCheckDone(), false);
    const recovery = { settings: { enabled: false }, delivery: { lock: withLock, rewindClient: deps.rewindClient } };
    const connection = fakePaseo(restarted);
    const marks = await boot.ensureBootChecked(connection, {
      getDaemonStartedAt: async () => new Date(Date.now() + 1000).toISOString(), log: () => {},
    });
    assert.ok(Array.isArray(marks));
    assert.equal(restarted.workspaces[0].metadata[AGENTS_KEY][active.id].action.phase, "rewinding");
    await postBoot.runBootFinished(connection, marks, recovery);
    const action = restarted.workspaces[0].metadata[AGENTS_KEY][active.id].action;
    assert.equal(action.phase, deliver === "stage" ? "staged" : "done");
    assert.equal(action.facts.refreshed.messageId, "point");
    assert.match(action.packet, /Steer refresh/);
    assert.deepEqual(await postBoot.flushAllScopes(connection, recovery), []);
    assert.equal(rewinds, 1);
    assert.equal(restarted.agents.length, 3);
    assert.equal(restarted.sent.length, deliver === "send" ? 1 : 0);
    if (deliver === "send") assert.equal(action.facts.refreshed.briefMessageId, restarted.sent[0][2].messageId);
  });
}

test("Fresh settles the rewind and stage together after workspace contention", async () => {
  const world = makeWorld();
  const [workspace] = world.workspaces;
  const [active] = world.agents;
  const paseo = fakePaseo(world);
  let rewinds = 0;
  let contended = false;
  const deps = {
    lock: (name, run) => {
      if (!contended && rewinds) {
        contended = true;
        throw new LockBusy("assignment recovery owns the lock");
      }
      return withLock(name, run);
    },
    rewindClient: async () => ({
      fetchAgentTimeline: async () => ({ entries: [{ item: { type: "user_message", messageId: "point" } }] }),
      rewindAgent: async () => { rewinds++; },
      sendMessage: async () => assert.fail("the staged brief must not be sent"),
    }),
  };
  const preview = await handlers.previewFresh({ workspaceId: MAIN }, { paseo }, loader, deps);
  const result = await handlers.applyFresh({ workspaceId: MAIN, fingerprint: preview.fingerprint, deliver: "stage" },
    { paseo }, loader, deps);
  assert.equal(result.applied, true);
  assert.equal(result.staged, true);
  assert.equal(result.stageId, workspace.metadata[AGENTS_KEY][active.id].action.wakeId);
  assert.equal(result.stagingError, null);
  assert.equal(contended, true);
  assert.equal(rewinds, 1);
  assert.equal(world.agents.length, 3);
});

test("Fresh sends outside the workspace lock and tracks the turn through slower contention", async () => {
  const world = makeWorld();
  const [workspace] = world.workspaces;
  const [active] = world.agents;
  const paseo = fakePaseo(world);
  const { handleTurnBefore } = await import("../server/turn-hook.ts");
  const deps = {
    rewindClient: async () => ({
      fetchAgentTimeline: async () => ({ entries: [{ item: { type: "user_message", messageId: "point" } }] }),
      rewindAgent: async () => {},
      sendMessage: async (id) => {
        const held = await acquireLock(workspaceLockName(workspace.id));
        const unlock = setTimeout(() => void held.release(), 2_150);
        try {
          await handleTurnBefore({ agent: { id }, turnId: "fresh-turn" }, { paseo });
          assert.equal(workspace.metadata[AGENTS_KEY][id].openTurnId, "fresh-turn");
        } finally {
          clearTimeout(unlock);
          await held.release();
        }
      },
    }),
  };
  const preview = await handlers.previewFresh({ workspaceId: MAIN }, { paseo }, loader, deps);
  const result = await handlers.applyFresh({ workspaceId: MAIN, fingerprint: preview.fingerprint, deliver: "send" },
    { paseo }, loader, deps);
  assert.equal(result.applied, true);
  assert.equal(result.delivered, true, result.deliveryError);
  assert.equal(result.to, active.id);
  assert.equal(world.agents.length, 3);
});

test("steer creation reports a missing slot before looking up the workspace", async () => {
  const world = makeWorld();
  await assert.rejects(handlers.applySteerAddRpc(
    { workspaceId: MAIN, fingerprint: "confirmation-without-slot" }, { paseo: fakePaseo(world) }, loader,
  ), /Steer creation requires a slot/);
  assert.equal(world.agents.length, 3);
});

test("steer creation preview binds discovery, preferences and revision to one settings state", async () => {
  const world = makeWorld();
  const paseo = fakePaseo(world);
  const values = { profiles: structuredClone(CONFIG.profiles), slots: { ...CONFIG.steers.slots },
    prepare: [...CONFIG.steers.prepare], initialActive: CONFIG.steers.initialActive,
    workerPriority: [...CONFIG.workers.priority], githubOwner: "example", checkoutRoot: ROOT,
    quota: { exhaustedPct: 90, warnPct: 70 } };
  let reads = 0;
  const settings = { read: async () => {
    reads++;
    const snapshot = structuredClone(values);
    if (reads > 1) snapshot.profiles.sol.model = "changed-elsewhere";
    return { status: "ready", revision: `r${reads}`, values: snapshot };
  } };
  const out = await handlers.previewSteerAdd({ repo: SCOPE, slot: "C", spec: "sol" },
    { paseo }, createConfigLoader(settings), settings, async () => null);
  assert.equal(reads, 1);
  assert.equal(out.revision, "r1");
  assert.equal(out.model, "gpt-6.2-sol");
  assert.deepEqual(out.values, values, "a one-run creation returns the original host preferences");
  assert.equal(out.values.slots.C, undefined);
  await assert.rejects(handlers.applySteerAddRpc({ workspaceId: MAIN, slot: "C", spec: "sol",
    fingerprint: out.fingerprint, revision: out.revision }, { paseo }, createConfigLoader(settings), settings), /settings changed/);
  assert.equal(world.agents.length, 3, "preview creates no agent");
  assert.equal(world.sent.length, 0);
});

test("steer creation preview and apply refuse a sensitive profile when scope visibility is unknown", async () => {
  const world = makeWorld();
  const paseo = fakePaseo(world);
  const config = structuredClone(CONFIG);
  config.profiles.sol.sensitive = true;
  const values = { profiles: structuredClone(config.profiles), slots: { ...config.steers.slots },
    prepare: [...config.steers.prepare], initialActive: config.steers.initialActive,
    workerPriority: [...config.workers.priority], githubOwner: "example", checkoutRoot: ROOT,
    quota: { exhaustedPct: 90, warnPct: 70 } };
  const settings = { read: async () => ({ status: "ready", revision: "r1", values }) };
  const preview = await handlers.previewSteerAdd({ repo: SCOPE, slot: "C", spec: "sol" },
    { paseo }, createConfigLoader(settings), settings, async () => null);
  assert.equal(preview.profile, null);
  assert.equal(preview.fingerprint, null);
  assert.match(preview.text, /scope publicity is unknown; public scope required/);

  await assert.rejects(handlers.applySteerAddRpc({ repo: SCOPE, slot: "C", spec: "sol", fingerprint: "old" },
    { paseo }, { loadEffectiveConfig: async () => config }, null,
    { readZerosub: async () => null, getZerosub: async () => null }), /public scope required/);
  assert.equal(world.agents.length, 3);
});

test("steer add serializes competing confirmations and reuses an archived letter with a new key", async () => {
  const world = makeWorld();
  const paseo = fakePaseo(world);
  world.agents[1].labels = {};
  world.agents[1].status = "closed";
  const values = { profiles: structuredClone(CONFIG.profiles), slots: { ...CONFIG.steers.slots, C: "sonnet" },
    prepare: [...CONFIG.steers.prepare], initialActive: CONFIG.steers.initialActive,
    workerPriority: [...CONFIG.workers.priority], githubOwner: "example", checkoutRoot: ROOT,
    quota: { exhaustedPct: 90, warnPct: 70 } };
  const original = structuredClone(values);
  const settings = { read: async () => ({ status: "ready", revision: "r1", values }) };
  const configLoader = createConfigLoader(settings);
  const receipts = new Map();
  const readZerosub = async () => null;
  const lookupReceipt = async (_, key) => receipts.get(key) ?? null;
  const deps = { lookupReceipt, readZerosub, getZerosub: readZerosub };
  const preview = (spec) => handlers.previewSteerAdd(
    { workspaceId: MAIN, spec }, { paseo }, configLoader, settings, readZerosub,
  );
  const apply = (spec, plan) => handlers.applySteerAddRpc(
    { workspaceId: MAIN, slot: plan.slot, spec, fingerprint: plan.fingerprint, revision: plan.revision, creationId: plan.creationId },
    { paseo }, configLoader, settings, deps,
  );
  const firstPlan = await preview("sol");
  const secondPlan = await preview("sonnet");
  assert.equal(firstPlan.slot, "C");
  assert.equal(secondPlan.slot, "C");
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const writes = [];
  world.createAgent = async (workspaceId, req) => {
    const existing = receipts.get(req.idempotencyKey);
    if (existing) throw new Error("Live replay should use the receipt directly");
    writes.push(req);
    if (writes.length === 1) {
      entered.resolve();
      await release.promise;
    }
    const [provider, model] = req.config.provider.split("/");
    const agent = { id: `steer-created-${writes.length}`, workspaceId, provider, model, title: req.title, labels: req.labels, metadata: req.metadata };
    world.agents.push(agent);
    receipts.set(req.idempotencyKey, { phase: "completed", idempotencyKey: req.idempotencyKey, agentId: agent.id });
    if (writes.length === 1) {
      throw new Error("Connection lost after native creation completed");
    }
    return { refresh: async () => ({ agent }) };
  };

  const running = apply("sol", firstPlan);
  await Promise.race([entered.promise, running]);
  try {
    await assert.rejects(apply("sonnet", secondPlan), /lock .*held by another process/);
  } finally {
    release.resolve();
  }
  await assert.rejects(running, /Connection lost after native creation completed/);
  const created = world.agents.at(-1);
  assert.equal(world.workspaces[0].metadata[`${METADATA_KEY}.steer-add-pending`].key, writes[0].idempotencyKey);
  const replay = await apply("sol", firstPlan);
  assert.equal(replay.reused, true);
  assert.equal(replay.agentId, created.id);
  assert.equal(world.workspaces[0].metadata[`${METADATA_KEY}.steer-add-pending`], null);
  await assert.rejects(apply("sonnet", secondPlan), /already occupied by live steer/);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].metadata[LABEL.steerRole], "coordinator");
  assert.equal(writes[0].metadata["zerosub.account"], undefined);

  created.archivedAt = "2026-11-26T20:00:00Z";
  const replacement = await preview("sol");
  assert.equal(replacement.slot, "C");
  assert.notEqual(replacement.fingerprint, firstPlan.fingerprint);
  await assert.rejects(apply("sol", firstPlan), /Something changed since the steer-add preview/);
  const applied = await apply("sol", replacement);
  assert.notEqual(applied.agentId, created.id);
  assert.notEqual(writes[1].idempotencyKey, writes[0].idempotencyKey);
  assert.deepEqual(values, original);
  assert.equal(world.workspaces[0].metadata[METADATA_KEY].activeSteer, "A");
  assert.equal(world.sent.length, 0);
});

test("steer add replays the recorded unpinned request from a completed receipt", async () => {
  const world = makeWorld();
  const paseo = fakePaseo(world);
  const settings = { read: async () => ({ status: "ready", revision: "r1", values: {
    profiles: CONFIG.profiles, slots: CONFIG.steers.slots, prepare: CONFIG.steers.prepare,
    initialActive: CONFIG.steers.initialActive, workerPriority: CONFIG.workers.priority,
    githubOwner: "example", checkoutRoot: ROOT, quota: { exhaustedPct: 90, warnPct: 70 },
  } }) };
  const configLoader = createConfigLoader(settings);
  const readZerosub = async () => null;
  const preview = await handlers.previewSteerAdd({ workspaceId: MAIN, spec: "sol" },
    { paseo }, configLoader, settings, readZerosub);
  const key = preview.text.match(/\[(wsf:[^\]]+)\]/)[1];
  const expectedMetadata = { [LABEL.steerRole]: "coordinator" };
  // The receipt can be visible before the tab appears in the list.
  const agent = {
    id: "receipt-agent", workspaceId: MAIN, title: `Steer ${preview.slot}`,
    labels: { [LABEL.repo]: preview.repo, [LABEL.scope]: preview.scope, [LABEL.role]: "steer", [LABEL.slot]: preview.slot },
    provider: preview.provider, model: preview.model, metadata: { ...expectedMetadata, "zerosub.account": "routed-account" },
  };
  const lookupReceipt = async (_, idempotencyKey) => idempotencyKey === key
    ? { idempotencyKey, phase: "completed", agentId: agent.id, agent }
    : null;
  const writes = [];
  world.createAgent = async (_, req) => {
    writes.push(req);
    assert.equal(req.idempotencyKey, key);
    assert.deepEqual(req.metadata, expectedMetadata);
    return { refresh: async () => ({ agent }) };
  };
  const result = await handlers.applySteerAddRpc({
    workspaceId: MAIN, slot: preview.slot, spec: "sol", fingerprint: preview.fingerprint,
    revision: preview.revision, creationId: preview.creationId,
  }, { paseo }, configLoader, settings, { lookupReceipt, readZerosub });
  assert.equal(result.reused, true);
  assert.equal(result.agentId, agent.id);
  assert.equal(writes.length, 1);
});

test("workspace status counts queued wakes from completed workers", async () => {
  const world = makeWorld();
  world.workspaces[0].metadata[WORKERS_KEY]["w-done"] = {
    id: "w-done", state: "done", pendingWake: { state: "done", queuedAt: "2026-11-26T18:01:00Z" },
  };
  world.agents.push({ ...world.agents[2], id: "w-done" });
  const status = await handlers.getStatus({ workspaceId: MAIN }, { paseo: fakePaseo(world) }, loader);
  assert.equal(status.pendingWorkerWakeCount, 1);
  assert.ok(status.openWorkers.every((worker) => worker.id !== "w-done"));
});

test("getStatus and getWorkers match core text formatting", async () => {
  const world = makeWorld();
  const paseo = fakePaseo(world);
  const status = await handlers.getStatus({ repo: SCOPE }, { paseo }, loader);
  assert.equal(status.text, formatStatus(status));

  const workers = await handlers.getWorkers({ repo: SCOPE }, { paseo }, loader);
  const expectedReport = workersReport(world.workspaces[0].metadata[WORKERS_KEY]).filter(({ id }) => id === "w-live");
  assert.equal(workers.text, formatWorkersText(SCOPE, 3, expectedReport));
});

test("status and resume show the selected steer’s own account and current model windows", async () => {
  const world = makeWorld();
  const paseo = fakePaseo(world);
  const now = Date.now();
  const sampledAt = new Date(now - 7 * 60_000).toISOString();
  const quotaSource = {
    getQuotaSampleMinutes: async () => 5,
    zerosub: {
      accounts: [
        { id: "acc-live", family: "codex", auth: "subscription", label: "private@example.invalid", sampledAt,
          windows: [{ id: "5h", usedPct: 94 }, { id: "weekly", usedPct: 24 }] },
        { id: "acc-standby", family: "claude", auth: "subscription", sampledAt,
          windows: [
            { id: "seven_day_sonnet", usedPct: 13.5 },
            { id: "seven_day_opus", usedPct: 99 },
            { id: "5h", usedPct: 100, resetsAt: new Date(now - 1000).toISOString() },
          ] },
      ],
      agentAccount: { "steer-a": "acc-live", "steer-b": "acc-standby" },
      pending: {},
    },
  };
  const activeQuota = "Subscription 1 · 5-hour 94% used, Weekly 24% used";
  const standbyQuota = "Subscription 2 · Sonnet weekly 13.5% used";
  const status = await handlers.getStatus({ repo: SCOPE }, { paseo }, loader, quotaSource);
  assert.deepEqual(status.steers.map(({ quota }) => quota), [activeQuota, standbyQuota]);
  assert.ok(status.text.includes(activeQuota) && status.text.includes(standbyQuota));
  assert.doesNotMatch(status.text, /private@example\.invalid|acc-live|acc-standby/);
  for (const [agentId, quota] of [[undefined, activeQuota], ["steer-a", activeQuota], ["steer-b", standbyQuota]]) {
    const res = await handlers.getResume({ repo: SCOPE, agentId }, { paseo }, loader, quotaSource);
    assert.match(res.brief, /Worker model: codex\/gpt-6\.2-sol/);
    assert.equal(res.openWorkers.length, 1);
    assert.equal(res.openWorkers[0].id, "w-live");
    assert.deepEqual(res.brief.match(/^Quota: .+$/gm), [`Quota: ${quota}`]);
  }
  assert.match(await handlers.createResumeBriefBuilder(loader, quotaSource)(paseo, MAIN, "steer-a"),
    /^Quota: codex \(acc-live\) 94% used$/m);
});

test("pickWorker and startWorkerRpc agree and record a failed route", async () => {
  const world = makeWorld();
  const paseo = fakePaseo(world);
  // No live ZeroSub state: worker selection must be deterministic in tests.
  const noZerosub = { getZerosub: async () => null, lookupReceipt: async () => null };
  const initialPick = await handlers.pickWorker({ repo: SCOPE }, { paseo }, loader, noZerosub);
  assert.equal(initialPick.profile, "sol");
  const explicit = await handlers.startWorkerRpc({ repo: SCOPE, callerId: "steer-a", task: "Check docs", profile: "sonnet" }, { paseo }, loader, noZerosub);
  assert.equal(explicit.profile, "sonnet");
  await assert.rejects(handlers.startWorkerRpc({ repo: SCOPE, callerId: "steer-a", task: "Check docs", profile: "unknown" }, { paseo }, loader, noZerosub), /unknown profile/);

  const failed = { repo: SCOPE, failed: "sol", reason: "429 rate limit" };
  await assert.rejects(handlers.pickWorker({ ...failed, agentId: "steer-b" }, { paseo }, loader, noZerosub), /active steer changed/i);
  const pickAfterFail = await handlers.pickWorker({ ...failed, agentId: "steer-a" }, { paseo }, loader, noZerosub);
  assert.equal(pickAfterFail.profile, "sonnet");
  assert.match(pickAfterFail.text, /skipped "sol": recently failed/);
  await assert.rejects(handlers.startWorkerRpc({ repo: SCOPE, callerId: "steer-a", task: "Check docs", profile: "sol" }, { paseo }, loader, noZerosub), /recently failed/);

  const started = await handlers.startWorkerRpc({
    repo: SCOPE, callerId: "steer-a", task: "Check docs", title: "Docs", apply: true,
  }, { paseo }, loader, noZerosub);
  assert.equal(started.profile, "sonnet");
  assert.match(started.text, /^Started worker w-created-4 \(claude\/claude-sonnet\) in app$/);
});

test("native profile carries mode, thinking, system prompt and options through worker and steer creation", async () => {
  const world = makeWorld();
  world.agents[1].status = "idle";
  world.providers[0].models[0].thinkingOptions = [{ id: "high" }];
  const profile = {
    id: "native-id", name: "Build and test", provider: "codex", model: "gpt-6.2-sol", modeId: "full-access",
    thinkingOptionId: "high", systemPrompt: "Validate the sample build.", featureValues: { fast: false }, options: { fast: true },
  };
  const hostSettings = { read: async () => ({ status: "ready", revision: "r1", values: {
    githubOwner: "example", checkoutRoot: ROOT, steerPriority: [], workerPriority: [], advisorPriority: [],
    agentProfilePriority: { workerPriority: [{ id: profile.id }], steerPriority: [{ id: profile.id }] },
  } }) };
  const paseo = { ...fakePaseo(world), config: { get: async () => ({ config: { agentProfiles: [profile] } }) } };
  const nativeLoader = createConfigLoader(hostSettings, loader.loadPromptOptions, paseo);
  const requests = [];
  world.createAgent = async (workspaceId, req) => {
    requests.push(req);
    return { refresh: async () => ({ agent: { id: "created-worker", workspaceId, labels: {
      ...req.labels, ...(req.parent ? { [PARENT_LABEL]: req.parent } : {}),
    }, metadata: req.metadata } }) };
  };
  const opts = { getZerosub: async () => null, lookupReceipt: async () => null };
  const pick = await handlers.pickWorker({ repo: SCOPE, profile: profile.name }, { paseo }, nativeLoader, opts);
  assert.equal(pick.profileId, profile.id);
  assert.equal(pick.thinking, "high");
  assert.equal(pick.mode, "full-access");
  const started = await handlers.startWorkerRpc({ repo: SCOPE, callerId: "steer-a", task: "Build", profile: profile.id, apply: true }, { paseo }, nativeLoader, opts);
  assert.equal(started.profileId, profile.id);
  const expected = {
    provider: "codex/gpt-6.2-sol", modeId: "full-access", thinkingOptionId: "high", systemPrompt: profile.systemPrompt, options: { fast: true },
  };
  assert.deepEqual(requests[0].config, expected);
  assert.match(requests[0].prompt, /CHECKPOINT/);
  const { planSteerAdd } = await import("../server/core/steer-add.mjs");
  const config = await nativeLoader.loadEffectiveConfig();
  const steer = planSteerAdd(config, world.providers, world.agents, { slot: "C", profile: profile.name, workspaceId: MAIN, scopeId: SCOPE });
  assert.deepEqual(steer.op.params.config, expected);
  assert.equal(steer.profileName, profile.name);
  profile.name = "Renamed build";
  const renamed = planSteerAdd(await nativeLoader.loadEffectiveConfig(), world.providers, world.agents, {
    slot: "C", profile: profile.id, workspaceId: MAIN, scopeId: SCOPE,
  });
  assert.deepEqual(renamed.fingerprintInput, steer.fingerprintInput);
  assert.deepEqual(renamed.op.params, steer.op.params);
  profile.name = "Build and test";
  const handover = await handlers.previewSwitch({ repo: SCOPE, to: "B" }, { paseo }, nativeLoader, opts);
  assert.match(handover.packet, /mode full-access, thinking high\) \(Build and test\)/);
});

test("worker start pins an explicit ZeroSub account and preserves default routing", async () => {
  const world = makeWorld();
  const paseo = fakePaseo(world);
  const available = { id: "codex-fixture", family: "codex", label: "Fixture", maxUsedPct: 0 };
  const accounts = [
    available,
    { id: "busy", family: "codex", label: "Busy", limitedUntil: "2099-01-01T00:00:00Z" },
    { id: "other", family: "claude", label: "Other", maxUsedPct: 0 },
    { id: "dupe1", family: "codex", label: "Duplicate" },
    { id: "dupe2", family: "codex", label: "duplicate" },
  ];
  const deps = { getZerosub: async () => ({ accounts, agentAccount: {}, pending: {} }), lookupReceipt: async () => null };
  const start = (account) => handlers.startWorkerRpc({ repo: SCOPE, callerId: "steer-a",
    task: "Check the fixture", spec: "codex/gpt-6.2-sol", apply: true, account }, { paseo }, loader, deps);
  for (const [selector, error] of [["missing", /unknown ZeroSub account/i], ["duplicate", /ambiguous/i],
    ["other", /another provider.*codex/i], ["busy", /exhausted/i]]) {
    await assert.rejects(start(selector), error);
  }
  assert.equal(world.agents.length, 3);
  const automatic = await start(undefined);
  assert.equal(world.agents.find(({ id }) => id === automatic.agentId).metadata["zerosub.account"], undefined);
  const pinned = await start("fIXTURE");
  assert.equal(pinned.accountId, available.id);
  assert.notEqual(pinned.agentId, automatic.agentId);
  assert.equal(world.agents.find(({ id }) => id === pinned.agentId).metadata["zerosub.account"], available.id);
  const byId = await start(available.id);
  assert.equal(byId.accountId, available.id);
});

test("worker start creates the requested model using the active project's mode", async () => {
  const world = makeWorld();
  world.agents[0].currentModeId = "workspace-write";
  world.providers[0].modes.push({ id: "workspace-write" });
  world.providers[0].models.push({ id: "another-model", thinkingOptions: [{ id: "high" }] });
  const requests = [];
  world.createAgent = async (workspaceId, req) => {
    requests.push(req);
    return { refresh: async () => ({ agent: { id: "created-worker", workspaceId,
      labels: { ...req.labels, [PARENT_LABEL]: req.parent }, metadata: req.metadata } }) };
  };
  const input = { repo: SCOPE, callerId: "steer-a", task: "Check docs", spec: "codex/another-model",
    thinking: "high", projectMode: true, apply: true };
  const options = { getZerosub: async () => null, lookupReceipt: async () => null };
  await handlers.startWorkerRpc(input, { paseo: fakePaseo(world) }, loader, options);
  assert.deepEqual(requests[0].config, { provider: "codex/another-model", modeId: "workspace-write", thinkingOptionId: "high" });
  await handlers.startWorkerRpc({ ...input, mode: "full-access" }, { paseo: fakePaseo(world) }, loader, options);
  assert.equal(requests[1].config.modeId, "full-access");
  assert.notEqual(requests[1].idempotencyKey, requests[0].idempotencyKey);
});

test("an explicitly requested worker profile still obeys role, privacy and catalog restrictions", async () => {
  for (const reason of ["advisor", "sensitive", "catalog"]) {
    const world = makeWorld();
    const config = structuredClone(CONFIG);
    if (reason === "advisor") config.profiles.sonnet.advisor = true;
    if (reason === "sensitive") config.profiles.sonnet.sensitive = true;
    if (reason === "catalog") world.providers[1].enabled = false;
    const customLoader = { ...loader, loadEffectiveConfig: async () => config };
    await assert.rejects(handlers.startWorkerRpc({ repo: SCOPE, callerId: "steer-a", task: "Work", profile: "sonnet", apply: true },
      { paseo: fakePaseo(world) }, customLoader, { getZerosub: async () => null, lookupReceipt: async () => null }),
    /No startable worker profile/, reason);
    assert.equal(world.agents.length, 3, reason);
  }
});

test("checkpoint, self-takeover switch, and assign preserve caller guards", async () => {
  const world = makeWorld();
  const paseo = fakePaseo(world);
  const previewCp = await handlers.previewCheckpoint({ repo: SCOPE, fromAgent: "steer-a" }, { paseo }, loader);
  await assert.rejects(
    handlers.writeCheckpointRpc({ repo: SCOPE, fromAgent: "steer-a", fingerprint: previewCp.fingerprint, callerId: "steer-b" }, { paseo }, loader),
    /unique active steer/,
  );
  const cp = await handlers.writeCheckpointRpc({ repo: SCOPE, fromAgent: "steer-a", fingerprint: previewCp.fingerprint, callerId: "steer-a" }, { paseo }, loader);
  assert.equal(cp.checkpoint.task, "From steer A");

  // Self-takeover by running Steer B succeeds and sends nothing to itself.
  const previewSw = await handlers.previewSwitch({ repo: SCOPE, to: "B", callerId: "steer-b" }, { paseo }, loader);
  const switched = await handlers.applySwitch({
    repo: SCOPE, to: "B", fingerprint: previewSw.fingerprint, callerId: "steer-b", deliver: "send",
  }, { paseo }, loader);
  assert.equal(switched.applied, true);
  assert.equal(switched.selfTakeover, true);
  assert.equal(switched.delivered, false);
  assert.deepEqual(world.sent, []);

  // Assign from Steer B (now active in its own scope) with --no-send writes checkpoint without sending.
  const noZerosub = { getZerosub: async () => null };
  const previewA = await handlers.previewAssign({ repo: SCOPE, task: "Follow up", callerId: "steer-b" }, { paseo }, loader, noZerosub);
  const assigned = await handlers.applyAssign({
    repo: SCOPE, task: "Follow up", fingerprint: previewA.fingerprint, callerId: "steer-b", send: false,
  }, { paseo }, loader, noZerosub);
  assert.equal(assigned.applied, true);
  assert.equal(assigned.delivered, false);
  assert.deepEqual(world.sent, []);
});

test("assign rejects a non-Factory requester before preview", async () => {
  const world = makeWorld();
  await assert.rejects(handlers.previewAssign({ repo: SCOPE, task: "Work", callerId: "unknown" },
    { paseo: fakePaseo(world) }, loader, { getZerosub: async () => null }),
  /Requester unknown is not a registered Factory steer.*active steer/);
  await assert.rejects(handlers.previewAssign({ repo: SCOPE, task: "Work", callerId: "w-live" },
    { paseo: fakePaseo(world) }, loader, { getZerosub: async () => null }),
  /Requester w-live is not the active Factory steer/);
});

test("active domain and hub steers may switch children but unrelated or stale callers cannot", async () => {
  for (const kind of ["domain", "hub", "unrelated", "inactive", "stale"]) {
    const world = makeWorld();
    const [target] = world.workspaces;
    target.metadata[METADATA_KEY].scope.domain = "domain";
    world.agents[1].status = "idle";
    world.agents = world.agents.filter((agent) => agent.labels[LABEL.role] === "steer");
    const id = kind === "hub" ? "hub" : kind === "unrelated" ? "other" : "domain";
    const workspaceId = `wks_${kind}`;
    world.workspaces.push({
      ...structuredClone(target), id: workspaceId, title: id, name: id,
      workspaceDirectory: join(ROOT, id),
      metadata: { [METADATA_KEY]: { main: true, activeSteer: "A", epoch: 1,
        scope: { id, kind: kind === "hub" ? "hub" : "dir", locator: join(ROOT, id) } } },
    });
    const parent = { ...world.agents[0], id: `${kind}-steer`, title: "Steer A", workspaceId,
      labels: { [LABEL.role]: "steer", [LABEL.slot]: "A", [LABEL.scope]: id } };
    world.agents.push(parent);
    if (kind === "inactive") parent.labels[LABEL.slot] = "B";
    const context = { paseo: fakePaseo(world) };
    const input = { repo: SCOPE, to: "B", callerId: parent.id };
    if (kind === "unrelated" || kind === "inactive") {
      await assert.rejects(handlers.previewSwitch(input, context, loader), /not authorized|not the active Factory steer/, kind);
      assert.equal(target.metadata[METADATA_KEY].activeSteer, "A");
      continue;
    }
    const preview = await handlers.previewSwitch(input, context, loader, { getZerosub: async () => null });
    if (kind === "stale") {
      const ref = context.paseo.workspaces.ref;
      context.paseo.workspaces.ref = (id) => {
        const handle = ref(id);
        if (id !== workspaceId) return handle;
        return { ...handle, refresh: async () => {
          world.workspaces.find((entry) => entry.id === workspaceId).metadata[METADATA_KEY].epoch = 2;
          return handle.refresh();
        } };
      };
    }
    const apply = () => handlers.applySwitch({ ...input, fingerprint: preview.fingerprint, deliver: "none" },
      context, loader, { workerHandoverCli: () => {}, getZerosub: async () => null });
    if (kind === "domain" || kind === "hub") {
      assert.equal((await apply()).applied, true, kind);
      assert.equal(target.metadata[METADATA_KEY].activeSteer, "B");
    } else {
      await assert.rejects(apply(), /not authorized|not the active Factory steer|Requester stale-steer in scope domain.*Scope state changed/, kind);
      assert.equal(target.metadata[METADATA_KEY].activeSteer, "A");
    }
  }
});

test("an outgoing steer can queue its own handoff until the exact checkpoint and idle are both observed", async () => {
  const { handleTurnAfter } = await import("../server/turn-hook.ts");
  const { flushAllScopes } = await import("../server/supervise.ts");
  for (const order of ["checkpoint first", "idle first", "no checkpoint", "malformed checkpoint", "missed hook",
    "target replaced", "new source turn", "late hook", "target starts during apply"]) {
    const world = makeWorld();
    const [source, target] = world.agents;
    world.agents = [source, target];
    const workspaceId = `${MAIN}_queued_${process.pid}`;
    world.workspaces[0].id = workspaceId;
    source.workspaceId = target.workspaceId = workspaceId;
    source.status = "running";
    source.activeTurn = { turnId: "requesting-turn" };
    target.status = "idle";
    const metadata = world.workspaces[0].metadata;
    metadata[AGENTS_KEY] = { [source.id]: { openTurnId: "requesting-turn" } };
    metadata[CHECKPOINT_KEY] = { task: "Old checkpoint", epoch: 3 };
    const paseo = fakePaseo(world);
    const agentRef = paseo.agents.ref;
    const finalTask = "Verify the review branch. ".repeat(26) + "User approved pushing fixes to this branch.";
    const finalAnswer = order === "malformed checkpoint" ? "CHECKPOINT\ntask: example\n\nMore prose" :
      `\`\`\`text\nCHECKPOINT\ntask: ${finalTask}\ntests: npm test\nblockers: none\nnext: review\n\`\`\``;
    paseo.agents.ref = (id) => ({ ...agentRef(id), timeline: { refetch: async () => ({ entries: id === source.id ? [{
      ...(order === "no checkpoint" ? {} : { turnId: "requesting-turn" }),
      item: { type: "assistant_message", text: finalAnswer },
    }] : [] }) } });
    const delivery = { getZerosub: async () => null, workerHandoverCli: () => {} };
    let configReads = 0;
    const flushLoader = order === "target starts during apply" ? { ...loader, loadEffectiveConfig: async () => {
      // The second read is the privacy check inside the switch lock.
      if (++configReads === 2) target.status = "running";
      return loader.loadEffectiveConfig();
    } } : loader;
    const flush = () => flushAllScopes(paseo, { bootCheckDone: true, settings: { enabled: false }, delivery,
      finishQueuedSwitch: (client, workspaceId) => handlers.finishQueuedSwitch(client, workspaceId, flushLoader, delivery),
    });
    const finish = () => handleTurnAfter({ agent: { id: source.id }, turnId: "requesting-turn", outcome: { kind: "completed" } },
      { paseo }, { getConfig: loader.loadEffectiveConfig, getZerosub: delivery.getZerosub });
    const idle = () => { source.status = "idle"; source.activeTurn = null; };
    const input = { workspaceId, to: "B", callerId: source.id };
    await assert.rejects(handlers.previewSwitch({ ...input, callerId: target.id }, { paseo }, loader), /Active Steer A is running/);
    const preview = await handlers.previewSwitch(input, { paseo }, loader);
    assert.equal(preview.requestingTurn, "requesting-turn");
    const request = { ...input, fingerprint: preview.fingerprint, wait: true };
    assert.equal((await handlers.applySwitch(request, { paseo }, loader, delivery)).queued, true);
    assert.equal((await handlers.applySwitch(request, { paseo }, loader, delivery)).queued, true);
    assert.equal(metadata[METADATA_KEY].epoch, 3);
    await flush();
    if (order === "idle first") idle();
    else if (order === "late hook") {
      metadata[AGENTS_KEY][source.id] = { lastTurnId: "later-turn", lastTurnEndedAt: new Date().toISOString(), outcome: "completed" };
      metadata[CHECKPOINT_KEY] = { task: "Newer checkpoint", turnId: "later-turn", epoch: 3 };
      await finish();
      assert.equal(metadata[CHECKPOINT_KEY].task, "Newer checkpoint");
    } else if (order !== "missed hook") await finish();
    await flush();
    assert.deepEqual(world.sent, [], order);
    assert.equal(metadata[METADATA_KEY].epoch, 3, order);
    if (order === "idle first") await finish();
    else idle();
    if (order === "missed hook") metadata[METADATA_KEY].queuedSwitch.requestedAt = "2026-11-25T10:00:00Z";
    if (order === "target replaced") {
      target.archivedAt = "2026-11-25T10:00:00Z";
      world.agents.push({ ...target, id: "replacement", archivedAt: null });
    }
    if (order === "new source turn") {
      source.status = "running";
      source.activeTurn = { turnId: "new-turn" };
    }
    await flush();
    await flush();
    assert.equal(metadata[METADATA_KEY].queuedSwitch, undefined, order);
    const shouldSwitch = order === "idle first" || order === "checkpoint first";
    assert.equal(metadata[METADATA_KEY].epoch, shouldSwitch ? 4 : 3, order);
    assert.equal(world.sent.length, shouldSwitch ? 1 : 0, order);
    if (shouldSwitch) {
      assert.equal(metadata[METADATA_KEY].activeAgentId, target.id, order);
      assert.ok(world.sent[0][1].includes(finalTask), order);
    }
  }
});

test("scope suggestions point to /factory", () => {
  const candidates = scopeCandidates({
    workspaces: [
      { id: "wks_x", title: "Main", workspaceDirectory: "/tmp/x", metadata: {} },
      { id: "wks_y", title: "Gallery · Photo-Research", workspaceDirectory: "/tmp/y", metadata: {} },
    ],
  });
  assert.equal(candidates[0].suggestedPlan, "/factory plan --local /tmp/x");
  assert.equal(candidates[1].suggestedPlan, "/factory plan workspace:wks_y");
});

test("Fresh RPC binds the requested route and rechecks live options before creation", async () => {
  const world = makeWorld();
  const [source] = world.agents;
  const paseo = fakePaseo(world);
  const scope = { workspaceId: MAIN };
  const input = { ...scope, provider: "claude", model: "claude-sonnet" };
  let changed = false;
  let lookups = 0;
  const deps = {
    zerosub: null,
    rewindClient: async () => ({ fetchAgentTimeline: async () => ({ entries: [] }) }),
    lookupFreshReceipt: async () => {
      if (changed && ++lookups === 2) source.options = { service_tier: "fast" };
      return null;
    },
  };
  const preview = await handlers.previewFresh(input, { paseo }, loader, deps);
  assert.equal(preview.model, "claude-sonnet");
  assert.equal(preview.refreshMode, "new-agent");
  await assert.rejects(handlers.applyFresh({ ...scope, archivePrevious: true, fingerprint: preview.fingerprint }, { paseo }, loader, deps), /Something changed/);
  changed = true;
  await assert.rejects(handlers.applyFresh({ ...input, archivePrevious: true, fingerprint: preview.fingerprint }, { paseo }, loader, deps), /Something changed/);
  assert.equal(world.agents.length, 3);
  assert.equal(world.workspaces[0].metadata[METADATA_KEY].epoch, 3);
  assert.equal(world.workspaces[0].metadata[AGENTS_KEY], undefined);
});

test("Fresh confirmation expires if the replacement account selection changes", async () => {
  const world = makeWorld();
  const [active] = world.agents;
  const input = { workspaceId: MAIN, slot: "A", keepChatHistory: true };
  const snapshot = {
    accounts: [
      { id: "current", family: "codex", maxUsedPct: 10 },
      { id: "other", family: "codex", maxUsedPct: 20 },
    ],
    agentAccount: { [active.id]: "current" },
  };
  const context = { paseo: fakePaseo(world) };
  const deps = { getZerosub: async () => snapshot };
  const preview = await handlers.previewFresh(input, context, loader, deps);
  assert.equal(preview.routeEvidence[0].account, "current");
  snapshot.accounts[0].maxUsedPct = 30;
  await assert.rejects(handlers.applyFresh({ ...input, archivePrevious: true, fingerprint: preview.fingerprint }, context, loader, deps),
    /changed since the Fresh preview/);
  assert.equal(world.agents.length, 3);
  assert.equal(world.workspaces[0].metadata[AGENTS_KEY], undefined);
});

test("Reset Steer clears the live Claude tab in place and stages the brief at unknown or depleted quota", async () => {
  for (const resetQuota of ["unknown", "depleted"]) {
    const world = makeWorld();
    const [workspace, active] = [world.workspaces[0], world.agents[0]];
    Object.assign(active, {
      title: "Steer E", provider: "claude", model: "anthropic/claude-opus-5-5",
      effectiveThinkingOptionId: "high", currentModeId: "bypassPermissions",
      capabilities: { supportsRewindConversation: true }, persistence: { sessionId: "live-session" },
    });
    active.labels[LABEL.slot] = "E";
    Object.assign(workspace.metadata[METADATA_KEY], { activeSteer: "E", activeAgentId: active.id, epoch: 2 });
    world.providers[1].models.push({ id: "claude-opus-5-5", thinkingOptions: [{ id: "high" }] });
    const resetLoader = { ...loader, loadEffectiveConfig: async () => ({
      ...CONFIG, profiles: { ...CONFIG.profiles, sol: { ...CONFIG.profiles.sol, thinking: "medium" } },
      steers: { ...CONFIG.steers, priority: ["sol"] },
    }) };
    const before = structuredClone(active);
    world.archiveAgent = () => assert.fail("Reset Steer must preserve the tab");
    const clears = [];
    let session = "live-session";
    const account = { id: "proxy", family: "claude", sampledAt: new Date().toISOString(),
      maxUsedPct: resetQuota === "depleted" ? 100 : null };
    const deps = {
      zerosub: { accounts: [account], agentAccount: { [active.id]: account.id } },
      readResetHistorySetting: async () => true,
      lookupFreshReceipt: async () => assert.fail("Reset Steer must not look up a replacement"),
      rewindClient: async () => ({
        fetchAgent: async () => ({ agent: { status: "idle", persistence: { sessionId: session } } }),
        sendMessage: async (id, text, { messageId }) => { clears.push([id, text, messageId.slice(0, 10)]); session = "new-session"; },
        rewindAgent: async () => assert.fail("a Claude reset keeps the messages"),
      }),
      isFactoryPaused: async () => true,
    };
    const context = { paseo: fakePaseo(world) };
    const input = { workspaceId: MAIN, slot: "E", resetQuota };
    await assert.rejects(handlers.previewFresh({ ...input, resetQuota: "available" }, context, resetLoader, deps),
      /changed since the Reset Steer confirmation/);
    const preview = await handlers.previewFresh(input, context, resetLoader, deps);
    assert.equal(preview.provider, before.provider);
    assert.equal(preview.model, before.model);
    assert.equal(preview.refreshMode, "rewind");
    assert.equal(preview.keepsMessages, true);
    assert.match(preview.packet, /context cleared with \/clear, messages remain visible/);
    if (resetQuota === "unknown") {
      const fresh = await handlers.previewFresh({ workspaceId: MAIN, slot: "E", keepChatHistory: true }, context, resetLoader, deps);
      assert.equal(fresh.model, before.model);
      assert.equal(fresh.keepsMessages, true, "keeping the history does not need a new tab");
    }
    const result = await handlers.applyFresh({ ...input, deliver: "send", fingerprint: preview.fingerprint }, context, resetLoader, deps);
    assert.equal(result.applied, true);
    assert.equal(result.to, active.id);
    assert.equal(result.stagedTo, active.id);
    assert.equal(result.delivered, false);
    assert.equal(workspace.metadata[METADATA_KEY].epoch, 2);
    assert.equal(workspace.metadata[METADATA_KEY].activeAgentId, active.id);
    assert.equal(workspace.metadata[AGENTS_KEY][active.id].freshCreation, undefined);
    assert.equal(world.agents.length, 3);
    assert.deepEqual(active, before);
    assert.deepEqual(clears, [[active.id, "/clear", "wsf-clear-"]]);
    assert.deepEqual(world.sent, []);
  }
});

test("Reset Steer requires fresh confirmation when the chat history setting changes", async () => {
  const { world, workspace, active, paseo } = activationWorld();
  active.capabilities = { supportsRewindConversation: true };
  const context = { paseo };
  const input = { workspaceId: workspace.id, slot: "A", resetQuota: "unknown" };
  const metadata = structuredClone(workspace.metadata);
  let keepHistory = true;
  let enableOnLastTimelineRead = false;
  const deps = {
    zerosub: null,
    readResetHistorySetting: async () => keepHistory,
    lookupFreshReceipt: async () => assert.fail("Reset Steer must not request a replacement"),
    rewindClient: async () => {
      assert.equal(keepHistory, false, "a protected reset must stop before timeline lookup");
      return {
        fetchAgentTimeline: async () => {
          if (enableOnLastTimelineRead && workspace.metadata[AGENTS_KEY]?.[active.id]?.action?.phase === "rewinding") {
            keepHistory = true;
          }
          return { entries: [{ item: { type: "user_message", messageId: "start" } }] };
        },
        rewindAgent: async () => assert.fail("the old chat must remain intact"),
      };
    },
  };
  assert.equal((await handlers.previewFresh(input, context, loader, deps)).refreshMode, "new-agent");
  await assert.rejects(handlers.previewFresh(input, context, loader, {
    ...deps, readResetHistorySetting: undefined,
  }), /could not read the chat history setting/);
  keepHistory = false;
  const preview = await handlers.previewFresh(input, context, loader, deps);
  assert.equal(preview.refreshMode, "rewind");
  const confirmation = { ...input, fingerprint: preview.fingerprint };
  keepHistory = true;
  await assert.rejects(handlers.applyFresh(confirmation, context, loader, deps), /current rewind or archive action/);
  assert.deepEqual(workspace.metadata, metadata);
  keepHistory = false;
  enableOnLastTimelineRead = true;
  await assert.rejects(handlers.applyFresh(confirmation, context, loader, deps), /chat history setting/);
  assert.equal(keepHistory, true);
  assert.deepEqual(workspace.metadata[METADATA_KEY], metadata[METADATA_KEY]);
  assert.equal(workspace.metadata[AGENTS_KEY]?.[active.id]?.action, null);
  assert.equal(world.agents.length, 4);
  assert.deepEqual(world.sent, []);
});

test("a worker Resume RPC with no rewind point preserves the worker and offers a confirmed Fresh", async () => {
  const world = makeWorld();
  const [workspace] = world.workspaces;
  const worker = world.agents[2];
  const at = "2026-11-22T00:00:00.000Z";
  workspace.metadata[WORKERS_KEY][worker.id].state = "interrupted";
  workspace.metadata[AGENTS_KEY] = { [worker.id]: { interrupted: { at }, lastTurnEndedAt: at } };
  const context = { paseo: fakePaseo(world) };
  await assert.rejects(handlers.applyResumeRpc({ workspaceId: MAIN, agentId: worker.id }, context, loader, {
    zerosub: null,
    rewindClient: async () => ({ fetchAgentTimeline: async () => ({ entries: [] }), rewindAgent: async () => assert.fail("missing point") }),
  }), /in-place rewind is unavailable|Bound rewind route failed.*no-point/);
  assert.equal(workspace.metadata[AGENTS_KEY][worker.id].freshCreation, undefined);
  assert.equal(workspace.metadata[WORKERS_KEY][worker.id].state, "interrupted");
  assert.equal(world.agents.length, 3);
  assert.deepEqual(world.sent, []);
});

for (const keepHistory of [null, true, false]) test(`Fresh replacement with history policy ${keepHistory}`, async () => {
  const { world, workspace, active, worker, paseo } = activationWorld();
  if (keepHistory !== null) delete worker.labels[PARENT_LABEL];
  active.capabilities = { supportsRewindConversation: keepHistory !== false };
  const created = [];
  const archived = [];
  world.archiveAgent = (agent) => { archived.push(agent.id); };
  world.createAgent = async (workspaceId, request) => {
    const [provider, model] = request.config.provider.split("/");
    const agent = { ...active, id: "steer-replacement", workspaceId, title: request.title,
      provider, model, labels: request.labels, metadata: request.metadata };
    world.agents.push(agent);
    created.push(agent);
    return { refresh: async () => ({ agent }) };
  };
  const deps = {
    readResetHistorySetting: async () => keepHistory,
    rewindClient: async () => assert.fail("Replacement preview must skip rewind"),
    lookupFreshReceipt: async () => null,
  };
  const input = { workspaceId: workspace.id, slot: "A",
    ...(keepHistory === null ? { keepChatHistory: true } : { resetQuota: "unknown" }) };
  const confirmation = { ...input, deliver: "stage", archivePrevious: true };
  const preview = await handlers.previewFresh(input, { paseo }, loader, deps);
  assert.equal(preview.refreshMode, "new-agent");
  await assert.rejects(handlers.applyFresh({ ...input, fingerprint: preview.fingerprint }, { paseo }, loader, deps),
    /Confirm the archive action|current rewind or archive action/);
  assert.equal(world.agents.length, 4);
  assert.deepEqual(archived, []);
  await assert.rejects(handlers.applyFresh({ ...input, archivePrevious: true, fingerprint: "stale" },
    { paseo }, loader, deps), /Something changed|Confirm the archive action/);
  if (keepHistory !== null) {
    let reads = 0;
    await assert.rejects(handlers.applyFresh({ ...confirmation, fingerprint: preview.fingerprint }, { paseo }, loader, {
      ...deps,
      readResetHistorySetting: async () => ++reads === 1 ? keepHistory : !keepHistory,
    }), /chat history setting/);
    assert.deepEqual(created, []);
    assert.deepEqual(archived, []);
    assert.equal(workspace.metadata[AGENTS_KEY], undefined);
  }
  const result = await handlers.applyFresh({ ...confirmation, fingerprint: preview.fingerprint }, { paseo }, loader, deps);
  assert.equal(result.applied, true);
  assert.equal(result.refreshMode, "new-agent");
  assert.equal(result.to, "steer-replacement");
  assert.equal(result.stagedTo, "steer-replacement");
  assert.equal(created.length, 1);
  assert.deepEqual(archived, [active.id]);
  assert.deepEqual(world.sent, []);
});

function replacementReset(slot = "A") {
  const { world, workspace, active, target, worker, paseo } = activationWorld();
  const source = slot === "A" ? active : target;
  Object.assign(worker, { status: "running", activeTurn: { id: "worker-turn" }, persistence: { sessionId: "worker-session" } });
  Object.assign(worker.labels, { [LABEL.owner]: slot, [PARENT_LABEL]: source.id });
  const registerBefore = structuredClone(workspace.metadata[WORKERS_KEY]);
  const workerBefore = structuredClone(worker);
  const receipts = new Map();
  const calls = [];
  world.createAgent = async (workspaceId, request) => {
    const [provider, model] = request.config.provider.split("/");
    const replacement = { ...source, id: "steer-replacement", workspaceId, title: request.title,
      provider, model, labels: request.labels, metadata: request.metadata };
    world.agents.push(replacement);
    receipts.set(request.idempotencyKey, { phase: "completed", agentId: replacement.id, idempotencyKey: request.idempotencyKey });
    calls.push(["create", replacement.id]);
    return { refresh: async () => ({ agent: structuredClone(replacement) }) };
  };
  world.archiveAgent = (agent) => {
    calls.push(["archive", agent.id]);
    for (const child of world.agents.filter(({ labels }) => labels[PARENT_LABEL] === agent.id)) {
      child.archivedAt = "2026-12-31T12:00:00Z";
    }
  };
  const deps = {
    readResetHistorySetting: async () => true,
    zerosub: null,
    lookupFreshReceipt: async (_kind, key) => receipts.get(key) ?? null,
    workerHandoverCli: (args) => {
      const [, command, id, flag, value] = args;
      assert.deepEqual([command, id, flag], ["update", worker.id, "--label"]);
      calls.push(["move", id]);
      Object.assign(worker.labels, Object.fromEntries(value.split(",").map((label) => label.split("="))));
    },
  };
  const context = { paseo };
  const input = { workspaceId: workspace.id, slot, resetQuota: "unknown" };
  const preview = () => handlers.previewFresh(input, context, loader, deps);
  const apply = (plan) => handlers.applyFresh({ ...input, archivePrevious: true, fingerprint: plan.fingerprint },
    context, loader, deps);
  return { world, workspace, source, worker, deps, calls, preview, apply, workerBefore, registerBefore, active, paseo };
}

for (const slot of ["A", "B"]) test(`Reset of Steer ${slot} moves the running worker intact before archive`, async () => {
  const { workspace, source, worker, calls, preview, apply, workerBefore, registerBefore } = replacementReset(slot);
  const plan = await preview();
  assert.equal(plan.workerCount, 1);
  const result = await apply(plan);
  assert.equal(result.to, "steer-replacement");
  assert.deepEqual(calls, [["create", result.to], ["move", worker.id], ["archive", source.id]]);
  assert.deepEqual(worker, { ...workerBefore, labels: { ...workerBefore.labels, [PARENT_LABEL]: result.to } });
  assert.deepEqual(workspace.metadata[WORKERS_KEY], registerBefore);
  assert.equal(workspace.metadata[METADATA_KEY].epoch, slot === "A" ? 4 : 3);
  assert.equal(workspace.metadata[METADATA_KEY].activeSteer, "A");
});

test("Reset with an unconfirmed label update archives nothing and retry reuses the steer", async () => {
  const { source, worker, deps, calls, preview, apply } = replacementReset();
  const move = deps.workerHandoverCli;
  const plan = await preview();
  deps.workerHandoverCli = () => {};
  await assert.rejects(apply(plan), /previous steer was kept open/);
  assert.equal(source.archivedAt, null);
  assert.equal(worker.labels[PARENT_LABEL], source.id);
  assert.deepEqual(calls, [["create", "steer-replacement"]]);
  deps.workerHandoverCli = move;
  await apply(plan);
  assert.deepEqual(calls, [["create", "steer-replacement"], ["move", worker.id], ["archive", source.id]]);
});

test("Reset leaves the steer and children open if another child arrives during the transfer", async () => {
  const { world, source, worker, deps, calls, preview, apply } = replacementReset();
  const move = deps.workerHandoverCli;
  const child = { ...worker, id: "late-worker", title: "Late worker", labels: { ...worker.labels } };
  deps.workerHandoverCli = (args) => { move(args); world.agents.push(child); };
  const plan = await preview();
  await assert.rejects(apply(plan), /Late worker.*previous steer was kept open/);
  assert.deepEqual(calls, [["create", "steer-replacement"], ["move", worker.id]]);
  assert.equal(child.archivedAt, null);
  assert.equal(source.archivedAt, null);
});

test("Reset preview names attached agents outside the worker plan", async () => {
  const { worker, calls, preview } = replacementReset();
  worker.background = true;
  await assert.rejects(preview(), /Tests.*cannot move/);
  assert.deepEqual(calls, []);
});

test("Handover checks the live rule again and resets a replacement before moving control", async () => {
  const { world, workspace, source, active, paseo, deps, calls } = replacementReset("B");
  const context = { paseo };
  const input = { workspaceId: workspace.id, callerId: active.id, targetId: source.id };
  const run = (confirmation) => handlers.handover({ ...input, confirmation }, context, loader, deps);
  deps.now = () => "2026-12-31T12:00:00Z";
  deps.getZerosub = async () => ({
    accounts: [{ id: "backup", family: "claude", maxUsedPct: 20, sampledAt: deps.now() }],
    agentAccount: { [source.id]: "backup", "steer-replacement": "backup" },
  });
  const workerCli = deps.workerHandoverCli;
  deps.workerHandoverCli = (args) => { if (args[3] === "--label") workerCli(args); };
  workspace.metadata[AGENTS_KEY] = { [source.id]: { lastTurnEndedAt: "2026-12-31T11:59:30Z" } };
  assert.deepEqual(await run(), { slot: "B", rule: "keep" });
  assert.equal(workspace.metadata[METADATA_KEY].activeSteer, "A");
  workspace.metadata[AGENTS_KEY][source.id].lastTurnEndedAt = "2026-12-30T12:00:00Z";
  assert.deepEqual(await run({ rule: "keep", reset: false }), { slot: "B", rule: "reset" });
  assert.deepEqual(calls, []);
  world.archiveAgent = (agent) => {
    assert.equal(workspace.metadata[METADATA_KEY].activeSteer, "A");
    assert.deepEqual(world.sent, []);
    calls.push(["archive", agent.id]);
  };
  deps.buildBrief = async () => "Continue the sample task.";
  const result = await run({ rule: "reset", reset: true });
  assert.match(result.detail, /Steer B is now active/);
  assert.equal(workspace.metadata[METADATA_KEY].activeAgentId, "steer-replacement");
  assert.equal(workspace.metadata[METADATA_KEY].epoch, 4);
  assert.deepEqual(world.sent.map(([agentId]) => agentId), ["steer-replacement"]);
});

test("Handover keeps control when reset fails and skips reset for an empty tab", async () => {
  for (const empty of [false, true]) {
    const { world, workspace, source, active, paseo, deps, calls } = replacementReset("B");
    if (empty) world.timeline = async () => ({ entries: [] });
    else world.createAgent = async () => { throw new Error("Cannot create the replacement"); };
    const input = { workspaceId: workspace.id, callerId: active.id, targetId: source.id };
    const context = { paseo };
    const plan = await handlers.handover(input, context, loader, deps);
    assert.deepEqual(plan, { slot: "B", rule: empty ? "keep" : "reset" });
    if (!empty) await assert.rejects(handlers.handover({ ...input, confirmation: { rule: "reset", reset: true } },
      context, loader, deps), /Cannot create the replacement/);
    assert.equal(workspace.metadata[METADATA_KEY].activeSteer, "A");
    assert.deepEqual(calls, []);
    assert.deepEqual(world.sent, []);
  }
});

test("Steer picker orders live profiles and explains disabled choices", async () => {
  const world = makeWorld();
  const native = [
    { id: "other", name: "Other", provider: "codex", model: "gpt-6.2-sol" },
    { id: "lead", name: "Lead", icon: "Code", provider: "codex", model: "gpt-6.2-sol", modeId: "full-access" },
    { id: "advisor", name: "Advisor", provider: "codex", model: "gpt-6.2-sol" },
    { id: "review", name: "Review", provider: "muse", model: "review" },
    { id: "backup", name: "Backup", provider: "claude", model: "claude-sonnet" },
    { id: "draft", name: "Draft", provider: "codex" },
  ];
  const paseo = { ...fakePaseo(world), config: { get: async () => ({ config: { agentProfiles: native } }) } };
  const { factoryConfigSettings } = await import("../shared/settings.ts");
  const host = { read: async () => ({ status: "ready", revision: "r1", values: { ...factoryConfigSettings.schema.parse({}), githubOwner: "example",
    checkoutRoot: ROOT, agentProfilePriority: { steerPriority: [{ id: "lead" }], advisorPriority: [{ id: "advisor" }] } } }) };
  const nativeLoader = createConfigLoader(host, loader.loadPromptOptions, paseo);
  const plan = await handlers.previewSteerAdd({ workspaceId: MAIN, pickProfile: true }, { paseo }, nativeLoader, host,
    async () => ({ accounts: [{ id: "limited", family: "claude", maxUsedPct: 100, sampledAt: new Date().toISOString() }] }));
  assert.deepEqual(plan.profiles.map(({ id }) => id), ["lead", "other", "advisor", "review", "backup", "draft"]);
  assert.ok(plan.profiles[0].fingerprint && plan.profiles[1].fingerprint && plan.profiles[0].fingerprint !== plan.profiles[1].fingerprint);
  assert.deepEqual(plan.profiles.slice(2).map(({ reason }) => reason),
    ["Advisor only", "Public work only", "Quota depleted", "Incomplete Paseo profile. Set its name, provider and model."]);
  assert.equal(plan.profiles[0].icon, "Code");
});

test("Fresh RPC confirms Worker replacement and carries the requested provider and model", async () => {
  const world = makeWorld();
  const worker = world.agents[2];
  const paseo = fakePaseo(world);
  const handle = paseo.workspaces.ref;
  const created = [];
  paseo.workspaces.ref = (id) => {
    const ref = handle(id);
    ref.agents.create = async (request) => {
      created.push(request);
      const [provider, model] = request.config.provider.split("/");
      const agent = {
        id: "worker-replaced", workspaceId: id, status: "idle", title: request.title,
        provider, model, labels: { ...request.labels, [PARENT_LABEL]: request.parent },
      };
      world.agents.push(agent);
      return { refresh: async () => ({ agent }) };
    };
    return ref;
  };
  const deps = {
    zerosub: null,
    rewindClient: async () => ({ fetchAgentTimeline: async () => ({ entries: [] }) }),
    lookupFreshReceipt: async () => null,
  };
  const input = { workspaceId: MAIN, workerId: worker.id, provider: "claude", model: "claude-sonnet" };
  const preview = await handlers.previewFresh(input, { paseo }, loader, deps);
  const result = await handlers.applyFresh({ ...input, fingerprint: preview.fingerprint, archivePrevious: true },
    { paseo }, loader, deps);
  assert.equal(result.applied, true);
  assert.equal(result.to, "worker-replaced");
  assert.equal(result.epoch, 3);
  assert.equal(created.length, 1);
  assert.equal(created[0].config.provider, "claude/claude-sonnet");
  assert.equal(created[0].labels[LABEL.owner], "A");
  assert.equal(created[0].parent, "steer-a");
});

test("plan by workspace ID enrolls the exact unmanaged workspace even when a sibling shares its directory", async () => {
  const world = makeWorld();
  const [workspace] = world.workspaces;
  workspace.metadata = {};
  workspace.title = "Scratch";
  world.agents = [];
  world.workspaces.push({ ...workspace, id: "wks_sibling", title: "Main" });
  const { plans: [plan] } = await handlers.getPlan({ workspaceId: workspace.id }, { paseo: fakePaseo(world) },
    loader, { getZerosub: async () => null });
  assert.equal(plan.status, "pending", JSON.stringify(plan.conflicts));
  assert.equal(plan.ops.find((op) => op.key === "workspace.main.adopt").params.workspaceId, workspace.id);
  assert.equal(plan.ops.find((op) => op.key === "steer.A").params.workspaceId, workspace.id);
});

test("status, scopes, plan, feed and switch RPC agree on mixed-case duplicate membership", async () => {
  const world = makeWorld();
  const [workspace] = world.workspaces;
  const [active, target] = world.agents;
  workspace.metadata[METADATA_KEY].scope.id = "APP";
  target.status = "idle";
  const duplicate = { ...target, id: "steer-b-copy", title: "Steer B · second tab" };
  world.agents.push(duplicate, { ...target, id: "other-workspace-b", workspaceId: "wks_elsewhere" },
    { ...target, id: "child-b", labels: { ...target.labels, [PARENT_LABEL]: active.id } });
  // Keep the worker register out of this switch so the test exercises authority only.
  world.agents = world.agents.filter((agent) => agent.labels[LABEL.role] === "steer");
  const context = { paseo: fakePaseo(world) };
  const duplicateWarning = /Steer B has several live agents \(steer-b, steer-b-copy\)/;
  const status = await handlers.getStatus({ workspaceId: workspace.id }, context, loader);
  assert.match(status.text, duplicateWarning);
  assert.match(scopeRows(world)[0].warnings.join("\n"), duplicateWarning);
  const feed = collectSteerStates(world, {});
  assert.deepEqual(feed.map((row) => row.agentId), [active.id, target.id, duplicate.id]);
  assert.ok(feed.every((row) => row.scopeId === "APP"));
  assert.match(feed.find((row) => row.agentId === duplicate.id).detail, duplicateWarning);
  const { plans: [plan] } = await handlers.getPlan({ workspaceId: workspace.id }, context, loader, { getZerosub: async () => null });
  assert.match(plan.notes.join("\n"), duplicateWarning);
  await assert.rejects(handlers.previewSwitch({ workspaceId: workspace.id, to: "B" }, context, loader), duplicateWarning);

  const switchById = async (id) => {
    const request = factorySwitchPreview.input.parse({ repo: "APP", toAgentId: id });
    const preview = factorySwitchPreview.output.parse(await handlers.previewSwitch(request, context, loader));
    const input = factorySwitch.input.parse({ ...request, fingerprint: preview.fingerprint, deliver: "none" });
    assert.ok(factorySwitch.output.parse(await handlers.applySwitch(input, context, loader,
      { workerHandoverCli: () => {}, getZerosub: async () => null })).applied);
  };
  await switchById(duplicate.id);
  assert.equal(workspace.metadata[METADATA_KEY].activeAgentId, duplicate.id);
  assert.equal(collectSteerStates(world, {}).find((row) => row.active).agentId, duplicate.id);
  delete workspace.metadata[METADATA_KEY].activeBindingEpoch;
  assert.equal(collectSteerStates(world, {}).some((row) => row.active), false);
  await switchById(target.id);
  assert.equal(workspace.metadata[METADATA_KEY].activeAgentId, target.id);
  assert.equal(workspace.metadata[METADATA_KEY].epoch, 5);
  assert.equal((await handlers.previewAssign({ workspaceId: workspace.id, task: "Continue" }, context, loader)).steerId, target.id);
  const checkpoint = { workspaceId: workspace.id, task: "Continue" };
  const preview = await handlers.previewCheckpoint(checkpoint, context, loader);
  assert.equal((await handlers.writeCheckpointRpc({ ...checkpoint, callerId: target.id, fingerprint: preview.fingerprint }, context, loader)).checkpoint.task, checkpoint.task);
});

test("a vacant active slot accepts a manual checkpoint and a slot switch, with contextual drift warnings", async () => {
  const world = makeWorld();
  const [workspace] = world.workspaces;
  const [active, target] = world.agents;
  workspace.metadata[METADATA_KEY].activeAgentId = active.id;
  const context = { paseo: fakePaseo(world) };
  const checkpoint = { workspaceId: workspace.id, task: "Record progress" };
  // A stale recorded id does not revoke the current live holder's authority.
  workspace.metadata[METADATA_KEY].activeAgentId = "former-a";
  let preview = await handlers.previewCheckpoint(checkpoint, context, loader);
  await handlers.writeCheckpointRpc({ ...checkpoint, callerId: active.id, fingerprint: preview.fingerprint }, context, loader);

  workspace.metadata[METADATA_KEY].activeAgentId = active.id;
  active.title = "Discussion";
  target.status = "idle";
  assert.match((await handlers.getStatus({ workspaceId: workspace.id }, context, loader)).text, /holder drift: recorded steer-a, live vacant/);
  assert.match(collectSteerStates(world, {})[0].detail, /holder drift: recorded steer-a, live vacant/);
  preview = await handlers.previewCheckpoint(checkpoint, context, loader);
  await assert.rejects(handlers.writeCheckpointRpc({ ...checkpoint, callerId: active.id, fingerprint: preview.fingerprint }, context, loader),
    /expected vacant, found steer-a/);
  assert.equal((await handlers.writeCheckpointRpc({ ...checkpoint, fingerprint: preview.fingerprint }, context, loader)).checkpoint.task, checkpoint.task);
  const input = { workspaceId: workspace.id, to: "B" };
  const dry = await handlers.previewSwitch(input, context, loader);
  assert.equal(dry.fromId, null);
  const switched = await handlers.applySwitch({ ...input, fingerprint: dry.fingerprint, deliver: "none" }, context, loader,
    { workerHandoverCli: () => {}, getZerosub: async () => null });
  assert.equal(switched.applied, true);
  assert.equal(workspace.metadata[METADATA_KEY].activeAgentId, target.id);
});

test("panel and worker start modes prefer explicit mode, then profile, then same-provider holder", async () => {
  const cases = [
    { profileMode: "read-only", expected: "read-only" },
    { profileMode: "read-only", projectMode: false, expected: "read-only" },
    { profileMode: "read-only", projectMode: true, mode: "workspace-write", expected: "workspace-write" },
    { spec: "codex/gpt-6.2-sol", expected: "full-access" },
    { expected: "full-access" },
    { projectMode: false, expected: "full-access" },
    { profileName: "sonnet", expected: undefined },
  ];
  for (const { profileMode, profileName = "sol", spec, expected, ...route } of cases) {
    const world = makeWorld();
    world.agents[0].currentModeId = "full-access";
    world.providers[0].modes.push({ id: "read-only" }, { id: "workspace-write" });
    const profiles = structuredClone(CONFIG.profiles);
    profiles[profileName].mode = profileMode ?? null;
    const values = {
      profiles, slots: CONFIG.steers.slots, prepare: CONFIG.steers.prepare,
      initialActive: CONFIG.steers.initialActive, workerPriority: CONFIG.workers.priority,
      steerPriority: ["sol"], githubOwner: "example", checkoutRoot: ROOT,
    };
    const settings = { read: async () => ({ status: "ready", revision: "r1", values }) };
    const cfgLoader = createConfigLoader(settings);
    const context = { paseo: fakePaseo(world) };
    const readZerosub = async () => null;
    const requests = [];
    world.createAgent = async (workspaceId, req) => {
      requests.push(req);
      const { provider, model } = profiles[profileName];
      const agent = { id: req.parent ? "worker" : "standby", workspaceId, provider, model, title: req.title,
        labels: { ...req.labels, ...(req.parent ? { [PARENT_LABEL]: req.parent } : {}) }, metadata: req.metadata };
      world.agents.push(agent);
      return { refresh: async () => ({ agent }) };
    };
    const input = { workspaceId: MAIN, ...(spec ? { spec } : { profile: profileName }), ...route };
    const steer = input;
    const preview = await handlers.previewSteerAdd(steer, context, cfgLoader, settings, readZerosub);
    const deps = { lookupReceipt: async () => null, readZerosub, getZerosub: readZerosub };
    await handlers.applySteerAddRpc({
      ...steer, slot: preview.slot, fingerprint: preview.fingerprint, revision: preview.revision, creationId: preview.creationId,
    }, context, cfgLoader, settings, deps);
    assert.equal(requests[0].config.modeId, expected, JSON.stringify(steer));
    await handlers.startWorkerRpc({ ...input, callerId: "steer-a", task: "Check docs", apply: true }, context, cfgLoader, deps);
    assert.equal(requests[1].config.modeId, expected, JSON.stringify(input));
  }
});

test("steer add creates explicit slot E with its priority profile thinking and selected account", async () => {
  const world = makeWorld();
  world.providers[0].models[0].thinkingOptions = [{ id: "high" }, { id: "medium" }];
  world.agents[0].currentModeId = "workspace-write";
  world.providers[0].modes.push({ id: "workspace-write" });
  const values = {
    profiles: { ...structuredClone(CONFIG.profiles), sol: { ...CONFIG.profiles.sol, thinking: "high", accountId: "default" } },
    slots: CONFIG.steers.slots, prepare: CONFIG.steers.prepare, initialActive: CONFIG.steers.initialActive,
    workerPriority: CONFIG.workers.priority, steerPriority: ["sol"], githubOwner: "example", checkoutRoot: ROOT,
    quota: { exhaustedPct: 90, warnPct: 70 },
  };
  const settings = { read: async () => ({ status: "ready", revision: "r1", values }) };
  const cfgLoader = createConfigLoader(settings);
  const context = { paseo: fakePaseo(world) };
  const readZerosub = async () => ({ accounts: ["default", "chosen"].map((id) => ({ id, family: "codex" })) });
  const input = { workspaceId: MAIN, slot: "E", accountId: "chosen", thinking: "medium", projectMode: true };
  const requests = [];
  world.createAgent = async (workspaceId, req) => {
    requests.push(req);
    const agent = { id: "steer-e", workspaceId, provider: "codex", model: "gpt-6.2-sol", title: req.title,
      labels: req.labels, metadata: req.metadata };
    world.agents.push(agent);
    return { refresh: async () => ({ agent }) };
  };
  const preview = await handlers.previewSteerAdd(input, context, cfgLoader, settings, readZerosub);
  assert.equal(preview.slot, "E");
  assert.equal(preview.account, "chosen");
  assert.match(preview.text, /thinking medium mode full-access/);
  const confirmation = { ...input, fingerprint: preview.fingerprint, revision: preview.revision, creationId: preview.creationId };
  const deps = { lookupReceipt: async () => null, readZerosub, getZerosub: readZerosub };
  await assert.rejects(handlers.applySteerAddRpc({ ...confirmation, accountId: "default" }, context, cfgLoader, settings, deps),
    /changed since the steer-add preview/);
  const created = await handlers.applySteerAddRpc(confirmation, context, cfgLoader, settings, deps);
  assert.equal(created.account, "chosen");
  assert.equal(requests.length, 1);
  assert.equal(requests[0].config.thinkingOptionId, "medium");
  assert.equal(requests[0].config.modeId, "full-access");
  assert.equal(requests[0].metadata["zerosub.account"], "chosen");
});

test("Reset on an unused empty standby is repeatable and rechecks the timeline before applying", async () => {
  const world = makeWorld();
  const [workspace] = world.workspaces;
  const standby = world.agents[1];
  standby.status = "idle";
  standby.lastUsage = { contextWindowUsedTokens: 0 };
  world.timeline = (id) => id === standby.id ? { entries: [] } : null;
  world.createAgent = () => assert.fail("Empty reset must not create an agent");
  world.archiveAgent = () => assert.fail("Empty reset must not archive an agent");
  const ctx = { paseo: fakePaseo(world) };
  const before = structuredClone(workspace.metadata);
  const deps = {
    zerosub: null, readResetHistorySetting: async () => true,
    rewindClient: async () => assert.fail("Empty reset must not open the rewind client"),
    lookupFreshReceipt: async () => assert.fail("Empty reset must not look up a replacement"),
  };
  const input = { workspaceId: MAIN, slot: "B", resetQuota: "depleted" };
  const preview = await handlers.previewFresh(input, ctx, loader, deps);
  assert.equal(preview.refreshMode, "noop");
  assert.equal(preview.packet, "");
  const confirmation = { ...input, fingerprint: preview.fingerprint, deliver: "stage" };
  for (let i = 0; i < 2; i++) {
    const result = await handlers.applyFresh(confirmation, ctx, loader, deps);
    assert.equal(result.idempotent, true);
    assert.equal(result.applied, false);
    assert.equal(result.delivered, false);
    assert.equal(result.from, standby.id);
    assert.equal(result.to, standby.id);
    assert.equal(result.epoch, 3);
    assert.equal(result.packet, "");
  }
  assert.deepEqual(workspace.metadata, before);
  assert.deepEqual(world.sent, []);

  for (const entry of [
    { contextTokens: 10 },
    { openTurnId: "open" },
    { stagedBrief: { packet: "Pending brief" } },
    { action: { kind: "cleanup", phase: "renewing", cleanup: { kind: "clear" } } },
    { action: { kind: "delivery", phase: "ready", packet: "Pending delivery" } },
  ]) {
    workspace.metadata[AGENTS_KEY] = { [standby.id]: entry };
    const needed = await handlers.previewFresh({ workspaceId: MAIN, slot: "B", keepChatHistory: true }, ctx, loader, deps);
    assert.equal(needed.refreshMode, "new-agent");
  }
  delete workspace.metadata[AGENTS_KEY];

  // A message between the apply preview check and the locked recheck expires this confirmation.
  let reads = 0;
  world.timeline = () => ({ entries: ++reads === 1 ? [] : [{ item: { type: "user_message", text: "New work" } }] });
  await assert.rejects(handlers.applyFresh(confirmation, ctx, loader, deps), /changed since the Fresh preview/);
  assert.deepEqual(workspace.metadata, before);
});

function profileReviewFixture(readProfiles, agentProfilePriority) {
  const world = makeWorld();
  world.agents[0].currentModeId = "full-access";
  world.providers[0].modes.push({ id: "read-only" });
  const values = {
    githubOwner: "example", checkoutRoot: ROOT, slots: CONFIG.steers.slots,
    profiles: { ...CONFIG.profiles, helper: CONFIG.profiles.sol },
    steerPriority: ["sol", "sonnet"], workerPriority: ["helper", "sonnet"], advisorPriority: [],
    agentProfilePriority,
  };
  const paseo = { ...fakePaseo(world), config: { get: async () => ({ config: { agentProfiles: readProfiles() } }) } };
  const hostSettings = { read: async () => ({ status: "ready", revision: "r1", values }) };
  const configLoader = createConfigLoader(hostSettings, loader.loadPromptOptions, paseo);
  const opts = { getZerosub: async () => null, lookupReceipt: async () => null };
  return { world, paseo, hostSettings, configLoader, opts };
}

const reviewProfile = {
  id: "review-profile", name: "Review", provider: "codex", model: "gpt-6.2-sol", modeId: "read-only",
};

test("a profile name colliding with another ID cannot silently select a broader worker mode", async () => {
  const { paseo, configLoader, opts } = profileReviewFixture(() => [
    reviewProfile,
    { ...reviewProfile, id: "Review", name: "Development", modeId: "full-access" },
  ]);
  const input = { repo: SCOPE, callerId: "steer-a", task: "Review changes", projectMode: true };
  await assert.rejects(handlers.startWorkerRpc({ ...input, profile: "Review" }, { paseo }, configLoader, opts), /ambiguous.*id:/i);
  const exact = await handlers.pickWorker({ repo: SCOPE, profile: "id:review-profile" }, { paseo }, configLoader, opts);
  assert.equal(exact.mode, "read-only");
});

test("the steer-add RPC refuses a simultaneous model spec and read-only profile", async () => {
  const { paseo, configLoader, hostSettings, opts } = profileReviewFixture(() => [reviewProfile]);
  await assert.rejects(handlers.previewSteerAdd({
    repo: SCOPE, slot: "C", spec: "codex/gpt-6.2-sol", profile: reviewProfile.name, projectMode: true,
  }, { paseo }, configLoader, hostSettings, opts.getZerosub), /either.*profile/i);
});

test("worker pick records failure on the configured legacy helper instead of an unlisted native namesake", async () => {
  const { paseo, configLoader, world, opts } = profileReviewFixture(() => [
    { ...reviewProfile, id: "native-helper", name: "helper" },
  ]);
  const picked = await handlers.pickWorker({ repo: SCOPE }, { paseo }, configLoader, opts);
  assert.equal(picked.profile, "helper");
  assert.equal(picked.selector, "legacy:helper");
  const next = await handlers.pickWorker({ repo: SCOPE, agentId: "steer-a", failed: "helper", reason: "429 rate limit" }, { paseo }, configLoader, opts);
  assert.equal(next.profile, "sonnet");
  assert.deepEqual(Object.keys(world.workspaces[0].metadata[PROFILE_HEALTH_KEY]), ["helper"]);
});

test("worker failure reporting requires a stable selector when both namesakes are in the worker order", async () => {
  const { paseo, configLoader, world, opts } = profileReviewFixture(() => [
    { ...reviewProfile, id: "native-helper", name: "helper" },
  ], { workerPriority: [{ legacy: "helper" }, { id: "native-helper" }, { legacy: "sonnet" }] });
  await assert.rejects(handlers.pickWorker({ repo: SCOPE, agentId: "steer-a", failed: "helper", reason: "429" }, { paseo }, configLoader, opts),
    /ambiguous.*id:.*legacy:helper/i);
  assert.equal(world.workspaces[0].metadata[PROFILE_HEALTH_KEY], undefined);
  const picked = await handlers.pickWorker({ repo: SCOPE, agentId: "steer-a", failed: "legacy:helper", reason: "429" }, { paseo }, configLoader, opts);
  assert.equal(picked.selector, "id:native-helper");
  assert.deepEqual(Object.keys(world.workspaces[0].metadata[PROFILE_HEALTH_KEY]), ["helper"]);
});

test("an unavailable Paseo profile catalog preserves legacy-only worker pick and status", async () => {
  const { paseo, configLoader, opts } = profileReviewFixture(() => { throw new Error("config unavailable"); });
  assert.equal((await handlers.pickWorker({ repo: SCOPE }, { paseo }, configLoader, opts)).profile, "helper");
  const status = await handlers.getStatus({ repo: SCOPE }, { paseo }, configLoader, opts);
  assert.equal(status.workspace.id, MAIN);
  assert.equal(status.state.activeSteer, "A");
});

test("an unavailable native reference is reported without substituting a legacy profile", async () => {
  const { paseo, configLoader, opts } = profileReviewFixture(() => { throw new Error("config unavailable"); }, {
    workerPriority: [{ id: "helper" }, { legacy: "sonnet" }],
  });
  const pick = await handlers.pickWorker({ repo: SCOPE }, { paseo }, configLoader, opts);
  assert.equal(pick.profile, "sonnet");
  assert.equal(pick.skipped[0].name, "helper");
  assert.match(pick.skipped[0].reason, /Paseo profiles are unavailable/);
  await assert.rejects(handlers.pickWorker({ repo: SCOPE, profile: "helper" }, { paseo }, configLoader, opts),
    /Paseo profiles are unavailable/);
});
