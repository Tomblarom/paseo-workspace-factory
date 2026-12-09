// Scope authority is checked against a fresh observation while the workspace
// lock is held. This is a cooperative generation fence, not authentication.
import { activeScopeHolder, resolveScopeHolders, scopeHolderAliases } from './discovery.mjs';
import { LABEL, METADATA_KEY, parentOf, readPaseoAgents } from './paseo.mjs';
import { sameScopeId } from './scope.mjs';
import { isAdvisorSteer } from './config.mjs';
import { continuedFromId } from './zerosub.mjs';

export class ScopeGuardError extends Error {}

/**
 * Resolve the one live holder of a slot with the same continuation and title
 * rules as discovery: the tab titled "Steer <slot>" is the holder; two such
 * tabs require an explicit selection by id or an explicit binding for this epoch.
 */
export function scopeHolder({ agents, workspaceId, scopeId, slot, switches = [], excludeIds = [], aliases = /** @type {string[]} */ ([]), allowVacant = false, agentId = null, state = /** @type {any} */ (null) }) {
  const { bySlot } = resolveScopeHolders({ agents, workspaceId, scopeId, switches, excludeIds, aliases });
  const holders = bySlot.get(slot) ?? [];
  if (allowVacant && holders.length === 0) return null;
  const holder = agentId ? holders.find(({ id }) => id === agentId) : activeScopeHolder(holders, state);
  if (!holder) {
    throw new ScopeGuardError(`Target scope ${scopeId} Steer ${slot}: expected agent ${agentId ?? 'one active holder'}, found ${holders.length} (${holders.map(({ id }) => id).join(', ') || 'vacant'})`);
  }
  if (holder.status === 'error' && (agents ?? []).some((agent) => !agent.archivedAt && continuedFromId(agent) === holder.id && agent.workspaceId === holder.workspaceId && !parentOf(agent))) {
    throw new ScopeGuardError('Errored steer has a continuation and cannot resume scope authority');
  }
  return holder;
}

/** Call only inside the matching workspace lock; verify the lock again immediately before writing. */
export async function guardScope({ client, held, workspaceId, scopeId, epoch, agentId, slot = null, switches = [], excludeIds = [], aliases = [], config = null, expectVacant = false, repairFromIds = null }) {
  if (!workspaceId || !scopeId || !Number.isInteger(epoch) || (repairFromIds ? !slot : expectVacant ? agentId : !agentId)) {
    throw new ScopeGuardError(`Cannot verify scope ${scopeId ?? '?'} in workspace ${workspaceId ?? '?'} at epoch ${epoch ?? '?'} (expected holder ${agentId ?? (expectVacant ? 'vacant' : 'unspecified')})`);
  }
  const workspace = await client.workspaces.ref(workspaceId).refresh();
  const metadata = workspace?.metadata ?? {};
  const state = metadata[METADATA_KEY];
  if (!state || state.epoch !== epoch || ((slot || expectVacant) && (state.activeSteer ?? null) !== slot) || (state.scope?.id && !sameScopeId(state.scope.id, scopeId))) {
    throw new ScopeGuardError(`Scope state changed since discovery for target ${scopeId}: expected Steer ${slot ?? '?'} agent ${agentId ?? 'vacant'} at epoch ${epoch}, found scope ${state?.scope?.id ?? '?'} Steer ${state?.activeSteer ?? '?'} agent ${state?.activeAgentId ?? 'unbound'} at epoch ${state?.epoch ?? '?'}; repeat the operation`);
  }
  const agents = await readPaseoAgents(client);
  const scope = { agents, workspaceId, scopeId, switches, excludeIds, aliases: [
    ...aliases, ...scopeHolderAliases({ ...state.scope, workspace, directory: workspace?.workspaceDirectory }),
  ] };
  let holder;
  if (repairFromIds) {
    const { bySlot } = resolveScopeHolders(scope);
    const contenders = bySlot.get(slot) ?? [];
    const ids = contenders.map(({ id }) => id).sort();
    if (ids.length !== repairFromIds.length || ids.some((id, i) => id !== repairFromIds[i])) {
      throw new ScopeGuardError(`Steer ${slot} candidates changed (expected ${repairFromIds.join(', ')}, found ${ids.join(', ') || 'vacant'})`);
    }
    holder = contenders.find(({ id }) => id === state.activeAgentId) ?? null;
  } else {
    try {
      holder = scopeHolder({ ...scope, slot: state.activeSteer, allowVacant: true, state });
    } catch (error) {
      if (!(error instanceof ScopeGuardError)) throw error;
      throw new ScopeGuardError(`Scope ${scopeId} expected holder ${agentId ?? 'vacant'}: ${error.message}`, { cause: error });
    }
  }
  if (holder && isAdvisorSteer(config, holder.labels, holder.metadata)) throw new ScopeGuardError('An advisor steer cannot hold scope authority');
  if ((holder?.id ?? null) !== (agentId ?? null)) throw new ScopeGuardError(`Active steer changed since discovery for ${scopeId} Steer ${state.activeSteer} (expected ${agentId ?? 'vacant'}, found ${holder?.id ?? 'vacant'}); repeat the operation`);
  held.verify();
  return { metadata, state, holder, agents };
}

/** Discovery verifies legacy repo aliases before selecting these labelled members. */
export function discoveryScopeAliases(discovery) {
  if (discovery?.steers?.aliases) return discovery.steers.aliases;
  return [...new Set([...scopeHolderAliases(discovery?.scope), ...(discovery?.steers?.labelled ?? []).flatMap((agent) => [agent.labels?.[LABEL.scope], agent.labels?.[LABEL.repo]])].filter(Boolean))];
}
