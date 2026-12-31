import { isNativeClearMessage } from "./core/rewind.mjs";
import { modelMatches, providerFamily, routeTuple } from "../shared/quota-engine.mjs";
import { createHash, randomUUID } from "node:crypto";
import { dispatchAssignmentReport, finishSteerDelivery, pendingSteerDelivery, type SteerDeliveryDeps } from "./steer-delivery.js";
import { LABEL, METADATA_KEY, parentOf, readPaseoAgents, readPaseoState, readPaseoWorkspaces } from "./core/paseo.mjs";
import { steerTitleSlot } from "./core/discovery.mjs";
import { applySteerTitleLabels } from "./steer-title-labels.js";
import { listScopes, sameScopeId } from "./core/scope.mjs";
import { guardScope } from "./core/scope-guard.mjs";
import { ACCOUNT_METADATA_KEY, continuedFromId, invalidateZerosubState, recordZerosubCooldown, resolveFactoryLabels } from "./core/zerosub.mjs";
import { readCleanupAction, readSteerAction } from "./core/steer-action.mjs";
import { ACTION_FACTS, actionFact, mergeActionFacts } from "./core/action-facts.mjs";
import { pushPreviousSession } from "../shared/idle-cleanup.js";
import { createGit, readCheckpointGit } from "./core/local.mjs";
import { retryOnLockBusy, withLock, workspaceLockName } from "./core/lock.mjs";
import {
  agentUsage,
  lastAssistantText,
  parseCheckpointBlock,
  readEarlierTurnEntries,
  readGitSnapshot,
  STEER_INTERRUPTION_KEY,
} from "./core/steer.mjs";
import { STEER_CHECKPOINT_RULE } from "./core/role-prompts.mjs";
import { parseFinalCheckpointBlock } from "../shared/checkpoint-block.mjs";
import { buildSettingsBaseline } from "./core/agent-state.mjs";
import { speedOfLiveOptions } from "../shared/steer-settings.js";
import { noteEffectFailure } from "./cold-sweep.js";
import {
  RESUME_PENDING_REASON,
  needsResumeForFailedTurn,
  nextLimitResume,
  scanCleanupEvidence,
} from "../shared/idle-cleanup.js";
import { firstUserText } from "../shared/supervise.js";
import { decideAssignmentReport } from "../shared/assignment-report.js";
import { ASSIGNMENT_KEY } from "./core/assign.mjs";
import { extractTurnUsage, getQuotaSnapshot, mergeTurnUsage } from "./quota.js";
import {
  finishWorkerTurn, prepareWorkerTurn, recordWorkerTurn, requestQuotaFailover,
  type SuperviseDeps, type TurnAfterResult,
} from "./supervise.js";
import { applyWorkerEvent, readWorkers, startWorkerTurn, WORKERS_KEY } from "./core/supervision.mjs";
import { isExplicitScopeWorker } from "./worker-wakes.js";
import { resolveZerosub, type ZerosubSource } from "./zerosub-runtime.js";
import { classifyProfileFailure, earliestResetOf, liveAgentPool, PROFILE_UNHEALTHY_MINUTES, quotaEntry, storeProfileFailure } from "./core/quota.mjs";
import { observeEfficiencyTurn } from "./efficiency-ledger.js";
import {
  cleanupCommandKind,
  decideTurnUpdate,
  dropEntries,
  factoryIdentity,
  openTurnOf,
  type CleanupEffect,
} from "../shared/auto-checkpoint.js";

const CHECKPOINT_KEY = `${METADATA_KEY}.checkpoint`;
const AGENTS_KEY = `${METADATA_KEY}.agents`;

interface TurnPayload {
  agent: { id: string; background?: boolean };
  turnId: string | null;
  outcome: { kind: string; error?: unknown; reason?: string };
}

interface TurnHookContext {
  paseo: any;
  signal?: unknown;
}

interface TurnBeforePayload {
  agent: { id: string };
  turnId: string | null;
}

interface TurnHookDeps extends ZerosubSource {
  delivery?: SteerDeliveryDeps;
  /** Builds the resume brief after a verified resume clear; absent means none. */
  getResumeBrief?: (paseo: any, workspaceId: string, agentId: string) => Promise<string>;
  /** Clock for open-turn tracking; defaults to the current time. */
  now?: () => string;
  getConfig?: () => Promise<any>;
  getSupervisionSettings?: () => Promise<any>;
  supervision?: SuperviseDeps;
  getMetricsEnabled?: () => Promise<boolean>;
  /** Lock for metadata writes; tests only (defaults to the real one, always with LockBusy retry). */
  lock?: (name: string, fn: (held: { verify: () => void }) => Promise<any>) => Promise<any>;
  setTitleLabels?: (agentId: string, labels: Record<string, string>) => Promise<void>;
}

/**
 * P1 open-turn tracking: records turn start so a daemon restart that kills
 * the turn without turn.after can be detected at boot. Never throws.
 */
