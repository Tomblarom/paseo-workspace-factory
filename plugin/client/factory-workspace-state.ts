import type { RpcOutput } from "@getpaseo/plugin";
import type { factoryPlan, factoryStatus, WorkerAttentionRow } from "../shared/factory.js";
import { steerRouteNames, type SteerModel } from "../shared/model-label.js";
import { steerQuotaConfirmation, resetSteerBlock } from "./steer-menu.js";
import { steerMembershipProblem, type SteerPillRow } from "./steer-pill.js";

export type WorkspaceStatus = RpcOutput<typeof factoryStatus>;

export function createFactorySteerFeed() {
  let snapshot = {
    rows: null as readonly SteerPillRow[] | null,
    attention: [] as readonly WorkerAttentionRow[],
    receivedAt: Date.now(),
    disconnected: false,
  };
  const listeners = new Set<() => void>();
  const publish = (next: typeof snapshot) => {
    snapshot = next;
    for (const listener of listeners) listener();
  };
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    update(rows: readonly SteerPillRow[], attention: readonly WorkerAttentionRow[] = []) {
      publish({ rows, attention, receivedAt: Date.now(), disconnected: false });
    },
    disconnect() {
      publish({ ...snapshot, disconnected: true });
    },
  };
}

export type FactorySteerFeed = ReturnType<typeof createFactorySteerFeed>;

export function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
}

export function label(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() || undefined : undefined;
}

export function steerName(row: SteerPillRow): string {
  return row.slot ? `Steer ${row.slot}` : label(row.title) ?? "Unnamed steer";
}

export function steerModelName(model: string | null, catalog: readonly SteerModel[] = []) {
  return steerRouteNames(model, null, catalog).modelName;
}

export function handoverRouteLabel(
  { model, thinking, accountAlias }: Pick<SteerPillRow, "model" | "thinking" | "accountAlias">,
  catalog: readonly SteerModel[] = [],
) {
  const { modelName, thinkingName } = steerRouteNames(model, thinking, catalog);
  return `${modelName}, ${thinkingName}, ${accountAlias ? `ZeroSub ${accountAlias}` : "ZeroSub account unknown"}`;
}

export function steerActionEligibility(row: SteerPillRow) {
  const reason = resetSteerBlock(row);
  return {
    reset: reason,
    resume: reason ?? (steerQuotaConfirmation(row) === "depleted" ? "Quota depleted"
      : row.state === "needs-resume" ? null : "No recovery pending"),
  };
}

export const REGISTER_WORKSPACE = "Register workspace";
export const UNREGISTERED_WORKSPACE = "Factory is not set up here. Select Register workspace in Overview to get started.";

export function steerCreateAction(status: WorkspaceStatus | undefined, blocked: boolean) {
  if (blocked || !status) return null;
  return status.unregistered ? "register" : "create";
}

const retryRegistration = "Select Register workspace in Overview to review the current workspace.";

export function planConflictMessage(conflict: unknown) {
  const issue = record(conflict);
  const message = label(issue?.message);
  if (message) return message;
  const reason = label(issue?.reason) ?? "";
  const slot = label(issue?.key)?.match(/^steer\.([A-Z])$/)?.[1];
  if (slot && /Several live agents are titled/.test(reason)) {
    return `Several tabs are named Steer ${slot}. Rename or archive the extra tabs in Paseo, then select Plan again.`;
  }
  if (slot && /unlabell?ed candidate/i.test(reason)) {
    return `The tab named Steer ${slot} is not registered. Open Overview and select Register workspace to review it.`;
  }
  if (/live agents but no coordinating steer/.test(reason)) return UNREGISTERED_WORKSPACE;
  return "Factory could not verify this plan for the workspace. Select Overview to check workspace status.";
}

