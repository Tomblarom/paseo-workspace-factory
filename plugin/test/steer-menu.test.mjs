// Steer pill actions and their preview, apply and brief delivery contracts.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";

register("./ts-resolve-hooks.mjs", import.meta.url);

const menu = await import("../client/steer-menu.ts");
const pill = await import("../client/steer-pill.ts");

test("one native activation press sends exactly one RPC even when the menu is rebuilt", async () => {
  const entry = readFileSync(new URL("../index.client.tsx", import.meta.url), "utf8");
  assert.match(entry, /case "activate":[\s\S]*?behavior: activationMenuBehavior\(/);
  const target = row("steer-b", { slot: "B", activationEpoch: 3 });
  const requests = [];
  const activate = async (input) => {
    requests.push(input);
    menu.activationMenuBehavior({ ...target, active: true }, 3, activate);
  };
  const behavior = menu.activationMenuBehavior(target, 3, activate);
  assert.equal(behavior.kind, "action");
  assert.deepEqual(requests, []);
  await behavior.onPress();
  assert.deepEqual(requests, [{ agentId: target.agentId, workspaceId: target.workspaceId, epoch: 3 }]);
});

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
    active: false,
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
    ...over,
  };
}

const self = () => row("steer-a", { slot: "A", active: true });

test("copy uses the selected steer and confirms only after the clipboard write succeeds", async () => {
  const target = row("steer-b", { slot: "B" });
  const brief = "Current brief\n\n  Preserve spacing.\n";
  const notifications = [];
  const toast = { show: (...args) => notifications.push(args) };
  const resume = async (input) => {
    assert.deepEqual(input, { workspaceId: target.workspaceId, agentId: target.agentId });
    return { brief };
  };
  await menu.copyCurrentBrief(target, resume, async (text) => {
    assert.equal(text, brief);
    assert.deepEqual(notifications, []);
  }, toast);
  assert.deepEqual(notifications, [["Brief copied", { variant: "success" }]]);

  await assert.rejects(menu.copyCurrentBrief(target, resume, async () => {
    throw new Error("Clipboard denied");
  }, toast), /Clipboard denied/);
  assert.equal(notifications.length, 1);
});

// ---------------------------------------------------------------------------
// Handover targets
// ---------------------------------------------------------------------------

test("handover lists holders in slot order with provider and model", () => {
  const targets = menu.handoffTargets(
    [
      self(),
      row("steer-c", { slot: "C", provider: "claude", model: "m", state: "cooling" }),
      row("steer-b", { slot: "B", state: "warm" }),
    ],
    "steer-a",
  );
  assert.deepEqual(targets.map((t) => t.slot), ["A", "B", "C"]);
  assert.deepEqual(targets.map((t) => t.eligible), [false, true, true]);
  assert.equal(targets[2].provider, "claude");
  assert.equal(targets[2].model, "m");
});

test("handover needs the current tab and its scope", () => {
  assert.deepEqual(menu.handoffTargets([row("steer-b", { slot: "B" })], "steer-a"), []);
  assert.deepEqual(menu.handoffTargets([row("steer-a", { scopeId: null })], "steer-a"), []);
  // Foreign scopes are not listed.
  assert.deepEqual(
    menu.handoffTargets([
      self(), row("steer-x", { slot: "B", scopeId: "o/other" }), row("steer-y", { slot: "A", workspaceId: "wks_other" }),
    ], "steer-a").map((t) => t.slot),
    ["A"],
  );
});

test("handover reasons cover active, advisor and ambiguous rows", () => {
  const targets = menu.handoffTargets(
    [
      self(),
      row("steer-b", { slot: "B", advisor: true }),
      row("steer-d1", { slot: "D" }),
      row("steer-d2", { slot: "D" }),
      row("steer-e", { slot: "E", state: "unknown", detail: "Membership ambiguous" }),
    ],
    "steer-a",
  );
  const byId = Object.fromEntries(targets.map((t) => [t.agentId, t]));
  assert.equal(byId["steer-a"].reason, "Already active");
  assert.equal(byId["steer-b"].reason, "Advisor steers never coordinate");
  assert.match(byId["steer-d1"].reason, /More than one tab may hold Steer D/);
  assert.match(byId["steer-d2"].reason, /More than one tab may hold Steer D/);
  assert.match(byId["steer-e"].reason, /More than one tab may hold Steer E/);
  for (const t of targets) assert.equal(t.eligible, false);
});


