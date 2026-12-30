// One worker result starts one steer turn, also next to a native Paseo
// subscription, and a worker that only waits for the user wakes nobody.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./ts-resolve-hooks.mjs", import.meta.url);

const supervise = await import("../server/supervise.ts");
const { handleTurnAfter, handleTurnBefore } = await import("../server/turn-hook.ts");
const { SUPERVISION_SETTINGS_DEFAULTS } = await import("../shared/supervise.ts");
const { workspaceWorkers } = await import("../client/factory-workspace-state.ts");
import { waitsOnlyForUser } from "../shared/checkpoint-block.mjs";
import { LABEL, METADATA_KEY } from "../server/core/paseo.mjs";
import { WORKERS_KEY, createWorkerEntry, openWorkers } from "../server/core/supervision.mjs";
import { AGENTS_KEY } from "../server/core/agent-state.mjs";

const REPO = "example-owner/example-repo";
const NOW = Date.parse("2026-11-24T12:00:00.000Z");
const at = (ms) => new Date(ms).toISOString();
const SEC = 1_000;
const TURN = "foreground-turn-5f0c-1";
const STEER = "steer-a";
const WORKER = "worker-1";

beforeEach(() => supervise.resetSupervisionForTests());

function agent(id, role, extra = {}) {
  return { id, provider: "codex", model: "m", status: "idle", archivedAt: null, metadata: {}, title: role === "steer" ? "Steer A" : id, workspaceId: "wks_1",
    activeTurn: null, pendingPermissions: [], updatedAt: at(NOW - 60 * SEC), lastUserMessageAt: null, waitingOn: 0,
    labels: { [LABEL.repo]: REPO, [LABEL.scope]: REPO, [LABEL.role]: role, ...(role === "steer" ? { [LABEL.slot]: "A" } : { [LABEL.owner]: "A" }) }, ...extra };
}

function makeWorld() {
  const steer = agent(STEER, "steer");
  const worker = agent(WORKER, "worker");
  const workspace = { id: "wks_1", projectId: "prj_1", workspaceDirectory: "/p/demo", workspaceKind: "local_checkout", title: "Main", name: "Main",
    createdAt: at(NOW - 3_600 * SEC), metadata: {
      [METADATA_KEY]: { main: true, activeSteer: "A", epoch: 3, scope: { id: REPO, kind: "github", locator: REPO } },
      [WORKERS_KEY]: { [WORKER]: createWorkerEntry({ task: "do it", startedBy: "A", startedAt: at(NOW - 600 * SEC), epoch: 3 }) },
    } };
  return { workspace, agents: [steer, worker], steer, worker, timelines: {}, sends: [], sendOptions: [], brokenTimeline: null };
}

function client(world) {
  const page = (entries) => ({ entries: structuredClone(entries), pageInfo: { hasMore: false } });
  return {
    projects: { list: async () => ({ projects: [] }) },
    providers: { snapshot: async () => ({ entries: [] }) },
    workspaces: {
      list: async () => page([world.workspace]),
      ref: () => ({
        refresh: async () => structuredClone(world.workspace),
        setMetadata: async (patch) => { Object.assign(world.workspace.metadata, structuredClone(patch)); },
      }),
    },
    agents: {
      list: async () => page(world.agents),
      ref: (id) => ({
        refresh: async () => ({ agent: structuredClone(world.agents.find((item) => item.id === id)) }),
        backgroundWork: { list: async () => world.backgroundWork?.[id] ?? [] },
        send: async (text, options) => {
          world.sends.push([id, text]);
          world.sendOptions.push(options);
          if (world.uncertainSend === id) throw new Error("transport lost after send");
        },
        setMetadata: async () => {},
        timeline: { refetch: async (options) => {
          if (world.brokenTimeline === id) throw new Error("timeline unavailable");
          const pages = world.pages?.[id];
          if (pages) {
            const index = options.direction === "before" ? options.cursor.seq - 1 : pages.length - 1;
            return { entries: structuredClone(pages[index]), hasOlder: index > 0, startCursor: { seq: index } };
          }
          return { entries: structuredClone(world.timelines[id] ?? []) };
        } },
      }),
    },
  };
}

