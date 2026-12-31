// Worker supervision (S-B) plugin side: registration on agent.create.after,
// register transitions alongside turn bookkeeping, immediate and debounced wakes to the
// steer that is active at send time, a watchdog timer (stale marking,
// unanswered-wake failover), and the post-boot combined wake. Workers belong
// to the scope, so delivery re-reads the scope state. The plugin never archives and
// never wakes background agents.
//
// All register rules come from the core (./core/supervision.mjs)
// and are never duplicated here; plugin-only text and scans live in
// ../shared/supervise.ts. Only erasable TypeScript: node --test imports this
// file with type stripping (see plugin/test/ts-resolve-hooks.mjs).
import { deliverSteer, dispatchAssignmentReport, finishSteerDelivery, isAutomaticActivation, pendingSteerDelivery, type EventBatch, type SteerDeliveryDeps } from "./steer-delivery.js";
import { applyResume, resumeSteerAfterLimit } from "./resume-apply.js";
import { ASSIGNMENT_KEY } from "./core/assign.mjs";
import { scopeHolder } from "./core/scope-guard.mjs";
import { isAdvisorSteer } from "./core/config.mjs";
import { liveSlotHolders, resolveScopeHolders, scopeHolderAliases, steerTitleSlot } from "./core/discovery.mjs";
import * as managedSteerCore from "./core/managed-steer.mjs";
import { resolveSteerAdd } from "./core/models.mjs";
import { requestDigest } from "./core/steer-create.mjs";
import { readCleanupAction, readEffectReceipt, readStagedSteerBrief, readSteerAction } from "./core/steer-action.mjs";
import { privacyAdmission, quotaAdmission, readAdmissionSnapshot, readPrivacyAdmission, steerRouteFailure } from "./steer-admission.js";
import { managedSteerRouteCandidate, noSuitableSteerPolicy, withWorkspaceLimitPolicy, readRoutingSnapshot, routingProjection, steerRouteCandidate, planSteerRoutes, type ManagedCreation, type RoutingSnapshot } from "./steer-routing.js";
import { hasActiveAgentWork } from "./agent-context.js";
import { activeWorkerTurn, canMarkWorkerStale, filterStaleWorkerEvents, isExplicitScopeWorker, workerHasBackgroundWork, type WakeEvent } from "./worker-wakes.js";
import { migrateWaitingWorkers, recoverWorkerPermissions } from "./worker-permissions.js";
import { retryWorkerHandover } from "./core/workers.mjs";
import * as paseoCore from "./core/paseo.mjs";
import * as scopeCore from "./core/scope.mjs";
import * as lockCore from "./core/lock.mjs";
import * as supervisionCore from "./core/supervision.mjs";
import * as agentStateCore from "./core/agent-state.mjs";
import * as steerCore from "./core/steer.mjs";
import * as quotaCore from "./core/quota.mjs";

// The synced core is unchecked (@ts-nocheck): its inferred parameter types are
// too narrow for real calls, so supervision talks to it as any (as the sweep
// and handlers do).
const P = paseoCore as unknown as Record<string, any>;
const SC = scopeCore as unknown as Record<string, any>;
const L = lockCore as unknown as Record<string, any>;
const S = supervisionCore as unknown as Record<string, any>;
const AS = agentStateCore as unknown as Record<string, any>;
const ST = steerCore as unknown as Record<string, any>;
const Q = quotaCore as unknown as Record<string, any>;
const { findReusableSteer, reconcileManagedSteerCreation } = managedSteerCore as unknown as Record<string, any>;
const { METADATA_KEY, readPaseoState } = P;
const { listScopes, sameScopeId } = SC;
const { withLock, workspaceLockName } = L;
const { retryOnLockBusy } = lockCore;
const {
  applyWorkerEvent,
  createWorkerEntry,
  isWorkerAcknowledgment,
  workerReportDigest,
  canWakeAgent,
  clipTask,
  collectPendingWakes,
  eventForRestartReason,
  exhaustedWakeDecision,
  failoverChain,
  formatWakeMessage,
  isBatchDue,
  markWakeSent,
  planWake,
  queuePendingWake,
  readWorkers,
  registerWorker,
  removeWorker,
  resolveWakeTarget,
  shouldMarkStale,
  turnEndEvent,
  updateWorkerEntry,
  workersReport,
  zerosubMoveDecision,
  zerosubPendingTarget,
} = S;
const { AGENTS_KEY, updateAgentEntry } = AS;
const { QUOTA_DEFAULTS, accountForAgent, liveAgentPool } = Q;
import { factoryIdentity, isStaleOpenTurn, liveOpenTurnOf } from "../shared/auto-checkpoint.js";
import { NATIVE_REPORT_GRACE_MS, findNativeReports } from "./native-reports.js";
import {
  findZerosubSwitch,
  futureWakeAtMs,
  resolveZerosub,
  zerosubForkWarning,
  zerosubSwitchFollowup,
  type ZerosubSource,
  type ZerosubSwitchRow,
} from "./zerosub-runtime.js";
import {
  DRAIN_METADATA_KEY,
  firstUserText,
  formatScopeTakeover,
  hasAdvisorRequest,
  isDrainMarkerActive,
  maxStampMs,
  scopeLastWakeAt,
  steerWakeResponse,
  type SupervisionSettings,
  type WorkerAutoResume,
} from "../shared/supervise.js";

const CHECKPOINT_KEY = `${METADATA_KEY}.checkpoint`;
const MANAGED_CREATION_KEY = `${METADATA_KEY}.managedSteerCreation`;
const OWNER_KEY = "wsf.owner";
const BUSY_STATUSES = ["running", "initializing"];
const FACTORY_CMD = "paseo-factory";

interface SettingsSource {
  settings?: SupervisionSettings | null;
  getSettings?: () => Promise<SupervisionSettings | null>;
  getConfig?: () => Promise<any>;
}

export interface SuperviseDeps extends SettingsSource, ZerosubSource {
  nowIso?: string;
  nowMs?: number;
  factoryCmd?: string;
  draining?: boolean;
  bootCheckDone?: boolean;
  lock?: (name: string, fn: (held: { verify: () => void }) => Promise<any>) => Promise<any>;
  log?: (message: string) => void;
  delivery?: SteerDeliveryDeps;
  /**
   * Rebuilds the resume brief for a pending wake-brief retry (flush/boot).
   * Same builder the turn hook uses; absent means retries stay pending.
   */
  buildBrief?: (paseo: any, workspaceId: string, agentId: string) => Promise<string>;
  finishQueuedSwitch?: (paseo: any, workspaceId: string) => Promise<boolean>;
  force?: boolean;
  failingPool?: string | null;
  failoverReason?: string;
  failingAgentId?: string | null;
  includePendingWakes?: boolean;
  quotaTrigger?: { accountId?: string | null };
  lookupSteerCreation?: typeof paseoCore.lookupCreationReceipt;
}

// ---------------------------------------------------------------------------
// Module state: quiet-period flags, failover progress, and watchdog scan. All
// in-memory: after a restart everything recomputes from the register and the
// agent activity, and the boot check re-arms the combined wake.
// ---------------------------------------------------------------------------

let bootCheckDone = false;
let lastWatchdogScanMs = 0;
const failoverAsked = new Map<string, { epoch: number | null; activeSlot: string | null; asked: string[]; updatedAt: string }>();
const sendingScopeWakes = new Set<string>();
/** First sighting (epoch ms) of each agent's current ZeroSub pending move. */
const zerosubPendingSince = new Map<string, number>();


export function isBootCheckDone(): boolean {
  return bootCheckDone;
}

export function markBootCheckDone(): void {
  bootCheckDone = true;
}

/** Failover progress for tests (a copy). */
export function failoverStateForTests(): Record<string, { activeSlot: string | null; asked: string[] }> {
  const out: Record<string, { activeSlot: string | null; asked: string[] }> = {};
  for (const [scopeId, state] of failoverAsked) {
    out[scopeId] = { activeSlot: state.activeSlot, asked: [...state.asked] };
  }
  return out;
}

/** Clears the boot flag, failover progress, the scan stamp, and the handle; tests only. */
export function resetSupervisionForTests(): void {
  bootCheckDone = false;
  lastWatchdogScanMs = 0;
  failoverAsked.clear();
  sendingScopeWakes.clear();
  zerosubPendingSince.clear();
}

/** Reads the supervision settings document; null fails the tick closed. */
export async function readSupervisionSettings(handle: {
  read: () => Promise<{ status: string; values?: unknown }>;
}): Promise<SupervisionSettings | null> {
  try {
    const state = await handle.read();
    if (state.status !== "ready") return null;
    return state.values as SupervisionSettings;
  } catch {
    return null;
  }
}

async function resolveSettings(deps: SettingsSource): Promise<SupervisionSettings | null> {
  if (deps.settings !== undefined) return deps.settings;
  if (typeof deps.getSettings === "function") return deps.getSettings();
  return null;
}

function lockOf(deps: SuperviseDeps): (
  name: string,
  fn: (held: { verify: () => void }) => Promise<any>,
) => Promise<any> {
  const lock = deps.lock ?? (withLock as unknown as (
    name: string,
    fn: (held: { verify: () => void }) => Promise<any>,
  ) => Promise<any>);
  return async (name, fn) => retryOnLockBusy(() => lock(name, fn));
}

function logOf(deps: SuperviseDeps): (message: string) => void {
  return deps.log ?? console.log;
}