test("handover reasons cover busy targets and pending permissions", () => {
  const targets = menu.handoffTargets(
    [
      self(),
      row("steer-b", { slot: "B", state: "running", liveStatus: "running" }),
      row("steer-c", { slot: "C", state: "waiting", detail: "Factory operation in progress" }),
      row("steer-d", { slot: "D", permissionNeeded: true }),
      row("steer-e", { slot: "E", liveStatus: "initializing", state: "waiting", detail: "Agent initializing" }),
    ],
    "steer-a",
  );
  const byId = Object.fromEntries(targets.map((t) => [t.agentId, t]));
  assert.equal(byId["steer-b"].reason, "Busy (turn running)");
  assert.equal(byId["steer-c"].reason, "Busy (Factory operation in progress)");
  assert.equal(byId["steer-d"].reason, "Permission request pending");
  assert.equal(byId["steer-e"].reason, "Busy (turn running)");
});

test("handover reasons cover depleted quota with reset details", () => {
  const targets = menu.handoffTargets(
    [
      self(),
      row("steer-b", { slot: "B", state: "limited", limited: true, resetAt: iso(NOW + 60 * MIN) }),
      row("steer-c", { slot: "C", state: "limited", limited: true, resetUnknown: true }),
    ],
    "steer-a",
  );
  const byId = Object.fromEntries(targets.map((t) => [t.agentId, t]));
  assert.equal(byId["steer-b"].eligible, false);
  assert.equal(byId["steer-b"].reason, "Quota depleted (waiting for reset)");
  assert.equal(byId["steer-c"].reason, "Quota depleted");
});

test("a destination that needs recovery stays eligible with a recovery flag", () => {
  const [target] = menu.handoffTargets(
    [self(), row("steer-b", { slot: "B", state: "needs-resume" })],
    "steer-a",
  ).filter((t) => t.slot === "B");
  assert.equal(target.eligible, true);
  assert.equal(target.reason, null);
  assert.equal(target.needsRecovery, true);
});

// ---------------------------------------------------------------------------
// Reset eligibility
// ---------------------------------------------------------------------------

test("reset blocks busy tabs and incomplete membership", () => {
  for (const [state, reason] of [
    [{ state: "running" }, /running/],
    [{ liveStatus: "initializing" }, /running/],
    [{ state: "waiting", detail: "Factory operation in progress" }, /Factory operation in progress/],
    [{ permissionNeeded: true }, /permission/],
    [{ state: "unknown", detail: "Membership ambiguous" }, /Rename or archive/],
    [{ scopeId: null }, /could not verify/],
  ]) {
    assert.match(menu.resetSteerBlock(row("a", state)), reason);
  }
  assert.equal(menu.resetSteerBlock(row("a", { state: "needs-resume" })), null);
});

// ---------------------------------------------------------------------------
// Staged delivery per the "After reset" setting
// ---------------------------------------------------------------------------

test("afterReset normalizes to continue, composer or wait (default continue)", () => {
  assert.equal(menu.normalizeAfterReset("continue"), "continue");
  assert.equal(menu.normalizeAfterReset("composer"), "composer");
  assert.equal(menu.normalizeAfterReset("wait"), "wait");
  assert.equal(menu.normalizeAfterReset(undefined), "continue");
  assert.equal(menu.normalizeAfterReset("send"), "continue");
  assert.equal(menu.normalizeAfterReset(null), "continue");
  assert.equal(menu.AFTER_RESET_DEFAULT, "continue");
});

