// Manual /factory resume validates the preview and captures a checkpoint before delivery.
import { isDeepStrictEqual } from "node:util";
import { AGENTS_KEY } from "./core/agent-state.mjs";
import { readCleanupAction, readEffectReceipt, readSteerAction } from "./core/steer-action.mjs";
import { actionFact } from "./core/action-facts.mjs";
import { withLock, workspaceLockName } from "./core/lock.mjs";
import { LABEL, METADATA_KEY, parentOf, readPaseoState } from "./core/paseo.mjs";
import { listScopes, sameScopeId } from "./core/scope.mjs";
import { guardScope, ScopeGuardError, scopeHolder } from "./core/scope-guard.mjs";
import { lastAssistantText, parseCheckpointBlock, requireFreshPrivacy, SwitchRefused } from "./core/steer.mjs";
import { WORKERS_KEY } from "./core/supervision.mjs";
import { CLEANUP_DEFAULTS, cleanupIdentity, formatResumeMessage, type ResumeClearSettings, type SteerLimitResume } from "../shared/idle-cleanup.js";
import { decideSteerDelivery } from "./steer-routing.js";
import { deliverSteer, finishSteerDelivery, type DeliveryResult, type SteerDeliveryDeps } from "./steer-delivery.js";
import { resumeFingerprint } from "../shared/preview.js";
import { readPrivacyAdmission, steerQuotaAdmission } from "./steer-admission.js";
import { agentContextInputs, hasActiveAgentWork } from "./agent-context.js";
import { projectAgentContext } from "../shared/steer-state.js";
import { resolveZerosub } from "./zerosub-runtime.js";
import { isDrainMarkerActive, DRAIN_METADATA_KEY, type WorkerAutoResume } from "../shared/supervise.js";
import { isExplicitScopeWorker } from "./worker-wakes.js";
import { openTurnOf, type CheckpointBlock } from "../shared/auto-checkpoint.js";

const CHECKPOINT_KEY = `${METADATA_KEY}.checkpoint`;

const asLastAnswer = lastAssistantText as unknown as (payload: unknown) => string | null;
const asParseBlock = parseCheckpointBlock as (text: string | null) => CheckpointBlock | null;

interface ResumeApplyInput {
  workspaceId: string;
  agentId: string;
  fingerprint?: string;
}

interface ResumeApplyDeps extends SteerDeliveryDeps {
  getConfig?: () => Promise<unknown>;
  note?: string;
  autoWorkerTurn?: string;
  beforeDelivery?: () => Promise<void>;
  refreshWorker?: (workspaceId: string, agentId: string) => Promise<{
    to: string; delivered: boolean; deliveryError?: string | null; refreshMode: string;
  }>;
}

async function resumeRecordedDelivery(paseo: any, workspaceId: string, agentId: string, meta: any, deps: ResumeApplyDeps): Promise<ResumeApplyResult | null> {
  const action = readSteerAction(meta[AGENTS_KEY]?.[agentId]);
  if (!action || action.phase === "done" ||
      (action.phase !== "sent" && action.kind !== "fresh-delivery" && !readEffectReceipt(meta, action))) return null;
  const result = await finishSteerDelivery(paseo, { workspaceId, agentId, actionId: action.wakeId }, deps);
  return result ? { agentId, ...result } : null;
}

function resumeActionBarrier(entry: unknown, agentId: string, role: "worker" | "steer"): ResumeApplyResult | null {
  const cleanup = readCleanupAction(entry);
  if (cleanup?.uncertain) {
    return { agentId, status: "blocked", cleared: false,
      detail: `The ${cleanup.kind ?? "cleanup"} outcome for this ${role} is uncertain (${cleanup.error ?? "unknown error"}). Inspect its tab before recovery.` };
  }
  const action = readSteerAction(entry);
  if ((role === "worker" && cleanup) || (action && action.phase !== "done" && action.phase !== "staged" &&
      (action.kind === "rewind" || role === "worker"))) {
    return { agentId, status: "blocked", cleared: false,
      detail: action?.lastError ?? `An existing ${role} action needs reconciliation before resume.` };
  }
  return null;
}

type GuardedScope = { metadata: any };
type ScopeCheck = (visit?: (scope: GuardedScope, held: { verify: () => void }) => Promise<void>) => Promise<GuardedScope>;