function stampsOf(deps: SuperviseDeps): { nowIso: string; nowMs: number } {
  const nowMs = typeof deps.nowMs === "number" ? deps.nowMs : Date.now();
  const nowIso = deps.nowIso ?? new Date(nowMs).toISOString();
  return { nowIso, nowMs: deps.nowMs ?? Date.parse(nowIso) };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function wsfOf(meta: Record<string, unknown>): Record<string, any> | null {
  return asRecord(meta[METADATA_KEY]) as Record<string, any> | null;
}

function findScope(scopes: any[], scopeId: string): any | null {
  return (scopes ?? []).find((s: any) => s && sameScopeId(s.id, scopeId)) ?? null;
}


function isBusyStatus(status: unknown): boolean {
  return typeof status === "string" && BUSY_STATUSES.includes(status);
}

async function refreshWorkspaceMeta(paseo: any, workspaceId: string): Promise<Record<string, unknown>> {
  const snap: any = await paseo.workspaces.ref(workspaceId).refresh().catch(() => null);
  return (snap?.metadata ?? {}) as Record<string, unknown>;
}

async function refreshAgent(paseo: any, agentId: string): Promise<any | null> {
  const snap: any = await paseo.agents.ref(agentId).refresh().catch(() => null);
  return snap?.agent ?? null;
}

async function readTurnTail(paseo: any, agentId: string, turnId: string | null): Promise<unknown[]> {
  try {
    const page: any = await paseo.agents.ref(agentId).timeline.refetch({
      direction: "tail",
      limit: 1,
      wholeTurns: true,
    });
    const all = Array.isArray(page?.entries) ? page.entries : [];
    return turnId ? all.filter((e: any) => e.turnId === undefined || e.turnId === turnId) : all;
  } catch {
    return [];
  }
}

/** Sends through the plugin SDK with no source agent. */
function deliveryDeps(deps: SuperviseDeps): SteerDeliveryDeps {
  return {
    ...deps.delivery,
    automatic: true,
    lock: lockOf(deps),
    now: () => stampsOf(deps).nowIso,
    getConfig: deps.delivery?.getConfig ?? deps.getConfig,
    getZerosub: deps.delivery?.getZerosub ?? deps.getZerosub,
    zerosub: deps.delivery?.zerosub === undefined ? deps.zerosub : deps.delivery.zerosub,
    buildBrief: deps.delivery?.buildBrief ?? deps.buildBrief,
    assignmentQuiet: (paseo, sourceIds, targetId) => supervisionQuiet(paseo, [...sourceIds, targetId], deps),
    onTakeoverDelivered: (paseo, batch, agentId) => recordTakeoverDelivery(paseo, batch, agentId, deps).then(() => {}),
    onQuotaBlocked: (paseo, workspaceId, agentId, reason, pool) =>
      requestQuotaFailover(paseo, workspaceId, agentId, reason, pool, deps),
  };
}

export async function supervisionQuiet(paseo: any, workspaceIds: string[], deps: SuperviseDeps = {}): Promise<string | null> {
  if (await deps.delivery?.isFactoryPaused?.()) return "paused";
  if (!(deps.bootCheckDone ?? isBootCheckDone())) return "boot";
  if (deps.draining) return "drain";
  const { nowMs } = stampsOf(deps);
  for (const id of new Set(workspaceIds)) {
    const meta = await refreshWorkspaceMeta(paseo, id);
    if (isDrainMarkerActive(meta[DRAIN_METADATA_KEY], nowMs)) return "drain";
  }
  return null;
}

export async function requestQuotaFailover(
  paseo: any, workspaceId: string, agentId: string, reason: string, pool: string, deps: SuperviseDeps,
): Promise<void> {
  if (await deps.delivery?.isFactoryPaused?.()) return;
  const state = await readPaseoState(paseo);
  const scope = listScopes(state).find((candidate: any) => candidate.workspaceId === workspaceId);
  const wsf = scope?.workspace?.metadata?.[METADATA_KEY];
  if (!scope || !wsf) return;
  try {
    const holder = scopeHolder({ agents: state.agents, workspaceId, scopeId: scope.id, slot: wsf.activeSteer, aliases: scopeHolderAliases(scope), state: wsf });
    if (holder.id !== agentId) return;
  } catch {
    return;
  }
  await runFailoverCheck(paseo, scope, { ...deps, state, force: true, failingPool: pool, failingAgentId: agentId,
    failoverReason: reason, quotaTrigger: {} });
}

/**
 * Live steer rows for failover, with their runtime and interruption markers.
 */
function scopeSteers(state: any, scope: any) {
  return resolveScopeHolders({ agents: state.agents, workspaceId: scope.workspaceId,
    scopeId: scope.id, aliases: scopeHolderAliases(scope) }).steers;
}

function steerRows(
  paseoState: any,
  scope: any,
  agentState: Record<string, unknown>,
  config: any = null,
): { slot: string | null; id: string; archivedAt: unknown; superseded: boolean; status: unknown; background: unknown; interrupted: unknown; pool?: string | null; advisor?: boolean }[] {
  const rows: { slot: string | null; id: string; archivedAt: unknown; superseded: boolean; status: unknown; background: unknown; interrupted: unknown; pool?: string | null; advisor?: boolean }[] = [];
  for (const agent of scopeSteers(paseoState, scope)) {
    const identity = factoryIdentity(agent?.labels ?? null);
    rows.push({
      slot: identity?.slot ?? null,
      id: agent.id,
      archivedAt: agent.archivedAt ?? null,
      superseded: agent.superseded === true,
      status: agent.status ?? null,
      background: agent.background ?? null,
      interrupted: (asRecord(agentState[agent.id])?.interrupted ?? null) as unknown,
      pool: liveAgentPool(agent, config) || null,
      advisor: isAdvisorSteer(config, agent.labels, agent.metadata),
    });
  }
  return rows;
}

function activeHolder(state: any, scope: any, wsf: any): string | null {
  try {
    return scopeHolder({ agents: state.agents, workspaceId: scope.workspaceId, scopeId: scope.id,
      slot: wsf.activeSteer, aliases: scopeHolderAliases(scope), state: wsf }).id;
  } catch {
    return null;
  }
}

/** Labelled workers of a scope (role worker, scope id match). */
function workerAgents(paseoState: any, scopeId: string): any[] {
  return (paseoState?.agents ?? []).filter((agent: any) => {
    const identity = factoryIdentity(agent?.labels ?? null);
    return !!identity && identity.role === "worker" && sameScopeId(identity.scopeId, scopeId);
  });
}

/**
 * Domain and hub failover links: the domain scope pointer, else none, and the
 * hub scope's active holder. Entries carry { steerId, scopeId } or null when
 * the scope or its holder is missing.
 */
function domainHubSteers(
  paseoState: any,
  scopes: any[],
  scope: any,
  wsf: Record<string, any> | null,
  config: any,
): {
  domainSteers: { steerId: string; scopeId: string }[];
  hubSteers: { steerId: string; scopeId: string }[];
} {
  const candidatesOf = (target: any): { steerId: string; scopeId: string }[] => {
    if (!target) return [];
    const targetWsf = wsfOf(target.workspace?.metadata ?? {});
    if (!targetWsf) return [];
    const entries = asRecord(target.workspace?.metadata?.[AGENTS_KEY]) ?? {};
    const rows = steerRows(paseoState, target, entries, config);
    const activeId = resolveWakeTarget(targetWsf, rows);
    const eligible = rows.filter((row) => !row.advisor && row.status !== "error" && !row.interrupted);
    const ordered = [
      ...eligible.filter((row) => row.id === activeId),
      ...eligible.filter((row) => row.slot !== targetWsf.activeSteer && liveSlotHolders(rows, row.slot).length === 1)
        .sort((a, b) => String(a.slot).localeCompare(String(b.slot))),
    ];
    return ordered.map((row) => ({ steerId: row.id, scopeId: target.id }));
  };
  const stored = asRecord(wsf?.scope);
  const domainId =
    (typeof scope?.domain === "string" && scope.domain) ||
    (typeof stored?.domain === "string" && (stored.domain as string)) ||
    null;
  const domainScope = domainId ? (scopes ?? []).find((s: any) => s && sameScopeId(s.id, domainId)) ?? null : null;
  const hubScope = (scopes ?? []).find((s: any) => s && s.kind === "hub") ?? null;
  return {
    domainSteers: candidatesOf(domainScope),
    hubSteers: candidatesOf(hubScope),
  };
}

/**
 * Registers a labelled worker that has no register entry yet (adopted with
 * plan --adopt-worker, or created before the plugin ran). Never overwrites an
 * existing entry; the caller checks first.
 */
async function backfillWorker(
  paseo: any,
  scope: any,
  agent: any,
  wsf: Record<string, any> | null,
  agentEntry: Record<string, unknown> | null,
  deps: SuperviseDeps,
): Promise<any> {
  const note = agentEntry?.note;
  const labels = agent?.labels ?? {};
  return registerWorker({
    client: paseo,
    workspaceId: scope.workspaceId,
    workerId: agent.id,
    task: clipTask(typeof note === "string" ? note : ""),
    startedBy: labels[OWNER_KEY] ?? null,
    epoch: wsf?.epoch ?? null,
    lock: lockOf(deps),
    now: () => stampsOf(deps).nowIso,
  });
}

// ---------------------------------------------------------------------------
// agent.create.after: register agents started by a labelled scope steer.
// ---------------------------------------------------------------------------

interface CreateAfterResult {
  ok: boolean;
  action: "registered" | "skip" | "disabled";
  reason?: string;
  scopeId?: string;
  epoch?: number | null;
  startedBy?: string | null;
  metaWritten?: boolean;
}

/**
 * Registers an agent created with an explicit Factory worker contract
 * (`wsf.role === "worker"` and matching `wsf.scope`) in `wsf.workers` as
 * running. Never auto-captures unlabeled `paseo run` subagents or agents in
 * unrelated workspaces, and never writes immutable `wsf.worker` shadow metadata.
 */
export async function runCreateAfter(
  paseo: any,
  hookAgent: { id?: unknown; parentAgentId?: unknown; background?: unknown; labels?: Record<string, string> } | null,
  deps: SuperviseDeps,
): Promise<CreateAfterResult> {
  const settings = await resolveSettings(deps);
  if (!settings || !settings.enabled) return { ok: true, action: "disabled" };
  const log = logOf(deps);
  const workerId = typeof hookAgent?.id === "string" ? hookAgent.id : null;
  if (!workerId) return { ok: true, action: "skip", reason: "no-id" };
  if (hookAgent?.background === true) return { ok: true, action: "skip", reason: "background" };
  const live = await refreshAgent(paseo, workerId);
  const labels = live?.labels ?? hookAgent?.labels ?? null;
  const workerIdentity = factoryIdentity(labels);
  if (!workerIdentity || workerIdentity.role !== "worker") {
    return { ok: true, action: "skip", reason: "not-explicit-worker" };
  }
  const state: any = await readPaseoState(paseo);
  const scope = findScope(listScopes(state), workerIdentity.scopeId);
  if (!scope) return { ok: true, action: "skip", reason: "no-scope" };
  const wsf = wsfOf(scope.workspace?.metadata ?? {});
  if (!wsf) return { ok: true, action: "skip", reason: "no-wsf" };
  const epoch = typeof wsf.epoch === "number" && Number.isInteger(wsf.epoch) ? wsf.epoch : null;
  const parentId = typeof hookAgent?.parentAgentId === "string" ? hookAgent.parentAgentId : P.parentOf(live);
  const parent = parentId ? (state.agents ?? []).find((a: any) => a && a.id === parentId) ?? null : null;
  const parentIdentity = parent ? factoryIdentity(parent.labels ?? null) : null;
  const startedBy = parentIdentity?.slot ?? labels?.[OWNER_KEY] ?? parentId ?? null;
  let excerpt = "";
  try {
    excerpt = firstUserText(await readTurnTail(paseo, workerId, null)) ?? "";
  } catch {
    excerpt = "";
  }
  if (!excerpt && live && typeof live.title === "string") excerpt = live.title;
  const task = clipTask(excerpt);
  await registerWorker({
    client: paseo,
    workspaceId: scope.workspaceId,
    workerId,
    task,
    startedBy,
    epoch,
    lock: lockOf(deps),
    now: () => stampsOf(deps).nowIso,
  });
  log(`[factory] supervise: registered worker ${workerId} of ${scope.id} (started by ${startedBy ?? "?"})`);
  return { ok: true, action: "registered", scopeId: scope.id, epoch, startedBy, metaWritten: false };
}

/** Never throws out of the hook (log and continue). */
export async function handleCreateAfter(
  payload: { agent: { id: string; parentAgentId: string | null; background: boolean } },
  context: { paseo: any },
  deps: SuperviseDeps = {},
): Promise<CreateAfterResult> {
  try {
    return await runCreateAfter(context.paseo, payload?.agent ?? null, deps);
  } catch (error) {
    console.error(
      `[factory] supervise: create.after failed for agent ${payload?.agent?.id ?? "?"} (${error instanceof Error ? error.message : String(error)})`,
    );
    return { ok: false, action: "skip", reason: "error" };
  }
}

// ---------------------------------------------------------------------------
// Wakes: always to the steer that is active at send time.
// ---------------------------------------------------------------------------

interface SendWakeResult {
  sent: boolean;
  reason?: string;
  detail?: string;
  target?: string | null;
  events?: number;
  /** True when the wake was delivered as an F4 automatic resume. */
  resumed?: boolean;
  /** Earliest resetsAt to retry at when the wake waits for quota (`wait-reset`). */
  wakeAt?: string | null;
}

interface ScopeWakeInput {
  scope: any;
  /** Combined restart events. Regular wakes are read from the live queue. */
  events?: WakeEvent[];
  state?: any;
  zerosubNote?: string | null;
  zerosub?: ZerosubSource["zerosub"];
  alertsOnly?: boolean;
}

/**
 * Drops turn reports the steer already read through its own Paseo
 * subscription, so one result starts one steer turn. Only an exact worker
 * turn inside the steer's last completed turn counts; everything else is sent.
 * Two short holds close the gaps in which the native report is on its way
 * (the steer awaits another agent) or its steer turn isn't recorded yet.
 */
async function skipNativeReports(
  paseo: any, mainId: string, target: any, targetEntry: Record<string, unknown> | null, events: WakeEvent[], deps: SuperviseDeps,
): Promise<{ events: WakeEvent[]; held: boolean }> {
  const { nowMs } = stampsOf(deps);
  const isRecent = (stamp: unknown) => nowMs - Date.parse(String(stamp ?? "")) < NATIVE_REPORT_GRACE_MS;
  const reports = await findNativeReports(paseo, target.id, events.filter((event) => !event.alertId && event.state !== "overdue"));
  const remaining: WakeEvent[] = [];
  let held = false;
  for (const event of events) {
    if (event.alertId || event.state === "overdue") {
      remaining.push(event);
      continue;
    }
    const report = reports.get(event.workerId);
    const steerTurnEnded = Boolean(report?.steerTurnId && targetEntry?.lastTurnId === report.steerTurnId);
    if (report && steerTurnEnded && targetEntry?.outcome === "completed") {
      await updateWorkerEntry({
        client: paseo, workspaceId: mainId, workerId: event.workerId, lock: lockOf(deps),
        patch: (current: any) => current?.pendingWake?.turnId === event.turnId && current.pendingWake.queuedAt === event.queuedAt
          ? { ...markWakeSent(current, { at: report.at, report: { ...event, missingCheckpoint: false } }), wakeNeedsAnswer: false }
          : null,
      });
      logOf(deps)(`[factory] supervise: ${event.workerId} already reported to ${target.id} by its Paseo subscription; wake skipped`);
    } else if (report
      ? !steerTurnEnded && (isRecent(report.at) || (targetEntry?.openTurnId === report.steerTurnId && isRecent(target.updatedAt)))
      : event.turnId && target.waitingOn > 0 && isRecent(event.queuedAt)) {
      held = true;
    } else {
      remaining.push(event);
    }
  }
  return { events: remaining, held };
}

/** Sends queued events to the live active steer, with one delivery in flight per scope. */
export async function sendScopeWake(paseo: any, args: ScopeWakeInput, deps: SuperviseDeps): Promise<SendWakeResult> {
  if (await deps.delivery?.isFactoryPaused?.()) return { sent: false, reason: "paused" };
  const workspaceId = args.scope.workspaceId;
  if (sendingScopeWakes.has(workspaceId)) return { sent: false, reason: "wake-in-flight" };
  sendingScopeWakes.add(workspaceId);
  try {
    return await deliverScopeWake(paseo, args, deps);
  } finally {
    sendingScopeWakes.delete(workspaceId);
  }
}

async function deliverScopeWake(paseo: any, args: ScopeWakeInput, deps: SuperviseDeps): Promise<SendWakeResult> {
  const log = logOf(deps);
  const scope = args.scope;
  const mainId: string = scope.workspaceId;
  const freshMeta = await refreshWorkspaceMeta(paseo, mainId);
  const freshWsf = wsfOf(freshMeta);
  if (!freshWsf) return { sent: false, reason: "no-wsf" };
  const register = readWorkers(freshMeta);
  const agentState = asRecord(freshMeta[AGENTS_KEY]) ?? {};
  const heldEvents = Object.values(agentState).flatMap((entry) => {
    const action = pendingSteerDelivery(entry);
    const batch = action?.batch;
    if (!batch || batch.takeover || batch.workspaceId !== mainId || (batch.epoch ?? action.epoch) === freshWsf.epoch) return [];
    return batch.events;
  });
  const pendingEvents: WakeEvent[] = args.events ?? collectPendingWakes(register);
  const available = pendingEvents.filter((event) => (!args.alertsOnly || event.alertId) && !heldEvents.some((held) =>
    held.workerId === event.workerId && held.state === event.state && held.alertId === event.alertId &&
    (held.queuedAt == null || event.queuedAt == null || held.queuedAt === event.queuedAt)));
  let events = await filterStaleWorkerEvents<WakeEvent>(paseo, freshMeta, available, stampsOf(deps).nowMs);
  if (!events.length) return { sent: false, reason: pendingEvents.length && !available.length ? "held-receipts" : "no-events" };
  const paseoState = args.state ?? ((await readPaseoState(paseo)) as any);
  const settings = await resolveSettings(deps);
  const config = deps.getConfig ? await deps.getConfig().catch(() => null) : null;
  const rows = steerRows(paseoState, scope, agentState, config);
  const target = activeHolder(paseoState, scope, freshWsf);
  if (!target) {
    const takeover = await runFailoverCheck(paseo, scope, {
      ...deps, state: paseoState, force: true, failingAgentId: null,
    });
    if (takeover.action === "failover") {
      return { sent: true, target: takeover.to?.steerId ?? null, events: events.length };
    }
    log(`[factory] supervise: no live holder of ${scope.id} active steer; wake queued`);
    return {
      sent: false, reason: takeover.action === "wait" ? takeover.reason ?? "brief-pending" : "no-target", target: null,
      ...(takeover.wakeAt ? { wakeAt: takeover.wakeAt } : {}),
    };
  }
  const targetAgent = await refreshAgent(paseo, target);
  if (!canWakeAgent(targetAgent, scope.id)) {
    return { sent: false, reason: "target-ineligible", target };
  }
  if (isBusyStatus(targetAgent.status) || targetAgent.activeTurn) {
    return { sent: false, reason: "target-busy", target };
  }
  const native = await skipNativeReports(paseo, mainId, targetAgent, asRecord(agentState[target]), events, deps);
  events = native.events;
  if (!events.length) return { sent: false, reason: native.held ? "native-report-pending" : "native-reported", target };
  const active = typeof freshWsf.activeSteer === "string" ? freshWsf.activeSteer : null;
  const activeRow = rows.find((row: any) => row.id === target) ?? null;
  const zerosub = args.zerosub === undefined ? await resolveZerosub({ ...deps.delivery, ...deps }) : args.zerosub;
  const wakeState = { ...paseoState, workspaces: paseoState.workspaces.map((workspace: any) =>
    workspace.id === mainId ? { ...workspace, metadata: freshMeta } : workspace) };
  const wakeRouting = await readRoutingSnapshot({ ...deliveryDeps(deps), zerosub, paseo,
    getConfig: async () => config }, wakeState.workspaces, [targetAgent], wakeState.agents);
  const admission = quotaAdmission(targetAgent, agentState[target], wakeRouting, agentState);
  const privacy = steerRouteCandidate({ agent: targetAgent, entry: agentState[target], entries: agentState, snapshot: wakeRouting }).privacy;
  const quotaBlocked = !activeRow?.advisor && privacy.allowed && !admission.allowed;
  if ((activeRow?.advisor === true || !admission.allowed || !privacy.allowed) && active) {
    const takeover = await runFailoverCheck(paseo, scope, {
      ...deps,
      state: paseoState,
      force: true,
      quotaTrigger: !activeRow?.advisor && privacy.allowed ? { accountId: admission.accountId } : undefined,
      failingPool: admission.pool,
      failingAgentId: target,
      includePendingWakes: true,
      failoverReason: activeRow?.advisor === true ? "active steer is advisor-flagged" : privacy.reason ?? `${admission.reason} for ${admission.accountId ? "bound account" : "pool"} (${admission.pool})`,
    });
    if (takeover.action === "failover") {
      return { sent: true, target: takeover.to?.steerId ?? null, events: events.length };
    }
    const waitingForQuota = quotaBlocked && !admission.pendingMove && takeover.action === "none";
    return {
      sent: false,
      reason: waitingForQuota ? "wait-quota" : takeover.reason ?? "no-failover-candidate",
      ...(waitingForQuota && admission.reason ? { detail: `Active steer waits for quota (${admission.reason}).` } : {}),
      target,
      ...(takeover.wakeAt ? { wakeAt: takeover.wakeAt } : {}),
    };
  }
  let text = formatWakeMessage({
    events, metadata: freshMeta, maxAutoResumes: settings?.maxAutoResumes ?? 2,
    workerNames: Object.fromEntries(paseoState.agents.map((agent: any) => [agent.id, agent.title])),
  });
  if (!text) return { sent: false, reason: "no-text", target };
  if (args.zerosubNote) text = `${text}\n${args.zerosubNote}`;
  const delivery = await deliverSteer(paseo, {
    workspaceId: mainId,
    agentId: target,
    epoch: freshWsf.epoch,
    text,
    state: paseoState,
    sendOptions: { activeTurnBehavior: "steer" },
    batch: { workspaceId: mainId, epoch: freshWsf.epoch ?? null, events },
  }, deliveryDeps(deps));
  if (delivery.status !== "sent") {
    return { sent: false, reason: delivery.status === "blocked" ? "resume-refused" : "brief-pending", detail: delivery.detail, target };
  }
  return { sent: true, target, events: events.length, ...(delivery.renewed ? { resumed: true } : {}) };
}

/**
 * First-sighting stamp of an agent's ZeroSub pending move: the first call with
 * a pending target records nowMs, later calls return the stored stamp, and a
 * cleared move forgets it. Unknown moves count as just seen, so a stuck route
 * trips the `zerosubPendingMinutes` timeout instead of wedging wakes forever.
 */
function trackZerosubPending(agentId: string | null, pendingTarget: string | null, nowMs: number): number | null {
  if (!agentId || !pendingTarget) {
    if (agentId) zerosubPendingSince.delete(agentId);
    return null;
  }
  const known = zerosubPendingSince.get(agentId);
  if (known === undefined) zerosubPendingSince.set(agentId, nowMs);
  return zerosubPendingSince.get(agentId) ?? nowMs;
}

/**
 * Earliest future resetsAt to wait for when nothing can run now: the
 * `exhausted`+`stayed` switch row's resetsAt, the all-accounts-exhausted
 * reset, or the wake target's family reset — whichever is earliest. Null
 * means some account has room (proceed) or no reset is known (legacy).
 */
function waitResetWakeAt(args: {
  zerosub: any;
  targetId: string | null;
  switchWakeAt?: string | null;
  nowMs: number;
  exhaustedPct: number;
}): string | null {
  const candidates: string[] = [];
  if (args.switchWakeAt && futureWakeAtMs(args.switchWakeAt, args.nowMs) !== null) {
    candidates.push(args.switchWakeAt);
  }
  if (args.zerosub) {
    const all = exhaustedWakeDecision({ zerosub: args.zerosub, now: args.nowMs, exhaustedPct: args.exhaustedPct });
    if (all.decision === "wait-reset" && all.wakeAt) candidates.push(all.wakeAt);
    const family = args.targetId ? (accountForAgent(args.zerosub, args.targetId)?.family ?? null) : null;
    if (family) {
      const scoped = exhaustedWakeDecision({ zerosub: args.zerosub, family, now: args.nowMs, exhaustedPct: args.exhaustedPct });
      if (scoped.decision === "wait-reset" && scoped.wakeAt) candidates.push(scoped.wakeAt);
    }
  }
  let best: string | null = null;
  let bestMs = Infinity;
  for (const stamp of candidates) {
    const ms = Date.parse(stamp);
    if (Number.isFinite(ms) && ms > args.nowMs && ms < bestMs) {
      best = stamp;
      bestMs = ms;
    }
  }
  return best;
}

async function queueWake(
  paseo: any,
  mainId: string,
  workerId: string,
  entry: any,
  state: string,
  deps: SuperviseDeps,
): Promise<void> {
  const queued = entry.pendingWake?.state === state ? entry : queuePendingWake(entry, { state, queuedAt: stampsOf(deps).nowIso });
  await updateWorkerEntry({
    client: paseo,
    workspaceId: mainId,
    workerId,
    patch: (current: any) => current?.state === state ? { pendingWake: queued.pendingWake } : null,
    lock: lockOf(deps),
  });
}

// ---------------------------------------------------------------------------
// agent.turn.after: transitions plus immediate/debounced/queued wakes.
// ---------------------------------------------------------------------------

export interface TurnAfterResult {
  ok: boolean;
  action: "sent" | "deferred" | "queued" | "skipped" | "removed" | "disabled";
  reason?: string;
  event?: string | null;
  state?: string | null;
  target?: string | null;
}

interface WorkerTurn {
  agent: any;
  scope: any;
  turnId: string | null;
  outcome: "completed" | "failed" | "canceled";
  entries: unknown[];
  answer: string | null;
  error: string | null;
  checkpoint: ReturnType<typeof import("../shared/checkpoint-block.mjs").parseCheckpointBlock>;
  timelineUnavailable?: boolean;
  promptMessageId?: string;
  quotaLimit?: WorkerAutoResume["quotaLimit"];
}

export async function prepareWorkerTurn(turn: WorkerTurn, deps: SuperviseDeps, paseo: any) {
  const settings = await resolveSettings(deps);
  if (!settings?.enabled) return null;
  const switchRow = findZerosubSwitch(turn.entries);
  const hasBackgroundWork = turn.outcome === "completed" && !turn.checkpoint && !turn.timelineUnavailable &&
    await workerHasBackgroundWork(paseo, turn.agent.id) === true;
  return { ...turn, settings, switchRow, hasBackgroundWork,
    zerosub: await resolveZerosub({ ...deps.delivery, ...deps }),
  };
}

function workerAutoResume(turn: WorkerTurn, previous: WorkerAutoResume | undefined, epoch: number, nowMs: number): WorkerAutoResume | undefined {
  if (turn.outcome !== "failed" || !turn.turnId || !Number.isInteger(epoch) ||
      /\b(?:abort(?:ed|error)?|cancel(?:ed|led|lation)?|user interrupt)\b/i.test(turn.error ?? "")) return undefined;
  if (previous?.attempted && (!turn.promptMessageId || turn.promptMessageId === previous.messageId ||
      turn.promptMessageId.startsWith("wsf-worker-auto-resume-"))) return previous;
  const providerFailure = /\b(?:50[0234]|service unavailable|provider (?:unavailable|overloaded|internal error)|overloaded_error|model_capacity_exhausted|capacity exhausted)\b/i;
  const networkFailure = /\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|network error|connection (?:reset|refused|timed out|closed)|socket hang up)\b/i;
  if (!turn.quotaLimit && !providerFailure.test(turn.error ?? "") && !networkFailure.test(turn.error ?? "")) return undefined;
  return { turnId: turn.turnId, epoch, messageId: `wsf-worker-auto-resume-${turn.agent.id}-${turn.turnId}`,
    userMessageAt: turn.agent.lastUserMessageAt ?? null, notBefore: nowMs + 30_000, quotaLimit: turn.quotaLimit ?? null };
}