test("composer staging replaces an empty prompt and appends to a draft", () => {
  assert.deepEqual(menu.stageComposerText("", "PACKET"), { method: "setPrompt", text: "PACKET" });
  assert.deepEqual(menu.stageComposerText("  \n ", "PACKET"), { method: "setPrompt", text: "PACKET" });
  assert.deepEqual(menu.stageComposerText("draft", "PACKET"), {
    method: "insertText",
    text: "\n\nPACKET",
  });
});

// ---------------------------------------------------------------------------
// Expired previews and partial applies
// ---------------------------------------------------------------------------

test("expired-preview detection matches every stale-confirmation error", () => {
  for (const message of [
    "Something changed since the switch preview (for example another switch or checkpoint). Run /factory switch again and confirm the new preview.",
    "Something changed since the fresh preview (for example another switch). Open the preview again and confirm the new one.",
    "Something changed since the checkpoint preview (steer state or the agent's answer). Run /factory checkpoint again and confirm the new preview.",
    "Something changed since the resume preview (steer state or checkpoint). Run /factory resume again and confirm the new preview.",
    "Steer state changed (expected A@3, found B@4); rerun the switch",
    "Steer state changed (expected A@3, found A@4); rerun the fresh command",
    "the scope moved on (epoch changed); run /factory resume again",
  ]) {
    assert.equal(menu.isExpiredPreviewError(new Error(message)), true, message);
    assert.equal(menu.isExpiredPreviewError(message), true, message);
  }
});

test("expired-preview detection rejects delivery and validation errors", () => {
  for (const message of [
    "Handover applied, but the brief did not go out: agent unreachable",
    "Steer B is running",
    "Steer B has several live agents (a1, a2); resolve the duplicate titles in Paseo, then rerun",
    "Unknown agent \"agt_nope\"",
    "",
  ]) {
    assert.equal(menu.isExpiredPreviewError(new Error(message)), false, message);
  }
  assert.equal(menu.isExpiredPreviewError(null), false);
  assert.equal(menu.isExpiredPreviewError(undefined), false);
});

// ---------------------------------------------------------------------------
// Feed parsing for the new flags
// ---------------------------------------------------------------------------

test("steerRowsOf parses permission and staged-brief flags", () => {
  const [parsed] = pill.steerRowsOf({
    steers: [{ agentId: "a1", workspaceId: "w1", permissionNeeded: true, stagedBrief: true }],
  });
  assert.equal(parsed.permissionNeeded, true);
  assert.equal(parsed.stagedBrief, true);
  const [fallback] = pill.steerRowsOf({ steers: [{ agentId: "a1", workspaceId: "w1" }] });
  assert.equal(fallback.permissionNeeded, false);
  assert.equal(fallback.stagedBrief, false);
});

// ---------------------------------------------------------------------------
// Native menu descriptor
// ---------------------------------------------------------------------------

test("the active steer menu lists direct handover targets in slot order with context states and icons", () => {
  const active = { ...self(), stagedBrief: true };
  const warmup = row("steer-b", { slot: "B", state: "running", warmth: "cooling" });
  const recovery = row("steer-c", { slot: "C", state: "needs-resume", warmth: "cold", large: true,
    handoverRoute: "GPT-6.2 Sol, High, Work Codex" });
  const items = menu.describeSteerMenu(active, [active, recovery, warmup]);
  assert.deepEqual(items.map((entry) => entry.title ?? entry.kind), [
    "Handover to Steer B · cooling · GPT-6.2 Sol, Default thinking (Busy (turn running))",
    "Handover to Steer C · large · GPT-6.2 Sol, High, Work Codex", "Handover to new steer…", "Reset Steer", "separator", "Copy current brief", "Open Factory",
  ]);
  const [busy, eligible, newSteer, reset] = items;
  assert.equal(newSteer.kind, "handover-new");
  assert.deepEqual(busy, {
    kind: "handover", id: "handover-steer-b", title: "Handover to Steer B · cooling · GPT-6.2 Sol, Default thinking (Busy (turn running))",
    icon: "ArrowRight", disabled: true, target: { slot: "B", agentId: "steer-b" },
  });
  assert.deepEqual(eligible, {
    kind: "handover", id: "handover-steer-c", title: "Handover to Steer C · large · GPT-6.2 Sol, High, Work Codex",
    icon: "ArrowRight", disabled: false, target: { slot: "C", agentId: "steer-c" },
  });
  assert.deepEqual(reset, { kind: "reset", id: "reset", title: "Reset Steer", disabled: false, icon: "ListRestart" });
});