async function autoResumeWorker(paseo: any, mainId: string, agentId: string, scopeId: string, deps: ResumeApplyDeps,
  checkScope: ScopeCheck): Promise<ResumeApplyResult> {
  const ref = paseo.agents.ref(agentId);
  const nowMs = deps.now ? Date.parse(deps.now()) : Date.now();
  const blocked: ResumeApplyResult = { agentId, status: "blocked", cleared: false, detail: "Worker auto-resume is no longer eligible." };
  const eligible = (metadata: any, agent: any, attempted = false): WorkerAutoResume | null => {
    const worker = metadata[WORKERS_KEY]?.[agentId];
    const retry = worker?.autoResume;
    const entry = metadata[AGENTS_KEY]?.[agentId];
    // The failed turn belongs to the worker across a steer handover. The
    // scope lock checks the current holder when claiming the attempt.
    if (!retry || retry.turnId !== deps.autoWorkerTurn || Boolean(retry.attempted) !== attempted || retry.notBefore > nowMs ||
        (!attempted && metadata[METADATA_KEY]?.workerHandover) || worker.state !== "interrupted" || worker.retired ||
        worker.lastFinishedTurnId !== retry.turnId || entry?.lastTurnId !== retry.turnId || entry.outcome !== "failed" ||
        !entry.interrupted || isDrainMarkerActive(metadata[DRAIN_METADATA_KEY], nowMs) ||
        agent?.id !== agentId || !isExplicitScopeWorker(agent, scopeId) || agent.archivedAt || agent.background ||
        (agent.lastUserMessageAt ?? null) !== retry.userMessageAt || hasActiveAgentWork(agent, entry, nowMs) ||
        resumeActionBarrier(entry, agentId, "worker")) return null;
    return retry;
  };
  if (!deps.buildBrief || await deps.isFactoryPaused?.()) return blocked;
  const workspace = paseo.workspaces.ref(mainId);
  const [snapshot, live] = await Promise.all([workspace.refresh(), ref.refresh()]);
  const retry = eligible(snapshot?.metadata ?? {}, live?.agent);
  if (!retry) return blocked;
  const admissionDeps = { ...deps, paseo };
  if (!(await readPrivacyAdmission(live.agent, admissionDeps, mainId)).allowed) return blocked;
  const quota = await steerQuotaAdmission(live.agent, {
    ...snapshot.metadata[AGENTS_KEY]?.[agentId], ...(retry.quotaLimit ? { quotaLimit: retry.quotaLimit } : {}),
  }, admissionDeps, snapshot.metadata[AGENTS_KEY]);
  if (!quota.allowed) return blocked;
  let claimed = false;
  await checkScope(async ({ metadata }, held) => {
    if (!isDeepStrictEqual(eligible(metadata, (await ref.refresh())?.agent), retry) || await deps.isFactoryPaused?.()) return;
    held.verify();
    // Persist the attempt before sending so uncertain delivery never replays.
    const register = metadata[WORKERS_KEY];
    await workspace.setMetadata({ [WORKERS_KEY]: { ...register, [agentId]: {
      ...register[agentId], autoResume: { ...retry, attempted: true },
    } } });
    claimed = true;
  });
  if (!claimed) return blocked;
  const placement = async () => {
    if (await deps.isFactoryPaused?.()) return null;
    const [confirmed, current] = await Promise.all([workspace.refresh(), ref.refresh()]);
    if (!eligible(confirmed?.metadata ?? {}, current?.agent, true)) return null;
    const scope = confirmed.metadata[METADATA_KEY];
    return [scope?.epoch, scope?.activeAgentId, scope?.activeSteer, parentOf(current.agent), current.agent.labels?.[LABEL.owner]];
  };
  // A handover can keep the claimed retry while changing the owner named in its brief.
  let owner = await placement();
  while (owner) {
    const brief = await deps.buildBrief(paseo, mainId, agentId);
    if (!brief) return blocked;
    const confirmed = await placement();
    if (!isDeepStrictEqual(owner, confirmed)) {
      owner = confirmed;
      continue;
    }
    await ref.send(formatResumeMessage(brief), { messageId: retry.messageId, activeTurnBehavior: "queue" });
    return { agentId, status: "sent", cleared: false, detail: "Worker automatically resumed after a transient failure." };
  }
  return blocked;
}