export function registrationFailure(error: unknown, stage: "preview" | "apply") {
  const detail = error instanceof Error ? error.message : label(error) ?? "";
  if (/Factory settings|Set the .* in Factory settings/i.test(detail)) {
    return `Factory settings need attention. Open Factory Settings and review the host and steer models. ${retryRegistration}`;
  }
  if (/exhausted|out of quota/i.test(detail)) {
    return `The selected steer model is out of quota. Select Quota in Diagnostics to check when it is available. ${retryRegistration}`;
  }
  if (/public workspace|restricted to public code/i.test(detail)) {
    return `The provider requires a public workspace. Review Steer models in Factory Settings. ${retryRegistration}`;
  }
  if (/changed|no longer|different|no saved plan|new dry-run/i.test(detail)) {
    return `The workspace or settings changed after your review. ${retryRegistration}`;
  }
  return `${stage === "preview" ? "Factory could not prepare workspace setup." : "Factory could not verify that setup finished."} ${retryRegistration}`;
}

export function registrationPreview(plan: RpcOutput<typeof factoryPlan>, workspaceId: string) {
  const [entry] = plan.plans;
  const blocked = (message: string) => ({ status: "blocked" as const, message });
  if (plan.plans.length !== 1 || !entry) return blocked(registrationFailure(null, "preview"));
  if (record(record(entry.observed)?.mainWorkspace)?.id !== workspaceId) {
    return blocked("Setup did not find this workspace. Open the workspace in Paseo and select Refresh.");
  }
  if (entry.status === "conflict") {
    return blocked([...new Set(entry.conflicts.map(planConflictMessage))].join(" ") || registrationFailure(null, "preview"));
  }
  if (entry.status === "complete") return { status: "registered" as const };
  let activeSlot: string | undefined;
  const changes = entry.ops.flatMap((raw) => {
    const op = record(raw);
    const params = record(op?.params);
    const labels = record(params?.labels);
    const slot = label(labels?.["wsf.slot"]);
    if (op?.kind === "paseo.agent.create" && slot) {
      const config = record(params?.config);
      const spec = label(config?.provider);
      const model = spec?.slice(spec.indexOf("/") + 1);
      const options = [model, label(config?.thinkingOptionId), label(config?.modeId),
        ...Object.entries(record(config?.options) ?? {}).map(([name, value]) => `${name} ${String(value)}`)].filter(Boolean);
      return [`Create Steer ${slot}${options.length ? ` (${options.join(", ")})` : ""}.`];
    }
    if (op?.kind === "paseo.agent.adopt" && slot) {
      const role = labels?.["wsf.steer-role"] === "advisor" ? " as an advisor" : "";
      return [`Adopt the existing Steer ${slot} tab${role}.`];
    }
    if (op?.kind === "paseo.workspace.metadata") {
      activeSlot = label(record(record(params?.metadata)?.wsf)?.activeSteer);
      return activeSlot ? [`Make Steer ${activeSlot} the active coordinator.`] : [];
    }
    return [];
  });
  if (entry.status !== "pending" || !activeSlot || changes.length !== entry.ops.length) {
    return blocked(registrationFailure(null, "preview"));
  }
  return { status: "ready" as const, hash: plan.hash, changes };
}

export function workspaceSteers(rows: readonly SteerPillRow[] | null, workspaceId: string, assignedSlot?: string) {
  const steers = rows?.filter((row) => row.workspaceId === workspaceId) ?? [];
  const active = steers.filter((row) => row.active);
  const candidate = active.length === 1 ? active[0] : undefined;
  const controller = candidate && !candidate.advisor && candidate.detail !== "Membership ambiguous"
    ? candidate : undefined;
  return {
    steers,
    controller,
    ambiguous: active.length > 1 || candidate?.detail === "Membership ambiguous" ||
      (!controller && steers.some((row) => row.slot === assignedSlot && row.detail === "Membership ambiguous")),
    advisorAssigned: candidate?.advisor === true,
  };
}

type SteerAttention = "permission" | "brief" | "waiting" | "recovery" | "membership";