const deps = (ms) => ({ settings: { ...SUPERVISION_SETTINGS_DEFAULTS }, lock: (_name, fn) => fn({ verify() {} }), log() {},
  nowMs: ms, nowIso: at(ms), bootCheckDone: true, draining: false });
const entryOf = (world) => world.workspace.metadata[WORKERS_KEY][WORKER];
const flush = (world, ms) => supervise.flushAllScopes(client(world), deps(ms));
const checkpoint = ({ task = "the work", blockers = "none", status = null } = {}) =>
  ["```text", "CHECKPOINT", `task: ${task}`, "tests: npm test", `blockers: ${blockers}`, "next: continue", ...(status ? [`status: ${status}`] : []), "```"].join("\n");

async function workerTurn(world, answer, { turnId = TURN, outcome = "completed", ms = NOW, error, messageId, route } = {}) {
  world.timelines[WORKER] = [
    { turnId, item: { type: "user_message", text: "do it", clientMessageId: messageId } },
    { turnId, item: { type: "assistant_message", text: answer } },
  ];
  const d = deps(ms);
  return handleTurnAfter({ agent: { id: WORKER, background: false }, turnId, outcome: { kind: outcome, error } }, { paseo: client(world) },
    { lock: d.lock, now: () => d.nowIso, zerosub: route, supervision: d });
}

/** What Paseo 0.22 records in the steer's timeline for its own subscription. */
function nativeReport({ workerId = WORKER, turnId = TURN, ms = NOW + SEC, reason = "idle", steerTurnId = "steer-turn-1" } = {}) {
  return { turnId: steerTurnId, timestamp: at(ms), item: {
    type: "tool_call", callId: `paseo-agent-message:1a9fd762-5111:${reason}:${turnId}`, status: "completed", error: null,
    name: reason === "idle" ? "agent_finished" : "agent_errored",
    detail: { type: "plain_text", label: "Worker", icon: "bot", text: `Agent ${workerId} (Worker) finished.\n\n<agent-response>\nresult\n</agent-response>` },
  } };
}

function steerTurn(world, { ended = null, outcome = "completed" } = {}) {
  world.workspace.metadata[AGENTS_KEY] = { ...world.workspace.metadata[AGENTS_KEY], [STEER]: ended === null
    ? { openTurnId: "steer-turn-1", turnStartedAt: at(NOW) }
    : { openTurnId: null, lastTurnId: "steer-turn-1", lastTurnEndedAt: at(ended), outcome } };
}

async function reportWhileSteerBusy(world, options) {
  world.steer.status = "running";
  const result = await workerTurn(world, checkpoint({ status: "done" }), options);
  assert.equal(result.reason, "target-busy");
  world.steer.status = "idle";
}

test("a result the steer answered through its own subscription wakes it only once", async () => {
  const world = makeWorld();
  await reportWhileSteerBusy(world);
  world.timelines[STEER] = [nativeReport()];
  steerTurn(world, { ended: NOW + 20 * SEC });
  await flush(world, NOW + 30 * SEC);
  await flush(world, NOW + 60 * SEC);
  assert.deepEqual(world.sends, []);
  assert.equal(entryOf(world).pendingWake, null);
  assert.equal(entryOf(world).state, "done");
  assert.equal(entryOf(world).lastReportedTurnId, TURN);
  assert.equal(entryOf(world).wakeNeedsAnswer, false);

  // The next result of the same worker still arrives.
  const next = await workerTurn(world, checkpoint({ task: "second result", status: "done" }), { turnId: "foreground-turn-5f0c-2", ms: NOW + 120 * SEC });
  assert.equal(next.action, "sent");
  assert.equal(world.sends.length, 1);
});

