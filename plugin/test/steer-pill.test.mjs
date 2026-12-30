// Step-2 tests for the persistent steer composer pill: feed parsing, the
// collapsed face (label, title, icon, color), stable registration (no
// re-register churn), reconnect/teardown, countdown ticks that keep an open
// confirmation, coexistence with the worker-attention and result pills,
// discovery pagination, and the offline-testable aria/rendering contract.
//
// Manual checks (need a running Paseo host with the factory installed):
// - Keyboard: Tab reaches the steer pill, Enter/Space opens the menu, arrows
//   move through the direct Handover items. Enter on Reset Steer opens the
//   Factory dialog. Tab to Cancel and press Space to dismiss it without a
//   rewind. Switch back to the steer tab and reopen to test Escape, then
//   reopen again, Tab to Reset and press Enter to apply the previewed rewind.
// - Screen reader: the pill announces slot, role and state
//   ("Steer A · Active · warm …"); menu items name their action.
// - Compact layout: narrow window keeps face and menu readable; long
//   popover content scrolls.
// - Light/dark: face and menu follow the host theme in both appearances.
// - Desktop host menu with the ZeroSub pill visible: no overlap, overflow
//   handled; steer, worker-attention and result pills coexist.
// - Copies: no German strings, state words lowercase, hover titles break
//   after the state.
// - Reconnect: restart the daemon; pills show their slot, then restore.
// - History-only tab (no composer): no pill, the Factory panel still opens.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";

register("./ts-resolve-hooks.mjs", import.meta.url);

const pill = await import("../client/steer-pill.ts");
const { collectSteerStates } = await import("../server/steer-feed.ts");
const { CLEANUP_DEFAULTS } = await import("../shared/idle-cleanup.ts");
const { readPaseoState, LABEL } = await import("../server/core/paseo.mjs");

