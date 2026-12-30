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
  return [modelName, thinkingName, accountAlias ? `ZeroSub ${accountAlias}` : null].filter(Boolean).join(" · ");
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
export const UNREGISTERED_WORKSPACE = "Factory is not set up here. Select Register workspace in Factory to get started.";

export function steerCreateAction(status: WorkspaceStatus | undefined, blocked: boolean) {
  if (blocked || !status) return null;
  return status.unregistered ? "register" : "create";
}

const retryRegistration = "Select Register workspace in Factory to review the current workspace.";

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
    return `The tab named Steer ${slot} is not registered. Open Factory and select Register workspace to review it.`;
  }
  if (/live agents but no coordinating steer/.test(reason)) return UNREGISTERED_WORKSPACE;
  return "Factory could not verify this plan for the workspace. Refresh workspace status in Factory.";
}

export function registrationNeedsSettings(error: unknown) {
  const detail = error instanceof Error ? error.message : label(error) ?? "";
  return /Factory settings/i.test(detail);
}

export function registrationFailure(error: unknown, stage: "preview" | "apply") {
  const detail = error instanceof Error ? error.message : label(error) ?? "";
  if (registrationNeedsSettings(error)) {
    return `Factory settings need attention. Open Factory Settings and review the host and steer models. ${retryRegistration}`;
  }
  if (/exhausted|out of quota/i.test(detail)) {
    return `The selected steer model is out of quota. Open Factory Settings to choose an available model. ${retryRegistration}`;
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

export function steerAttention(row: SteerPillRow): { kind: SteerAttention; detail: string }[] {
  const items: ReturnType<typeof steerAttention> = [];
  if (row.permissionNeeded) items.push({ kind: "permission", detail: "Permission requested" });
  if (row.stagedBrief) items.push({ kind: "brief", detail: "Brief staged" });
  if (steerIsStalled(row)) items.push({ kind: "waiting", detail: row.detail });
  if (row.state === "needs-resume") items.push({ kind: "recovery", detail: row.detail || "Recovery pending" });
  const membership = steerMembershipProblem(row);
  if (membership) items.push({ kind: "membership", detail: membership });
  return items;
}

const workerStates = {
  running: { label: "Working", icon: "Activity", tone: "statusSuccess" },
  blocked: { label: "Blocked", icon: "CircleAlert", tone: "statusWarning" },
  "waiting-user": { label: "Waiting for you", icon: "MessageCircleQuestion", tone: "statusWarning" },
  partial: { label: "Partial result", icon: "CircleDashed", tone: "statusWarning" },
  interrupted: { label: "Interrupted", icon: "CircleAlert", tone: "statusWarning" },
  stale: { label: "Taking longer", icon: "Clock", tone: "statusWarning" },
  done: { label: "Done", icon: "CircleCheck", tone: "statusSuccess" },
  idle: { label: "Idle", icon: "Circle", tone: "foregroundMuted" },
  initializing: { label: "Starting", icon: "Clock", tone: "foregroundMuted" },
  closed: { label: "Closed", icon: "Circle", tone: "foregroundMuted" },
  error: { label: "Error", icon: "CircleAlert", tone: "statusDanger" },
} as const;

export function workspaceWorkers(status: WorkspaceStatus | undefined, permissions: ReadonlySet<string> = new Set()) {
  const workers = new Map((status?.workers ?? []).map((worker) => [worker.id, worker]));
  const openWorkers = Array.isArray(status?.openWorkers) ? status.openWorkers : [];
  const assignments = new Map<string, Record<string, unknown>>();
  for (const raw of openWorkers) {
    const entry = record(raw);
    const id = label(entry?.id);
    if (entry && id) assignments.set(id, entry);
  }
  return [...new Set([...workers.keys(), ...assignments.keys()])].map((id) => {
    const worker = workers.get(id);
    const assignment = assignments.get(id);
    const task = label(assignment?.task);
    const title = label(worker?.title) ?? task ?? "Worker";
    const supervised = label(assignment?.state) ?? label(worker?.supervisedState);
    const runtime = label(worker?.status);
    const permissionNeeded = permissions.has(id);
    const state = permissionNeeded ? "waiting-user" : runtime === "running" && supervised !== "stale"
      ? "running" : supervised ?? runtime;
    return {
      id, title, task: title === task ? undefined : task, state, permissionNeeded,
      signal: state ? workerStates[state as keyof typeof workerStates] : undefined,
    };
  });
}

// The steer feed distinguishes this blocked move from operations still in progress.
function steerIsStalled(row: SteerPillRow) {
  return row.state === "waiting" && /needs a session restart/i.test(row.detail);
}

export function steerPresentation(row: SteerPillRow, paused: boolean, stale = false) {
  if (stale) return { state: "Status unavailable", icon: "CircleAlert", tone: "foregroundMuted", primary: "open" } as const;
  if (row.liveStatus === "running" || (row.state === "running" && row.liveStatus !== "error")) {
    return { state: "Working", icon: "Activity", tone: "statusSuccess", primary: "open" } as const;
  }
  if (row.limited || row.state === "limited") {
    return { state: "Limit reached", icon: "Gauge", tone: "statusDanger", primary: "handover" } as const;
  }
  if (row.state === "needs-resume") {
    return { state: "Needs resume", icon: "RotateCcw", tone: "statusWarning", primary: "resume" } as const;
  }
  if (steerIsStalled(row)) {
    return { state: "Stalled", icon: "CircleAlert", tone: "statusWarning", primary: "handover" } as const;
  }
  if (paused) return { state: "Paused", icon: "Pause", tone: "statusWarning", primary: "open" } as const;
  if (row.state === "waiting") return { state: "Waiting", icon: "Clock", tone: "foregroundMuted", primary: "open" } as const;
  if (row.liveStatus === "error" || row.liveStatus === "closed") {
    return { state: row.liveStatus === "error" ? "Error" : "Closed", icon: "CircleAlert", tone: "statusWarning", primary: "open" } as const;
  }
  if (row.liveStatus === "idle" || row.state !== "unknown") {
    return { state: "Idle", icon: "Circle", tone: "foregroundMuted", primary: "open" } as const;
  }
  return { state: "Status unavailable", icon: "CircleAlert", tone: "foregroundMuted", primary: "open" } as const;
}

export function steerConditions(row: SteerPillRow) {
  const context = row.tokens === null ? null : `${row.tokens.toLocaleString("en-US")} tokens`;
  const cache = ({ warm: "Warm", cooling: "Cooling", cold: "Cold" } as Record<string, string>)[row.warmth] ?? null;
  const usage = row.quotaRows.flatMap(({ usedPct, stale }) => !stale && usedPct !== null ? [usedPct] : []);
  return {
    context,
    cache: cache && row.headerFacts.includes("Estimated") ? `${cache} (estimated)` : cache,
    quota: usage.length ? `${Math.round(Math.max(...usage))}% used` : null,
  };
}