test("a failed worker turn reported natively is not repeated", async () => {
  const world = makeWorld();
  world.steer.status = "running";
  await workerTurn(world, "", { outcome: "canceled" });
  world.steer.status = "idle";
  world.timelines[STEER] = [nativeReport({ reason: "was canceled" })];
  steerTurn(world, { ended: NOW + 20 * SEC });
  await flush(world, NOW + 30 * SEC);
  assert.deepEqual(world.sends, []);
  assert.equal(entryOf(world).state, "interrupted");
});

test("an older native report is found beyond the latest page", async () => {
  const world = makeWorld();
  await reportWhileSteerBusy(world);
  const later = { turnId: "steer-turn-2", timestamp: at(NOW + 15 * SEC), item: { type: "assistant_message", text: "later" } };
  world.pages = { [STEER]: [[nativeReport()], [later], [later]] };
  steerTurn(world, { ended: NOW + 20 * SEC });
  await flush(world, NOW + 30 * SEC);
  assert.deepEqual(world.sends, []);
});

for (const [name, arrange] of [
  ["without a native report", (world) => { world.timelines[STEER] = []; }],
  ["when the native report names another turn", (world) => { world.timelines[STEER] = [nativeReport({ turnId: "foreground-turn-5f0c-11" })]; }],
  ["when the native report names another worker", (world) => { world.timelines[STEER] = [nativeReport({ workerId: "worker-2" })]; }],
  ["when the native report's steer turn failed", (world) => {
    world.timelines[STEER] = [nativeReport()];
    steerTurn(world, { ended: NOW + 20 * SEC, outcome: "failed" });
  }],
  ["when the native report's steer turn failed before another one completed", (world) => {
    world.timelines[STEER] = [nativeReport({ steerTurnId: "steer-turn-0" })];
  }],
  ["when the native report carries no steer turn", (world) => { world.timelines[STEER] = [nativeReport({ steerTurnId: null })]; }],
  ["when the steer timeline is unavailable", (world) => { world.timelines[STEER] = [nativeReport()]; world.brokenTimeline = STEER; }],
]) {
  test(`the factory still reports exactly once ${name}`, async () => {
    const world = makeWorld();
    await reportWhileSteerBusy(world);
    steerTurn(world, { ended: NOW + 20 * SEC });
    arrange(world);
    await flush(world, NOW + 30 * SEC);
    await flush(world, NOW + 90 * SEC);
    assert.equal(world.sends.length, 1);
    assert.match(world.sends[0][1], /result reported/);
    assert.equal(entryOf(world).pendingWake, null);
  });
}

test("a fresh report waits briefly for the native one while the steer awaits an agent", async () => {
  const world = makeWorld();
  world.steer.waitingOn = 1;
  const held = await workerTurn(world, checkpoint({ status: "done" }));
  assert.equal(held.reason, "native-report-pending");
  assert.deepEqual(world.sends, []);
  assert.equal(entryOf(world).pendingWake.turnId, TURN);

  // The native report is in, its steer turn hasn't been recorded as ended.
  world.timelines[STEER] = [nativeReport({ ms: NOW + 3 * SEC })];
  steerTurn(world);
  await flush(world, NOW + 5 * SEC);
  assert.deepEqual(world.sends, []);
  steerTurn(world, { ended: NOW + 8 * SEC });
  await flush(world, NOW + 10 * SEC);
  assert.deepEqual(world.sends, []);
  assert.equal(entryOf(world).pendingWake, null);
});

test("a long steer turn that just went idle is not woken before its end is recorded", async () => {
  const world = makeWorld();
  await reportWhileSteerBusy(world);
  world.timelines[STEER] = [nativeReport()];
  steerTurn(world);
  world.steer.updatedAt = at(NOW + 300 * SEC);
  await flush(world, NOW + 304 * SEC);
  assert.deepEqual(world.sends, []);
  steerTurn(world, { ended: NOW + 305 * SEC });
  await flush(world, NOW + 314 * SEC);
  assert.deepEqual(world.sends, []);
  assert.equal(entryOf(world).pendingWake, null);
});