async function applyWorkerResume(paseo: any, mainId: string, agentId: string, scopeId: string, deps: ResumeApplyDeps,
  lock: NonNullable<ResumeApplyDeps["lock"]>, checkScope: ScopeCheck): Promise<ResumeApplyResult> {
  return lock(`worker-resume-${agentId}`, async () => {
    if (deps.autoWorkerTurn) return autoResumeWorker(paseo, mainId, agentId, scopeId, deps, checkScope);
    const ref = paseo.agents.ref(agentId);
    const [workspace, snapshot, cleanup, routes] = await Promise.all([
      paseo.workspaces.ref(mainId).refresh(), ref.refresh(), deps.getCleanupSettings?.(), resolveZerosub(deps),
    ]);
    const agent = snapshot?.agent;
    const meta = workspace?.metadata ?? {};
    const scope = asRecord(meta[METADATA_KEY]);
    if (!scope) throw new Error("The worker scope is no longer active.");
    const identity = cleanupIdentity(agent?.labels);
    const entry = asRecord(meta[AGENTS_KEY]?.[agentId]);
    const worker = meta[WORKERS_KEY]?.[agentId];

    const partial = worker?.state === "partial";
    const action = readSteerAction(entry);
    const pendingFresh = action?.kind === "fresh-delivery" && action.phase !== "done";
    if (identity?.role !== "worker" || !sameScopeId(identity.scopeId, scopeId) || agent.archivedAt || agent.background === true || (!entry?.interrupted && worker?.state !== "interrupted" && !partial && !pendingFresh)) {
      throw new Error("/factory resume is available for steers and workers with interrupted or partial work.");
    }
    if (hasActiveAgentWork(agent, entry) || (partial && openTurnOf(entry))) {
      return { agentId, status: "blocked", cleared: false, detail: "The worker is busy. Try again after the current operation." };
    }
    const recorded = await resumeRecordedDelivery(paseo, mainId, agentId, meta, { ...deps, lock });
    if (recorded) return recorded;
    const barrier = resumeActionBarrier(entry, agentId, "worker");
    if (barrier) return barrier;
    const context = agentContextInputs(agent, entry, cleanup ?? CLEANUP_DEFAULTS, routes, deps.now ? Date.parse(deps.now()) : Date.now());
    const { warmth, large } = projectAgentContext(context);
    const replacementMessageId = !context.lastTurnEndedAt && typeof entry?.workerResumeMessageId === "string" ? entry.workerResumeMessageId : null;
    const alreadyRenewed = context.cleanedAfter || replacementMessageId !== null;
    const receipt = readSteerAction(entry);
    if (replacementMessageId && receipt?.kind === "fresh-delivery" && receipt.phase === "done" && receipt.wakeId === replacementMessageId) {
      return { agentId, status: "sent", cleared: false, renewed: true, detail: "The renewed worker already received its brief." };
    }
    if (!partial && alreadyRenewed && asRecord(actionFact(entry, "refreshed"))?.briefMessageId) {
      return { agentId, status: "sent", cleared: false, renewed: true, detail: "The renewed worker already received its brief." };
    }
    const interruptedAt = asRecord(entry?.interrupted)?.at;
    const lastEnd = context.lastTurnEndedAt;
    // The turn hook can journal an interruption before supervision updates the register.
    const interruptedMs = typeof interruptedAt === "string" ? Date.parse(interruptedAt) : NaN;
    const currentInterruption = Number.isFinite(interruptedMs) && (!lastEnd || interruptedMs >= Date.parse(lastEnd));
    const wake = worker?.pendingWake;
    const partialWakeAt = wake?.state === "partial" ? wake.queuedAt : null;
    const at = partial
      ? (currentInterruption ? interruptedAt : null) ?? entry?.lastTurnId ?? lastEnd ?? partialWakeAt
      : interruptedAt ?? wake?.queuedAt ?? lastEnd;
    const missingPartialEvidence: ResumeApplyResult = {
      agentId, status: "blocked", cleared: false, detail: "The partial worker checkpoint is unavailable or changed during resume.",
    };
    const recheckPartial = async () => {
      try {
        const [{ metadata }, live] = await Promise.all([checkScope(), ref.refresh()]);
        const latestWorker = metadata?.[WORKERS_KEY]?.[agentId];
        const latestEntry = metadata?.[AGENTS_KEY]?.[agentId];
        const liveIdentity = cleanupIdentity(live?.agent?.labels);
        return metadata?.[METADATA_KEY]?.epoch === scope.epoch &&
          latestWorker?.state === "partial" && latestWorker.task === worker.task &&
          latestWorker.startedBy === worker.startedBy && latestWorker.epoch === worker.epoch &&
          latestWorker.startedAt === worker.startedAt &&
          (!partialWakeAt || at !== partialWakeAt || isDeepStrictEqual(latestWorker.pendingWake, wake)) &&
          latestEntry?.lastTurnId === entry?.lastTurnId && latestEntry?.lastTurnEndedAt === entry?.lastTurnEndedAt &&
          latestEntry?.noteAt === entry?.noteAt && latestEntry?.note === entry?.note &&
          isDeepStrictEqual(latestEntry?.interrupted, entry?.interrupted) &&
          !resumeActionBarrier(latestEntry, agentId, "worker") &&
          liveIdentity?.role === "worker" && sameScopeId(liveIdentity.scopeId, scopeId) &&
          !live.agent.archivedAt && !live.agent.background && !openTurnOf(latestEntry) &&
          !hasActiveAgentWork(live.agent, latestEntry);
      } catch (error) {
        if (error instanceof ScopeGuardError) return false;
        throw error;
      }
    };
    if (partial && !replacementMessageId && (typeof at !== "string" || !at)) return missingPartialEvidence;
    const mode = decideSteerDelivery({ warmth: warmth.warmth, large, recovery: true, settings: null, keepChatHistory: false });
    if (!alreadyRenewed && mode !== "send") {
      if (partial && !await recheckPartial()) return missingPartialEvidence;
      if (!deps.refreshWorker) throw new Error("Worker context renewal is unavailable. Use fresh --worker for this worker.");
      const refreshed = await deps.refreshWorker(mainId, agentId);
      return {
        agentId: refreshed.to,
        status: refreshed.delivered ? "sent" : "blocked",
        cleared: false,
        renewed: true,
        detail: refreshed.delivered
          ? refreshed.refreshMode === "rewind" ? "Worker context rewound and resume brief sent." : `Resume brief sent to replacement worker ${refreshed.to}.`
          : `Resume brief needs delivery in worker ${refreshed.to}${refreshed.deliveryError ? ` (${refreshed.deliveryError})` : ""}. Run /factory resume in that tab to retry.`,
      };
    }
    const brief = await deps.buildBrief?.(paseo, mainId, agentId);
    if (!brief) throw new Error("No worker resume brief is available.");
    const messageId = replacementMessageId ?? (typeof at === "string" ? `wsf-worker-resume-${agentId}-${at}` : null);
    try {
      await requireFreshPrivacy({ client: paseo, workspaceId: mainId, scopeId, epoch: scope.epoch, agentId,
        admitTarget: (agent: any) => readPrivacyAdmission(agent, { ...deps, paseo }, mainId),
      });
    } catch (error) {
      if (error instanceof SwitchRefused) return { agentId, status: "blocked", cleared: false, detail: error.message };
      throw error;
    }
    if (partial && !await recheckPartial()) return missingPartialEvidence;
    if (messageId) await ref.send(formatResumeMessage(brief), { messageId });
    else await ref.send(formatResumeMessage(brief));
    return { agentId, status: "sent", cleared: false, detail: "Worker resume brief sent." };
  });
}