export async function handleTurnBefore(
  payload: TurnBeforePayload,
  context: TurnHookContext,
  deps: TurnHookDeps = {},
): Promise<void> {
  try {
    await runTurnBefore(payload, context.paseo, deps);
  } catch (error) {
    console.error(
      `[factory] turn-before hook failed for agent ${payload?.agent?.id ?? "?"}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

/**
 * C2 auto-checkpoint: records every factory turn and captures CHECKPOINT
 * blocks without model calls. Never throws out of the hook (log and continue).
 */
export async function handleTurnAfter(
  payload: TurnPayload,
  context: TurnHookContext,
  deps: TurnHookDeps = {},
): Promise<TurnAfterResult | void> {
  try {
    return await runTurnHook(payload, context.paseo, deps);
  } catch (error) {
    console.error(
      `[factory] turn hook failed for agent ${payload?.agent?.id ?? "?"}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

async function runTurnBefore(payload: TurnBeforePayload, paseo: any, deps: TurnHookDeps): Promise<void> {
  const agentId = payload?.agent?.id;
  if (!agentId) return;
  const now = deps.now ? deps.now() : new Date().toISOString();
  const snap: any = await paseo.agents.ref(agentId).refresh().catch(() => null);
  const agent: any = snap?.agent ?? null;
  if (!agent || agent.archivedAt) return;
  let paseoState: any;
  const titleSlot = steerTitleSlot(agent.title);
  const needsRole = deps.getConfig && !agent.labels?.[LABEL.steerRole] && !agent.metadata?.[LABEL.steerRole];
  if (!parentOf(agent) && titleSlot && (titleSlot !== agent.labels?.[LABEL.slot] || needsRole)) {
    paseoState = await readPaseoState(paseo);
    const config = await deps.getConfig?.().catch(() => null);
    if ((!deps.getConfig || config) && await applySteerTitleLabels(paseo, paseoState, { agentId, config, write: deps.setTitleLabels })) {
      agent.labels = paseoState.agents.find((entry: any) => entry?.id === agentId)?.labels ?? agent.labels;
    }
  }
  let identity = factoryIdentity(agent.labels ?? null);
  if (!identity && continuedFromId(agent)) {
    identity = factoryIdentity(resolveFactoryLabels(agent, await readPaseoAgents(paseo)));
  }
  if (!identity) return;
  const workspaces = paseoState?.workspaces ?? await readPaseoWorkspaces(paseo);
  const scopeFrom = (state: any) => listScopes(state).find((s: any) => sameScopeId(s.id, identity!.scopeId));
  const scope: any = scopeFrom(paseoState ?? { workspaces }) ??
    (!paseoState ? scopeFrom({ workspaces, agents: await readPaseoAgents(paseo) }) : null);
  if (!scope) return;
  const mainId: string = scope.workspaceId;
  const meta = scope.workspace?.metadata ?? {};
  const wsf = asRecord(meta[METADATA_KEY]);
  if (!wsf) return;
  // turn.after can arrive first for a fast failure. Keep the two registers
  // aligned under the same lock and ignore a late or duplicate notification.
  await withWorkspaceLockRetry(mainId, async (held) => {
    const metadata = (await paseo.workspaces.ref(mainId).refresh())?.metadata ?? {};
    if (!metadata[METADATA_KEY]) return;
    const entries = asRecord(metadata[AGENTS_KEY]) ?? {};
    const previous = asRecord(entries[agentId]);
    const resetting = readSteerAction(previous) as any;
    if (resetting?.kind === "rewind" && resetting.phase === "rewinding" && resetting.nativeClear === true) return;
    const workers = readWorkers(metadata);
    const worker = workers[agentId];
    if ((payload.turnId && [previous?.lastTurnId, previous?.openTurnId, worker?.lastFinishedTurnId].includes(payload.turnId)) ||
        Date.parse(String(previous?.turnStartedAt ?? "")) > Date.parse(now)) return;
    const patch: Record<string, unknown> = {
      [AGENTS_KEY]: { ...entries, [agentId]: { ...previous, openTurnId: payload.turnId ?? null, turnStartedAt: now, openTurnEpoch: metadata[METADATA_KEY].epoch } },
    };
    if (worker && isExplicitScopeWorker(agent, identity.scopeId)) {
      patch[WORKERS_KEY] = startWorkerTurn(workers, agentId, now);
    }
    held.verify();
    await paseo.workspaces.ref(mainId).setMetadata(patch);
  }, deps);
}

function failureText(outcome: TurnPayload["outcome"]): string | null {
  if (outcome.kind === "failed") {
    const error = (outcome.error ?? {}) as { message?: unknown; code?: unknown };
    const message = typeof outcome.error === "string" ? outcome.error :
      typeof error.message === "string" ? error.message : "turn failed";
    return (typeof error.code === "string" || typeof error.code === "number") && error.code ? `${error.code}: ${message}` : message;
  }
  if (outcome.kind === "canceled") {
    return typeof outcome.reason === "string" && outcome.reason ? outcome.reason : "turn canceled";
  }
  return null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function lockOf(deps: TurnHookDeps, timeoutMs?: number): (
  name: string,
  fn: (held: { verify: () => void }) => Promise<any>,
) => Promise<any> {
  const lock = deps.lock ?? (withLock as unknown as (
    name: string,
    fn: (held: { verify: () => void }) => Promise<any>,
  ) => Promise<any>);
  return async (name, fn) => retryOnLockBusy(() => lock(name, fn), { timeoutMs });
}

async function withWorkspaceLockRetry(
  mainId: string,
  fn: (held: { verify: () => void }) => Promise<any>,
  deps: TurnHookDeps,
): Promise<any> {
  const lock = lockOf(deps, 10_000);
  const name = (workspaceLockName as unknown as (id: string) => string)(mainId);
  return lock(name, fn);
}

export async function adoptContinuation(paseo: any, agent: any, deps: TurnHookDeps = {}): Promise<any | null> {
  if (!continuedFromId(agent) || !agent.workspaceId || agent.archivedAt || parentOf(agent)) return null;
  return withWorkspaceLockRetry(agent.workspaceId, async (held) => {
    const current = (await paseo.agents.ref(agent.id).refresh())?.agent;
    if (!current || current.archivedAt || parentOf(current) || current.workspaceId !== agent.workspaceId) return null;
    if (factoryIdentity(current.labels)) return current;
    const agents: any[] = await readPaseoAgents(paseo);
    const labels = resolveFactoryLabels(current, agents) as Record<string, string> | null;
    if (!labels) return null;
    const added = Object.fromEntries(Object.entries(labels).filter(([key]) => key.startsWith("wsf.") && current.labels?.[key] === undefined));
    if (!factoryIdentity(labels) || !Object.keys(added).length) return null;
    held.verify();
    await paseo.agents.ref(current.id).update({ labels: added });
    const updated = (await paseo.agents.ref(current.id).refresh())?.agent;
    if (!updated || updated.archivedAt || parentOf(updated) || updated.workspaceId !== current.workspaceId ||
        Object.entries(added).some(([key, value]) => updated.labels?.[key] !== value)) {
      throw new Error(`Continuation ${current.id} labels not verifiable after adoption`);
    }
    return updated;
  }, deps);
}

/**
 * Queue a deterministic K7 action before dispatch; recovery needs no sender turn.
 */
async function reportAssignment(args: {
  paseo: any;
  mainId: string;
  scopeId: string;
  agentId: string;
  identity: { role: string; slot: string | null };
  kind: string;
  block: any;
  lastAnswer: string | null;
  epoch: unknown;
  config: any;
  deps?: TurnHookDeps;
}): Promise<void> {
  if (args.identity.role !== "steer" || args.kind !== "completed") return;
  const { paseo, mainId, agentId } = args;
  try {
    let decision: ReturnType<typeof decideAssignmentReport> | null = null;
    let queued = false;
    await withWorkspaceLockRetry(mainId, async (held: any) => {
      const snap: any = await paseo.workspaces.ref(mainId).refresh().catch(() => null);
      const meta = snap?.metadata ?? {};
      const wsf = asRecord(meta[METADATA_KEY]);
      const assignment = asRecord(meta[ASSIGNMENT_KEY]);
      decision = decideAssignmentReport({
        assignment,
        agentId,
        slot: args.identity.slot,
        role: args.identity.role,
        activeSteer: wsf?.activeSteer,
        epoch: wsf?.epoch,
        outcome: args.kind,
        scopeId: args.scopeId,
        block: args.block,
        lastAnswer: args.lastAnswer,
      });
      if (!decision.report || !assignment) return;
      if (args.config === false) return;
      await (guardScope as any)({ client: paseo, held, workspaceId: mainId, scopeId: args.scopeId, epoch: args.epoch, agentId, config: args.config });
      if (typeof assignment.at !== "string" || !assignment.at || !Number.isInteger(assignment.epoch)) {
        throw new Error("Assignment needs its original timestamp and epoch to queue a report");
      }
      const actionId = `wsf-assignment-${createHash("sha256").update(JSON.stringify([args.scopeId.toLowerCase(), assignment.epoch, assignment.at])).digest("hex")}`;
      if (assignment.reportActionId && assignment.reportActionId !== actionId) throw new Error("Assignment report action does not match its assignment");
      if (assignment.reportActionId) { queued = true; return; }
      held.verify();
      await paseo.workspaces.ref(mainId).setMetadata({
        [ASSIGNMENT_KEY]: { ...assignment, reportActionId: actionId, reportStatus: decision.status, reportText: decision.text },
      });
      queued = true;
    }, args.deps ?? {});
    if (queued) {
      const result = await dispatchAssignmentReport(paseo, mainId, { ...args.deps?.delivery, lock: lockOf(args.deps ?? {}) });
      if (result?.status === "blocked") console.error(`[factory] assignment report for ${agentId} blocked (${result.detail})`);
    }
  } catch (error) {
    console.error(
      `[factory] turn hook: assignment report for ${agentId} failed (${error instanceof Error ? error.message : String(error)})`,
    );
  }
}

/** Recover a completed continuation's report when its turn ended before reload. */
export async function reportContinuationAssignment(paseo: any, agent: any, scope: any, config: any, deps: TurnHookDeps = {}): Promise<void> {
  const identity = factoryIdentity(resolveFactoryLabels(agent, await readPaseoAgents(paseo)));
  if (!identity || identity.role !== "steer" || agent?.status === "running" || agent?.activeTurn) return;
  const meta = scope.workspace?.metadata ?? {};
  const assignment = meta[ASSIGNMENT_KEY];
  if (!assignment || assignment.reportedAt || identity.slot !== meta[METADATA_KEY]?.activeSteer) return;
  const entries = (await paseo.agents.ref(agent.id).timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true }))?.entries ?? [];
  const lastAnswer = lastAssistantText({ entries });
  const block = lastAnswer ? parseCheckpointBlock(lastAnswer) : null;
  if (block?.status !== "done" && block?.status !== "blocked") return;
  await reportAssignment({ paseo, mainId: scope.workspaceId, scopeId: scope.id, agentId: agent.id, identity,
    kind: "completed", block, lastAnswer, epoch: scope.workspace?.metadata?.[METADATA_KEY]?.epoch, config, deps });
}

function observedRoute(previous: unknown, isCleanupTurn: boolean, exactTurn: any[]) {
  if (isCleanupTurn) return "cleanup";
  const action = readSteerAction(previous);
  const message = exactTurn.find(({ item }) => item?.type === "user_message")?.item;
  const receipt = message?.clientMessageId ?? message?.messageId;
  if (!action || !receipt || (receipt !== action.wakeId && receipt !== action.briefMessageId)) return "normal";
  if (action.kind === "fresh-delivery" || action.kind === "rewind") return "fresh";
  if (action.kind === "switch" || action.kind === "activate" || action.batch?.takeover) return "handoff";
  if (action.kind === "resume" || action.renewal === "clear" || action.renewal === "rewind" || action.needsResumeAt) return "resume";
  return action.batch?.events?.length ? "wake" : "normal";
}

async function runTurnHook(payload: TurnPayload, paseo: any, deps: TurnHookDeps): Promise<TurnAfterResult | void> {
  const agentId = payload?.agent?.id;
  if (!agentId) return;
  const kind = payload?.outcome?.kind;
  if (kind !== "completed" && kind !== "failed" && kind !== "canceled") {
    console.log(`[factory] turn hook: unknown outcome ${JSON.stringify(kind)} for ${agentId}; skip`);
    return;
  }
  const snap: any = await paseo.agents.ref(agentId).refresh().catch(() => null);
  let agent: any = snap?.agent ?? null;
  if (!agent) {
    console.log(`[factory] turn hook: agent ${agentId} gone; skip`);
    return;
  }
  const labels = factoryIdentity(agent.labels ?? null) ? agent.labels :
    continuedFromId(agent) ? resolveFactoryLabels(agent, await readPaseoAgents(paseo)) : null;
  const identity = factoryIdentity(labels);
  if (!identity) return { ok: true, action: "skipped", reason: "not-worker" };
  if (!factoryIdentity(agent.labels ?? null) && continuedFromId(agent)) {
    try {
      agent = await adoptContinuation(paseo, agent, deps) ?? { ...agent, labels };
    } catch (error) {
      console.error(`[factory] continuation ${agentId} normalization failed (${error instanceof Error ? error.message : String(error)})`);
      agent = { ...agent, labels };
    }
  }
  const paseoState: any = await readPaseoState(paseo);
  const scope: any = listScopes(paseoState).find((s: any) => sameScopeId(s.id, identity.scopeId)) ?? null;
  if (!scope) {
    console.log(`[factory] turn hook: scope ${JSON.stringify(identity.scopeId)} of ${agentId} not live; skip`);
    return;
  }
  const mainId: string = scope.workspaceId;
  const meta = scope.workspace?.metadata ?? {};
  const wsf = asRecord(meta[METADATA_KEY]);
  if (!wsf) {
    console.log(`[factory] turn hook: workspace ${mainId} has no scope state; skip`);
    return;
  }
  const agents = asRecord(meta[AGENTS_KEY]) ?? {};
  const checkpoint = asRecord(meta[CHECKPOINT_KEY]);
  const previous = asRecord(agents[agentId]);
  const config = deps.getConfig ? await deps.getConfig().catch(() => false) : null;

  // The reset that sent this /clear records its own outcome.
  const resetting = readSteerAction(previous) as any;
  if (resetting?.kind === "rewind" && resetting.phase === "rewinding" && resetting.nativeClear === true) return;
  let entries: any[] = [];
  let exactTurn: any[] = [];
  let tailTurnIds: string[] = [];
  let earlierUserText: string | null = null;
  let timelineUnavailable = false;
  try {
    const timeline = paseo.agents.ref(agentId).timeline;
    const page: any = await timeline.refetch({
      direction: "tail",
      limit: 1,
      wholeTurns: true,
    });
    const all = Array.isArray(page?.entries) ? page.entries : [];
    entries = payload.turnId ? all.filter((e: any) => e.turnId === undefined || e.turnId === payload.turnId) : all;
    exactTurn = payload.turnId ? all.filter((e: any) => e.turnId === payload.turnId) : [];
    tailTurnIds = all.map((e: any) => e.turnId).filter((id: unknown): id is string => typeof id === "string");
    if (kind !== "completed" && payload.turnId && !firstUserText(exactTurn) && page?.hasOlder) {
      earlierUserText = firstUserText(await readEarlierTurnEntries(timeline, page, payload.turnId));
    }
  } catch {
    entries = [];
    timelineUnavailable = true;
  }
  if (exactTurn.some(({ item }) => item?.type === "user_message" && isNativeClearMessage(item.clientMessageId ?? item.messageId))) return;
  const lastAnswer = lastAssistantText({ entries });
  const block = kind === "completed" && lastAnswer ? parseCheckpointBlock(lastAnswer) : null;
  let turnError = failureText(payload.outcome);
  const usage: any = agentUsage(agent);
  const turnUsage = extractTurnUsage(payload, agent);
  const git = kind === "completed" ? null : readGitSnapshot(createGit(), scope.directory ?? null);
  const pending = asRecord(readCleanupAction(previous));
  const sessionBefore = pending?.sessionId;
  const sessionNow = agent?.persistence?.sessionId;
  const sessionChanged = typeof sessionBefore === "string" && sessionBefore && typeof sessionNow === "string" && sessionNow
    ? sessionBefore !== sessionNow : null;
  // Prefer entries tied to this turn. If the end event races a new turn,
  // don't attach that turn's prompt to the interrupted request.
  const observedUserText = firstUserText(tailTurnIds.length ? exactTurn : entries) ?? earlierUserText;
  let turnUserText = observedUserText;
  if (pending?.kind === "clear") {
    const messageId = pending.messageId;
    const prompt = exactTurn.find(({ item }) => item?.type === "user_message")?.item ??
      (messageId && entries.find(({ item }) => item?.type === "user_message" &&
        (item.clientMessageId === messageId || item.messageId === messageId))?.item);
    const commandMatches = cleanupCommandKind(prompt?.text) === "clear" &&
      (!messageId || prompt.clientMessageId === messageId || prompt.messageId === messageId);
    // Claude may replace the timeline, removing the command row. Require the
    // provider's exact transition notice as well as an independently changed
    // session, so arbitrary assistant text never supplies the effect evidence.
    const replacedTimeline = sessionChanged === true && !prompt && (!payload.turnId || pending.previousTurnId !== payload.turnId) &&
      entries.some(({ item }) => item?.text === `Claude switched to a new session: ${sessionBefore} -> ${sessionNow}`);
    turnUserText = commandMatches || replacedTimeline ? "/clear" : null;
  } else if (pending?.kind === "compact" && pending.messageId) {
    const prompt = exactTurn.find(({ item }) => item?.type === "user_message" &&
      (item.clientMessageId === pending.messageId || item.messageId === pending.messageId))?.item;
    turnUserText = cleanupCommandKind(prompt?.text) === "compact" ? prompt.text : null;
  }

  // Effect evidence for our own cleanup turns: the session-id comparison is
  // authoritative for /clear, the timeline scan for /compact.
  let effect: CleanupEffect | null = null;
  const isCleanupTurn = Boolean(pending && pending.kind === cleanupCommandKind(turnUserText));
  // The provider can complete a native command without attempting inference.
  const completedModelTurn = kind === "completed" && !isCleanupTurn && !cleanupCommandKind(observedUserText);
  if (isCleanupTurn) {
    const scan = scanCleanupEvidence(pending?.kind === "compact" ? exactTurn : entries);
    effect = {
      sessionChanged,
      compactionSeen: scan.compactionSeen,
      compactionError: scan.compactionError,
      markerSeen: scan.markerSeen,
      turnReadable: scan.turnReadable,
    };
  }

  const failureTextObserved = effect?.compactionError ?? (kind === "failed" ? turnError : null);
  const failureClass = classifyProfileFailure(failureTextObserved);
  const actionableFailure = ["model", "auth", "limit", "quota"].includes(failureClass);
  const turnNow = deps.now?.() ?? new Date().toISOString();
  const failureAt = turnNow;
  let failureRoute = actionableFailure ? await resolveZerosub(deps) : null;
  if (actionableFailure && !failureRoute?.pending?.[agentId] && !failureRoute?.agentAccount?.[agentId] && deps.getZerosub) {
    // A very fast first turn can fail before the cached state contains its new route.
    invalidateZerosubState();
    failureRoute = await resolveZerosub(deps);
  }
  const failedAccountId = failureRoute?.pending?.[agentId] ?? failureRoute?.agentAccount?.[agentId] ??
    agent.metadata?.[ACCOUNT_METADATA_KEY] ?? null;
  const failedAccount = failureRoute?.accounts.find((item) => item.id === failedAccountId);
  const fiveHour = /\b5[- ]hour (?:usage )?limit\b/i.test(failureTextObserved ?? "");
  const sessionWindows = fiveHour ? (failedAccount?.windows ?? []).filter((window: any) =>
    window.minutes === 300 || /five.?hour|5.?h/i.test(`${window.id} ${window.label ?? ""}`)) : [];
  const resetAt = earliestResetOf(sessionWindows.length ? [{ windows: sessionWindows }] : [],
    { now: Date.parse(failureAt), model: agent.model });
  const routeFailure = actionableFailure ? {
    at: failureAt, kind: failureClass, provider: agent.provider ?? null, model: agent.model ?? null, accountId: failedAccountId,
  } : null;
  const quotaLimit = failureClass === "limit" || failureClass === "quota"
    ? { at: failureAt, provider: agent.provider ?? null, model: agent.model ?? null, accountId: failedAccountId, resetAt }
    : null;
  if (routeFailure && (!payload.turnId || previous?.lastTurnId !== payload.turnId)) {
    const tuple = routeTuple(agent.provider, agent.model, failedAccountId);
    turnError = `${tuple} ${failureTextObserved}`;
    // Model-id mismatches belong to the configured model route, not the whole account.
    if (failureClass !== "model") {
      recordZerosubCooldown(failedAccountId, resetAt ? Date.parse(resetAt) : Date.parse(failureAt) + PROFILE_UNHEALTHY_MINUTES * 60_000);
    }
    console.warn(`[factory] provider turn failure ${failureClass} ${tuple}`);
  }
  const workerDeps = deps.supervision && deps.getConfig && config !== false
    ? { ...deps.supervision, getConfig: async () => config }
    : deps.supervision;
  const userMessage = exactTurn.find(({ item }) => item?.type === "user_message")?.item;
  const workerTurn = workerDeps && !isCleanupTurn && payload.agent.background !== true && isExplicitScopeWorker(agent, scope.id)
    ? await prepareWorkerTurn({
      agent, scope, turnId: payload.turnId, outcome: kind, entries, answer: lastAnswer,
      checkpoint: block ?? (kind !== "completed" && lastAnswer && lastAssistantText({ entries: exactTurn }) === lastAnswer
        ? parseFinalCheckpointBlock(lastAnswer) : null),
      error: turnError, timelineUnavailable, promptMessageId: userMessage?.clientMessageId ?? userMessage?.messageId,
      quotaLimit,
    }, workerDeps, paseo)
    : null;
  let workerUpdate: ReturnType<typeof recordWorkerTurn> | undefined;

  const turnEpoch = previous?.openTurnId && previous.openTurnId === payload.turnId ? previous.openTurnEpoch ?? wsf.epoch : wsf.epoch;
  const decision = decideTurnUpdate({
    agentId,
    slot: identity.slot,
    role: identity.role,
    activeSteer: wsf.activeSteer,
    archived: Boolean(agent.archivedAt),
    turnId: payload.turnId,
    outcome: kind,
    error: turnError,
    block,
    lastAnswer,
    turnUserText: isCleanupTurn ? turnUserText : observedUserText,
    git,
    contextTokens: usage?.usedTokens ?? null,
    epoch: turnEpoch,
    checkpoint,
    previous: previous ? { ...previous, ...Object.fromEntries(ACTION_FACTS.map((key: string) => [key, actionFact(previous, key)])), ...(pending ? { pendingAction: pending } : {}) } : previous,
    effect,
    now: turnNow,
  });

  // E4 needsResume bookkeeping for ordinary turns (resume-cleanup turns are
  // handled after the write, once the brief is sent): a failed steer turn
  // flags, a completed turn clears. Cleanup turns of our own never flag.
  let needsResumePatch: Record<string, unknown> | null = null;
  if (completedModelTurn && (previous?.needsResume || previous?.quotaLimit || previous?.limitResume)) {
    needsResumePatch = { needsResume: null, quotaLimit: null, limitResume: null };
  } else if (!isCleanupTurn && kind === "failed") {
    const flagged = needsResumeForFailedTurn({
      role: identity.role,
      outcome: kind,
      error: turnError,
      at: deps.now?.() ?? new Date().toISOString(),
    });
    if (flagged) {
      if (failureClass === "auth") flagged.reason = "auth";
      if (quotaLimit) flagged.reason = "limit";
      needsResumePatch = { needsResume: flagged, limitResume: flagged.reason === "limit"
        ? nextLimitResume(payload.turnId ?? null, previous?.limitResume, Date.parse(flagged.at)) : null };
    }
  }

  // Step-4 settings baseline: the live provider/model/thinking/speed tuple
  // plus the session id at turn end. Without a session id nothing comparable
  // is stored and the previous baseline (if any) is kept.
  const liveProvider = typeof agent.provider === "string" ? agent.provider : null;
  const liveModel = typeof agent.model === "string" ? agent.model : null;
  const liveThinking = typeof agent.effectiveThinkingOptionId === "string"
    ? agent.effectiveThinkingOptionId
    : (typeof agent.thinkingOptionId === "string" ? agent.thinkingOptionId : null);
  const liveSpeed = speedOfLiveOptions(liveProvider, liveModel, agent.options ?? null);
  const liveSessionId = typeof agent?.persistence?.sessionId === "string" ? agent.persistence.sessionId : null;
  const completedAt = decision.entryUpdate?.lastTurnEndedAt;
  const successRoute = completedModelTurn &&
    identity.role === "steer" && liveProvider && liveModel ? await resolveZerosub(deps) : null;
  const successAccount = successRoute?.agentAccount?.[agentId];
  const quotaSuccess = successAccount && !successRoute?.pending?.[agentId] && typeof completedAt === "string"
    ? { at: completedAt, accountId: successAccount, provider: liveProvider?.toLowerCase(), model: liveModel }
    : null;
  const settingsBaseline = (buildSettingsBaseline as unknown as (args: any) => any)({
    provider: liveProvider,
    model: liveModel,
    thinking: liveThinking,
    speed: liveSpeed,
    sessionId: liveSessionId,
    turnId: payload.turnId ?? null,
    at: new Date().toISOString(),
  });

  let readyDelivery = false;
  let applied = false;
  // One core lock helper names and takes workspace locks (never duplicated here).
  await withWorkspaceLockRetry(mainId, async (held: any) => {
    const freshSnap: any = await paseo.workspaces.ref(mainId).refresh().catch(() => null);
    const freshMeta = freshSnap?.metadata ?? {};
    const freshWsf = asRecord(freshMeta[METADATA_KEY]);
    const freshAgents = asRecord(freshMeta[AGENTS_KEY]) ?? {};
    const request = asRecord(freshWsf?.queuedSwitch);
    if (decision.dropSelf) {
      held.verify();
      const patch: Record<string, unknown> = { [AGENTS_KEY]: dropEntries(freshAgents, [agentId]) };
      const workers = readWorkers(freshMeta);
      if (workerDeps && identity.role === "worker" && workers[agentId]) {
        patch[WORKERS_KEY] = applyWorkerEvent(workers, agentId, "archived", { retainReport: true });
        workerUpdate = { result: { ok: true, action: "removed", reason: "archived" } };
      }
      await paseo.workspaces.ref(mainId).setMetadata(patch);
      console.log(`[factory] turn hook: ${decision.log}`);
      return;
    }
    let checkpointWrite = decision.checkpoint ?? null;
    let patchInterrupted = decision.patchInterrupted ?? null;
    if (checkpointWrite || patchInterrupted) {
      try {
        if (config === false) throw new Error("scope configuration unavailable");
        await (guardScope as any)({ client: paseo, held, workspaceId: mainId, scopeId: identity.scopeId, epoch: turnEpoch, agentId, config });
      } catch (error) {
        if (identity.role === "steer") console.log(`[factory] turn hook: skip scope write for ${agentId}: ${String(error)}`);
        checkpointWrite = null;
        patchInterrupted = null;
      }
    }
    // Merge onto the fresh entry so concurrent fields (e.g. a cleanup intent
    // C5 set after our read) survive; resolving clears it explicitly.
    const prev: Record<string, any> = asRecord(freshAgents[agentId]) ?? {};
    const newerTurnOpen = openTurnOf(prev) !== null && prev.openTurnId !== payload.turnId;
    if (workerTurn && workerDeps) {
      const workerPrev = readWorkers(freshMeta)[agentId];
      const knownTurns = new Set([payload.turnId, prev.lastTurnId, workerPrev?.lastFinishedTurnId].filter(Boolean));
      const hasUnseenTurn = Boolean(payload.turnId && !exactTurn.length && tailTurnIds.some((id) => !knownTurns.has(id)));
      const tailMovedPast = Boolean(payload.turnId && exactTurn.length && tailTurnIds.length && tailTurnIds[tailTurnIds.length - 1] !== payload.turnId);
      const supersededTail = prev.openTurnId !== payload.turnId && (hasUnseenTurn || tailMovedPast);
      // A newer start was published while the older turn was being read.
      workerUpdate = newerTurnOpen || supersededTail || !freshWsf
        ? { result: { ok: true, action: "skipped", reason: "worker-running" } }
        : recordWorkerTurn(freshMeta, workerTurn, workerDeps);
    }
    if (request?.fromId === agentId && request.epoch === freshWsf?.epoch && request.turnId === payload.turnId &&
        (newerTurnOpen || (prev.lastTurnId !== payload.turnId && Date.parse(prev.lastTurnEndedAt) >= Date.parse(String(request.requestedAt))))) return;
    const currentCleanup = readCleanupAction(prev);
    if (decision.resolvePending && (currentCleanup?.at !== pending?.at ||
      currentCleanup?.messageId !== pending?.messageId || currentCleanup?.kind !== pending?.kind)) return;
    const merged: Record<string, any> = {
      ...prev,
      ...(decision.entryUpdate ?? {}),
      ...(needsResumePatch ?? {}),
      ...(identity.role === "steer" && quotaLimit ? { quotaLimit } : {}),
      ...(routeFailure ? { routeFailure } : completedModelTurn ? { routeFailure: null } : {}),
      ...(quotaSuccess && !(Date.parse(prev.quotaSuccess?.at ?? "") > Date.parse(quotaSuccess.at)) ? { quotaSuccess } : {}),
      ...(turnUsage ? { usage: mergeTurnUsage(prev.usage, turnUsage) } : {}),
      ...(settingsBaseline ? { settingsBaseline } : {}),
      ...(kind === "completed" && identity.role === "steer" && liveSessionId &&
        firstUserText(exactTurn)?.split("\n").includes(STEER_CHECKPOINT_RULE)
        ? { briefedSessionId: liveSessionId } : {}),
      ...(newerTurnOpen ? { openTurnId: prev.openTurnId, turnStartedAt: prev.turnStartedAt, openTurnEpoch: prev.openTurnEpoch } : {}),
    };
    const scopeCurrent = asRecord(freshMeta[STEER_INTERRUPTION_KEY]);
    const ownsTurn = config !== false && !isCleanupTurn && identity.role === "steer" && freshWsf && freshWsf.epoch === turnEpoch &&
        freshWsf.activeSteer === identity.slot && (!freshWsf.activeAgentId || freshWsf.activeAgentId === agentId) &&
        !newerTurnOpen && !(Date.parse(prev.lastTurnEndedAt) > Date.parse(String(completedAt)));
    if (ownsTurn) merged.lastSteerTurn = { epoch: turnEpoch, turnId: payload.turnId, at: completedAt };
    if (decision.resolvePending) {
      const action = readSteerAction(prev);
      if (action) merged.action = decision.cleanupUncertain
        ? { ...action, phase: "blocked", cleanup: { ...currentCleanup, uncertain: true } }
        : action.kind === "cleanup" ? { ...action, phase: "done", cleanup: null } : { ...action, cleanup: null };
    }
    if (decision.resolvePending && pending?.kind === "clear" && decision.entryUpdate?.actionVerified === true) {
      merged.cleared = { ...asRecord(merged.cleared), sessionId: sessionNow };
      merged.previousSessions = pushPreviousSession(Array.isArray(prev.previousSessions) ? prev.previousSessions : null, typeof sessionBefore === "string" ? sessionBefore : null);
    }
    const previousSession = asRecord(prev.settingsBaseline)?.sessionId;
    if (identity.role === "steer" && !newerTurnOpen && !pending && kind === "completed" &&
        providerFamily(liveProvider) === "claude" && liveSessionId &&
        typeof previousSession === "string" && previousSession !== liveSessionId &&
        (!observedUserText || cleanupCommandKind(observedUserText) === "clear") &&
        exactTurn.some(({ item }) => item?.text === `Claude switched to a new session: ${previousSession} -> ${liveSessionId}`)) {
      // The native command can keep the old usage snapshot even after the
      // provider session was replaced. Its transition is the reset evidence.
      merged.contextTokens = null;
      merged.cleared = { at: turnNow, mode: "clear", sessionId: liveSessionId };
      merged.previousSessions = pushPreviousSession(Array.isArray(prev.previousSessions) ? prev.previousSessions : null, previousSession);
    }
    if (decision.resolvePending && pending?.reason === RESUME_PENDING_REASON &&
        currentCleanup?.at === pending.at && currentCleanup?.reason === pending.reason) {
      // A pre-existing manual clear carries its brief note in the cleanup
      // record. Adopt it into the same delivery queue.
      const queued = pendingSteerDelivery(prev) ?? {
        wakeId: randomUUID(),
        renewal: "clear",
        queuedAt: pending.at,
        epoch: wsf.epoch,
        note: typeof pending.note === "string" ? pending.note : "",
      };
      if (decision.entryUpdate?.actionVerified === true) {
        merged.cleared = { ...asRecord(merged.cleared), briefMessageId: queued.wakeId };
      }
      if (pending.kind === "compact" && queued.renewal === "send") {
        // An optional compact may have no effect. A provider failure must stop delivery.
        readyDelivery = !effect?.compactionError && !actionableFailure;
        merged.action = readyDelivery
          ? { ...queued, cleanup: null, phase: "ready" }
          : { ...queued, cleanup: null, phase: "blocked", lastError: turnError ?? effect?.compactionError };
      } else if (queued.renewal === "clear") {
        readyDelivery = decision.entryUpdate?.actionVerified === true;
        if (!readyDelivery) {
          merged.cleared = actionFact(prev, "cleared") ?? null;
          merged.actionVerified = null;
        }
        merged.action = readyDelivery
          ? { ...queued, cleanup: null, phase: "ready" }
          : { ...queued, cleanup: decision.cleanupUncertain ? { ...currentCleanup, uncertain: true } : null, phase: "blocked", lastError: "Claude context clear could not be confirmed. Inspect the agent before recovery." };
      }
    }
    const normalized = mergeActionFacts(prev, merged);
    const patch: Record<string, unknown> = { [AGENTS_KEY]: { ...freshAgents, [agentId]: normalized } };
    if (workerUpdate?.register) patch[WORKERS_KEY] = workerUpdate.register;
    if (ownsTurn && decision.entryUpdate?.interrupted && !(Date.parse(String(scopeCurrent?.at)) > Date.parse(String(completedAt)))) {
      patch[STEER_INTERRUPTION_KEY] = { agentId, epoch: turnEpoch, turnId: payload.turnId, ...asRecord(decision.entryUpdate.interrupted) };
    }
    const freshCheckpoint = asRecord(freshMeta[CHECKPOINT_KEY]);
    if (checkpointWrite) {
      if (scopeCurrent && !(Date.parse(String(scopeCurrent.at)) > Date.parse(String(completedAt)))) patch[STEER_INTERRUPTION_KEY] = null;
      if (!block?.goal && typeof freshCheckpoint?.goal === "string") checkpointWrite.goal = freshCheckpoint.goal;
      const observation = readCheckpointGit(createGit(), scope.directory ?? null);
      patch[CHECKPOINT_KEY] = observation ? { ...checkpointWrite, git: observation } : checkpointWrite;
      if (request?.fromId === agentId && request.epoch === freshWsf?.epoch && request.turnId === payload.turnId &&
          lastAnswer && lastAssistantText({ entries: exactTurn }) === lastAnswer && parseFinalCheckpointBlock(lastAnswer)) {
        patch[METADATA_KEY] = { ...freshWsf, queuedSwitch: { ...request, checkpointAt: checkpointWrite.capturedAt } };
      }
    } else if (patchInterrupted) {
      if (freshCheckpoint && typeof freshCheckpoint.task === "string" && freshCheckpoint.task.trim() !== "") {
        patch[CHECKPOINT_KEY] = { ...freshCheckpoint, interrupted: patchInterrupted };
      } else {
        console.log(`[factory] turn hook: scope checkpoint lost its task; flag skipped for ${agentId}`);
      }
    }
    held.verify();
    await paseo.workspaces.ref(mainId).setMetadata(patch);
    applied = true;
    console.log(`[factory] turn hook: ${decision.log} (${agentId})`);
  }, deps);

  if (!applied) return workerUpdate?.result;
  if (routeFailure) {
    // Match the observed runtime, including legacy workers with no profile label.
    // For model failures, require an exact model match so a broken gateway prefix does not poison the bare model.
    const sameModel = (left: unknown, right: unknown) => failureClass === "model"
      ? String(left ?? "").trim().toLowerCase() === String(right ?? "").trim().toLowerCase()
      : modelMatches(left, right);
    const profiles = Object.entries(config?.profiles ?? {}).filter(([, profile]: [string, any]) =>
      providerFamily(profile.provider) === providerFamily(agent.provider) && sameModel(profile.model, agent.model) &&
      (!profile.accountId || profile.accountId === failedAccountId));
    for (const [profile] of profiles) {
      try {
        await retryOnLockBusy(() => storeProfileFailure({
          client: paseo, workspaceId: mainId, profile, text: failureTextObserved,
          now: Date.parse(failureAt), lock: deps.lock ?? withLock,
        }));
      } catch {
        console.warn(`[factory] could not store profile failure ${routeTuple(agent.provider, agent.model, failedAccountId)}`);
      }
    }
  }
  const workerResult = workerUpdate?.send && workerTurn && workerDeps
    ? await finishWorkerTurn(paseo, paseoState, workerTurn, workerUpdate.result, workerDeps)
    : workerUpdate?.result;


  await reportAssignment({ paseo, mainId, scopeId: scope.id, agentId, identity, kind, block, lastAnswer,
    epoch: wsf.epoch, config, deps });

  const failoverReason = identity.role === "steer" && quotaLimit
    ? "limit" : (needsResumePatch?.needsResume as { reason?: string } | undefined)?.reason;
  if (failoverReason === "limit" || failoverReason === "auth" ||
      (identity.role === "steer" && (failureClass === "model" || failureClass === "auth"))) {
    try {
      const settings = (await deps.getSupervisionSettings?.()) ?? {
        enabled: true,
        answerMinutes: 0,
        batchMinutes: 10,
        watchdogMinutes: 15,
        staleMinutes: 60,
        maxAutoResumes: 2,
      };
      await requestQuotaFailover(
        paseo,
        mainId,
        agentId,
        routeFailure && ["auth", "model"].includes(failureClass)
          ? `${failureClass} failure ${routeTuple(agent.provider, agent.model, failedAccountId)}` :
          failoverReason === "auth" ? "authentication failed on the active steer" : "provider limit on the active steer",
        agent.provider ?? "",
        {
          settings,
          zerosub: deps.zerosub,
          getZerosub: deps.getZerosub,
          getConfig: deps.getConfig,
          delivery: deps.delivery,
          lock: deps.lock,
        },
      );
    } catch (error) {
      console.error(
        `[factory] turn hook: ${failoverReason} failover failed (${error instanceof Error ? error.message : String(error)})`,
      );
    }
  }

  if (decision.effectFailed && !(pending?.kind === "compact" && pending.reason === RESUME_PENDING_REASON)) {
    noteEffectFailure(
      `a cleanup command to ${agentId} completed without effect (see wsf.agents.${agentId}.lastActionFailed)`,
    );
  }
  if (pending?.reason === RESUME_PENDING_REASON && decision.resolvePending) {
    if (readyDelivery) {
      await finishSteerDelivery(paseo, { workspaceId: mainId, agentId }, {
        ...deps.delivery, lock: lockOf(deps), buildBrief: deps.getResumeBrief ?? deps.delivery?.buildBrief,
      });
    }
  }
  // After a verified sweep clear the agent reloads its task via the resume
  // brief (instruction rule) or the optional Claude SessionStart hook; no
  // extra model turn is sent.
  if (typeof completedAt === "string" && (!payload.turnId || previous?.lastTurnId !== payload.turnId)) {
    try {
      await observeEfficiencyTurn(deps.getMetricsEnabled, () => {
        const open = openTurnOf(previous);
        const quotaState = successRoute ?? (quotaLimit ? failureRoute : null) ?? deps.zerosub;
        return {
          provider: liveProvider, usage: agent.lastUsage, agentId, sessionId: liveSessionId,
          accountId: quotaState?.agentAccount?.[agentId], scopeId: identity.scopeId, turnId: payload.turnId,
          route: observedRoute(previous, isCleanupTurn, exactTurn), outcome: kind, endedAt: completedAt,
          startedAt: open && open === payload.turnId ? previous?.turnStartedAt : null,
          previousTurnEndedAt: previous?.lastTurnEndedAt,
          preTurnContextTokens: !open || open === payload.turnId ? previous?.contextTokens : null,
          quota: quotaEntry(getQuotaSnapshot(), liveAgentPool(agent, config)),
        };
      });
    } catch {
      // Metrics must never interrupt turn handling or log observation data.
    }
  }
  if (workerResult || !workerDeps) return workerResult;
  if (payload.agent.background === true || agent.background === true) return { ok: true, action: "skipped", reason: "background" };
  return identity.role === "worker" ? { ok: true, action: "disabled" } : { ok: true, action: "skipped", reason: "not-worker" };
}