const NOW = Date.parse("2026-11-25T12:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();
const MIN = 60_000;

function row(agentId, over = {}) {
  return {
    agentId,
    workspaceId: "wks_main",
    scopeId: "o/r",
    slot: "A",
    title: null,
    provider: "codex",
    model: "gpt-6.2-sol",
    liveStatus: "idle",
    advisor: false,
    active: true,
    permissionNeeded: false,
    stagedBrief: false,
    successor: null,
    state: "warm",
    warmth: "warm",
    tokens: 5000,
    large: false,
    limited: false,
    resetAt: null,
    resetUnknown: false,
    awaitingUpdate: false,
    quotaRows: [],
    headerFacts: ["Estimated"],
    primaryAction: "focus",
    detail: "Cache warm · cooling in 20m",
    nextBoundaryAt: null,
    thinking: null,
    speed: null,
    sessionId: null,
    ...over,
  };
}

/** Stable menu builder stub: one key per agent. */
function stubMenu(row) {
  return {
    behavior: { kind: "menu", items: [] },
    menuKey: row.agentId,
  };
}

function fakeClient(fail = {}) {
  const addThrows = fail.addThrowsFor ?? new Set();
  const updateThrows = fail.updateThrowsFor ?? new Set();
  const removeThrows = fail.removeThrowsFor ?? new Set();
  const calls = [];
  const regs = new Map();
  return {
    calls,
    regs,
    addThrows,
    updateThrows,
    removeThrows,
    addComposerPill(contribution) {
      calls.push(["add", contribution.id, contribution.agentId]);
      if (addThrows.has(contribution.agentId)) throw new Error("no composer");
      const reg = {
        update(patch) {
          calls.push(["update", contribution.agentId, { ...patch }]);
          if (updateThrows.has(contribution.agentId)) throw new Error("gone");
        },
        remove() {
          calls.push(["remove", contribution.agentId]);
          if (removeThrows.has(contribution.agentId)) throw new Error("gone");
        },
      };
      regs.set(contribution.agentId, { contribution, reg });
      return reg;
    },
  };
}

const kinds = (calls) => calls.map(([kind]) => kind);

// ---------------------------------------------------------------------------
// Feed parsing
// ---------------------------------------------------------------------------

test("steerRowsOf parses factory.steers events and skips untargeted rows", () => {
  assert.deepEqual(pill.steerRowsOf(null), []);
  assert.deepEqual(pill.steerRowsOf({}), []);
  assert.deepEqual(pill.steerRowsOf({ steers: "nope" }), []);
  const rows = pill.steerRowsOf({
    steers: [
      { agentId: "a1", workspaceId: "w1", slot: "A", state: "warm" },
      { agentId: "", workspaceId: "w1" },
      { workspaceId: "w1" },
      { agentId: "a2" },
      null,
    ],
    updatedAt: iso(NOW),
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].agentId, "a1");
  assert.equal(rows[0].state, "warm");
  assert.equal(rows[0].primaryAction, "reload-or-open");
  assert.deepEqual(rows[0].quotaRows, []);
});

test("steerRowsOf falls back on invalid state, action and quota shapes", () => {
  const [parsed] = pill.steerRowsOf({
    steers: [
      {
        agentId: "a1",
        workspaceId: "w1",
        state: "melting",
        primaryAction: "launch",
        quotaRows: [{ id: "5h", scope: "model", usedPct: 54, resetsAt: iso(NOW + MIN), stale: false }, null],
        headerFacts: ["Estimated", 42, ""],
        tokens: Number.NaN,
      },
    ],
  });
  assert.equal(parsed.state, "unknown");
  assert.equal(parsed.primaryAction, "reload-or-open");
  assert.deepEqual(parsed.quotaRows, [
    { id: "5h", scope: "model", usedPct: 54, resetsAt: iso(NOW + MIN), stale: false },
  ]);
  assert.deepEqual(parsed.headerFacts, ["Estimated"]);
  assert.equal(parsed.tokens, null);
});

test("steerRowsOf parses runtime settings for the Factory panel", () => {
  const [parsed] = pill.steerRowsOf({
    steers: [{
      agentId: "a1",
      workspaceId: "w1",
      thinking: "high",
      speed: "flex",
      sessionId: "sess-1",
    }],
  });
  assert.equal(parsed.thinking, "high");
  assert.equal(parsed.speed, "flex");
  assert.equal(parsed.sessionId, "sess-1");
  const [fallback] = pill.steerRowsOf({ steers: [{ agentId: "a1", workspaceId: "w1" }] });
  assert.equal(fallback.thinking, null);
});

test("steerAgentIds collects covered tabs for the attention filter", () => {
  assert.deepEqual(
    [...pill.steerAgentIds([row("a1"), row("a2", { slot: "B" })])].sort(),
    ["a1", "a2"],
  );
});

// ---------------------------------------------------------------------------
// Collapsed face
// ---------------------------------------------------------------------------

test("collapsed face shows slot and state with role, context and quota", () => {
  const face = pill.faceFor(row("a1"));
  assert.equal(face.label, "A · warm");
  assert.equal(face.title, "Steer A · Active · warm\n5,000 tokens");
  assert.equal(face.icon, "Flame");
  assert.equal(face.accessibilityLabel, "Steer A · Active · warm · 5,000 tokens");
});

test("a running turn takes priority over retained cold, unknown or large context in the pill", () => {
  for (const warmth of ["warm", "cooling", "cold", "unknown"]) {
    for (const large of [false, true]) {
      const face = pill.faceFor(row("a1", { state: "running", liveStatus: "running", warmth, large }));
      assert.equal(face.label, "A · running");
      assert.equal(face.icon, "Activity");
      assert.match(face.title, /Active · running/);
    }
  }
});

test("face title covers limited, awaiting and percent quota states", () => {
  const limited = pill.faceFor(
    row("b", { slot: "B", active: false, state: "limited", tokens: null, limited: true }),
  );
  assert.equal(limited.label, "B · warm");
  assert.equal(limited.title, "Steer B · Standby · limited");
  assert.equal(limited.icon, "Flame");
  assert.equal(
    pill.faceFor(row("c", { awaitingUpdate: true, tokens: null })).title,
    "Steer A · Active · warm\nAwaiting quota update",
  );
  assert.equal(
    pill.faceFor(
      row("d", {
        tokens: null,
        quotaRows: [
          { id: "5h", scope: "account", usedPct: 54, resetsAt: null, stale: false },
          { id: "7d", scope: "account", usedPct: 90, resetsAt: null, stale: true },
        ],
      }),
    ).title,
    "Steer A · Active · warm\n54% used",
  );
  assert.equal(
    pill.faceFor(row("e", { tokens: 42117, quotaRows: [{ id: "5h", scope: "account", usedPct: 12, resetsAt: null, stale: false }] })).title,
    "Steer A · Active · warm\n42,117 tokens · 12% used",
  );
});

test("face falls back for missing slot and unknown state", () => {
  const face = pill.faceFor(row("x", { slot: null, state: "unknown", warmth: "unknown", tokens: null }));
  assert.equal(face.label, "Steer");
  assert.equal(face.title, "Steer · Active");
  assert.equal(face.icon, "Compass");
  assert.equal(pill.sameFace(face, pill.faceFor(row("x", { slot: null, state: "unknown", warmth: "unknown", tokens: null }))), true);
  assert.equal(pill.sameFace(face, pill.faceFor(row("x"))), false);
});

test("the recovery state stays in the tooltip while the pill keeps the context label and icon", () => {
  const face = pill.faceFor(row("c", { slot: "C", state: "needs-resume" }));
  assert.equal(face.label, "C · warm");
  assert.equal(face.title, "Steer C · Active · needs resume\n5,000 tokens");
  assert.equal(face.icon, "Flame");
  assert.equal(face.accessibilityLabel, "Steer C · Active · needs resume · 5,000 tokens");
});

test("face icons pin one Lucide name per state-table row", () => {
  assert.deepEqual(pill.STEER_PILL_ICONS, {
    running: "Activity",
    limited: "Gauge",
    waiting: "Clock",
    "needs-resume": "RotateCcw",
    resetted: "RotateCcw",
    ready: "CircleCheck",
    cold: "Snowflake",
    large: "Layers",
    cooling: "Timer",
    warm: "Flame",
    unknown: "Compass",
  });
});

test("role names Active, Advisor and Standby", () => {
  assert.equal(pill.steerRole(row("a")), "Active");
  assert.equal(pill.steerRole(row("a", { active: false })), "Standby");
  assert.equal(pill.steerRole(row("a", { active: false, advisor: true })), "Advisor");
});

// ---------------------------------------------------------------------------
// Stable registration
// ---------------------------------------------------------------------------

test("sync adds one pill per row with the native menu behavior", () => {
  const client = fakeClient();
  const pills = new Map();
  pill.syncSteerPills(client, pills, [row("a1"), row("a2", { slot: "B" })], stubMenu);
  assert.deepEqual(client.calls, [
    ["add", "factory-steer-a1", "a1"],
    ["add", "factory-steer-a2", "a2"],
  ]);
  assert.equal(pills.size, 2);
  for (const agentId of ["a1", "a2"]) {
    const contribution = client.regs.get(agentId).contribution;
    assert.equal(contribution.workspaceId, "wks_main");
    assert.equal(contribution.button.behavior.kind, "menu");
  }
  assert.equal(pills.get("a1").menuKey, "a1");
});

test("sync patches the face and the menu only when each changes", () => {
  const client = fakeClient();
  const pills = new Map();
  const first = [row("a1")];
  pill.syncSteerPills(client, pills, first, stubMenu);
  assert.deepEqual(kinds(client.calls), ["add"]);
  // Identical event: no churn.
  pill.syncSteerPills(client, pills, [row("a1")], stubMenu);
  assert.deepEqual(kinds(client.calls), ["add"]);
  // Detail-only change: face unchanged, row refreshed, no update call.
  pill.syncSteerPills(client, pills, [row("a1", { detail: "Cache warm · cooling in 19m" })], stubMenu);
  assert.deepEqual(kinds(client.calls), ["add"]);
  assert.equal(pills.get("a1").row.detail, "Cache warm · cooling in 19m");
  // State change: one in-place face patch without a behavior replacement.
  pill.syncSteerPills(client, pills, [row("a1", { state: "cold", warmth: "cold" })], stubMenu);
  assert.deepEqual(kinds(client.calls), ["add", "update"]);
  const patch = client.calls.at(-1)[2];
  assert.deepEqual(Object.keys(patch).sort(), ["icon", "label", "title"]);
  assert.equal(patch.label, "A · cold");
  // Second identical event after the change: quiet again.
  pill.syncSteerPills(client, pills, [row("a1", { state: "cold", warmth: "cold" })], stubMenu);
  assert.deepEqual(kinds(client.calls), ["add", "update"]);
});

test("sync patches the menu behavior only when its key changes", () => {
  const client = fakeClient();
  const pills = new Map();
  let key = "v1";
  const builder = (entry) => ({ behavior: { kind: "menu", items: [] }, menuKey: key });
  pill.syncSteerPills(client, pills, [row("a1")], builder);
  pill.syncSteerPills(client, pills, [row("a1")], builder);
  assert.deepEqual(kinds(client.calls), ["add"]);
  key = "v2";
  pill.syncSteerPills(client, pills, [row("a1")], builder);
  assert.deepEqual(kinds(client.calls), ["add", "update"]);
  assert.deepEqual(Object.keys(client.calls.at(-1)[2]), ["behavior"]);
});

test("sync removes authoritatively missing rows and retries missing composers", () => {
  const client = fakeClient();
  client.addThrows.add("ghost");
  const pills = new Map();
  pill.syncSteerPills(client, pills, [row("a1"), row("ghost", { slot: "B" })], stubMenu);
  assert.equal(pills.size, 1);
  assert.deepEqual(kinds(client.calls), ["add", "add"]);
  // The ghost tab gets a composer later; the gone tab is removed.
  client.addThrows.delete("ghost");
  pill.syncSteerPills(client, pills, [row("a1"), row("ghost", { slot: "B" })], stubMenu);
  assert.equal(pills.size, 2);
  assert.deepEqual(kinds(client.calls), ["add", "add", "add"]);
  pill.syncSteerPills(client, pills, [row("ghost", { slot: "B" })], stubMenu);
  assert.deepEqual(kinds(client.calls), ["add", "add", "add", "remove"]);
  assert.equal(pills.has("a1"), false);
});

test("sync drops a pill whose update throws and re-adds it on the next event", () => {
  const client = fakeClient({ updateThrowsFor: new Set(["a1"]) });
  const pills = new Map();
  pill.syncSteerPills(client, pills, [row("a1")], stubMenu);
  pill.syncSteerPills(client, pills, [row("a1", { state: "cold", warmth: "cold" })], stubMenu);
  assert.equal(pills.size, 0);
  const healed = fakeClient();
  pill.syncSteerPills(healed, pills, [row("a1", { state: "cold", warmth: "cold" })], stubMenu);
  assert.equal(pills.size, 1);
  assert.equal(pills.get("a1").face.label, "A · cold");
});

// ---------------------------------------------------------------------------
// Reconnect and teardown
// ---------------------------------------------------------------------------

test("disconnect keeps pill slots and reconnect restores faces", () => {
  const client = fakeClient();
  const pills = new Map();
  pill.syncSteerPills(client, pills, [row("a1"), row("a2", { slot: "B" })], stubMenu);
  pill.markSteerPillsDisconnected(pills);
  assert.equal(pills.size, 2);
  assert.deepEqual(kinds(client.calls), ["add", "add", "update", "update"]);
  for (const entry of pills.values()) {
    assert.equal(entry.face.label, entry.row.slot);
    assert.match(entry.face.title, /host disconnected/);
  }
  assert.equal(pills.get("a1").face.title, "Steer A · Active\nhost disconnected");
  assert.equal(pills.get("a1").face.accessibilityLabel, "Steer A · Active · host disconnected");
  // Marking twice is quiet.
  pill.markSteerPillsDisconnected(pills);
  assert.deepEqual(kinds(client.calls), ["add", "add", "update", "update"]);
  // The next connected event restores faces without re-adding pills.
  pill.syncSteerPills(client, pills, [row("a1"), row("a2", { slot: "B" })], stubMenu);
  assert.deepEqual(kinds(client.calls), ["add", "add", "update", "update", "update", "update"]);
  assert.equal(pills.get("a1").face.label, "A · warm");
});

test("disconnect keeps pills whose update throws; teardown removes everything", () => {
  const client = fakeClient({ updateThrowsFor: new Set(["a1"]) });
  const pills = new Map();
  pill.syncSteerPills(client, pills, [row("a1")], stubMenu);
  pill.markSteerPillsDisconnected(pills);
  assert.equal(pills.size, 1);
  assert.equal(pills.get("a1").face.label, "A · warm");
  const failing = fakeClient({ removeThrowsFor: new Set(["a1", "a2"]) });
  const doomed = new Map([
    ["a1", { registration: failing.addComposerPill({ id: "x", workspaceId: "w", agentId: "a1", button: {} }), face: pill.faceFor(row("a1")), row: row("a1") }],
    ["a2", { registration: failing.addComposerPill({ id: "y", workspaceId: "w", agentId: "a2", button: {} }), face: pill.faceFor(row("a2")), row: row("a2") }],
  ]);
  failing.calls.length = 0;
  pill.teardownSteerPills(doomed);
  assert.equal(doomed.size, 0);
  assert.deepEqual(kinds(failing.calls), ["remove", "remove"]);
});

// ---------------------------------------------------------------------------
// Countdown ticks keep an open confirmation
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Coexistence with worker-attention and result pills
// ---------------------------------------------------------------------------

test("pill id prefixes are pairwise distinct", () => {
  const prefixes = [pill.STEER_PILL_ID_PREFIX, pill.ATTENTION_PILL_ID_PREFIX, pill.RESULT_PILL_ID_PREFIX];
  assert.equal(new Set(prefixes).size, 3);
  const ids = [pill.steerPillId("a1"), pill.attentionPillId("a1"), pill.resultPillId("a1")];
  assert.equal(new Set(ids).size, 3);
  assert.deepEqual(ids, ["factory-steer-a1", "factory-attention-a1", "factory-result-a1"]);
});

test("sync, disconnect and teardown never touch foreign pills", () => {
  const client = fakeClient();
  const foreign = [
    client.addComposerPill({ id: pill.attentionPillId("worker-1"), workspaceId: "w", agentId: "worker-1", button: {} }),
    client.addComposerPill({ id: pill.resultPillId("worker-1"), workspaceId: "w", agentId: "worker-1", button: {} }),
  ];
  assert.equal(foreign.length, 2);
  client.calls.length = 0;
  const pills = new Map();
  pill.syncSteerPills(client, pills, [row("steer-a", { slot: "A" })], stubMenu);
  pill.markSteerPillsDisconnected(pills);
  pill.syncSteerPills(client, pills, [row("steer-a", { slot: "A" })], stubMenu);
  pill.teardownSteerPills(pills);
  for (const call of client.calls) {
    const agentId = call[0] === "add" ? call[2] : call[1];
    assert.equal(agentId, "steer-a");
  }
});

// ---------------------------------------------------------------------------
// Discovery pagination
// ---------------------------------------------------------------------------

test("steers on later daemon pages get feed rows and pills", async () => {
  const MAIN = "wks_main";
  const workspace = {
    id: MAIN,
    workspaceDirectory: "/tmp/o-r",
    title: "Main",
    metadata: {
      wsf: { main: MAIN, activeSteer: "A", epoch: 1, scope: { id: "o/r", kind: "github" } },
      "wsf.agents": {},
    },
  };
  const agent = (id, slot) => ({
    id,
    title: `Steer ${slot}`,
    provider: "codex",
    model: "gpt-6.2-sol",
    status: "idle",
    workspaceId: MAIN,
    labels: { [LABEL.scope]: "o/r", [LABEL.role]: "steer", [LABEL.slot]: slot },
    lastUsage: { contextWindowUsedTokens: 100 },
    pendingPermissions: [],
    archivedAt: null,
  });
  const first = agent("steer-a", "A");
  const older = agent("steer-b", "B");
  const daemon = {
    projects: { list: async () => ({ projects: [] }) },
    workspaces: { list: async () => ({ entries: [workspace], pageInfo: { hasMore: false } }) },
    agents: {
      list: async (args) =>
        args?.page?.cursor === "c1"
          ? { entries: [older], pageInfo: { hasMore: false } }
          : { entries: [first], pageInfo: { hasMore: true, nextCursor: "c1" } },
    },
    providers: { snapshot: async () => ({ entries: [] }) },
  };
  const state = await readPaseoState(daemon);
  assert.equal(state.agents.length, 2);
  const feed = collectSteerStates(state, { settings: CLEANUP_DEFAULTS, nowMs: NOW });
  assert.deepEqual(feed.map((entry) => entry.agentId).sort(), ["steer-a", "steer-b"]);
  const client = fakeClient();
  const pills = new Map();
  pill.syncSteerPills(client, pills, pill.steerRowsOf({ steers: feed }), stubMenu);
  assert.equal(pills.size, 2);
  assert.deepEqual([...pills.keys()].sort(), ["steer-a", "steer-b"]);
});

test("bulk sync registers hundreds of tabs without churn on repeat", () => {
  const slots = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const rows = Array.from({ length: 250 }, (_, index) =>
    row(`steer-${index}`, { slot: slots[index % slots.length] }),
  );
  const client = fakeClient();
  const pills = new Map();
  pill.syncSteerPills(client, pills, rows, stubMenu);
  assert.equal(pills.size, 250);
  assert.equal(client.calls.length, 250);
  pill.syncSteerPills(client, pills, rows.map((entry) => ({ ...entry })), stubMenu);
  assert.equal(client.calls.length, 250);
});

// ---------------------------------------------------------------------------
// Wiring, aria and rendering contract (static)
// ---------------------------------------------------------------------------

const entrySource = readFileSync(new URL("../index.client.tsx", import.meta.url), "utf8");
const menuSource = readFileSync(new URL("../client/steer-menu-content.tsx", import.meta.url), "utf8");
const logicSource = readFileSync(new URL("../client/steer-pill.ts", import.meta.url), "utf8");
const submitSource = readFileSync(new URL("../client/factory-submit.ts", import.meta.url), "utf8");

test("entry subscribes to factory.steers and keeps attention worker-only", () => {
  for (const token of [
    "factorySteers",
    "buildSteerMenuBehavior",
    "syncSteerPills",
    "markSteerPillsDisconnected",
    "teardownSteerPills",
    "steerIds.has(row.agentId)",
    "steerFeed.release()",
  ]) {
    assert.ok(entrySource.includes(token), `index.client.tsx contains ${token}`);
  }
});

test("the Reset dialog is keyboard/screen-reader labelled and theme driven", () => {
  for (const token of [
    'accessibilityRole="button"',
    'accessibilityRole="alert"',
    "accessibilityState={{ busy }}",
    "theme.colors.",
    "resetQuotaConfirmationText",
  ]) {
    assert.ok(menuSource.includes(token), `steer-menu-content.tsx contains ${token}`);
  }
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(menuSource), false, "no hardcoded hex colors");
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(logicSource), false, "logic carries no colors");
  assert.ok(
    pill.faceFor(row("a1")).accessibilityLabel.includes("Steer A"),
    "accessible title names the slot",
  );
  assert.ok(
    pill.faceFor(row("a1")).accessibilityLabel.includes("warm"),
    "accessible title names the state",
  );
});