test("active steer can start a new destination with no standby", () => {
  const active = self();
  const entries = menu.describeSteerMenu(active, [active]);
  assert.equal(entries[0].kind, "handover-new");
  assert.equal(entries[0].disabled, false);
});

test("handover omits unavailable context, model and account from its menu title", () => {
  const active = self();
  const standby = row("steer-b", { slot: "B", model: null, warmth: "unknown" });
  const handover = menu.describeSteerMenu(active, [active, standby]).find(({ kind }) => kind === "handover");
  assert.equal(handover.title, "Handover to Steer B · Default thinking");
});

test("the active running steer can restore its marker without quota confirmation", () => {
  const own = { ...self(), state: "running", liveStatus: "running", activationEpoch: 3,
    activationMarkerOnly: true, quotaConfirmation: "depleted", limited: true };
  const activation = menu.describeSteerMenu(own, [own]).find((entry) => entry.kind === "activate");
  assert.equal(activation.title, "Activate Steer");
  assert.equal(activation.disabled, false);
  assert.equal(activation.quotaConfirmation, null);
  assert.deepEqual(activation.activationAlternatives, []);
});

test("standby menus omit handover and still offer activation and recovery", () => {
  const standby = row("steer-b", { slot: "B", activationEpoch: 3, state: "needs-resume" });
  const items = menu.describeSteerMenu(standby, [self(), standby, row("steer-c", { slot: "C" })]);
  assert.deepEqual(items.map((entry) => entry.title ?? entry.kind), [
    "Activate Steer", "Reset Steer", "separator", "Copy current brief", "Open Factory",
  ]);
});

test("activation offers the own standby at its observed epoch, and an active receipt offers retry", () => {
  const standby = row("steer-b", { slot: "B", activationEpoch: 3 });
  const activation = (own, others = []) => menu.describeSteerMenu(own, [own, ...others]).find((entry) => entry.kind === "activate");
  assert.deepEqual(activation(standby, [self()]), {
    kind: "activate", id: "activate", title: "Activate Steer", icon: "ArrowRight", disabled: false, activationEpoch: 3, quotaConfirmation: null, activationAlternatives: [],
    handoverFrom: self().agentId,
  });
  assert.equal(activation(standby).handoverFrom, null, "a workspace without an active steer is activated directly");
  assert.equal(activation(self(), [standby]), undefined);
  assert.equal(activation({ ...standby, advisor: true }), undefined);
  assert.equal(activation({ ...standby, scopeId: null }), undefined);
  assert.equal(activation(standby, [row("duplicate-b", { slot: "B" })]).disabled, true);
  assert.equal(activation({ ...standby, permissionNeeded: true }).disabled, true);
  assert.equal(activation({ ...standby, active: true, state: "waiting" }).title, "Retry activation delivery");
  assert.deepEqual(activation(standby, [self(), row("steer-c", { slot: "C" })]).activationAlternatives, [
    { agentId: "steer-c", slot: "C" },
  ]);
});

test("depleted and unknown quota both leave Reset and Activate reachable with the right confirmation", () => {
  for (const quotaConfirmation of ["depleted", "unknown"]) {
    const own = row("steer-b", { slot: "B", active: false, activationEpoch: 3, quotaConfirmation,
      state: quotaConfirmation === "depleted" ? "limited" : "unknown", detail: "Not enough data" });
    const entries = menu.describeSteerMenu(own, [self(), own]);
    const activate = entries.find(({ kind }) => kind === "activate");
    assert.equal(activate.disabled, false);
    assert.equal(activate.quotaConfirmation, quotaConfirmation);
    assert.equal(activate.handoverFrom, quotaConfirmation === "depleted" ? null : self().agentId);
    assert.equal(entries.find(({ kind }) => kind === "reset").disabled, false);
    assert.equal(menu.quotaConfirmationText(quotaConfirmation, own),
      quotaConfirmation === "unknown" ? "The provider may reject a new turn." : "Quota is depleted.");
  }
});

