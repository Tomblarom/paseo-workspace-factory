import { AGENTS_KEY } from "./core/agent-state.mjs";
import { METADATA_KEY } from "./core/paseo.mjs";
import { sameScopeId } from "./core/scope.mjs";
import { readWorkers } from "./core/supervision.mjs";
import { factoryIdentity, openTurnOf } from "../shared/auto-checkpoint.js";
import { hasActiveAgentWork } from "./agent-context.js";

export function canMarkWorkerStale(agent: any, entry: any): boolean {
  return agent?.status === "idle" && !agent.archivedAt && agent.background !== true &&
    !hasActiveAgentWork(agent, entry);
}

export async function workerHasBackgroundWork(paseo: any, agentId: string): Promise<boolean | null> {
  try {
    const work = await paseo.agents.ref(agentId).backgroundWork?.list({ timeout: 2_000 });
    return Array.isArray(work) && work.length > 0;
  } catch {
    return null;
  }
}

export function activeWorkerTurn(agent: any, entry: any): { turnId: string; startedAt: string | null } | null {
  if (agent?.status === "closed" || agent?.status === "error") return null;
  if (!agent?.activeTurn && agent?.status !== "running") return null;
  const recordedId = openTurnOf(entry);
  const turnId = agent.activeTurn?.turnId ?? recordedId;
  if (!turnId) return null;
  return { turnId, startedAt: agent.activeTurn?.startedAt ?? (recordedId === turnId ? entry?.turnStartedAt : null) };
}

/** True when a live agent carries an explicit Factory worker contract for this scope. */
export function isExplicitScopeWorker(agent: any, scopeId: string | null | undefined): boolean {
  if (!agent || agent.archivedAt || agent.background === true) return false;
  const identity = factoryIdentity(agent.labels ?? null);
  if (!identity || identity.role !== "worker") return false;
  if (!scopeId) return true;
  return sameScopeId(identity.scopeId, scopeId);
}

export interface WakeEvent {
  workerId: string;
  state: string;
  queuedAt?: string | null;
  turnId?: string | null;
  digest?: string;
  missingCheckpoint?: boolean;
  alertId?: string;
  blockers?: string;
}

const FOLLOW_UP_DEBOUNCE_MS = 2_000;

/** Old batches can outlive a worker, its register entry or its assignment. */
export async function filterStaleWorkerEvents<T extends WakeEvent>(
  paseo: any, metadata: any, events: readonly T[], flushAtMs?: number,
): Promise<T[]> {
  const workers: Record<string, any> = readWorkers(metadata);
  const scopeId = metadata?.[METADATA_KEY]?.scope?.id ?? null;
  const eligible = await Promise.all(events.map(async ({ workerId, state, queuedAt, turnId, digest, missingCheckpoint, alertId }) => {
    const worker = workers[workerId];
    if (alertId) {
      const alert = worker?.alerts?.[alertId];
      return Boolean(alert && !alert.deliveredAt && alert.queuedAt === queuedAt);
    }
    if (!worker || worker.retired || (state === "stale" && worker.state !== "stale")) return false;
    if (missingCheckpoint && worker.missingCheckpointReminded) return false;
    if (digest && (worker.pendingWake?.digest !== digest || worker.pendingWake?.queuedAt !== queuedAt ||
        worker.reportedDigests?.includes(digest))) return false;
    if (!digest && queuedAt && Date.parse(worker.followUpAt ?? "") >= Date.parse(queuedAt)) return false;
    const live = (await paseo.agents.ref(workerId).refresh().catch(() => null))?.agent;
    if (!isExplicitScopeWorker(live, scopeId)) return false;
    const agentEntry = metadata?.[AGENTS_KEY]?.[workerId];
    if (state === "overdue") {
      return !!turnId && worker.state === "running" && worker.pendingWake?.state === state &&
        worker.pendingWake.queuedAt === queuedAt && worker.pendingWake.turnId === turnId &&
        activeWorkerTurn(live, agentEntry)?.turnId === turnId;
    }
    if (hasActiveAgentWork(live, agentEntry, flushAtMs)) return false;
    if (flushAtMs !== undefined) {
      const queuedMs = Date.parse(queuedAt ?? "");
      const messageMs = Date.parse(live.lastUserMessageAt ?? "");
      const followUpMs = Date.parse(worker.followUpAt ?? "");
      const recentMessage = messageMs >= queuedMs ? messageMs : -Infinity;
      const recentFollowUp = followUpMs >= queuedMs ? followUpMs : -Infinity;
      const activity = Math.max(recentMessage, recentFollowUp);
      if (flushAtMs < activity + FOLLOW_UP_DEBOUNCE_MS) return false;
    }
    return state !== "stale" || canMarkWorkerStale(live, agentEntry);
  }));
  return events.filter((_, index) => eligible[index]);
}
