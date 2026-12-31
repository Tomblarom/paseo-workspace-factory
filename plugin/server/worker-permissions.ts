import type { AgentPermissionRequest } from "@getpaseo/plugin";
import type { PluginHookPayload, PluginHookResult } from "@getpaseo/plugin/server";
import { factoryIdentity } from "../shared/auto-checkpoint.js";
import { METADATA_KEY, readPaseoAgents, readPaseoWorkspaces } from "./core/paseo.mjs";
import { listScopes, sameScopeId } from "./core/scope.mjs";
import { continuedFromId, resolveFactoryLabels } from "./core/zerosub.mjs";
import { closedAlert, readWorkers, updateWorkerEntry } from "./core/supervision.mjs";

type Permission = PluginHookPayload<"agent.permission.before">;
type Agent = {
  id: string;
  workspaceId: string | null;
  labels?: Record<string, string>;
  title?: string | null;
  archivedAt?: string | null;
  pendingPermissions?: AgentPermissionRequest[];
};
type Lock = (name: string, fn: (held: { verify: () => void }) => Promise<any>) => Promise<any>;
type AlertContext = { lock: Lock; nowIso: string; log: (message: string) => void };
type Worker = {
  state?: string;
  retired?: boolean;
  reportExcerpt?: string;
  alerts?: Record<string, {
    kind: string; queuedAt: string; text?: string; pending?: boolean; deliveredAt?: string;
  }>;
};
type Metadata = Record<string, { epoch?: number; scope?: { id?: string } } | undefined>;

const updateWorker = updateWorkerEntry as unknown as (args: {
  client: any; workspaceId: string; workerId: string; lock: Lock;
  patch: (entry: Worker | null, metadata: Metadata) => Partial<Worker> & Record<string, unknown> | null;
}) => Promise<Worker | null>;

const DENIAL = "Factory workers cannot ask the user. Decide within the assignment, or end the turn with the question as a steer: blocker.";
const deny = { type: "deny", message: DENIAL } as const;
const alertKey = (request: AgentPermissionRequest) => `permission:${request.id}`;