function steerAttention(row: SteerPillRow): { kind: SteerAttention; detail: string }[] {
  const items: ReturnType<typeof steerAttention> = [];
  if (row.permissionNeeded) items.push({ kind: "permission", detail: "Permission requested" });
  if (row.stagedBrief) items.push({ kind: "brief", detail: "Brief staged" });
  if (row.state === "waiting") items.push({ kind: "waiting", detail: row.detail || "Waiting to continue" });
  if (row.state === "needs-resume") items.push({ kind: "recovery", detail: row.detail || "Recovery pending" });
  const membership = steerMembershipProblem(row);
  if (membership) items.push({ kind: "membership", detail: membership });
  return items;
}

export function pendingWorkspaceWork(status: WorkspaceStatus | undefined, steers: readonly SteerPillRow[]) {
  const workerCounts = new Map<string, number>();
  const count = (condition: string) => workerCounts.set(condition, (workerCounts.get(condition) ?? 0) + 1);
  const workers = new Set<string>();
  const openWorkers = Array.isArray(status?.openWorkers) ? status.openWorkers : [];
  for (const worker of openWorkers) {
    const entry = record(worker);
    const id = label(entry?.id);
    if (!id || workers.has(id)) continue;
    workers.add(id);
    const state = label(entry?.state);
    count(state ? workerConditions[state] ?? "Worker status unknown" : "Worker status unknown");
  }
  for (const worker of status?.workers ?? []) {
    if (workers.has(worker.id)) continue;
    workers.add(worker.id);
    if (worker.status === "running") count("Workers in progress");
  }
  const workerRunning = workerCounts.get("Workers in progress");
  workerCounts.delete("Workers in progress");
  if (status?.pendingWorkerWakeCount) workerCounts.set("Worker updates queued", status.pendingWorkerWakeCount);
  const steerItems = steers.flatMap((steer) => steerAttention(steer).map((item) => ({ ...item, steer })));
  const observedOperations = steerItems.filter(({ kind }) => kind !== "membership").length;
  return {
    workerCount: status ? workers.size : null,
    workerRunning,
    workerItems: [...workerCounts].map(([condition, count]) => `${condition} (${count})`),
    steerItems,
    operationCount: status?.pendingWorkerWakeCount === undefined ? null : observedOperations + status.pendingWorkerWakeCount,
  };
}

const workerConditions: Record<string, string> = {
  running: "Workers in progress",
  blocked: "Blocked workers",
  "waiting-user": "Workers waiting for you",
  partial: "Partial worker results",
  interrupted: "Interrupted workers",
  stale: "Stale workers",
};

export function steerConditions(row: SteerPillRow) {
  const running = row.state === "running" || row.liveStatus === "running";
  const runtime = running ? "Running" : ({
    idle: "Idle", initializing: "Starting", closed: "Closed", error: "Error",
  } as Record<string, string>)[row.liveStatus ?? ""] ?? "Unknown";
  const context = row.tokens === null ? "Context unknown"
    : `${row.tokens.toLocaleString()} tokens${row.large ? " · large" : ""}`;
  const cache = ({ warm: "Warm", cooling: "Cooling", cold: "Cold" } as Record<string, string>)[row.warmth] ?? "Cache unknown";
  const usage = row.quotaRows.flatMap(({ usedPct, stale }) => !stale && usedPct !== null ? [usedPct] : []);
  const quota = row.limited ? "Quota limited" : row.awaitingUpdate || row.quotaRows.some((window) => window.stale)
    ? "Awaiting quota update" : usage.length ? `${Math.round(Math.max(...usage))}% used` : "Quota unknown";
  return {
    runtime,
    context,
    cache: row.headerFacts.includes("Estimated") ? `${cache} (estimated)` : cache,
    quota,
    attention: steerAttention(row).map(({ detail }) => detail).join(" · "),
  };
}