test("a steer turn whose end is never recorded only delays the report", async () => {
  const world = makeWorld();
  await reportWhileSteerBusy(world);
  world.timelines[STEER] = [nativeReport()];
  steerTurn(world);
  world.steer.updatedAt = at(NOW + 300 * SEC);
  await flush(world, NOW + 304 * SEC);
  assert.deepEqual(world.sends, []);
  await flush(world, NOW + 316 * SEC);
  assert.equal(world.sends.length, 1);
});

test("a held report goes out when no native one arrives", async () => {
  const world = makeWorld();
  world.steer.waitingOn = 2;
  await workerTurn(world, checkpoint({ status: "done" }));
  await flush(world, NOW + 10 * SEC);
  assert.deepEqual(world.sends, []);
  await flush(world, NOW + 16 * SEC);
  await flush(world, NOW + 60 * SEC);
  assert.equal(world.sends.length, 1);
});

for (const status of [null, "blocked", "partial"]) {
  test(`a worker that only waits for the user wakes nobody (status ${status ?? "missing"})`, async () => {
    const world = makeWorld();
    const result = await workerTurn(world, checkpoint({ blockers: "user: Which purpose first?", status }));
    assert.equal(result.action, "skipped");
    assert.equal(result.state, "waiting-user");
    await flush(world, NOW + 60 * SEC);
    assert.deepEqual(world.sends, []);
    assert.equal(entryOf(world).pendingWake, null);
    const open = openWorkers(world.workspace.metadata[WORKERS_KEY]);
    assert.deepEqual(open.map(({ id, state }) => [id, state]), [[WORKER, "waiting-user"]]);
    assert.equal(workspaceWorkers({ openWorkers: open, workers: [] })[0].signal.label, "Waiting for you");

    // The user answers, and the result then arrives once.
    await handleTurnBefore({ agent: { id: WORKER }, turnId: "t2" }, { paseo: client(world) }, { lock: deps(NOW).lock, now: () => at(NOW + 70 * SEC) });
    assert.equal(entryOf(world).state, "running");
    await workerTurn(world, checkpoint({ status: "done" }), { turnId: "t2", ms: NOW + 80 * SEC });
    await flush(world, NOW + 120 * SEC);
    assert.equal(world.sends.length, 1);
    assert.match(world.sends[0][1], /result reported/);
  });
}

for (const [name, answer, outcome, text] of [
  ["a result with an open user question", checkpoint({ blockers: "user: Publish it?", status: "done" }), "completed", /result reported/],
  ["a result whose status carries a remark", checkpoint({ blockers: "user: Publish it?", status: "done (tests green)" }), "completed", /result reported/],
  ["a real blocker", checkpoint({ blockers: "the build is red", status: "blocked" }), "completed", /blocked/],
  ["a real blocker next to a user question", checkpoint({ blockers: "\n- user: Which one?\n- the build is red", status: "blocked" }), "completed", /blocked/],
  ["a canceled turn", checkpoint({ blockers: "user: Which one?" }), "canceled", /interrupted/],
]) {
  test(`${name} still wakes the steer exactly once`, async () => {
    const world = makeWorld();
    const result = await workerTurn(world, answer, { outcome });
    assert.equal(result.action, "sent");
    await flush(world, NOW + 60 * SEC);
    assert.equal(world.sends.length, 1);
    assert.match(world.sends[0][1], text);
  });
}

test("a follow-up after interruption can ask for a checkpoint again", async () => {
  const world = makeWorld();
  const entry = entryOf(world);
  entry.state = "interrupted";
  entry.pendingWake = { state: "interrupted", queuedAt: at(NOW - 10 * SEC) };
  entry.missingCheckpointReminded = true;
  await handleTurnBefore({ agent: { id: WORKER }, turnId: TURN }, { paseo: client(world) },
    { lock: deps(NOW).lock, now: () => at(NOW) });

  await workerTurn(world, "I checked the new fixture.", { ms: NOW + 5 * SEC });
  await flush(world, NOW + 60 * SEC);
  await flush(world, NOW + 120 * SEC);

  assert.equal(world.sends.length, 1);
  assert.match(world.sends[0][1], /incomplete checkpoint/);
  assert.equal(entryOf(world).pendingWake, null);
  assert.equal(entryOf(world).missingCheckpointReminded, true);
});