async function within<T>(action: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([action, new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

/** Fetch only the requesting agent and any continuation ancestors. */
async function permissionAgent(paseo: any, agent: Agent, known: ReadonlyMap<string, Agent> = new Map()): Promise<Agent> {
  if (factoryIdentity(agent.labels) || !continuedFromId(agent)) return agent;
  const chain = [agent];
  const seen = new Set([agent.id]);
  let origin = continuedFromId(agent);
  while (origin && !seen.has(origin)) {
    seen.add(origin);
    const parent: Agent | undefined = known.get(origin) ?? (await paseo?.agents.ref(origin).refresh())?.agent;
    if (!parent || parent.workspaceId !== agent.workspaceId) break;
    chain.push(parent);
    origin = continuedFromId(parent);
  }
  return { ...agent, labels: resolveFactoryLabels(agent, chain) ?? agent.labels };
}

const workerIdentity = (agent: Agent) => {
  const identity = factoryIdentity(agent.labels);
  return identity?.role === "worker" ? identity : null;
};

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function requestAlert(request: AgentPermissionRequest, nowIso: string, pending = false) {
  const raw = request.input?.questions;
  const questions = request.kind === "question" && Array.isArray(raw) ? raw.flatMap((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const question = text(item.question) || text(item.prompt) || text(item.title);
    if (!question) return [];
    const options = Array.isArray(item.options) ? item.options.flatMap((option: unknown) => {
      const row = option && typeof option === "object" && !Array.isArray(option) ? option : null;
      const label = text(row && "label" in row ? row.label : null) || text(option);
      const description = text(row && "description" in row ? row.description : null);
      return label ? [{ label, ...(description ? { description } : {}) }] : [];
    }) : [];
    return [{ text: question, options }];
  }) : [];
  const input = questions.length ? null : request.detail ?? request.input;
  const details = [request.name, request.title, request.description, input ? JSON.stringify(input) : null]
    .filter((value): value is string => Boolean(value));
  return { kind: request.kind, requestId: request.id, text: [...new Set(details)].join("\n").slice(0, 4_000),
    questions, queuedAt: nowIso, pending };
}

async function storeRequest(paseo: any, workspaceId: string, agent: Agent, request: AgentPermissionRequest,
  ctx: AlertContext, pending = false) {
  const identity = workerIdentity(agent);
  const alertId = alertKey(request);
  if (!identity) return null;
  const entry = await updateWorker({
    client: paseo, workspaceId, workerId: agent.id, lock: ctx.lock,
    patch: (worker, metadata) => {
      const state = metadata[METADATA_KEY];
      if (!state || (state.scope?.id && !sameScopeId(state.scope.id, identity.scopeId))) return null;
      const existing = worker?.alerts?.[alertId];
      const alert = existing
        ? (pending === existing.pending ? existing : { ...existing, pending })
        : requestAlert(request, ctx.nowIso, pending);
      if (alert === existing) return null;
      return { ...(worker ? {} : { task: agent.title ?? "", epoch: state.epoch }),
        alerts: { ...worker?.alerts, [alertId]: alert } };
    },
  });
  return entry?.alerts?.[alertId] ?? null;
}

export function createWorkerPermissionHook(paseo: any, options: {
  lock: Lock; now?: () => string; log?: (message: string) => void; lookupMs?: number; writeMs?: number;
}) {
  const opened = new Map<string, Agent>();
  const writes = new Map<string, Promise<void>>();
  const queued = new Map<string, { agent: Agent; request: AgentPermissionRequest }>();
  const log = options.log ?? console.warn;
  const now = options.now ?? (() => new Date().toISOString());

  async function scopeWorkspace(agent: Agent, scopeId: string): Promise<string | undefined> {
    const local = agent.workspaceId && (await paseo.workspaces.ref(agent.workspaceId).refresh())?.metadata?.[METADATA_KEY];
    return local?.scope?.id && sameScopeId(local.scope.id, scopeId)
      ? agent.workspaceId!
      : listScopes({ agents: await readPaseoAgents(paseo), workspaces: await readPaseoWorkspaces(paseo) }).find((scope: any) => sameScopeId(scope.id, scopeId))?.workspaceId;
  }

  function persist(key: string) {
    const current = writes.get(key);
    if (current) return current;
    const item = queued.get(key);
    if (!item) return Promise.resolve();
    const write = (async () => {
      const { agent, request } = item;
      const identity = workerIdentity(agent);
      if (!identity) return;
      const workspaceId = await scopeWorkspace(agent, identity.scopeId);
      if (!workspaceId || !await storeRequest(paseo, workspaceId, agent, request, { lock: options.lock, nowIso: now(), log })) {
        throw new Error("worker scope register unavailable");
      }
      queued.delete(key);
    })().catch(() => {
      log(`[factory] Worker permission ${item.request.id} for ${item.agent.id} still needs a register write; queued for retry.`);
    }).finally(() => writes.delete(key));
    writes.set(key, write);
    return write;
  }

  return {
    observeOpen(request: { agentId: string; workspaceId: string | null; labels: Readonly<Record<string, string>>; title: string | null }) {
      if (factoryIdentity(request.labels) || continuedFromId(request)) {
        opened.set(request.agentId, { id: request.agentId, workspaceId: request.workspaceId, labels: request.labels, title: request.title });
      } else {
        opened.delete(request.agentId);
      }
    },
    forget(agentId: string) { opened.delete(agentId); },
    /** An approval answered before the wake went out needs no steer. Questions are always delivered. */
    async after({ agent, requestId }: PluginHookPayload<"agent.permission.after">): Promise<void> {
      const worker = opened.get(agent.id);
      const identity = worker && workerIdentity(worker);
      if (!worker || !identity) return;
      const key = JSON.stringify([agent.id, requestId]);
      if (queued.get(key)?.request.kind === "question") return;
      await writes.get(key);
      queued.delete(key);
      try {
        const workspaceId = await scopeWorkspace(worker, identity.scopeId);
        if (!workspaceId) return;
        await updateWorker({
          client: paseo, workspaceId, workerId: agent.id, lock: options.lock,
          patch: (entry) => {
            const id = `permission:${requestId}`;
            const alert = entry?.alerts?.[id];
            if (!alert || alert.deliveredAt || alert.kind === "question") return null;
            return { alerts: { ...entry!.alerts, [id]: closedAlert(alert, now()) } };
          },
        });
      } catch {
        log(`[factory] Could not close permission ${requestId} for ${agent.id}; the steer is still notified.`);
      }
    },
    async retry() { await Promise.all([...queued.keys()].map(persist)); },
    async before({ agent, request }: Permission): Promise<PluginHookResult<"agent.permission.before">> {
      const lookup = (async () => {
        const live: Agent | undefined = (await paseo.agents.ref(agent.id).refresh())?.agent;
        if (!live || live.workspaceId !== agent.workspaceId) return undefined;
        return permissionAgent(paseo, live);
      })();
      let resolved = await within(lookup.catch(() => undefined), options.lookupMs ?? 1_000);
      if (!resolved || (!factoryIdentity(resolved.labels) && continuedFromId(resolved))) {
        const observed = opened.get(agent.id);
        if (observed && observed.workspaceId === agent.workspaceId) {
          resolved = await permissionAgent(null, observed, opened);
        }
      }
      if (!resolved || (!factoryIdentity(resolved.labels) && continuedFromId(resolved))) {
        // With no identity evidence the only safe decision for other agents is passthrough.
        // A later pending-permission scan can recover once membership is readable.
        log(`[factory] Permission role unresolved for agent ${agent.id}; leaving request ${request.id} to Paseo pending recovery.`);
        return;
      }
      if (resolved.archivedAt || !workerIdentity(resolved)) {
        opened.delete(agent.id);
        return;
      }
      opened.set(agent.id, resolved);
      const key = JSON.stringify([agent.id, request.id]);
      if (!queued.has(key)) queued.set(key, { agent: resolved, request });
      const write = persist(key);
      if (request.kind === "question") {
        await within(write, options.writeMs ?? 2_500);
        return deny;
      }
    },
  };
}

/** Handles persisted pending requests, including requests seen before the hook loaded. */
export async function recoverWorkerPermissions(
  paseo: any, scope: { id: string; workspaceId: string }, agents: Agent[], metadata: unknown, ctx: AlertContext,
) {
  let touched = false;
  const register = readWorkers(metadata) as Record<string, Worker>;
  const known = new Map(agents.map((agent) => [agent.id, agent]));
  for (const agent of agents) {
    if (agent.archivedAt || !agent.pendingPermissions?.length) continue;
    const worker = await permissionAgent(paseo, agent, known).catch(() => null);
    const identity = worker && workerIdentity(worker);
    if (!worker || !identity || !sameScopeId(identity.scopeId, scope.id)) continue;
    for (const request of agent.pendingPermissions) {
      try {
        const question = request.kind === "question";
        const existing = register[worker.id]?.alerts?.[alertKey(request)];
        if (!question && existing) continue;
        const handle = paseo.agents.ref(agent.id);
        const canDeny = question && typeof handle.respondToPermission === "function";
        if (!canDeny && existing?.pending) continue;
        touched = true;
        const alert = await storeRequest(paseo, scope.workspaceId, worker, request, ctx, question);
        if (!canDeny || !alert) continue;
        await handle.respondToPermission({ requestId: request.id, response: { behavior: "deny", message: DENIAL }, wait: true, timeoutMs: 2_000 });
        await storeRequest(paseo, scope.workspaceId, worker, request, ctx);
      } catch {
        ctx.log(`[factory] Could not recover permission ${request.id} for agent ${agent.id}; will check again.`);
      }
    }
  }
  return touched;
}

export async function migrateWaitingWorkers(paseo: any, workspaceId: string, metadata: unknown, ctx: AlertContext) {
  const waiting = Object.entries(readWorkers(metadata) as Record<string, Worker>)
    .filter(([, entry]) => entry?.state === "waiting-user");
  for (const [workerId] of waiting) {
    await updateWorker({
      client: paseo, workspaceId, workerId, lock: ctx.lock,
      patch: (worker) => {
        if (worker?.state !== "waiting-user") return null;
        return { state: "blocked", status: "blocked", pendingWake: null,
          ...(worker.retired ? {} : { alerts: { ...worker.alerts, "legacy-blocker": {
            kind: "legacy-blocker", text: worker.reportExcerpt || "Review this worker's last checkpoint.", queuedAt: ctx.nowIso,
          } } }) };
      },
    });
  }
  return waiting.length > 0;
}