test("Reset Steer states unknown quota in one exact sentence and keeps depleted wording", () => {
  assert.equal(menu.resetQuotaConfirmationText("unknown"), "Quota could not be verified.");
  assert.match(menu.resetQuotaConfirmationText("depleted"), /^Quota is depleted\./);
});

test("unrelated target state changes do not rebuild the open menu", () => {
  const active = self();
  const standby = row("steer-b", { slot: "B" });
  const key = (state) => menu.menuKeyFor(menu.describeSteerMenu(active, [active, { ...standby, state }]));
  assert.equal(key("warm"), key("cooling"));
  assert.equal(key("warm"), key("needs-resume"));
  assert.notEqual(key("warm"), key("running"));
});

test("handover choices come from the target's visible context", async () => {
  const { handoverResetRule } = await import("../shared/steer-state.ts");
  for (const [state, large, warmth, empty, rule] of [
    ["warm", false, "warm", false, "keep"],
    ["cooling", false, "cooling", false, "choose"],
    ["cold", false, "cold", false, "reset"],
    ["warm", true, "warm", false, "reset"],
    ["unknown", false, "unknown", false, "reset"],
    ["resetted", false, "unknown", false, "keep"],
    ["unknown", false, "unknown", true, "keep"],
  ]) {
    assert.equal(handoverResetRule({ state, large, warmth }, empty), rule);
  }
});

test("Reset applies the bound rewind using afterReset and stages at unknown or depleted quota", async () => {
  const source = self();
  const plan = { workspaceId: source.workspaceId, from: source.agentId, slot: source.slot,
    fingerprint: "reset-fingerprint", refreshMode: "rewind" };
  for (const [afterReset, resetQuota, deliver] of [
    ["continue", "available", "send"],
    ["continue", "unknown", "stage"],
    ["continue", "depleted", "stage"],
    ["composer", "available", "stage"],
    ["wait", "available", "stage"],
  ]) {
    const result = { applied: true, refreshMode: "rewind" };
    const reset = await menu.resetSteer(source, plan, afterReset, async (input) => {
      assert.deepEqual(input, { workspaceId: source.workspaceId, slot: source.slot, resetQuota, deliver,
        fingerprint: plan.fingerprint });
      return result;
    }, resetQuota);
    assert.deepEqual(reset, { result, afterReset });
  }
});

test("Reset refuses stale holders and explicitly confirms archiving for replacement previews", async () => {
  const source = self();
  const plan = { workspaceId: source.workspaceId, from: source.agentId, slot: source.slot,
    fingerprint: "reset-fingerprint", refreshMode: "rewind" };
  const apply = async () => assert.fail("reset applied");
  await assert.rejects(menu.resetSteer(source, { ...plan, from: "new-holder" }, "continue", apply, "available"), /steer changed/);
  await menu.resetSteer(source, { ...plan, refreshMode: "new-agent" }, "continue", async (input) => {
    assert.equal(input.archivePrevious, true);
    assert.equal(input.fingerprint, plan.fingerprint);
    assert.equal(input.deliver, "send");
    return { applied: true, refreshMode: "new-agent" };
  }, "available");
});

const menuSource = readFileSync(new URL("../client/steer-menu-content.tsx", import.meta.url), "utf8");
const entrySource = readFileSync(new URL("../index.client.tsx", import.meta.url), "utf8");
const workspaceStatusSource = readFileSync(new URL("../client/factory-workspace-status.tsx", import.meta.url), "utf8");