/**
 * Continues the steer in control once its provider limit has reset. Quota
 * admission holds the brief until then. The turn id makes the send idempotent.
 */
export async function resumeSteerAfterLimit(paseo: any, scope: any, agentId: string | null, metadata: any, deps: ResumeApplyDeps): Promise<DeliveryResult | null> {
  const state = metadata?.[METADATA_KEY];
  if (!agentId) return null;
  const entry = metadata?.[AGENTS_KEY]?.[agentId];
  const retry = entry?.limitResume as SteerLimitResume | null | undefined;
  const nowMs = deps.now ? Date.parse(deps.now()) : Date.now();
  if (!retry || entry.needsResume?.reason !== "limit" || entry.lastTurnId !== retry.turnId || retry.notBefore > nowMs ||
      state.queuedSwitch || !deps.buildBrief) return null;
  const agent = (await paseo.agents.ref(agentId).refresh())?.agent;
  const identity = cleanupIdentity(agent?.labels);
  if (identity?.role !== "steer" || !sameScopeId(identity.scopeId, scope.id) || agent.archivedAt || agent.background ||
      hasActiveAgentWork(agent, entry) || resumeActionBarrier(entry, agentId, "steer") ||
      !(await steerQuotaAdmission(agent, entry, { ...deps, paseo }, metadata[AGENTS_KEY])).allowed) return null;
  const brief = await deps.buildBrief(paseo, scope.workspaceId, agentId);
  if (!brief) return null;
  return deliverSteer(paseo, {
    workspaceId: scope.workspaceId, agentId, epoch: state.epoch,
    actionId: `wsf-steer-limit-resume-${agentId}-${retry.turnId}`,
    text: formatResumeMessage(brief),
  }, deps);
}

