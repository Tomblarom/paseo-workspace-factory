import { AGENTS_KEY } from "./core/agent-state.mjs";
import { METADATA_KEY } from "./core/paseo.mjs";
import { sameScopeId } from "./core/scope.mjs";
import { readWorkers } from "./core/supervision.mjs";
import { factoryIdentity } from "../shared/auto-checkpoint.js";
import { hasActiveAgentWork } from "./agent-context.js";

export function canMarkWorkerStale(agent: any, entry: any): boolean {
  return agent?.status === "idle" && !agent.archivedAt && agent.background !== true &&
    !hasActiveAgentWork(agent, entry);
}

/** True when a live agent carries an explicit Factory worker contract for this scope. */
export function isExplicitScopeWorker(agent: any, scopeId: string | null | undefined): boolean {
  if (!agent || agent.archivedAt || agent.background === true) return false;
  const identity = factoryIdentity(agent.labels ?? null);
  if (!identity || identity.role !== "worker") return false;
  if (!scopeId) return true;
  return sameScopeId(identity.scopeId, scopeId);
}

/** Old batches can outlive a worker, its register entry or its assignment. */
export async function filterStaleWorkerEvents<T extends { workerId: string; state: string }>(
  paseo: any, metadata: any, events: readonly T[],
): Promise<T[]> {
  const workers: Record<string, any> = readWorkers(metadata);
  const scopeId = metadata?.[METADATA_KEY]?.scope?.id ?? null;
  const eligible = await Promise.all(events.map(async ({ workerId, state }) => {
    if (!workers[workerId] || (state === "stale" && workers[workerId].state !== "stale")) return false;
    const live = (await paseo.agents.ref(workerId).refresh().catch(() => null))?.agent;
    if (!isExplicitScopeWorker(live, scopeId)) return false;
    const agentEntry = metadata?.[AGENTS_KEY]?.[workerId];
    if (hasActiveAgentWork(live, agentEntry)) return false;
    return state !== "stale" || canMarkWorkerStale(live, agentEntry);
  }));
  return events.filter((_, index) => eligible[index]);
}