test("a follow-up waiting for the user discards its superseded interruption wake", async () => {
  const world = makeWorld();
  entryOf(world).state = "interrupted";
  entryOf(world).pendingWake = { state: "interrupted", queuedAt: at(NOW - 10 * SEC) };
  await handleTurnBefore({ agent: { id: WORKER }, turnId: TURN }, { paseo: client(world) },
    { lock: deps(NOW).lock, now: () => at(NOW) });

  const result = await workerTurn(world, checkpoint({ blockers: "user: Which fixture?" }), { ms: NOW + 5 * SEC });
  assert.equal(result.state, "waiting-user");
  assert.equal(entryOf(world).pendingWake, null);
  await flush(world, NOW + 60 * SEC);
  assert.deepEqual(world.sends, []);
});

test("a follow-up keeps a pending report from an interrupted turn", async () => {
  const world = makeWorld();
  world.steer.status = "running";
  await workerTurn(world, "", { turnId: "interrupted-turn", outcome: "canceled", ms: NOW - 10 * SEC });
  const pending = entryOf(world).pendingWake;
  assert.ok(pending.digest);
  await handleTurnBefore({ agent: { id: WORKER }, turnId: TURN }, { paseo: client(world) },
    { lock: deps(NOW).lock, now: () => at(NOW) });

  await workerTurn(world, checkpoint({ blockers: "user: Which fixture?" }), { ms: NOW + 5 * SEC });
  assert.deepEqual(entryOf(world).pendingWake, pending);
  world.steer.status = "idle";
  await flush(world, NOW + 60 * SEC);
  assert.equal(world.sends.length, 1);
  assert.match(world.sends[0][1], /interrupted/);
});

test("a wait for the user keeps an earlier undelivered result", async () => {
  const world = makeWorld();
  await reportWhileSteerBusy(world);
  world.steer.status = "running";
  await workerTurn(world, checkpoint({ blockers: "user: And now?" }), { turnId: "t2", ms: NOW + 10 * SEC });
  world.steer.status = "idle";
  assert.equal(entryOf(world).state, "waiting-user");
  await flush(world, NOW + 60 * SEC);
  assert.equal(world.sends.length, 1);
  assert.match(world.sends[0][1], /result reported/);
});

test("waitsOnlyForUser accepts user items and nothing else", () => {
  const wait = (blockers) => waitsOnlyForUser(checkpoint({ blockers }));
  for (const blockers of ["user: A?", "user: A?; user: B?", "\n- user: A?\n- user: B?", "user: A?\n  wrapped text", "**user:** A?", "USER: A?", "user: Kein Backup vorhanden, trotzdem starten?", "user: -5 °C ok?"]) {
    assert.equal(wait(blockers), true, blockers);
  }
  for (const blockers of ["none", "", "waiting", "user: A?; tests fail", "\n- user: A?\n- tests fail", "\n- tests fail\n- user: A?", "hub: A", "user: A? hub: B", "user: A?\ndomain: B", "ask the user: A?",
    "user: none", "user: none needed", "user: keine Blocker", "user:", "user: A?\nthe build is red", "user: A?\n  CI: red", "user: A?\n  1. the build is red", "\n- user: A?\n- tests: 3 failing"]) {
    assert.equal(wait(blockers), false, blockers);
  }
  for (const status of ["done", "done.", "done (tests green)", "**done**", "finished"]) {
    assert.equal(waitsOnlyForUser(checkpoint({ blockers: "user: A?", status })), false, status);
  }
  for (const status of ["partial", "blocked", "blocked (needs an answer)", "`partial`"]) {
    assert.equal(waitsOnlyForUser(checkpoint({ blockers: "user: A?", status })), true, status);
  }
  assert.equal(waitsOnlyForUser("no block"), false);
  assert.equal(waitsOnlyForUser(null), false);
});

