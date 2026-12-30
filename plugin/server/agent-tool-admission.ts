import type { AgentToolContext, AgentToolDefinition } from "@getpaseo/plugin/server";
import type { ConfigLoader } from "./config.js";
import { isAdvisorSteer, providerIsSensitive } from "./core/config.mjs";
import { scopeHolderAliases, steerTitleSlot } from "./core/discovery.mjs";
import { LABEL, METADATA_KEY, WORKER_CREATOR_KEY, parentOf } from "./core/paseo.mjs";
import { sameScopeId } from "./core/scope.mjs";
import { WORKERS_KEY } from "./core/supervision.mjs";
import { factoryIdentity } from "../shared/auto-checkpoint.js";

type Role = "steer" | "worker";
type Paseo = AgentToolContext["paseo"];

function verifiedSteer(agent: any, workspace: any, role: NonNullable<ReturnType<typeof factoryIdentity>>, config: any) {
  if (agent.archivedAt || agent.background || parentOf(agent) || steerTitleSlot(agent.title) !== role.slot ||
      isAdvisorSteer(config, agent.labels, agent.metadata) || isAdvisorSteer(null, null, agent.metadata)) return false;
  const state = workspace?.metadata?.[METADATA_KEY];
  if (role.slot === state?.activeSteer && state.activeAgentId) return agent.id === state.activeAgentId;
  return agent.metadata?.[LABEL.steerRole] === "coordinator";
}

export async function readToolAdmission(paseo: Paseo, agent: any, config: any, creating = false) {
  if (!agent?.workspaceId || agent.archivedAt || agent.background || !config) return null;
  const identity = factoryIdentity(agent.labels);
  if (!identity) return null;
  const workspace = await paseo.workspaces.ref(agent.workspaceId).refresh();
  if (!workspace || ("archivedAt" in workspace && workspace.archivedAt)) return null;
  const metadata: any = workspace.metadata;
  const state = metadata?.[METADATA_KEY];
  if (!state?.main || !Number.isInteger(state.epoch)) {
    // The enrollment operation starts a Factory-created steer before binding
    // it in workspace metadata. No invocation can pass on this evidence alone.
    return creating && identity.role === "steer" && verifiedSteer(agent, workspace, identity, config) ?
      { role: identity.role, ownerId: null } : null;
  }
  const aliases = scopeHolderAliases({ ...state.scope, workspace, directory: workspace.workspaceDirectory });
  if (![state.scope?.id, ...aliases].some((id) => sameScopeId(id, identity.scopeId))) return null;
  if (identity.role === "steer") {
    return verifiedSteer(agent, workspace, identity, config) ? { role: identity.role, ownerId: null } : null;
  }
  const ownerId = parentOf(agent);
  if (!ownerId || state.workerHandover) return null;
  const worker = metadata[WORKERS_KEY]?.[agent.id];
  if (worker?.retired || (!worker && !(creating && agent.metadata?.[WORKER_CREATOR_KEY] === ownerId))) return null;
  const owner = (await paseo.agents.ref(ownerId).refresh())?.agent;
  const role = factoryIdentity(owner?.labels);
  if (owner?.workspaceId !== agent.workspaceId || role?.role !== "steer" ||
      ![state.scope?.id, ...aliases].some((id) => sameScopeId(id, role.scopeId)) ||
      role.slot !== agent.labels[LABEL.owner] || !verifiedSteer(owner, workspace, role, config)) return null;
  if (worker && worker.startedBy !== role.slot &&
      !(worker.epoch < state.epoch && state.activeAgentId === ownerId && state.activeSteer === role.slot)) return null;
  return { role: identity.role, ownerId };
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
