import type { AgentToolContext, AgentToolDefinition } from "@getpaseo/plugin/server";
import type { ConfigLoader } from "./config.js";
import { isAdvisorSteer, providerIsSensitive } from "./core/config.mjs";
import { activeScopeHolder, resolveScopeHolders, scopeHolderAliases, steerTitleSlot } from "./core/discovery.mjs";
import { LABEL, METADATA_KEY, WORKER_CREATOR_KEY, parentOf, readPaseoAgents } from "./core/paseo.mjs";
import { continuationOrigin, continuedFromId, resolveFactoryLabels } from "./core/zerosub.mjs";
import { sameScopeId } from "./core/scope.mjs";
import { WORKERS_KEY } from "./core/supervision.mjs";
import { factoryIdentity } from "../shared/auto-checkpoint.js";

type Role = "steer" | "worker";
type Paseo = AgentToolContext["paseo"];
type Admission = { role: "steer"; slot: string | null; ownerId: null } | { role: "worker"; ownerId: string };

function steerRoleMatches(agent: any, role: NonNullable<ReturnType<typeof factoryIdentity>>, config: any) {
  return !agent.background && !parentOf(agent) && steerTitleSlot(agent.title) === role.slot &&
    !isAdvisorSteer(config, agent.labels, agent.metadata) && !isAdvisorSteer(null, null, agent.metadata);
}

function verifiedSteer(agent: any, workspace: any, role: NonNullable<ReturnType<typeof factoryIdentity>>, config: any) {
  if (agent.archivedAt || !steerRoleMatches(agent, role, config)) return false;
  const state = workspace?.metadata?.[METADATA_KEY];
  if (role.slot === state?.activeSteer && state.activeAgentId) return agent.id === state.activeAgentId;
  return agent.metadata?.[LABEL.steerRole] === "coordinator";
}

export async function readToolAdmission(paseo: Paseo, agent: any, config: any, creating = false): Promise<Admission | null> {
  if (!agent?.workspaceId || agent.archivedAt || agent.background || !config) return null;
  const continuation = continuedFromId(agent);
  const known: any[] = continuation ? await readPaseoAgents(paseo, { includeArchived: true }) : [];
  const origin = continuation ? continuationOrigin(agent, known) : null;
  if (continuation && !origin) return null;
  const labels = origin ? resolveFactoryLabels(agent, known) : agent.labels;
  const identity = factoryIdentity(labels);
  if (!identity) return null;
  const workspace = await paseo.workspaces.ref(agent.workspaceId).refresh();
  if (!workspace || ("archivedAt" in workspace && workspace.archivedAt)) return null;
  const metadata: any = workspace.metadata;
  const state = metadata?.[METADATA_KEY];
  if (!state?.main || !Number.isInteger(state.epoch)) {
    // The enrollment operation starts a Factory-created steer before binding
    // it in workspace metadata. No invocation can pass on this evidence alone.
    return creating && identity.role === "steer" && verifiedSteer(agent, workspace, identity, config) ?
      { role: "steer", slot: identity.slot, ownerId: null } : null;
  }
  const aliases = scopeHolderAliases({ ...state.scope, workspace, directory: workspace.workspaceDirectory });
  const inScope = (id: string) => [state.scope?.id, ...aliases].some((alias) => sameScopeId(alias, id));
  if (!inScope(identity.scopeId)) return null;
  if (identity.role === "steer") {
    if (!origin) return verifiedSteer(agent, workspace, identity, config) ? { role: "steer", slot: identity.slot, ownerId: null } : null;
    const original = factoryIdentity(origin.labels);
    if (original?.role !== "steer" || original.slot !== identity.slot || !inScope(original.scopeId) ||
        !steerRoleMatches(origin, original, config) || isAdvisorSteer(config, labels, agent.metadata) ||
        isAdvisorSteer(null, null, agent.metadata)) return null;
    const activeId = identity.slot === state.activeSteer ? state.activeAgentId : null;
    if (activeId ? ![agent.id, origin.id].includes(activeId) : origin.metadata?.[LABEL.steerRole] !== "coordinator") return null;
    const agents = [...known.filter(({ id }) => id !== agent.id), { ...agent, labels }];
    const { bySlot } = resolveScopeHolders({ agents, workspaceId: workspace.id, scopeId: state.scope?.id, aliases });
    const holders = bySlot.get(identity.slot) ?? [];
    const holder = identity.slot === state.activeSteer ? activeScopeHolder(holders, state) : holders.length === 1 ? holders[0] : null;
    return holder?.id === agent.id ? { role: "steer", slot: identity.slot, ownerId: null } : null;
  }
  const ownerId = parentOf(agent);
  if (!ownerId || state.workerHandover) return null;
  const worker = metadata[WORKERS_KEY]?.[agent.id];
  if (worker?.retired || worker?.epoch > state.epoch || (!worker && !(creating && agent.metadata?.[WORKER_CREATOR_KEY] === ownerId))) return null;
  const owner = (await paseo.agents.ref(ownerId).refresh())?.agent;
  if (owner?.workspaceId !== agent.workspaceId || parentOf(owner)) return null;
  let ownerSlot: string | null;
  if (continuedFromId(owner)) {
    const continued = await readToolAdmission(paseo, owner, config);
    if (continued?.role !== "steer") return null;
    ownerSlot = continued.slot;
  } else {
    const role = factoryIdentity(owner?.labels);
    if (role?.role !== "steer" || !inScope(role.scopeId) || !verifiedSteer(owner, workspace, role, config)) return null;
    ownerSlot = role.slot;
  }
  if (!ownerSlot || ownerSlot !== agent.labels[LABEL.owner]) return null;
  if (worker && worker.startedBy !== ownerSlot &&
      !(worker.epoch < state.epoch && state.activeAgentId === ownerId && state.activeSteer === ownerSlot)) return null;
  return { role: "worker", ownerId };
}

export function guardFactoryTools(tools: AgentToolDefinition[], role: Role, loader: ConfigLoader) {
  return tools.map((tool) => ({ ...tool, async execute(input: unknown, ctx: AgentToolContext) {
    async function check() {
      const { id, workspaceId } = ctx.agent;
      const [live, config] = await Promise.all([
        ctx.paseo.agents.ref(id).refresh().then((snapshot) => snapshot?.agent), loader.loadEffectiveConfig(),
      ]);
      const allowed = live?.id === id && live.workspaceId === workspaceId && await readToolAdmission(ctx.paseo, live, config);
      if (!allowed || allowed.role !== role) throw new Error("This tab has no verified Factory registration or owner.");
      if (providerIsSensitive(config, live.provider)) throw new Error("Factory tools are unavailable to a sensitive runtime.");
      return allowed.ownerId;
    }
    const owner = await check();
    const result = await tool.execute(input, ctx);
    if (role === "worker" && await check() !== owner) throw new Error("The registered worker owner changed during resume. Retry in its current scope.");
    return result;
  } }));
}