test("waiting for an owned background task suppresses checkpoint reminders and watchdog stale warnings", async () => {
  const world = makeWorld();
  world.backgroundWork = { [WORKER]: [{ id: "test-task", kind: "command" }] };
  const waiting = await workerTurn(world, "The tests are still running in the background.");
  assert.equal(waiting.reason, "waiting-for-background-work");
  assert.equal(entryOf(world).state, "running");
  const staleAt = NOW + 61 * SEC;
  const watchdog = await supervise.watchdogScan(client(world), {
    ...deps(staleAt), settings: { ...SUPERVISION_SETTINGS_DEFAULTS, staleMinutes: 1 },
  });
  assert.deepEqual(watchdog.stale, []);
  assert.equal(entryOf(world).state, "running");
  await flush(world, staleAt);
  assert.deepEqual(world.sends, []);

  world.backgroundWork[WORKER] = [];
  await workerTurn(world, checkpoint({ status: "done" }), { turnId: "done-turn", ms: staleAt + SEC });
  await flush(world, NOW + 120 * SEC);
  assert.equal(world.sends.length, 1);
  assert.match(world.sends[0][1], /result reported/);
});

test("background work can defer a stale warning for only one extra stale interval", async () => {
  for (const queryFails of [false, true]) {
    const world = makeWorld();
    world.worker.updatedAt = at(NOW);
    const paseo = client(world);
    const ref = paseo.agents.ref;
    let queries = 0;
    paseo.agents.ref = (id) => id !== WORKER ? ref(id) : {
      ...ref(id),
      backgroundWork: { list: async () => {
        queries++;
        if (queryFails) throw new Error("background work unavailable");
        return [{ id: "hung-test", kind: "command" }];
      } },
    };
    const scan = (ms) => supervise.watchdogScan(paseo, {
      ...deps(ms), settings: { ...SUPERVISION_SETTINGS_DEFAULTS, staleMinutes: 1 },
    });
    assert.deepEqual((await scan(NOW + 61 * SEC)).stale, []);
    assert.deepEqual((await scan(NOW + 121 * SEC)).stale, [WORKER]);
    await supervise.flushAllScopes(paseo, deps(NOW + 180 * SEC));
    assert.deepEqual((await scan(NOW + 180 * SEC)).stale, []);
    assert.equal(world.sends.length, 1);
    assert.equal(world.sends[0][0], STEER);
    assert.match(world.sends[0][1], /stale/);
    assert.equal(queries, 1);
  }
});

const flushRetries = (world, ms, zerosub = null) => supervise.flushAllScopes(client(world), {
  ...deps(ms), zerosub, buildBrief: async () => "Resume the original task.",
});

const workerSends = (world) => world.sends.filter(([id]) => id === WORKER);

test("a worker retries a transient network failure once even across restart and an uncertain send", async () => {
  const world = makeWorld();
  await workerTurn(world, "", { outcome: "failed", error: { code: "ECONNRESET", message: "network error" } });
  assert.equal(entryOf(world).autoResume.turnId, TURN);
  await flushRetries(world, NOW + 29 * SEC);
  assert.equal(workerSends(world).length, 0);
  world.uncertainSend = WORKER;
  await flushRetries(world, NOW + 30 * SEC);
  assert.equal(workerSends(world).length, 1);
  assert.match(workerSends(world)[0][1], /Resume the original task/);
  const retryMessage = entryOf(world).autoResume.messageId;
  assert.equal(entryOf(world).autoResume.attempted, true);
  assert.ok(world.sendOptions.some((options) => options?.messageId === retryMessage && options.activeTurnBehavior === "queue"));

  supervise.resetSupervisionForTests();
  await flushRetries(world, NOW + 80 * SEC);
  assert.equal(workerSends(world).length, 1);
  await workerTurn(world, "", { outcome: "failed", error: "503 service unavailable",
    turnId: "retry-failed", messageId: retryMessage, ms: NOW + 85 * SEC });
  await flushRetries(world, NOW + 120 * SEC);
  assert.equal(workerSends(world).length, 1);
});