test("typed Factory results request the Factory panel", async () => {
  const { submitFactoryCommand } = await import("../client/factory-submit.ts");
  const results = [];
  let status = "sent";
  const ctx = { workspaceId: "workspace", agentId: "steer", setFactoryResult: (result) => results.push(result),
    rpc: async () => ({ status, detail: "Continuation status" }) };
  await submitFactoryCommand("help", ctx);
  assert.match(results[0].text, /factory/);
  await submitFactoryCommand("resume", ctx);
  assert.equal(results.at(-1).applied.status, "sent");
  status = "blocked";
  await submitFactoryCommand("resume", ctx);
  assert.equal(results.at(-1).applied.status, "blocked");
  assert.match(entrySource, /openPanel\("factory"\);\s+if \(shown\) results\.setResult\(shown, true\);/, "the panel opens before its dialog");
});

test("the Reset dialog checks rewind availability and wires focusable Cancel and Reset buttons", () => {
  assert.match(menuSource, /queryFn:[\s\S]*?callPreview\(\{ workspaceId, slot: slot \?\? undefined, resetQuota \}\)/);
  assert.match(menuSource, /canReset = Boolean\(plan\)/);
  assert.match(menuSource, /<Pressable accessibilityRole="button" disabled=\{busy\} onPress=\{close\}[\s\S]*?>Cancel</);
  assert.match(menuSource, /<Pressable accessibilityRole="button"[^]*?disabled=\{!canReset\}\s+onPress=\{\(\) => void confirmReset\(\)\}[^]*?"Replace steer" : "Reset"/);
});

test("the reset text names what happens to the visible chat", async () => {
  const { resetEffect } = await import("../client/reset-text.ts");
  assert.match(resetEffect({ refreshMode: "rewind", keepsMessages: true }), /messages stay visible/);
  assert.match(resetEffect({ refreshMode: "rewind" }), /messages are removed/);
  assert.match(resetEffect({ refreshMode: "new-agent" }), /new tab.*archive/);
});

test("both reset dialogs show the confirmed effects and quota state", () => {
  assert.match(menuSource, /\{resetEffect\(plan\)\}/);
  assert.match(menuSource, /\{failure \? \([\s\S]*?\) : plan && settings\.status === "ready" \? \([\s\S]*?resetQuotaConfirmationText/);
  assert.match(workspaceStatusSource, /\{resetEffect\(details\.details\)\}/);
  assert.match(workspaceStatusSource, /details\?\.kind === "reset" && ready && !blocked && !error && !preview\.isFetching \? \([\s\S]*?resetQuotaConfirmationText/);
});

test("Paseo opens the shared handover confirmation before any apply", () => {
  const actions = entrySource.slice(entrySource.indexOf('case "handover":'), entrySource.indexOf('case "open-factory":'));
  const handover = readFileSync(new URL("../client/handover-form.tsx", import.meta.url), "utf8");
  assert.match(actions, /case "handover":[^]*?kind: "popover"[^]*?<HandoverForm/);
  assert.match(workspaceStatusSource, /<HandoverForm/);
  assert.match(entrySource, /if \(handoverFrom\) return [^]*?<HandoverForm \{\.\.\.props\} callerId=\{handoverFrom\} targetId=\{row\.agentId\}/);
  assert.match(workspaceStatusSource, /activation\.handoverFrom === controller\.agentId\s+\? \{ kind: "handover", steer: controller, target \}/);
  assert.match(handover, /queryFn: \(\) => call\(address\)/);
  assert.match(handover, /confirmation: \{ rule: plan.rule, reset \}/);
  assert.match(actions, /case "reset":[^]*?kind: "action", onPress: \(\) => actions.reset\(row\)/);
  assert.match(entrySource, /client.openPanel\("factory", \{ workspaceId, agentId \}\);\s*setResetRequest\(\{ workspaceId, agentId \}\);/);
  assert.match(entrySource, /request\?\.workspaceId === props.workspaceId[^]*?<Modal open title="Reset Steer" onOpenChange=\{\(open\) => \{ if \(!open\) close\(\); \}\}[^]*?<ResetSteerForm[^]*?close=\{close\}/);
});