interface ResumeApplyResult extends DeliveryResult {
  agentId: string;
}

/** Reads the resume settings document; null fails open to the defaults. */
export async function readResumeSettings(handle: {
  read: () => Promise<{ status: string; values?: unknown }>;
}): Promise<ResumeClearSettings | null> {
  try {
    const state = await handle.read();
    if (state.status !== "ready") return null;
    return state.values as ResumeClearSettings;
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function checkpointStamp(checkpoint: Record<string, unknown> | null): string | null {
  const stamped = checkpoint?.capturedAt ?? checkpoint?.updatedAt;
  return typeof stamped === "string" && stamped ? stamped : null;
}

/**
 * True when the CHECKPOINT block from the last answer should replace the scope
 * checkpoint: it is valid, and the scope checkpoint is missing, unstamped, of
 * unknown recency, or older than the last turn end.
 */
export function shouldSaveResumeCheckpoint(args: {
  block: { task: string } | null;
  checkpoint: Record<string, unknown> | null;
  lastTurnEndedAt: unknown;
}): boolean {
  if (!args.block || typeof args.block.task !== "string" || args.block.task.trim() === "") {
    return false;
  }
  const task = args.checkpoint?.task;
  if (typeof task !== "string" || task.trim() === "") return true;
  const stamped = checkpointStamp(args.checkpoint);
  if (!stamped) return true;
  const stampMs = Date.parse(stamped);
  if (!Number.isFinite(stampMs)) return true;
  const lastEnd =
    typeof args.lastTurnEndedAt === "string" ? Date.parse(args.lastTurnEndedAt) : NaN;
  if (!Number.isFinite(lastEnd)) return true;
  return lastEnd >= stampMs;
}

async function saveResumeCheckpoint(
  paseo: any,
  mainId: string,
  agentId: string,
  epoch: unknown,
  slot: string | null,
  scopeId: string,
  config: unknown,
  block: CheckpointBlock,
  lock: (name: string, fn: (held: { verify: () => void }) => Promise<any>) => Promise<any>,
): Promise<boolean> {
  return lock(workspaceLockName(mainId), async (held: { verify: () => void }) => {
    const { state: freshWsf } = await (guardScope as any)({ client: paseo, held, workspaceId: mainId, scopeId, epoch, agentId, config });
    if (freshWsf.activeSteer !== slot) return false;
    const at = new Date().toISOString();
    held.verify();
    await paseo.workspaces.ref(mainId).setMetadata({
      [CHECKPOINT_KEY]: {
        task: block.task.trim(),
        tests: block.tests,
        blockers: block.blockers,
        next: block.next,
        ...(block.status ? { status: block.status } : {}),
        epoch: freshWsf.epoch ?? null,
        updatedAt: at,
        source: "resume",
        agentId,
        turnId: null,
        capturedAt: at,
        interrupted: null,
      },
    });
    return true;
  });
}

export async function applyResume(
  paseo: any,
  input: ResumeApplyInput,
  deps: ResumeApplyDeps = {},
): Promise<ResumeApplyResult> {
  const lock = deps.lock ?? (withLock as unknown as ResumeApplyDeps["lock"] as NonNullable<ResumeApplyDeps["lock"]>);
  const agentId = input.agentId.trim();
  const state: any = await readPaseoState(paseo);
  const agent: any = (state.agents ?? []).find((a: any) => a?.id === agentId) ?? null;
  if (!agent) throw new Error(`Unknown agent ${JSON.stringify(agentId)}`);
  const identity = cleanupIdentity(agent.labels ?? null);
  if (!identity) {
    throw new Error(
      `/factory resume is available for steers and workers with interrupted or partial work; ${agentId} is outside that scope.`,
    );
  }
  if (agent.status === "running" || agent.status === "initializing") {
    throw new Error(
      `${identity.role === "steer" ? "Steer" : "Worker"} ${agentId} is running; try again after the turn ends (or stop it first, then resume).`,
    );
  }
  const scope: any = listScopes(state).find((s: any) => sameScopeId(s.id, identity.scopeId)) ?? null;
  if (!scope) throw new Error(`Agent ${agentId} has no live factory scope`);
  const mainId: string = scope.workspaceId;
  if (input.workspaceId !== mainId) throw new Error("The requested workspace does not match the agent's factory scope.");
  const meta = scope.workspace?.metadata ?? {};
  const wsf = asRecord(meta[METADATA_KEY]);
  if (!wsf) throw new Error(`Workspace ${mainId} has no scope state`);
  const config = deps.getConfig ? await deps.getConfig() : null;
  const checkpoint =
    asRecord(meta[CHECKPOINT_KEY]);
  if (typeof input.fingerprint === "string" && input.fingerprint) {
    const sessionId =
      typeof agent?.persistence?.sessionId === "string" ? agent.persistence.sessionId : null;
    const current = resumeFingerprint({
      agentId,
      status: typeof agent.status === "string" ? agent.status : null,
      sessionId,
      checkpointAt: checkpointStamp(checkpoint),
    });
    if (current !== input.fingerprint) {
      throw new Error(
        "Something changed since the resume preview (steer state or checkpoint). Run /factory resume again and confirm the new preview.",
      );
    }
  }
  const activeHolder = (scopeHolder as any)({ agents: state.agents, workspaceId: mainId, scopeId: identity.scopeId, slot: wsf.activeSteer, state: wsf });
  const checkScope: ScopeCheck = (visit) => lock(workspaceLockName(mainId), async (held) => {
    const checked = await (guardScope as any)({ client: paseo, held, workspaceId: mainId, scopeId: identity.scopeId, epoch: wsf.epoch, agentId: activeHolder.id, config });
    await visit?.(checked, held);
    return checked;
  });
  if (deps.autoWorkerTurn && identity.role !== "worker") {
    return { agentId, status: "blocked", cleared: false, detail: "Automatic resume only applies to workers." };
  }
  const { metadata: guardedMeta } = await checkScope();
  if (identity.role === "worker") return applyWorkerResume(paseo, mainId, agentId, identity.scopeId, deps, lock, checkScope);
  const entry = asRecord(guardedMeta[AGENTS_KEY]?.[agentId]);
  const recorded = await resumeRecordedDelivery(paseo, mainId, agentId, guardedMeta, { ...deps, lock });
  if (recorded) return recorded;
  const liveAgent = (await paseo.agents.ref(agentId).refresh())?.agent;
  if (!liveAgent || liveAgent.archivedAt) return { agentId, status: "blocked", cleared: false, detail: "The steer is unavailable." };
  const privacy = await readPrivacyAdmission(liveAgent, { ...deps, paseo }, mainId);
  if (!privacy.allowed) return { agentId, status: "blocked", cleared: false, detail: `Resume refused: ${privacy.reason}.` };
  const barrier = resumeActionBarrier(entry, agentId, "steer");
  if (barrier) return barrier;
  const cleanup = readCleanupAction(entry);
  if (cleanup) {
    const record = asRecord(cleanup);
    return {
      agentId,
      status: "pending",
      cleared: record?.kind === "clear",
      detail: "Resume is already running for this steer; the brief arrives in the timeline after the clear.",
    };
  }
  let block: CheckpointBlock | null = null;
  try {
    const page: any = await paseo.agents.ref(agentId).timeline.refetch({
      direction: "tail",
      limit: 20,
    });
    block = asParseBlock(asLastAnswer(page));
  } catch {
    block = null;
  }
  let checkpointSaved = false;
  if (block && identity.slot === wsf.activeSteer && shouldSaveResumeCheckpoint({ block, checkpoint, lastTurnEndedAt: entry?.lastTurnEndedAt })) {
    if (activeHolder.id === agentId) checkpointSaved = await saveResumeCheckpoint(paseo, mainId, agentId, wsf.epoch, identity.slot, identity.scopeId, config, block, lock);
  }
  await deps.beforeDelivery?.();
  const applied = await deliverSteer(paseo, {
    workspaceId: mainId,
    agentId,
    text: deps.note,
    manual: true,
    state,
  }, deps);
  return {
    ...applied,
    agentId,
    detail: checkpointSaved ? `Checkpoint saved. ${applied.detail}` : applied.detail,
  };
}