test("a claimed worker retry uses its new owner after a handover and sends once", async () => {
  for (const duringBrief of [false, true]) {
    const world = makeWorld();
    await workerTurn(world, "", { outcome: "failed", error: { code: "ECONNRESET", message: "network error" } });
    const handOver = () => {
      if (world.worker.labels[LABEL.owner] === "B") return;
      const successor = agent("steer-b", "steer", { title: "Steer B" });
      successor.labels[LABEL.slot] = "B";
      world.agents.push(successor);
      Object.assign(world.workspace.metadata[METADATA_KEY], { activeSteer: "B", activeAgentId: successor.id, epoch: 4 });
      world.worker.labels[LABEL.owner] = "B";
    };
    const paseo = client(world);
    const ref = paseo.workspaces.ref;
    paseo.workspaces.ref = () => {
      const handle = ref();
      return { ...handle, setMetadata: async (patch) => {
        await handle.setMetadata(patch);
        if (!duringBrief && patch[WORKERS_KEY]?.[WORKER]?.autoResume?.attempted) handOver();
      } };
    };
    const flushRetry = (ms) => supervise.flushAllScopes(paseo, {
      ...deps(ms), buildBrief: async () => {
        const owner = world.worker.labels[LABEL.owner];
        if (duringBrief && entryOf(world).autoResume.attempted) handOver();
        return `Resume with owner Steer ${owner}.`;
      },
    });
    const retryMessage = entryOf(world).autoResume.messageId;
    await flushRetry(NOW + 30 * SEC);
    await flushRetry(NOW + 60 * SEC);
    assert.equal(workerSends(world).length, 1);
    assert.match(workerSends(world)[0][1], /owner Steer B/);
    assert.equal(world.sendOptions[world.sends.findIndex(([id]) => id === WORKER)].messageId, retryMessage);
  }
});

test("a worker waits for a quota reset and leaves other user work alone", async () => {
  const reset = NOW + 60 * SEC;
  const route = {
    accounts: [{ id: "test-quota", family: "codex", status: "ready", fetchedAt: at(NOW),
      windows: [{ id: "five_hour", minutes: 300, usedPct: 100, resetsAt: at(reset) }] }],
    agentAccount: { [WORKER]: "test-quota" }, pending: {},
  };
  const world = makeWorld();
  await workerTurn(world, "", { outcome: "failed", error: "429 5-hour limit reached", route });
  assert.equal(entryOf(world).autoResume.quotaLimit.resetAt, at(reset));
  await flushRetries(world, NOW + 31 * SEC, route);
  assert.equal(workerSends(world).length, 0);
  const healthy = structuredClone(route);
  healthy.accounts[0].windows = [{ id: "session", usedPct: 0, resetsAt: at(reset + 3600 * SEC) }];
  healthy.accounts[0].fetchedAt = at(reset + SEC);
  await flushRetries(world, reset + SEC, healthy);
  assert.equal(workerSends(world).length, 1);

  const changed = makeWorld();
  await workerTurn(changed, "", { outcome: "failed", error: "503 service unavailable" });
  changed.worker.lastUserMessageAt = at(NOW + 15 * SEC);
  await flushRetries(changed, NOW + 60 * SEC);
  assert.equal(workerSends(changed).length, 0);
});

for (const [outcome, error] of [["canceled", "ECONNRESET"], ["failed", "503 aborted by user"], ["failed", "test assertions failed"]]) {
  test(`worker does not automatically retry ${outcome}: ${error}`, async () => {
    const world = makeWorld();
    await workerTurn(world, "", { outcome, error });
    assert.equal(entryOf(world).autoResume, undefined);
    await flushRetries(world, NOW + 60 * SEC);
    assert.equal(workerSends(world).length, 0);
  });
}