test("new UI text and pill summaries are English", () => {
  for (const file of [logicSource, menuSource, submitSource]) {
    for (const german of [
      "Hilfe",
      "Kandidaten",
      "Projekte",
      "Modelle",
      "Resume-Brief",
      "Worker-Modelle",
      "Steer-Slots",
      "Worker-Pick",
      "Steer-Add",
    ]) {
      assert.equal(file.includes(german), false, `no German string ${german}`);
    }
  }
  for (const english of [
    'pill("Help")',
    'pill("Candidates")',
    'pill("Projects")',
    'pill("Models")',
    'pill("Resume brief")',
    '"Worker models"',
    '"Steer priorities"',
    'pill("Worker pick")',
    'pill("Steer add")',
  ]) {
    assert.ok(submitSource.includes(english), `factory-submit.ts contains ${english}`);
  }
});


test("verified reset is visible without cache usage and running replaces it", () => {
  const reset = row("a", { state: "resetted", warmth: "unknown", tokens: null });
  assert.equal(pill.faceFor(reset).label, "A · resetted");
  assert.equal(pill.faceFor(reset).icon, "RotateCcw");
  assert.equal(pill.faceFor({ ...reset, state: "running" }).label, "A · running");
});

test("a promoted standby with no context shows its slot without a placeholder", () => {
  const face = pill.faceFor(row("b", { slot: "B", active: true, state: "unknown", warmth: "unknown", tokens: null }));
  assert.equal(face.label, "B");
  assert.equal(face.accessibilityLabel, "Steer B · Active");
});