/** Runs under the turn hook's workspace lock, alongside the agent entry update. */
export function recordWorkerTurn(
  metadata: Record<string, unknown>, turn: NonNullable<Awaited<ReturnType<typeof prepareWorkerTurn>>>, deps: SuperviseDeps,
): { register?: Record<string, any>; result: TurnAfterResult; send?: boolean } {
  const { agent, scope, turnId, settings, zerosub, switchRow, checkpoint, answer } = turn;
  const skip = (reason: string): TurnAfterResult => ({ ok: true, action: "skipped", reason });
  if (!isExplicitScopeWorker(agent, scope.id)) return { result: skip("not-worker") };
  if (isBusyStatus(agent.status) || agent.activeTurn) return { result: skip("worker-running") };
  const register = readWorkers(metadata);
  const current = register[agent.id];
  if (current?.retired) return { result: skip("retired") };
  if (turnId && current?.lastReportedTurnId === turnId) return { result: skip("duplicate-turn") };
  if (turn.outcome === "completed" && turn.timelineUnavailable) return { result: skip("timeline-unavailable") };
  const { nowIso, nowMs } = stampsOf(deps);
  const agentEntry = asRecord(asRecord(metadata[AGENTS_KEY])?.[agent.id]);
  const event = turnEndEvent({
    outcome: turn.outcome, hasCheckpoint: checkpoint !== null, status: checkpoint?.status,
    advisorRequest: hasAdvisorRequest(answer), hasBlockers: Boolean(checkpoint?.blockers?.length),
  });
  const digest = workerReportDigest({ event, checkpoint, answer, error: turn.error, turnId });
  const wasReportedDone = current?.lastReportedState === "done" || (current?.state === "done" && current?.lastWakeAt);
  const ack = wasReportedDone && event === "turn-no-checkpoint" && isWorkerAcknowledgment(answer);
  const updated = applyWorkerEvent({
    ...register,
    [agent.id]: current ?? createWorkerEntry({
      task: clipTask(typeof agentEntry?.note === "string" ? agentEntry.note : ""), startedBy: agent.labels?.[OWNER_KEY],
      epoch: wsfOf(metadata)?.epoch, startedAt: nowIso,
    }),
  }, agent.id, ack ? "checkpoint-done" : event);
  const entry = updated[agent.id];
  const waitingForBackground = event === "turn-no-checkpoint" && turn.hasBackgroundWork;
  if (waitingForBackground) entry.state = "running";
  const newState = entry.state;
  const retry = workerAutoResume(turn, current?.autoResume, wsfOf(metadata)?.epoch, nowMs);
  if (retry && zerosubSwitchFollowup(switchRow).decision !== "suppress") entry.autoResume = retry;
  else delete entry.autoResume;
  const identicalPending = current?.pendingWake?.digest === digest;
  const isFailureEvent = event === "turn-failed" || event === "turn-canceled";
  const newTurnAfterFinish = Boolean(current?.followUpAt && (!current?.lastFinishedAt || Date.parse(current.followUpAt) >= Date.parse(current.lastFinishedAt)));
  const repeated = Boolean(current?.reportedDigests?.includes(digest) && !(isFailureEvent && !turnId && newTurnAfterFinish));
  const missingCheckpoint = event === "turn-no-checkpoint";
  const lastMessageAt = Date.parse(agent.lastUserMessageAt ?? "");
  if (lastMessageAt >= Date.parse(current?.lastFinishedAt ?? "") &&
      !(Date.parse(current?.followUpAt ?? "") >= lastMessageAt)) entry.followUpAt = agent.lastUserMessageAt;
  const pending = current?.pendingWake;
  // A completed follow-up makes an earlier synthetic interruption obsolete.
  const supersededInterruption = turn.outcome === "completed" && pending?.state === "interrupted" &&
    !pending.digest && Date.parse(entry.followUpAt ?? "") >= Date.parse(pending.queuedAt ?? "");
  entry.pendingWake = supersededInterruption || pending?.state === "overdue" ? null : pending ?? null;
  if (supersededInterruption) entry.missingCheckpointReminded = false;
  entry.lastFinishedAt = nowIso;
  entry.lastFinishedTurnId = turnId;
  if (answer?.trim() && !ack && !repeated &&
      (!current?.reportExcerpt || (turn.outcome === "completed" && (!missingCheckpoint || !entry.missingCheckpointReminded)))) {
    entry.reportExcerpt = answer.trim().slice(0, S.REPORT_MAX);
  }
  const done = (action: TurnAfterResult["action"], reason?: string, send?: boolean) => ({
    register: updated, result: { ok: true, action, reason, event, state: newState }, send,
  });
  if (waitingForBackground) return done("skipped", "waiting-for-background-work");
  if (ack || repeated) return done("skipped", ack ? "acknowledgment" : "duplicate-report");
  if (missingCheckpoint && entry.missingCheckpointReminded) return done("skipped", "checkpoint-already-requested");
  if (zerosubSwitchFollowup(switchRow).decision === "suppress") {
    entry.pendingWake = null;
    return done("skipped", "zerosub-continued");
  }
  const plan = planWake({
    agent, scopeId: scope.id, newState, nowMs,
    lastWakeAt: scopeLastWakeAt(register),
    batchMinutes: settings.batchMinutes,
    wakeDebounceSeconds: settings.wakeDebounceSeconds,
    draining: deps.draining || isDrainMarkerActive(metadata[DRAIN_METADATA_KEY], nowMs),
    bootCheckDone: deps.bootCheckDone ?? isBootCheckDone(),
    zerosub,
    zerosubPendingSince: trackZerosubPending(agent.id, zerosub ? zerosubPendingTarget(zerosub, agent.id) : null, nowMs),
  });
  const quiet = plan.reason === "drain" || plan.reason === "boot";
  if (plan.action === "skip" && !quiet) return done("skipped", plan.reason);
  if (!identicalPending) {
    entry.pendingWake = queuePendingWake(entry, { state: newState, queuedAt: nowIso, digest, turnId,
      ...(missingCheckpoint ? { missingCheckpoint: true } : {}),
      ...(checkpoint?.blockers?.length ? { blockers: checkpoint.blockers.join("; ").slice(0, S.REPORT_MAX) } : {}),
    }).pendingWake;
  }
  return plan.action === "immediate" ? done("queued", undefined, true)
    : done(quiet ? "queued" : "deferred", plan.reason);
}

export async function finishWorkerTurn(
  paseo: any, state: any, turn: NonNullable<Awaited<ReturnType<typeof prepareWorkerTurn>>>,
  result: TurnAfterResult, deps: SuperviseDeps,
): Promise<TurnAfterResult> {
  try {
    const sent = await sendScopeWake(paseo, {
      scope: turn.scope, state, zerosub: turn.zerosub, zerosubNote: zerosubForkWarning(turn.switchRow),
    }, { ...deps, settings: turn.settings });
    return sent.sent ? { ...result, action: "sent", target: sent.target ?? null }
      : { ...result, reason: sent.reason ?? "no-target" };
  } catch (error) {
    logOf(deps)(`[factory] supervise: wake for ${turn.scope.id} failed (${error instanceof Error ? error.message : String(error)}); wake queued`);
    return { ...result, reason: "send-failed" };
  }
}

interface ArchiveAfterResult {
  ok: boolean;
  action: "removed" | "skipped" | "disabled";
  reason?: string;
}

/** Retires the register entry after Paseo archives the agent. */
export async function runArchiveAfter(
  paseo: any,
  hookAgent: { id?: unknown } | null,
  deps: SuperviseDeps,
): Promise<ArchiveAfterResult> {
  const settings = await resolveSettings(deps);
  if (!settings || !settings.enabled) return { ok: true, action: "disabled" };
  const workerId = typeof hookAgent?.id === "string" ? hookAgent.id : null;
  if (!workerId) return { ok: true, action: "skipped", reason: "no-id" };
  for (const scope of listScopes(await readPaseoState(paseo))) {
    const meta = await refreshWorkspaceMeta(paseo, scope.workspaceId);
    const worker = readWorkers(meta)[workerId];
    if (!worker || worker.retired) continue;
    await removeWorker({ client: paseo, workspaceId: scope.workspaceId, workerId, lock: lockOf(deps), retainReport: true });
    return { ok: true, action: "removed" };
  }
  return { ok: true, action: "skipped", reason: "not-tracked" };
}

/** Never throws out of the hook (log and continue). */
export async function handleArchiveAfter(payload: { agent: { id: string } }, context: { paseo: any }, deps: SuperviseDeps = {}): Promise<ArchiveAfterResult> {
  try {
    return await runArchiveAfter(context.paseo, payload?.agent ?? null, deps);
  } catch (error) {
    console.error(`[factory] supervise: archive.after failed for agent ${(payload as { agent?: { id?: unknown } })?.agent?.id ?? "?"} (${error instanceof Error ? error.message : String(error)})`);
    return { ok: false, action: "skipped", reason: "error" };
  }
}

// ---------------------------------------------------------------------------
// Pending deliveries are retried one brief per scope per tick.
interface RetryWakeBriefResult {
  attempted: boolean;
  delivered: boolean;
  reason?: string;
  detail?: string;
  target?: string | null;
  events?: number;
}

function retryableDelivery(entry: unknown, meta: Record<string, unknown>, allowBatches: boolean) {
  const action = readSteerAction(entry);
  if (!action || action.phase === "done" || action.phase === "staged") return null;
  const effect = readEffectReceipt(meta, action);
  if (effect || action.phase === "sent" || action.kind === "fresh-delivery") return action;
  const pending = pendingSteerDelivery(entry);
  return pending && (allowBatches || !pending.batch || pending.batch.events.some((event) => event.alertId)) ? pending : null;
}

export async function retryPendingWakeBrief(
  paseo: any,
  scope: any,
  deps: SuperviseDeps & { state?: any; allowBatches?: boolean },
): Promise<RetryWakeBriefResult> {
  if (await deps.delivery?.isFactoryPaused?.()) return { attempted: false, delivered: false, reason: "paused" };
  const mainId: string = scope.workspaceId;
  const meta = await refreshWorkspaceMeta(paseo, mainId);
  const wsf = wsfOf(meta);
  if (!wsf) return { attempted: false, delivered: false, reason: "no-wsf" };
  const entries = asRecord(meta[AGENTS_KEY]) ?? {};
  const candidates = Object.entries(entries)
    .flatMap(([agentId, entry]) => {
      const pending = retryableDelivery(entry, meta, deps.allowBatches !== false);
      return pending ? [{ agentId, pending }] : [];
    })
    .sort((a, b) => (a.pending.queuedAt ?? "").localeCompare(b.pending.queuedAt ?? ""));
  let waiting: RetryWakeBriefResult | null = null;
  for (const { agentId, pending } of candidates) {
    if (deps.allowBatches === false && pending.batch && readEffectReceipt(meta, pending)?.kind === "rewind") {
      await ST.settleRewindReceipt({ client: paseo, workspaceId: mainId, agentId, actionId: pending.wakeId, lock: lockOf(deps) });
      continue;
    }
    const result = await finishSteerDelivery(paseo, { workspaceId: mainId, agentId }, deliveryDeps(deps));
    if (!result) continue;
    const batch = pending.batch;
    const events = batch?.workspaceId === mainId && !batch.takeover ? batch.events.length : 0;
    if (result.status === "sent" && !result.recordingError) return { attempted: true, delivered: true, target: agentId, events };
    // Keep the unresolved receipt for recovery. An older authority epoch
    // cannot hold the current controller's independent wake queue.
    const receiptEpoch = batch?.epoch ?? pending.epoch;
    if (events && (receiptEpoch == null || receiptEpoch === wsf.epoch)) waiting = {
      attempted: false, delivered: false, reason: result.status === "blocked" ? "resume-refused" : "brief-pending",
      detail: result.detail, target: agentId, events,
    };
  }
  return waiting ?? { attempted: false, delivered: false, reason: "none" };
}

// ---------------------------------------------------------------------------
// Batch flush: due pending wakes go out as one combined wake per scope.
// ---------------------------------------------------------------------------

interface FlushResult {
  flushed: boolean;
  reason?: string;
  detail?: string;
  target?: string | null;
  events?: number;
}

export async function flushScope(
  paseo: any,
  scope: any,
  deps: SuperviseDeps & { state?: any },
): Promise<FlushResult> {
  if (await deps.delivery?.isFactoryPaused?.()) return { flushed: false, reason: "paused" };
  const settings = await resolveSettings(deps);
  if (!settings?.enabled && !deps.delivery) return { flushed: false, reason: "disabled" };
  const { nowMs } = stampsOf(deps);
  const flushedMeta = await refreshWorkspaceMeta(paseo, scope.workspaceId);
  if (deps.draining || isDrainMarkerActive(flushedMeta[DRAIN_METADATA_KEY], nowMs)) {
    return { flushed: false, reason: "drain" };
  }
  if (!(deps.bootCheckDone ?? isBootCheckDone())) return { flushed: false, reason: "boot" };
  if (wsfOf(flushedMeta)?.workerHandover) {
    try {
      await retryWorkerHandover(paseo, scope.workspaceId, lockOf(deps), deps.delivery?.workerHandoverCli);
    } catch (error) {
      logOf(deps)(`[factory] supervise: worker handover for ${scope.id} is pending (${error instanceof Error ? error.message : String(error)})`);
      return { flushed: false, reason: "brief-pending", detail: "Worker transfer is pending." };
    }
  }
  if (wsfOf(flushedMeta)?.queuedSwitch && await deps.finishQueuedSwitch?.(paseo, scope.workspaceId)) {
    return { flushed: true };
  }
  const retry = await retryPendingWakeBrief(paseo, scope, { ...deps, allowBatches: settings?.enabled === true });
  if (retry.delivered) {
    return { flushed: true, target: retry.target ?? null, events: retry.events };
  }
  if (retry.reason !== "none" && retry.reason !== "no-wsf" && retry.reason !== "target-gone" && retry.reason !== "epoch-moved") {
    return { flushed: false, reason: retry.reason ?? "brief-pending", detail: retry.detail, target: retry.target ?? null, events: retry.events };
  }
  const register = readWorkers(await refreshWorkspaceMeta(paseo, scope.workspaceId));
  const pending: WakeEvent[] = collectPendingWakes(register).filter((event: WakeEvent) => settings?.enabled || event.alertId);
  if (!pending.length) return { flushed: false, reason: "none" };
  if (!isBatchDue({
    nowMs,
    lastWakeAt: scopeLastWakeAt(register),
    batchMinutes: settings?.batchMinutes,
    wakeDebounceSeconds: settings?.wakeDebounceSeconds,
  })) {
    return { flushed: false, reason: "window" };
  }
  const sent = await sendScopeWake(
    paseo,
    { scope, state: deps.state, alertsOnly: !settings?.enabled },
    deps,
  );
  if (sent.reason === "native-reported") return { flushed: false, reason: "none" };
  return { flushed: sent.sent, reason: sent.sent ? undefined : (sent.reason ?? "send-failed"), detail: sent.detail, target: sent.target ?? null, events: sent.events };
}

export async function flushAllScopes(paseo: any, deps: SuperviseDeps & { state?: any; onFlush?: (scopeId: string, result: FlushResult) => void }): Promise<FlushResult[]> {
  if (await deps.delivery?.isFactoryPaused?.()) return [];
  const settings = await resolveSettings(deps);
  if (!settings?.enabled && !deps.delivery) return [];
  const paseoState = deps.state ?? ((await readPaseoState(paseo)) as any);
  const out: FlushResult[] = [];
  const alerts = { lock: lockOf(deps), nowIso: stampsOf(deps).nowIso, log: logOf(deps) };
  const hasPermissions = paseoState.agents.some((agent: any) => agent.pendingPermissions?.length);
  for (const scope of listScopes(paseoState)) {
    let meta = scope.workspace?.metadata;
    try {
      const migrated = await migrateWaitingWorkers(paseo, scope.workspaceId, meta, alerts);
      const recovered = hasPermissions && await recoverWorkerPermissions(paseo, scope, paseoState.agents, meta, alerts);
      if (migrated || recovered) meta = await refreshWorkspaceMeta(paseo, scope.workspaceId);
    } catch (error) {
      logOf(deps)(`[factory] supervise: permission recovery for ${scope.id} failed (${error instanceof Error ? error.message : String(error)})`);
    }
    const assignment = meta?.[ASSIGNMENT_KEY];
    if (assignment?.reportActionId && !assignment.reportedAt) {
      try {
        await dispatchAssignmentReport(paseo, scope.workspaceId, deliveryDeps(deps));
      } catch (error) {
        logOf(deps)(`[factory] supervise: assignment recovery for ${scope.id} failed (${error instanceof Error ? error.message : String(error)})`);
      }
    }
    if (settings?.enabled && deps.buildBrief && !deps.draining &&
        (deps.bootCheckDone ?? isBootCheckDone()) && !isDrainMarkerActive(meta?.[DRAIN_METADATA_KEY], stampsOf(deps).nowMs)) {
      for (const [agentId, entry] of Object.entries(readWorkers(meta)) as [string, { state?: string; retired?: boolean; autoResume?: WorkerAutoResume }][]) {
        const retry = entry.autoResume;
        if (entry.retired || entry.state !== "interrupted" || !retry?.turnId || retry.attempted || retry.notBefore > stampsOf(deps).nowMs) continue;
        try {
          await applyResume(paseo, { agentId, workspaceId: scope.workspaceId }, { ...deliveryDeps(deps),
            autoWorkerTurn: retry.turnId, now: () => stampsOf(deps).nowIso, buildBrief: deps.buildBrief });
        } catch (error) {
          logOf(deps)(`[factory] supervise: worker resume for ${scope.id} failed (${error instanceof Error ? error.message : String(error)})`);
        }
      }
    }
    if (settings?.enabled && deps.buildBrief && !deps.draining &&
        (deps.bootCheckDone ?? isBootCheckDone()) && !isDrainMarkerActive(meta?.[DRAIN_METADATA_KEY], stampsOf(deps).nowMs)) {
      try {
        await resumeSteerAfterLimit(paseo, scope, wsfOf(meta) ? activeHolder(paseoState, scope, wsfOf(meta)) : null, meta, { ...deliveryDeps(deps), now: () => stampsOf(deps).nowIso, buildBrief: deps.buildBrief });
      } catch (error) {
        logOf(deps)(`[factory] supervise: steer resume after its limit for ${scope.id} failed (${error instanceof Error ? error.message : String(error)})`);
      }
    }
    const hasBrief = Object.values(meta?.[AGENTS_KEY] ?? {}).some((entry) => retryableDelivery(entry, meta, settings?.enabled === true));
    if (!hasBrief && !meta?.[METADATA_KEY]?.workerHandover && !meta?.[METADATA_KEY]?.queuedSwitch && !collectPendingWakes(readWorkers(meta)).some((event: WakeEvent) => settings?.enabled || event.alertId)) continue;
    try {
      const result = await flushScope(paseo, scope, { ...deps, settings, state: paseoState });
      out.push(result);
      deps.onFlush?.(scope.id, result);
    } catch (error) {
      logOf(deps)(`[factory] supervise: flush of ${scope?.id ?? "?"} failed (${error instanceof Error ? error.message : String(error)})`);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Boot finished: restart marks interrupt workers, then one combined wake.
// ---------------------------------------------------------------------------

interface BootFinishedResult {
  ok: boolean;
  action: "wakes" | "disabled";
  marked: string[];
  wakes: { scopeId: string; sent: boolean; reason?: string }[];
}

/**
 * Ends the boot quiet period: every boot-check mark on a supervised worker
 * moves its register entry to interrupted (restart-daemon event), then one
 * combined wake per scope lists every interrupted worker. Queues instead of
 * sending while draining.
 */
export async function runBootFinished(
  paseo: any,
  marks: { agentId?: unknown; scopeId?: unknown }[] | null,
  deps: SuperviseDeps & { state?: any },
): Promise<BootFinishedResult> {
  const settings = await resolveSettings(deps);
  const log = logOf(deps);
  const paseoState = deps.state ?? ((await readPaseoState(paseo)) as any);
  const scopes = listScopes(paseoState);
  const alerts = { lock: lockOf(deps), nowIso: stampsOf(deps).nowIso, log };
  for (const scope of scopes) {
    try {
      await migrateWaitingWorkers(paseo, scope.workspaceId, scope.workspace?.metadata, alerts);
      await recoverWorkerPermissions(paseo, scope, paseoState.agents, scope.workspace?.metadata, alerts);
    } catch {
      log(`[factory] supervise: worker permission recovery failed for ${scope.id}`);
    }
  }
  markBootCheckDone();
  if (!settings?.enabled) {
    if (deps.delivery) await flushAllScopes(paseo, { ...deps, settings });
    return { ok: true, action: "disabled", marked: [], wakes: [] };
  }
  const marked: string[] = [];
  for (const mark of marks ?? []) {
    try {
      const agentId = typeof mark?.agentId === "string" ? mark.agentId : null;
      if (!agentId) continue;
      const agent = (paseoState.agents ?? []).find((a: any) => a && a.id === agentId) ?? null;
      if (!agent || agent.archivedAt) continue;
      const identity = factoryIdentity(agent.labels ?? null);
      const hinted = typeof mark?.scopeId === "string" ? (mark.scopeId as string) : null;
      const scope = identity
        ? findScope(scopes, identity.scopeId)
        : hinted
          ? findScope(scopes, hinted)
          : null;
      if (!scope) continue;
      const meta = await refreshWorkspaceMeta(paseo, scope.workspaceId);
      const register = readWorkers(meta);
      const supervised = isExplicitScopeWorker(agent, scope.id);
      if (!supervised) {
        if (register[agentId]) {
          await removeWorker({ client: paseo, workspaceId: scope.workspaceId, workerId: agentId, lock: lockOf(deps), retainReport: true });
        }
        continue;
      }
      const wsf = wsfOf(meta);
      if (register[agentId]?.alerts?.["legacy-blocker"]?.queuedAt === alerts.nowIso && register[agentId]?.state === "blocked") continue;
      if (!register[agentId] && identity?.role === "worker") {
        const agentState = asRecord(meta[AGENTS_KEY]) ?? {};
        await backfillWorker(paseo, scope, agent, wsf, asRecord(agentState[agentId]), deps);
      }
      const event = eventForRestartReason("daemon-restart");
      if (!event) continue;
      await updateWorkerEntry({
        client: paseo,
        workspaceId: scope.workspaceId,
        workerId: agentId,
        event,
        lock: lockOf(deps),
      });
      marked.push(agentId);
    } catch (error) {
      log(`[factory] supervise: boot mark failed (${error instanceof Error ? error.message : String(error)})`);
    }
  }
  const drainingFlag = deps.draining;
  const { nowMs } = stampsOf(deps);
  const agentById = new Map<string, any>((paseoState.agents ?? []).map((agent: any) => [agent?.id, agent]));
  const wakes: { scopeId: string; sent: boolean; reason?: string }[] = [];
  for (const scope of scopes) {
    try {
      let bootMeta = await refreshWorkspaceMeta(paseo, scope.workspaceId);
      const bootAgentState = asRecord(bootMeta[AGENTS_KEY]) ?? {};
      for (const [agentId, entry] of Object.entries(bootAgentState)) {
        const live = agentById.get(agentId);
        if (live && isStaleOpenTurn(live, entry as any, nowMs)) {
          await updateAgentEntry({
            client: paseo,
            workspaceId: scope.workspaceId,
            agentId,
            patch: (current: any) => (isStaleOpenTurn(live, current, nowMs) ? { openTurnId: null, turnStartedAt: null } : null),
            liveIds: null,
            lock: lockOf(deps),
          });
          log(`[factory] supervise: boot cleared stale openTurnId for ${agentId} in ${scope.id}`);
        }
      }
      const bootRegister = readWorkers(bootMeta);
      let prunedAny = false;
      for (const id of Object.keys(bootRegister)) {
        if (bootRegister[id]?.retired) continue;
        const listed = agentById.get(id) ?? null;
        const live = listed && !listed.archivedAt ? listed : await refreshAgent(paseo, id);
        if (live && (live.archivedAt || !isExplicitScopeWorker(live, scope.id))) {
          await removeWorker({ client: paseo, workspaceId: scope.workspaceId, workerId: id, lock: lockOf(deps), retainReport: true });
          prunedAny = true;
          log(`[factory] supervise: boot pruned non-worker ${id} from ${scope.id} worker register`);
        }
      }
      if (prunedAny) bootMeta = await refreshWorkspaceMeta(paseo, scope.workspaceId);
      let quiet = await deps.delivery?.isFactoryPaused?.() ? "paused"
        : drainingFlag || isDrainMarkerActive(bootMeta[DRAIN_METADATA_KEY], nowMs) ? "drain" : null;
      if (!quiet) {
        const retry = await retryPendingWakeBrief(paseo, scope, deps);
        if (retry.delivered) {
          wakes.push({ scopeId: scope.id, sent: true });
          const afterMeta = await refreshWorkspaceMeta(paseo, scope.workspaceId);
          const afterRegister = readWorkers(afterMeta);
          for (const agentId of marked) {
            const current = afterRegister[agentId];
            if (current && (current as any).state === "interrupted") {
              await queueWake(paseo, scope.workspaceId, agentId, current, "interrupted", deps);
            }
          }
          continue;
        }
        if (retry.reason === "paused") quiet = "paused";
        else if (retry.reason !== "none" && retry.reason !== "no-wsf" && retry.reason !== "target-gone" && retry.reason !== "epoch-moved") {
          wakes.push({ scopeId: scope.id, sent: false, reason: retry.reason ?? "brief-pending" });
          continue;
        }
      }
      const register = readWorkers(bootMeta);
      const pending: WakeEvent[] = collectPendingWakes(register);
      const pendingByWorker = new Map(pending.filter((event) => !event.alertId).map((event) => [event.workerId, event]));
      const events = workersReport(register)
        .filter((entry: any) => !entry.retired && entry.state === "interrupted" &&
          (pendingByWorker.has(entry.id) || marked.includes(entry.id) || entry.lastReportedState !== "interrupted"))
        .map((entry: any) => {
          const pending = pendingByWorker.get(entry.id);
          return pending?.state === "interrupted" ? pending : { workerId: entry.id, state: "interrupted" };
        });
      events.push(...pending.filter((event) => event.alertId));
      if (!events.length) continue;
      if (quiet) {
        for (const event of events) {
          if (event.alertId) continue;
          const current = register[event.workerId];
          if (current) await queueWake(paseo, scope.workspaceId, event.workerId, current, event.state, deps);
        }
        wakes.push({ scopeId: scope.id, sent: false, reason: quiet });
        continue;
      }
      const sent = await sendScopeWake(paseo, { scope, events, state: paseoState }, deps);
      if (!sent.sent && (["wait-reset", "wait-quota", "target-busy", "paused"].includes(sent.reason ?? "") ||
          await deps.delivery?.isFactoryPaused?.())) {
        for (const event of events) {
          if (event.alertId) continue;
          const current = register[event.workerId];
          if (current && current.pendingWake?.state !== event.state) {
            await queueWake(paseo, scope.workspaceId, event.workerId, current, event.state, deps);
          }
        }
      }
      wakes.push({ scopeId: scope.id, sent: sent.sent, reason: sent.sent ? undefined : (sent.reason ?? "send-failed") });
    } catch (error) {
      log(`[factory] supervise: post-boot wake for ${scope?.id ?? "?"} failed (${error instanceof Error ? error.message : String(error)})`);
    }
  }
  log(`[factory] supervise: boot finished, ${marked.length} worker(s) interrupted, ${wakes.filter((w) => w.sent).length} wake(s) sent`);
  return { ok: true, action: "wakes", marked, wakes };
}

/** Never throws (log and continue). */
export async function handleBootFinished(
  paseo: any,
  marks: { agentId?: unknown; scopeId?: unknown }[] | null,
  deps: SuperviseDeps = {},
): Promise<BootFinishedResult> {
  try {
    return await runBootFinished(paseo, marks, deps);
  } catch (error) {
    console.error(`[factory] supervise: boot.finished failed (${error instanceof Error ? error.message : String(error)})`);
    return { ok: false, action: "wakes", marked: [], wakes: [] };
  }
}

// ---------------------------------------------------------------------------
// Failover: an unanswered wake walks the candidate chain.
// ---------------------------------------------------------------------------

interface FailoverResult {
  action: "failover" | "wait" | "answered" | "busy" | "clear" | "abort" | "none";
  reason?: string;
  to?: { kind: string; slot?: string | null; steerId: string; scopeId?: string | null } | null;
  logged?: boolean;
  /** Earliest resetsAt to retry at when the check waits for quota (`wait-reset`). */
  wakeAt?: string | null;
}

/**
 * Annotates the scope checkpoint with the failover (source "failover",
 * previous steer, reason) so resume and handoff show the takeover. Unlike the
 * CLI writeCheckpoint this keeps task, capturedAt and the interrupted flag:
 * it annotates, it does not start a new checkpoint. Epoch-checked under the
 * workspace lock; skipped without a task checkpoint.
 */
export async function logFailoverCheckpoint(
  paseo: any,
  args: { mainId: string; expectedEpoch: unknown; previousSteer: string | null; reason: string; observedAt?: string },
  deps: SuperviseDeps,
): Promise<boolean> {
  const log = logOf(deps);
  const workspace = paseo.workspaces.ref(args.mainId);
  return lockOf(deps)(workspaceLockName(args.mainId), async (held: { verify: () => void }) => {
    const meta = ((await workspace.refresh())?.metadata ?? {}) as Record<string, unknown>;
    const wsf = wsfOf(meta);
    if (!wsf || wsf.epoch !== args.expectedEpoch) {
      log("[factory] supervise: failover log skipped (scope moved on)");
      return false;
    }
    const checkpoint = asRecord(meta[CHECKPOINT_KEY]);
    if (!checkpoint || typeof checkpoint.task !== "string" || !checkpoint.task.trim()) {
      log("[factory] supervise: failover log skipped (no task checkpoint)");
      return false;
    }
    const failover = asRecord(checkpoint.failover);
    if (args.observedAt && checkpoint.source === "failover" && checkpoint.updatedAt === args.observedAt &&
        failover?.previousSteer === args.previousSteer && failover.reason === args.reason) return true;
    held.verify();
    await workspace.setMetadata({
      [CHECKPOINT_KEY]: {
        ...checkpoint,
        source: "failover",
        failover: { previousSteer: args.previousSteer, reason: args.reason, deliveryEpoch: args.expectedEpoch },
        updatedAt: args.observedAt ?? stampsOf(deps).nowIso,
      },
    });
    return true;
  }) as Promise<boolean>;
}

export async function recordTakeoverDelivery(
  paseo: any, batch: EventBatch, agentId: string, deps: SuperviseDeps = {},
): Promise<boolean> {
  const request = batch.takeover;
  if (!request) return false;
  const logged = await logFailoverCheckpoint(paseo, {
    mainId: batch.workspaceId, expectedEpoch: batch.epoch,
    previousSteer: request.activeSlot, reason: request.reason, observedAt: request.observedAt,
  }, deps);
  const previous = failoverAsked.get(request.scopeId);
  const asked = previous?.epoch === batch.epoch && previous?.activeSlot === request.activeSlot ? previous.asked : [];
  failoverAsked.set(request.scopeId, {
    epoch: batch.epoch,
    activeSlot: request.activeSlot,
    asked: [...new Set([...asked, agentId])],
    updatedAt: request.observedAt ?? stampsOf(deps).nowIso,
  });
  logOf(deps)(`[factory] supervise: failover for ${request.scopeId} → ${agentId} (${request.reason})`);
  return logged;
}

function sharesLimitedAccount(source: any, sourceQuota: ReturnType<typeof quotaAdmission> | null,
  target: any, targetQuota: ReturnType<typeof quotaAdmission> | null) {
  return sourceQuota?.reason === "provider limit" && sourceQuota.accountId && sourceQuota.accountId === targetQuota?.accountId &&
    source?.provider === target?.provider && source?.model === target?.model;
}

function quotaLimitUnconfirmed(trigger: SuperviseDeps["quotaTrigger"], admission: ReturnType<typeof quotaAdmission> | null) {
  return trigger && (!admission || admission.allowed || admission.pendingMove ||
    (trigger.accountId && trigger.accountId !== admission.accountId));
}

/** Preserve generic interruption guards. Route-specific failures can be
 * recovered by a verified model/account change and are checked by admission. */
function failedForFailover(agent: any, entry: any, accountId: string | null) {
  const interruption = Q.classifyProfileFailure(entry?.interrupted?.error);
  if (entry?.routeFailure?.kind === "model" || entry?.routeFailure?.kind === "auth" ||
      interruption === "model" || interruption === "auth") {
    return steerRouteFailure(agent, entry, accountId) !== null;
  }
  return agent?.status === "error" || Boolean(entry?.interrupted);
}

function failoverRouteCandidates(chain: any[], state: any, routing: RoutingSnapshot,
  rows: ReturnType<typeof steerRows>, mainId: string, holder: any, holderQuota: ReturnType<typeof quotaAdmission> | null) {
  const byId = new Map<string, any>(state.agents.map((agent: any) => [agent.id, agent]));
  const projections = routingProjection(state, routing);
  return chain.map((target, preferenceRank) => {
    const agent = byId.get(target.steerId);
    const entries = state.workspaces.find((workspace: any) => workspace.id === agent?.workspaceId)?.metadata?.[AGENTS_KEY];
    const entry = entries?.[agent?.id];
    const admission = agent ? quotaAdmission(agent, entry, routing, entries) : null;
    const sharesLimit = sharesLimitedAccount(holder, holderQuota, agent, admission);
    const action = readSteerAction(entry);
    const unavailableForSwitch = target.kind === "steer" && (
      liveSlotHolders(rows, target.slot).length !== 1 || agent?.workspaceId !== mainId ||
      P.parentOf(agent) || readStagedSteerBrief(entry) || readCleanupAction(entry) || (action && action.phase !== "done")
    );
    const agentErrored = failedForFailover(agent, entry, admission?.accountId ?? null);
    const eligible = !!agent && !agent.archivedAt && !agentErrored && canWakeAgent(agent) &&
      !hasActiveAgentWork(agent, entry) && !pendingSteerDelivery(entry) &&
      admission?.allowed === true && !sharesLimit && !unavailableForSwitch;
    return { ...steerRouteCandidate({ agent: agent ?? { id: target.steerId }, entry, entries,
      row: projections.find((row) => row.agentId === target.steerId), snapshot: routing,
      admission: admission ?? undefined, kind: "handover", eligible, preferenceRank,
      reason: agentErrored ? "target in error or interrupted state" :
        unavailableForSwitch ? "target unavailable for authority switch" :
        sharesLimit ? "same limited account and model" : admission?.reason ?? "target ineligible" }),
      target };
  });
}

function takeoverReceiptWait(workspaces: any[], mainId: string, metadata: any, epoch: number,
  slot: string | null, nowMs: number, answerMinutes: number): string | null {
  for (const ws of workspaces) {
    for (const entry of Object.values((ws.id === mainId ? metadata : ws.metadata)?.[AGENTS_KEY] ?? {})) {
      const action = readSteerAction(entry);
      if (action?.batch?.workspaceId !== mainId || action.batch.epoch !== epoch ||
          action.batch.takeover?.activeSlot !== slot) continue;
      if (pendingSteerDelivery(entry)) return "brief-pending";
      if (action.phase === "done" && nowMs - Date.parse(action.observedAt ?? action.queuedAt) < answerMinutes * 60_000) {
        return "takeover-answer-window";
      }
    }
  }
  return null;
}

async function prepareManagedFailover(
  paseo: any, scope: any, expected: { epoch: number; slot: string | null; holder: string | null; recordedHolder: unknown; wake: string | null },
  deps: SuperviseDeps,
): Promise<FailoverResult | "replan" | null> {
  const mainId = scope.workspaceId;
  const workspace = paseo.workspaces.ref(mainId);
  const lock = lockOf(deps);
  const lookup = deps.lookupSteerCreation ?? paseoCore.lookupCreationReceipt;
  const receiptFor = async (key: string) => {
    try {
      return await lookup("agent", key);
    } catch {
      return undefined;
    }
  };
  const waiting = (reason: string, state?: ManagedCreation | null): FailoverResult => ({
    action: "wait", reason: `managed-steer-${reason}`,
    ...(reason === "backoff" && state?.backoffUntil ? { wakeAt: new Date(state.backoffUntil).toISOString() } : {}),
  });
  const step = (reconcileOnly = false) => lock(workspaceLockName(mainId), async (held): Promise<
    FailoverResult | "replan" | { dispatched: Promise<void> } | null
  > => {
    const { nowIso, nowMs } = stampsOf(deps);
    const metadata = (await workspace.refresh())?.metadata ?? {};
    const state = metadata[MANAGED_CREATION_KEY];
    const live = wsfOf(metadata);
    if (!live || live.movedTo || live.epoch !== expected.epoch || live.activeSteer !== expected.slot || live.activeAgentId !== expected.recordedHolder ||
        (live.scope?.id && !sameScopeId(live.scope.id, scope.id))) {
      return { action: "abort", reason: "moved" };
    }
    const liveSettings = await (deps.getSettings?.() ?? resolveSettings(deps));
    const quiet = await supervisionQuiet(paseo, [mainId], deps);
    if (!liveSettings?.enabled || liveSettings.paused || quiet) return { action: "wait", reason: quiet ?? (liveSettings?.paused ? "paused" : "disabled") };
    const delivery = deliveryDeps(deps);
    const config = withWorkspaceLimitPolicy(await (delivery.getConfig?.() ?? null), metadata);
    const persist = async (next: ManagedCreation) => {
      held.verify();
      await workspace.setMetadata({ [MANAGED_CREATION_KEY]: next });
      const written = (await workspace.refresh())?.metadata?.[MANAGED_CREATION_KEY];
      if (written?.idempotencyKey !== next.idempotencyKey || written.phase !== next.phase) {
        throw new Error("Managed steer creation metadata could not be verified");
      }
    };
    const reconcile = async (pending: ManagedCreation, receipt: any): Promise<FailoverResult | "replan"> => {
      const agent = receipt?.agentId ? (await paseo.agents.ref(receipt.agentId).refresh())?.agent ?? null : null;
      const result = reconcileManagedSteerCreation({ state: pending, receipt, agent, now: nowMs, config });
      if (result.state !== pending) await persist(result.state);
      if (result.status === "completed") return "replan";
      return waiting(result.status === "failed" ? result.state.exhausted ? "exhausted" : "backoff" : result.status, result.state);
    };
    if (state?.phase === "pending") return reconcile(state, await receiptFor(state.idempotencyKey));
    if (reconcileOnly) return state?.phase === "completed" ? "replan" : waiting(state?.exhausted ? "exhausted" : "backoff", state);
    if (noSuitableSteerPolicy(config) !== "create") return "replan";
    if (!expected.slot || !Number.isInteger(expected.epoch)) return null;
    const [agents, listedWorkspaces] = await Promise.all([P.readPaseoAgents(paseo), P.readPaseoWorkspaces(paseo)]);
    const workspaces = listedWorkspaces.map((ws: any) => ws.id === mainId ? { ...ws, metadata } : ws);
    let holder: any;
    try {
      holder = scopeHolder({ agents, workspaceId: mainId, scopeId: scope.id, slot: expected.slot, allowVacant: !expected.holder, aliases: scopeHolderAliases(scope), state: live });
    } catch {
      return { action: "wait", reason: "holder-unresolved" };
    }
    if ((holder?.id ?? null) !== expected.holder) return { action: "abort", reason: "holder-changed" };
    const entries = asRecord(metadata[AGENTS_KEY]) ?? {};
    const holderEntry = holder ? entries[holder.id] : null;
    const holderAction = readSteerAction(holderEntry);
    if (live.workerHandover || hasActiveAgentWork(holder, holderEntry) || readCleanupAction(holderEntry) ||
        readStagedSteerBrief(holderEntry)?.composerClaim ||
        (holderAction && !["done", "staged"].includes(holderAction.phase) &&
          (!(["reserved", "ready"].includes(holderAction.phase) &&
            (holderAction.batch && !holderAction.batch.takeover || holderAction.assignment || holderAction.assignments?.length)) ||
            holderAction.accountMove || readEffectReceipt(metadata, holderAction)))) {
      return { action: "wait", reason: "brief-pending" };
    }
    const takeoverWait = takeoverReceiptWait(workspaces, mainId, metadata, expected.epoch, expected.slot, nowMs, liveSettings.answerMinutes);
    if (takeoverWait) return { action: "wait", reason: takeoverWait };
    const register = readWorkers(metadata);
    if (deps.failingAgentId === null && !(await filterStaleWorkerEvents(paseo, metadata, collectPendingWakes(register))).length) {
      return { action: "clear", reason: "no-events" };
    }
    if (!deps.force && expected.wake) {
      const events = await filterStaleWorkerEvents(paseo, metadata,
        workersReport(register).map((entry: any) => ({ ...entry, workerId: entry.id })));
      if (scopeLastWakeAt(Object.fromEntries(events.filter((entry: any) => entry.wakeNeedsAnswer !== false).map((entry: any) => [entry.id, entry]))) !== expected.wake ||
          steerWakeResponse({ entry: asRecord(holderEntry), status: holder?.status, lastWakeAt: expected.wake }) === "answered") {
        return { action: "abort", reason: "wake-changed" };
      }
    }
    const routing = await readRoutingSnapshot({ ...delivery, paseo, getConfig: async () => config, now: () => nowIso }, workspaces, agents);
    const holderQuota = holder ? quotaAdmission(holder, holderEntry, routing, entries) : null;
    if (quotaLimitUnconfirmed(deps.quotaTrigger, holderQuota)) return { action: "wait", reason: "quota-limit-unconfirmed" };
    if (holder) {
      const followup = zerosubSwitchFollowup(findZerosubSwitch(await readTurnTail(paseo, holder.id, null)));
      if (followup.decision === "suppress") return { action: "clear", reason: followup.reason };
      const move = zerosubMoveDecision({ zerosub: routing.zerosub, agentId: holder.id, nowMs,
        pendingSince: trackZerosubPending(holder.id, zerosubPendingTarget(routing.zerosub, holder.id), nowMs) });
      if (move.decision === "wait-zerosub") return { action: "wait", reason: "wait-zerosub" };
    }
    const fresh = { agents, workspaces };
    const steers = scopeSteers(fresh, scope);
    const rows = steerRows(fresh, scope, entries, config);
    const chain = S.failoverChain({ steers: rows, activeSlot: expected.slot, failingPool: deps.failingPool });
    const local = failoverRouteCandidates(chain, fresh, routing, rows, mainId, holder, holderQuota);
    const eligibleLiveSteerIds = local.filter((route) => route.eligible).map((route) => route.agentId);
    // Existing recovery can reopen a closed handover target. P3's reusable
    // standbys are live, so also honor those older recovery routes here.
    if (findReusableSteer({ steers, eligibleLiveSteerIds, config }) || eligibleLiveSteerIds.length) return "replan";

    if (typeof workspace.agents?.create !== "function") return null;
    const occupied = new Set(agents.filter((agent: any) => agent.workspaceId === mainId && !P.parentOf(agent))
      .map((agent: any) => steerTitleSlot(agent.title) ?? agent.labels?.[P.LABEL.slot]));
    const slot = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"].find((letter) => letter !== expected.slot && !occupied.has(letter));
    if (!slot) return null;
    const { entries: providers } = await paseo.providers.snapshot();
    const accountEvidence = new Map<string, [string, string | null][]>();
    const profiles = Object.fromEntries(Object.entries(config?.profiles ?? {}).filter(([name, profile]: [string, any]) => {
      if (!privacyAdmission(profile, config, null).allowed) return false;
      const accounts = Q.familyAccounts(routing.zerosub, Q.profileFamily(profile));
      if (!accounts.length) {
        return !holderQuota || holderQuota.allowed || holderQuota.accountId ||
          profile.provider !== holder?.provider || profile.model !== holder?.model;
      }
      const prospective = { id: "", provider: profile.provider, model: profile.model };
      const eligibleAccounts: [string, string | null][] = [];
      for (const { id } of accounts) {
        const quota = quotaAdmission(prospective, null, {
          ...routing, providers, zerosub: { ...routing.zerosub, agentAccount: { "": id } },
        }, entries);
        if (quota.allowed && !sharesLimitedAccount(holder, holderQuota, prospective, quota)) eligibleAccounts.push([id, quota.resetAt]);
      }
      accountEvidence.set(name, eligibleAccounts.sort(([a], [b]) => a.localeCompare(b)));
      return eligibleAccounts.length > 0;
    }));
    const { profile, earliestReset } = resolveSteerAdd({ ...config, profiles }, providers, {
      now: nowMs, zerosub: routing.zerosub, quotaSnapshot: routing.quota,
      profileHealth: Q.readProfileHealth(metadata), liveProviderPrivacy: true,
    });
    if (!profile) return earliestReset ? { action: "wait", reason: "wait-reset", wakeAt: earliestReset } : null;
    const cycleKey = requestDigest([mainId, expected.epoch, expected.holder, holderQuota?.accountId,
      holderQuota?.reason, holderQuota?.resetAt, profile, accountEvidence.get(profile.name)]);
    const option = managedSteerRouteCandidate(routing, {
      state, cycleKey, now: nowMs, steers, eligibleLiveSteerIds,
      create: { keyScope: scope.id, repo: live.fork ?? live.repo ?? scope.id, scopeId: scope.id, slot, workspaceId: mainId,
        profile, keyParts: [mainId, `e${expected.epoch}`], metadata: { [P.LABEL.steerRole]: "coordinator" } },
    }, config.steers?.priority?.indexOf(profile.name) ?? null);
    if (!option) return "replan";
    const { decision, candidate } = option;
    if (decision.action === "wait") return waiting(decision.reason, decision.state);
    if (decision.action === "reuse") return "replan";
    if (decision.action === "reconcile") return reconcile(decision.state, await receiptFor(decision.state.idempotencyKey));
    if (!candidate || !planSteerRoutes(routing, [candidate]).selected) return null;
    const receipt = await receiptFor(decision.state.idempotencyKey);
    if (receipt === undefined) return waiting("receipt-unavailable");
    const finalQuiet = await supervisionQuiet(paseo, [mainId], deps);
    if (finalQuiet) return { action: "wait", reason: finalQuiet };
    await persist(decision.state);
    if (receipt !== null) return reconcile(decision.state, receipt);
    const { workspaceId: _workspaceId, ...request } = decision.state.request;
    // Start the reserved effect under the lock and release it while Paseo runs.
    const dispatched = (async () => {
      try {
        await workspace.agents.create({ ...request, idempotencyKey: decision.state.idempotencyKey });
      } catch {
        // Only the native receipt can settle a rejected or lost response.
      }
    })();
    return { dispatched };
  });
  try {
    const prepared = await step();
    if (!prepared || typeof prepared === "string" || !("dispatched" in prepared)) return prepared;
    await prepared.dispatched;
    return await step(true) as FailoverResult | "replan" | null;
  } catch (error) {
    logOf(deps)(`[factory] supervise: managed creation for ${scope.id} deferred (${error instanceof Error ? error.message : String(error)})`);
    return waiting("recheck");
  }
}

/**
 * Compare the existing failover routes. A local successor gets authority and
 * a durable continuation in one switch. External escalation and persisted
 * takeover requests still use the answer window.
 */
export async function runFailoverCheck(
  paseo: any,
  scope: any,
  deps: SuperviseDeps & { state?: any; scopes?: any[]; managedReplanned?: boolean },
): Promise<FailoverResult> {
  if (await deps.delivery?.isFactoryPaused?.()) return { action: "wait", reason: "paused" };
  const settings = await resolveSettings(deps);
  if (!settings || !settings.enabled) return { action: "clear", reason: "disabled" };
  if (settings.paused) return { action: "wait", reason: "paused" };
  const log = logOf(deps);
  const { nowIso, nowMs } = stampsOf(deps);
  const mainId: string = scope.workspaceId;
  const meta = await refreshWorkspaceMeta(paseo, mainId);
  const wsf = wsfOf(meta);
  if (!wsf) return { action: "clear", reason: "no-wsf" };
  const quiet = await supervisionQuiet(paseo, [mainId], deps);
  if (quiet) return { action: "wait", reason: quiet };
  const register = readWorkers(meta);
  const eligible = await filterStaleWorkerEvents(paseo, meta,
    workersReport(register).map((entry: any) => ({ ...entry, workerId: entry.id })));
  const lastWake = scopeLastWakeAt(Object.fromEntries(eligible.filter((entry: any) => entry.wakeNeedsAnswer !== false).map((entry: any) => [entry.id, entry])));
  const switchedAt = Date.parse(wsf.switchedAt);
  const currentWake = lastWake && (!Number.isFinite(switchedAt) || Date.parse(lastWake) >= switchedAt) ? lastWake : null;
  // A completed worker can still have news the current steer hasn't answered.
  const open = eligible.filter((entry: any) => entry.state !== "done" ||
    (deps.force ? entry.pendingWake : currentWake && entry.lastWakeAt === currentWake));
  if (!open.length && !deps.force) {
    failoverAsked.delete(scope.id);
    return { action: "clear", reason: "no-open" };
  }
  if (!currentWake && !deps.force) {
    failoverAsked.delete(scope.id);
    return { action: "clear", reason: "no-wake" };
  }
  const activeSlot = typeof wsf.activeSteer === "string" ? wsf.activeSteer : null;
  const paseoState = deps.state ?? ((await readPaseoState(paseo)) as any);
  const agentState = asRecord(meta[AGENTS_KEY]) ?? {};
  const routingState = { ...paseoState, workspaces: paseoState.workspaces.map((workspace: any) =>
    workspace.id === mainId ? { ...workspace, metadata: meta } : workspace) };
  const routing = await readRoutingSnapshot({ ...deliveryDeps(deps), ...deps, paseo,
    now: () => nowIso }, routingState.workspaces, routingState.agents);
  const config = withWorkspaceLimitPolicy(routing.config, meta);
  const rows = steerRows(paseoState, scope, agentState, config);
  const holder = activeHolder(paseoState, scope, wsf);
  if (deps.failingAgentId !== undefined && holder !== deps.failingAgentId) return { action: "clear", reason: "holder-changed" };
  if (deps.failingAgentId === null) {
    try {
      scopeHolder({ agents: paseoState.agents, workspaceId: mainId, scopeId: scope.id, slot: activeSlot, allowVacant: true, aliases: scopeHolderAliases(scope), state: wsf });
    } catch {
      return { action: "wait", reason: "holder-unresolved" };
    }
    const due = await filterStaleWorkerEvents(paseo, meta, collectPendingWakes(register));
    if (!due.length) return { action: "clear", reason: "no-events" };
  }
  const holderDelivery = pendingSteerDelivery(holder ? agentState[holder] : null);
  if (holderDelivery?.epoch === wsf.epoch && isAutomaticActivation(holderDelivery)) {
    return { action: "wait", reason: "brief-pending" };
  }
  const zerosub = routing.zerosub;
  let holderRow: ZerosubSwitchRow | null = null;
  let holderSwitchWakeAt: string | null = null;
  let reason: string;
  if (!holder) {
    reason = "no live holder of the active slot";
  } else {
    const holderAgent = (paseoState.agents ?? []).find((a: any) => a && a.id === holder) ?? null;
    const response = steerWakeResponse({
      entry: asRecord(agentState[holder]),
      status: holderAgent?.activeTurn ? "running" : holderAgent?.status ?? null,
      lastWakeAt: currentWake,
      nowMs,
    });
    if (!deps.force && (response === "answered" || response === "busy")) {
      failoverAsked.delete(scope.id);
      return { action: response };
    }
    // No double reaction with ZeroSub's own failover (applies to forced
    // checks too: a limit failover stands down exactly when ZeroSub acted).
    // A continued holder (follow-up sent, or carries on in continuedIn) needs
    // no factory follow-up; a pending in-place move waits for ZeroSub;
    // `exhausted`+`stayed` without continuedIn proceeds below (no account is
    // free, so ZeroSub will not act) and only delays an empty chain to reset.
    holderRow = findZerosubSwitch(await readTurnTail(paseo, holder, null));
    const followup = zerosubSwitchFollowup(holderRow);
    if (followup.decision === "suppress") {
      failoverAsked.delete(scope.id);
      return { action: "clear", reason: followup.reason };
    }
    holderSwitchWakeAt = followup.wakeAt;
    const move = zerosub
      ? zerosubMoveDecision({
          zerosub,
          agentId: holder,
          pendingSince: trackZerosubPending(holder, zerosubPendingTarget(zerosub, holder), nowMs),
          nowMs,
        })
      : null;
    if (move?.decision === "wait-zerosub") return { action: "wait", reason: "wait-zerosub" };
    if (!deps.force && currentWake && nowMs - Date.parse(currentWake) < settings.answerMinutes * 60_000) return { action: "wait" };
    reason = deps.failoverReason ?? `no answer within ${settings.answerMinutes}m`;
  }
  // The scope may have moved since the read; never fail over a stale view.
  const reMeta = await refreshWorkspaceMeta(paseo, mainId);
  const reWsf = wsfOf(reMeta);
  if (!reWsf || reWsf.activeSteer !== activeSlot || reWsf.epoch !== wsf.epoch) {
    failoverAsked.delete(scope.id);
    return { action: "abort", reason: "moved" };
  }
  const scopes = deps.scopes ?? listScopes(paseoState);
  const exhaustedPct = config?.quota?.exhaustedPct ?? QUOTA_DEFAULTS.exhaustedPct;
  const chain = failoverChain({
    steers: rows,
    activeSlot,
    interruptedIds: rows.filter((r) => r.interrupted).map((r) => r.id),
    advisorIds: rows.filter((r) => r.advisor).map((r) => r.id),
    ...domainHubSteers(paseoState, scopes, scope, wsf, config),
    failingPool: deps.failingPool ?? (config ? rows.find((row) => row.id === holder)?.pool ?? null : null),
  });
  const waitReset = (): FailoverResult | null => {
    const wakeAt = waitResetWakeAt({ zerosub, targetId: holder, switchWakeAt: holderSwitchWakeAt, nowMs, exhaustedPct });
    return wakeAt ? { action: "wait", reason: "wait-reset", wakeAt } : null;
  };
  let stored = failoverAsked.get(scope.id);
  if (!stored || stored.epoch !== wsf.epoch || stored.activeSlot !== activeSlot) {
    // Rebuild the answer window from confirmed K7 actions after a restart.
    const asked = new Set<string>();
    let updatedAt = "";
    for (const workspace of paseoState.workspaces ?? []) {
      const entries = (workspace.id === mainId ? reMeta : workspace.metadata)?.[AGENTS_KEY] ?? {};
      for (const [agentId, entry] of Object.entries(entries)) {
        const action = readSteerAction(entry);
        const batch = action?.batch;
        if (!["sent", "done"].includes(action?.phase) || !batch?.takeover ||
            batch.workspaceId !== mainId || batch.epoch !== wsf.epoch || batch.takeover.activeSlot !== activeSlot) continue;
        const at = action.observedAt ?? action.queuedAt;
        if (!Number.isFinite(Date.parse(at))) continue;
        asked.add(agentId);
        if (!updatedAt || Date.parse(at) > Date.parse(updatedAt)) updatedAt = at;
      }
    }
    stored = asked.size ? { epoch: wsf.epoch, activeSlot, asked: [...asked], updatedAt } : undefined;
  }
  if (stored && nowMs - Date.parse(stored.updatedAt) < settings.answerMinutes * 60_000) {
    return { action: "wait", reason: "takeover-answer-window" };
  }
  // The durable K7 operation owns this route until it settles. A different
  // warm candidate must not race a renewal, uncertain send or reserved report.
  for (const workspace of routingState.workspaces) {
    for (const entry of Object.values(workspace.metadata?.[AGENTS_KEY] ?? {})) {
      const pending = pendingSteerDelivery(entry);
      if (pending && pending.phase !== "sent" && pending.batch?.workspaceId === mainId && pending.batch.epoch === wsf.epoch &&
          pending.batch.takeover?.activeSlot === activeSlot) {
        return { action: "wait", reason: pending.phase === "blocked" ? "resume-refused" : "brief-pending" };
      }
    }
  }
  const byId = new Map<string, any>((paseoState.agents ?? []).map((a: any) => [a?.id, a]));
  const holderAgent = holder ? byId.get(holder) : null;
  const holderAdmission = holderAgent && holder ? quotaAdmission(holderAgent, agentState[holder], routing, agentState) : null;
  if (quotaLimitUnconfirmed(deps.quotaTrigger, holderAdmission)) return { action: "wait", reason: "quota-limit-unconfirmed" };

  const policy = noSuitableSteerPolicy(config);
  if (policy === "stay" && holderAdmission?.confirmation === "depleted") {
    return waitReset() ?? { action: "wait", reason: "limit-stay" };
  }

  const alternatives = failoverRouteCandidates(chain, routingState, routing, rows, mainId, holderAgent, holderAdmission);
  const asked = new Set(stored?.asked ?? []);
  const observation = { epoch: wsf.epoch, holderId: holder, accountId: holderAdmission?.accountId ?? null };
  const select = (candidates: typeof alternatives) =>
    planSteerRoutes(routing, candidates, { observation }).selected?.target ?? null;
  const local = alternatives.filter(({ target }) => target.kind === "steer");
  let next = select(local.filter(({ agentId }) => !asked.has(agentId))) ?? select(local);

  const pendingCreation = asRecord(reMeta[MANAGED_CREATION_KEY])?.phase === "pending";
  if (pendingCreation || (!next && policy === "create")) {
    const managed = await prepareManagedFailover(paseo, scope, {
      epoch: wsf.epoch, slot: activeSlot, holder, recordedHolder: wsf.activeAgentId, wake: currentWake,
    }, deps);
    if (managed === "replan") {
      if (deps.managedReplanned) return { action: "wait", reason: "managed-steer-route-changed" };
      return runFailoverCheck(paseo, scope, { ...deps, state: undefined, scopes: undefined, managedReplanned: true });
    }
    if (managed) return managed;
  }
  if (!next) {
    const domain = alternatives.filter(({ target }) => target.kind === "domain");
    const hub = alternatives.filter(({ target }) => target.kind === "hub");
    // Circuit breaker: ask each eligible domain/hub steer at most once per (epoch, activeSlot).
    next = select(domain.filter(({ agentId }) => !asked.has(agentId))) ??
      select(hub.filter(({ agentId }) => !asked.has(agentId)));
    if (!next && (domain.length > 0 || hub.length > 0) && [...domain, ...hub].some(({ agentId }) => asked.has(agentId))) {
      return waitReset() ?? { action: "none", reason: "escalation-exhausted" };
    }
  }
  if (!next) {
    return waitReset() ?? (config?.routing?.noSuitableSteer === undefined
      ? { action: "none", reason: chain.length ? "candidates-ineligible" : "no-candidates" }
      : { action: "wait", reason: policy === "create" ? "managed-steer-unavailable" : "no-suitable-steer-wait" });
  }
  const forkNote = zerosubForkWarning(holderRow);
  if (next.kind === "steer") {
    const delivery = deliveryDeps(deps);
    const admissionDeps = { ...delivery, paseo };
    const workspace = routingState.workspaces.find((ws: any) => ws.id === mainId);
    if (!workspace) return { action: "abort", reason: "scope-unavailable" };
    const discovery = { forkName: scope.id, scope, mainWorkspace: workspace,
      steers: { labelled: scopeSteers(paseoState, scope), aliases: scopeHolderAliases(scope) }, workers: workerAgents(paseoState, scope.id) };
    const selected = byId.get(next.steerId);
    try {
      const switched = await ST.switchSteer({
        client: paseo, discovery, toSlot: next.slot, apply: true, config, lock: lockOf(deps),
        now: () => new Date(nowIso), paseoCli: delivery.workerHandoverCli,
        admitTarget: (agent: any) => readPrivacyAdmission(agent, admissionDeps, mainId),
        activation: {
          agentId: next.steerId, epoch: wsf.epoch, failover: { holderId: holder, reason, note: forkNote },
          async check({ target, holder: outgoing, entries, metadata }: any) {
            if (asRecord(metadata[MANAGED_CREATION_KEY])?.phase === "pending") {
              throw new ST.SwitchRefused("A managed steer creation is awaiting reconciliation");
            }
            const workspaces = await P.readPaseoWorkspaces(paseo);
            if (takeoverReceiptWait(workspaces, mainId, metadata, wsf.epoch, activeSlot, nowMs, settings.answerMinutes)) {
              throw new ST.SwitchRefused("A takeover receipt is still awaiting reconciliation or an answer");
            }
            if (!deps.force && currentWake) {
              const freshEvents = await filterStaleWorkerEvents(paseo, metadata,
                workersReport(readWorkers(metadata)).map((entry: any) => ({ ...entry, workerId: entry.id })));
              if (scopeLastWakeAt(Object.fromEntries(freshEvents.filter((entry: any) => entry.wakeNeedsAnswer !== false).map((entry: any) => [entry.id, entry]))) !== currentWake ||
                  steerWakeResponse({ entry: entries[outgoing?.id], status: outgoing?.status, lastWakeAt: currentWake }) === "answered") {
                throw new ST.SwitchRefused("The unanswered wake changed before failover");
              }
            }
            const [observed, liveTarget, liveHolder] = await Promise.all([
              readAdmissionSnapshot(admissionDeps, workspaces),
              refreshAgent(paseo, target.id),
              outgoing && refreshAgent(paseo, outgoing.id),
            ]);
            if (!canWakeAgent(liveTarget, scope.id) || liveTarget.workspaceId !== mainId || P.parentOf(liveTarget) ||
                failedForFailover(liveTarget, entries[target.id], observed.zerosub?.agentAccount?.[target.id] ?? null) ||
                hasActiveAgentWork(liveTarget, entries[target.id]) ||
                (outgoing && (!liveHolder || liveHolder.archivedAt || liveHolder.workspaceId !== mainId ||
                  P.parentOf(liveHolder) || hasActiveAgentWork(liveHolder, entries[outgoing.id])))) {
              throw new ST.SwitchRefused("A steer became busy or ineligible before failover");
            }
            if (liveTarget.provider !== selected.provider || liveTarget.model !== selected.model) {
              throw new ST.SwitchRefused("The successor's runtime changed before failover");
            }
            if (liveHolder && (liveHolder.provider !== holderAgent?.provider || liveHolder.model !== holderAgent?.model)) {
              throw new ST.SwitchRefused("The holder's runtime changed before failover");
            }
            const sourceQuota = liveHolder ? quotaAdmission(liveHolder, entries[liveHolder.id], observed, entries) : null;
            const targetQuota = quotaAdmission(liveTarget, entries[target.id], observed, entries);
            if (quotaLimitUnconfirmed(deps.quotaTrigger, sourceQuota)) throw new ST.SwitchRefused("The holder's quota limit is no longer confirmed");
            if (!targetQuota.allowed || sharesLimitedAccount(liveHolder, sourceQuota, liveTarget, targetQuota)) {
              throw new ST.SwitchRefused("The successor's quota no longer permits failover");
            }
            const liveSettings = await (deps.getSettings?.() ?? resolveSettings(deps));
            if (!liveSettings?.enabled || liveSettings.paused || await supervisionQuiet(paseo, [mainId], deps)) {
              throw new ST.SwitchRefused("Supervision is disabled or quiet");
            }
            if (deps.failingAgentId !== null && !deps.includePendingWakes) return;
            const events = await filterStaleWorkerEvents<WakeEvent>(paseo, metadata, collectPendingWakes(readWorkers(metadata)));
            if (!events.length) {
              if (deps.failingAgentId === null) throw new ST.SwitchRefused("No worker wake remains due");
              return;
            }
            const workerNames = Object.fromEntries(paseoState.agents.map((agent: any) => [agent.id, agent.title]));
            const note = formatWakeMessage({ events, metadata, workerNames, maxAutoResumes: liveSettings.maxAutoResumes });
            return { events, note };
          },
        },
        deliverSteer: (input: Parameters<typeof deliverSteer>[1]) => deliverSteer(paseo, input, delivery),
      });
      if (!switched.delivered || switched.deliveryDetail) {
        log(`[factory] supervise: local failover for ${scope.id} waits (${switched.deliveryDetail ?? switched.deliveryError ?? "continuation pending"})`);
        return { action: "wait", reason: switched.deliveryBlocked ? "resume-refused" : "brief-pending" };
      }
      return { action: "failover", to: next };
    } catch (error) {
      log(`[factory] supervise: local failover for ${scope.id} deferred (${error instanceof Error ? error.message : String(error)})`);
      return { action: "wait", reason: "brief-pending" };
    }
  }
  const factoryCmd = deps.factoryCmd ?? FACTORY_CMD;
  const summary: { id: string; state: string }[] = open.map((entry: any) => ({ id: entry.id, state: entry.state }));
  let text = formatScopeTakeover({
    scopeId: scope.id,
    epoch: wsf.epoch,
    kind: next.kind,
    reason,
    openWorkers: summary,
    factoryCmd,
  });
  if (forkNote) text = `${text}\n${forkNote}`;
  const targetScope = findScope(scopes, factoryIdentity(byId.get(next.steerId)?.labels)?.scopeId ?? "");
  if (!targetScope) return { action: "none", reason: "no-target-scope" };
  const batch: EventBatch = {
    workspaceId: mainId, epoch: wsf.epoch ?? null,
    events: summary.map(({ id, state }) => ({ workerId: id, state })),
    takeover: { scopeId: scope.id, activeSlot, reason },
  };
  const outcome = await deliverSteer(paseo, {
    workspaceId: targetScope.workspaceId,
    agentId: next.steerId,
    state: paseoState,
    text,
    sendOptions: { activeTurnBehavior: "steer" },
    batch,
  }, deliveryDeps(deps));
  if (outcome.status !== "sent") {
    return { action: "wait", reason: outcome.status === "blocked" ? "resume-refused" : "brief-pending" };
  }
  return { action: "failover", to: next };
}

// ---------------------------------------------------------------------------
// Watchdog scan and timer.
// ---------------------------------------------------------------------------

interface WatchdogResult {
  ran: boolean;
  backfilled: string[];
  removed: string[];
  reconciled: { id: string; event: string }[];
  stale: string[];
  failovers: { scopeId: string; to: unknown }[];
}

/**
 * One watchdog pass over all scopes: backfill adopted workers without an
 * entry, drop entries of archived workers, reconcile restart marks that never
 * got a turn.after (CLI drain marks planned-restart, then the daemon
 * restarts), mark idle running workers stale (queued for the batched wake),
 * and run the failover check per scope. Restart reconciliation only touches
 * idle workers whose interrupt record is still the latest word, so a recovery
 * turn never flaps back to interrupted.
 */
export async function watchdogScan(paseo: any, deps: SuperviseDeps & { state?: any }): Promise<WatchdogResult> {
  const settings = await resolveSettings(deps);
  if (!settings || !settings.enabled) {
    return { ran: false, backfilled: [], removed: [], reconciled: [], stale: [], failovers: [] };
  }
  const log = logOf(deps);
  const { nowIso, nowMs } = stampsOf(deps);
  const lock = lockOf(deps);
  const paseoState = deps.state ?? ((await readPaseoState(paseo)) as any);
  const scopes = listScopes(paseoState);
  const result: WatchdogResult = { ran: true, backfilled: [], removed: [], reconciled: [], stale: [], failovers: [] };
  const drainingFlag = deps.draining;
  const bootDone = deps.bootCheckDone ?? isBootCheckDone();
  for (const scope of scopes) {
    try {
      const mainId: string = scope.workspaceId;
      let meta = await refreshWorkspaceMeta(paseo, mainId);
      const wsf = wsfOf(meta);
      if (!wsf) continue;
      let register = readWorkers(meta);
      let agentState = asRecord(meta[AGENTS_KEY]) ?? {};
      for (const worker of workerAgents(paseoState, scope.id)) {
        if (!worker || worker.archivedAt || worker.status === "closed" || worker.background === true) continue;
        if (register[worker.id]) continue;
        const live = await refreshAgent(paseo, worker.id);
        if (!live || live.archivedAt || live.status === "closed" || live.background === true) continue;
        await backfillWorker(paseo, scope, live, wsf, asRecord(agentState[worker.id]), deps);
        result.backfilled.push(worker.id);
      }
      meta = await refreshWorkspaceMeta(paseo, mainId);
      register = readWorkers(meta);
      agentState = asRecord(meta[AGENTS_KEY]) ?? {};
      const agentById = new Map<string, any>((paseoState.agents ?? []).map((agent: any) => [agent?.id, agent]));
      for (const [agentId, entry] of Object.entries(agentState)) {
        const live = agentById.get(agentId);
        if (live && isStaleOpenTurn(live, entry as any, nowMs)) {
          await updateAgentEntry({
            client: paseo,
            workspaceId: mainId,
            agentId,
            patch: (current: any) => (isStaleOpenTurn(live, current, nowMs) ? { openTurnId: null, turnStartedAt: null } : null),
            liveIds: null,
            lock,
          });
          log(`[factory] supervise: cleared stale openTurnId for ${agentId} in ${scope.id}`);
        }
      }
      for (const id of Object.keys(register)) {
        const listed = agentById.get(id) ?? null;
        const live = listed && !listed.archivedAt ? listed : await refreshAgent(paseo, id);
        if (!register[id]?.retired && live && (live.archivedAt || !isExplicitScopeWorker(live, scope.id))) {
          await removeWorker({ client: paseo, workspaceId: mainId, workerId: id, lock, retainReport: true });
          result.removed.push(id);
          delete register[id];
          if (!live.archivedAt) {
            log(`[factory] supervise: pruned non-worker ${id} from ${scope.id} worker register`);
          }
        }
      }
      for (const [id, entry] of Object.entries(register)) {
        if (!entry || typeof entry !== "object" || (entry as { retired?: boolean }).retired) continue;
        const agent = (paseoState.agents ?? []).find((item: any) => item?.id === id && !item.archivedAt);
        if (!agent) continue;
        const typed = entry as {
          state?: unknown;
          startedAt?: unknown;
          lastWakeAt?: unknown;
          pendingWake?: { state?: string; turnId?: string };
        };
        const agentEntry = asRecord(agentState[id]);
        const overdueTurn = (live: any, worker: any, agentRecord: any) => {
          if (worker?.retired || !isExplicitScopeWorker(live, scope.id) ||
              (worker?.pendingWake && worker.pendingWake.state !== "overdue")) return null;
          const turn = activeWorkerTurn(live, agentRecord);
          return turn && turn.turnId !== worker?.lastOverdueTurnId && shouldMarkStale({
            entry: worker, nowMs, staleMinutes: settings.staleMinutes, lastActiveMs: Date.parse(turn.startedAt ?? ""),
          }) ? turn.turnId : null;
        };
        const obsoleteWake = typed.pendingWake?.state === "overdue" &&
          activeWorkerTurn(agent, agentEntry)?.turnId !== typed.pendingWake.turnId;
        if (overdueTurn(agent, entry, agentEntry) || obsoleteWake) {
          const live = await refreshAgent(paseo, id);
          await updateWorkerEntry({
            client: paseo, workspaceId: mainId, workerId: id, lock,
            patch: (current: any, metadata: Record<string, any>) => {
              const turnId = overdueTurn(live, current, metadata[AGENTS_KEY]?.[id]);
              if (turnId) return { lastOverdueTurnId: turnId, pendingWake: { state: "overdue", queuedAt: nowIso, turnId } };
              if (live && current?.pendingWake?.state === "overdue" &&
                  activeWorkerTurn(live, metadata[AGENTS_KEY]?.[id])?.turnId !== current.pendingWake.turnId) {
                return { pendingWake: null };
              }
              return null;
            },
          });
        }
        const busy =
          (agent && (isBusyStatus(agent.status) || agent.activeTurn !== null && agent.activeTurn !== undefined)) ||
          liveOpenTurnOf(agent, agentEntry, nowMs) !== null;
        if ((typed.state === "running" || typed.state === "stale") && !busy) {
          const interrupted = asRecord(agentEntry?.interrupted);
          const reason = typeof interrupted?.reason === "string" ? (interrupted.reason as string) : null;
          const event = eventForRestartReason(reason ?? "");
          const at = typeof interrupted?.at === "string" ? (interrupted.at as string) : null;
          const lastEnd = typeof agentEntry?.lastTurnEndedAt === "string" ? (agentEntry.lastTurnEndedAt as string) : null;
          if (event && at && (!lastEnd || at >= lastEnd)) {
            await updateWorkerEntry({ client: paseo, workspaceId: mainId, workerId: id, event, lock });
            result.reconciled.push({ id, event });
            register[id] = { ...typed, state: "interrupted" };
            continue;
          }
        }
        if (typed.state === "running" && canMarkWorkerStale(agent, agentEntry)) {
          const lastActive = maxStampMs(
            agentEntry?.lastTurnEndedAt,
            agent?.lastUserMessageAt,
            agent?.updatedAt,
            typed.startedAt,
          );
          const stale = { entry: typed, nowMs, lastActiveMs: lastActive ?? NaN, staleMinutes: settings.staleMinutes };
          if (shouldMarkStale(stale)) {
            // Background work or an unavailable query buys one extra stale interval.
            const backgroundLimit = settings.staleMinutes * 2;
            const checkBackground = !shouldMarkStale({ ...stale, staleMinutes: backgroundLimit });
            const live = await refreshAgent(paseo, id);
            if (!canMarkWorkerStale(live, agentEntry) ||
                (checkBackground && await workerHasBackgroundWork(paseo, id) !== false)) continue;
            // Recheck the same threshold against current activity before marking stale.
            const updated = await updateWorkerEntry({
              client: paseo,
              workspaceId: mainId,
              workerId: id,
              patch: (current: any, currentMeta: Record<string, any>) => {
                const currentAgentEntry = currentMeta[AGENTS_KEY]?.[id];
                if (!canMarkWorkerStale(live, currentAgentEntry) || !shouldMarkStale({
                  entry: current, nowMs, staleMinutes: checkBackground ? settings.staleMinutes : backgroundLimit,
                  lastActiveMs: maxStampMs(currentAgentEntry?.lastTurnEndedAt, live?.lastUserMessageAt,
                    live?.updatedAt, current?.startedAt) ?? NaN,
                })) return null;
                const queued = queuePendingWake(current, { state: "stale", queuedAt: nowIso });
                return { state: "stale", pendingWake: queued.pendingWake };
              },
              lock,
            });
            if (updated?.pendingWake?.queuedAt === nowIso && updated.pendingWake.state === "stale") {
              result.stale.push(id);
              log(`[factory] supervise: queued stale worker ${id} for ${scope.id}`);
            }
          }
        }
      }
      const quiet = drainingFlag || !bootDone || isDrainMarkerActive(meta[DRAIN_METADATA_KEY], nowMs);
      if (!quiet) {
        const check = await runFailoverCheck(
          paseo,
          scope,
          { ...deps, settings, state: paseoState, scopes, nowIso, nowMs },
        );
        if (check.action === "failover") result.failovers.push({ scopeId: scope.id, to: check.to ?? null });
      }
    } catch (error) {
      log(`[factory] supervise: watchdog pass for ${scope?.id ?? "?"} failed (${error instanceof Error ? error.message : String(error)})`);
    }
  }
  return result;
}

interface SupervisionTimerDeps {
  paseo: any;
  ensureBoot?: () => void;
  retryPermissionWrites?: () => Promise<void>;
  getSettings: () => Promise<SupervisionSettings | null>;
  getConfig?: () => Promise<any>;
  getZerosub?: SuperviseDeps["getZerosub"];
  intervalMs?: number;
  lock?: SuperviseDeps["lock"];
  log?: (message: string) => void;
  delivery?: SteerDeliveryDeps;
  buildBrief?: SuperviseDeps["buildBrief"];
  finishQueuedSwitch?: SuperviseDeps["finishQueuedSwitch"];
}

/**
 * Polls delivery state without prompting quiet scopes. Stale work and
 * unanswered wakes use the independent watchdog cadence.
 */
export function startSupervisionTimer({
  paseo,
  ensureBoot,
  retryPermissionWrites,
  getSettings,
  intervalMs = 10_000,
  lock,
  log = console.log,
  delivery,
  getConfig,
  getZerosub,
  buildBrief,
  finishQueuedSwitch,
}: SupervisionTimerDeps): () => void {
  let stopped = false;
  let checking = false;
  let lastDeferred = new Map<string, string>();
  const timer = setInterval(() => {
    if (stopped || checking) return;
    checking = true;
    if (!isBootCheckDone()) ensureBoot?.();
    void (async () => {
      try {
        void retryPermissionWrites?.();
        const settings = await getSettings();
        if (await delivery?.isFactoryPaused?.() || (!settings?.enabled && !delivery)) return;
        const nowMs = Date.now();
        const deps: SuperviseDeps = {
          settings,
          nowMs,
          nowIso: new Date(nowMs).toISOString(),
          lock,
          log,
          delivery,
          ...(getConfig ? { getConfig } : {}),
          ...(getZerosub ? { getZerosub } : {}),
          ...(buildBrief ? { buildBrief } : {}),
          ...(finishQueuedSwitch ? { finishQueuedSwitch } : {}),
        };
        const deferred = new Map<string, string>();
        await flushAllScopes(paseo, {
          ...deps,
          onFlush(scopeId, result) {
            if (result.flushed || !result.reason || result.reason === "none") return;
            const reason = result.detail ?? result.reason;
            deferred.set(scopeId, reason);
            if (lastDeferred.get(scopeId) !== reason) log(`[factory] supervise: pending delivery for ${scopeId} waits (${reason})`);
          },
        });
        lastDeferred = deferred;
        if (settings?.enabled && nowMs - lastWatchdogScanMs >= settings.watchdogMinutes * 60_000) {
          lastWatchdogScanMs = nowMs;
          await watchdogScan(paseo, deps);
        }
      } catch (error) {
        log(`[factory] supervise tick failed (${error instanceof Error ? error.message : String(error)})`);
      } finally {
        checking = false;
      }
    })();
  }, intervalMs);
  if (typeof (timer as unknown as { unref?: unknown }).unref === "function") {
    (timer as unknown as { unref: () => void }).unref();
  }
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}




