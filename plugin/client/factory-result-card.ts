import type { FactoryPanelResult } from "./factory-store.js";
import { label, planConflictMessage, record, UNREGISTERED_WORKSPACE } from "./factory-workspace-state.js";

export interface FactoryResultActions {
  busy: boolean;
  apply: (hash: string) => void;
  confirmCheckpoint: () => void;
  confirmSwitch: () => void;
  confirmResume: () => void;
  confirmFresh: () => void;
  confirmAssign: () => void;
  confirmSteerAdd: () => void;
}

interface ResultCard {
  title: string;
  summary?: string;
  output?: string;
  details?: object;
  warnings?: string[];
  tone?: "error" | "conflict";
  confirmation?: { label: string; press: () => void };
}

export function describeFactoryResult(result: FactoryPanelResult, actions: FactoryResultActions): ResultCard {
  switch (result.kind) {
    case "info":
      return { title: "Command output", output: result.text };
    case "error":
      return { title: "Command failed", output: result.message, tone: "error" };
    case "status":
      return { title: "Workspace status", summary: result.status.unregistered ? UNREGISTERED_WORKSPACE : result.repo,
        output: label(result.status.text) };
    case "scopes":
      return { title: "Managed projects", summary: `${result.scopes.rows.length} projects`, details: result.scopes.rows };
    case "scopeCandidates":
      return { title: "Workspace candidates", summary: `${result.candidates.rows.length} candidates`, details: result.candidates.rows };
    case "cleanup":
      return { title: "Cleanup report", summary: `${result.cleanup.candidates.length} candidates · read only`, details: result.cleanup.candidates };
    case "quota": {
      const { sampledAt, warnPct, exhaustedPct, pools, accounts, steers, workers } = result.quota;
      return { title: "Quota", summary: `Warn at ${warnPct}% · exhausted at ${exhaustedPct}%`,
        details: {
          sampledAt,
          pools: pools.map(({ state, ...pool }) => state === "unknown" ? pool : { ...pool, state }),
          accounts: accounts?.map(({ state, ...account }) => state === "unknown" ? account : { ...account, state }),
          steers, workers,
        } };
    }
    case "plan": {
      const { hash, plans } = result.plan;
      const writes = plans.reduce((sum, plan) => sum + plan.ops.length, 0);
      return {
        title: "Plan", summary: `${hash} · ${writes} write operation(s) · dry run`,
        details: plans.map(({ repo, status, ops, notes }) => ({
          repo, status, notes,
          operations: ops.map((op) => {
            const operation = record(op);
            return operation?.summary ?? operation?.key;
          }),
        })),
        warnings: plans.flatMap(({ conflicts }) => conflicts.map(planConflictMessage)),
        confirmation: writes > 0 && plans.every(({ status }) => status === "pending")
          ? { label: `Apply ${hash}`, press: () => actions.apply(hash) } : undefined,
      };
    }
    case "applied": {
      const { hash, report } = result.applied;
      const rows = Array.isArray(report) ? report.map(record) : [];
      return { title: "Apply result", summary: `Plan ${hash}`,
        tone: rows.some((row) => row?.status === "failed") ? "conflict" : undefined,
        details: rows.map((row) => ({ repo: row?.repo, status: row?.status, error: row?.error,
          executed: Array.isArray(row?.executed) ? row.executed.length : 0 })) };
    }
    case "checkpointPreview":
      return { title: "Checkpoint preview", summary: [result.repo ?? "Current workspace", result.preview.epoch == null ? null : `epoch ${result.preview.epoch}`].filter(Boolean).join(" · "),
        details: result.preview.fields, confirmation: { label: "Confirm checkpoint", press: actions.confirmCheckpoint } };
    case "checkpointWritten": {
      const checkpoint = record(result.written.checkpoint);
      return { title: "Checkpoint written", summary: result.repo, details: { task: checkpoint?.task, next: checkpoint?.next } };
    }
    case "switchPreview": {
      const { from, to, epoch, packet, checkpoint } = result.preview;
      return { title: "Switch preview", summary: `Steer ${from} → Steer ${to} · epoch ${epoch}`, output: packet,
        warnings: checkpoint ? [] : ["No task checkpoint. Confirm it with the user first."],
        confirmation: { label: "Switch and deliver", press: actions.confirmSwitch } };
    }
    case "switched": {
      const { from, to, epoch, applied, delivered, deliveryPending, deliveryError } = result.result;
      return { title: applied ? "Steer switched" : "Switch dry run", summary: `Steer ${from} → Steer ${to} · epoch ${epoch}`,
        output: delivered ? "Handoff delivered." : deliveryPending ? "Handoff queued pending context renewal." : "Handoff not delivered.",
        warnings: label(deliveryError) ? [String(deliveryError)] : [] };
    }
    case "freshPreview": {
      const { kind, slot, refreshMode, provider, model, packet, warnings, checkpoint } = result.preview;
      const target = kind === "worker" ? "worker" : `Steer ${slot}`;
      if (refreshMode === "noop") return { title: "Refresh preview", summary: `${target} is already empty.` };
      const replacement = refreshMode === "new-agent";
      return { title: "Refresh preview", summary: [`${replacement ? "Replace" : "Rewind"} ${target}`, [provider, model].filter(Boolean).join("/")].filter(Boolean).join(" · "), output: packet,
        warnings: [...(replacement ? ["The previous agent will be archived. Paseo may route the replacement to a different account."] : []),
          ...(checkpoint ? [] : ["No task checkpoint. Confirm it with the user first."]), ...(warnings ?? [])],
        confirmation: { label: replacement ? "Create replacement and archive previous agent" : "Rewind and deliver", press: actions.confirmFresh } };
    }
    case "assignPreview": {
      const { scope, epoch, slot, previous, packet } = result.preview;
      return { title: "Assignment preview", summary: `${scope} · Steer ${slot} · epoch ${epoch}`, output: packet,
        warnings: previous ? [`Replaces task: ${previous}`] : [],
        confirmation: { label: "Assign and deliver", press: actions.confirmAssign } };
    }
    case "steerAddPreview":
      return { title: "New steer preview", summary: result.preview.summary, output: result.preview.text,
        confirmation: result.preview.fingerprint ? { label: "Create steer", press: actions.confirmSteerAdd } : undefined };
    case "steerAdded":
      return { title: "Steer created", summary: `Steer ${result.added.slot}`, output: result.added.text };
    case "resume":
      return { title: "Resume brief", summary: result.resume.scope, output: result.resume.brief };
    case "resumePreview":
      return { title: "Resume preview", summary: `Agent ${result.agentId}`,
        output: "Confirming saves a checkpoint, clears the context and sends the resume brief. The saved session keeps the old history. A standby steer also takes over coordination.",
        confirmation: { label: "Confirm resume", press: actions.confirmResume } };
    case "resumeApplied": {
      const { agentId, detail, status, tookOver } = result.applied;
      return { title: "Resume result",
        summary: tookOver ? `Steer ${tookOver.to} took over from ${tookOver.from} · epoch ${tookOver.epoch}` : `Agent ${agentId}`,
        output: detail, tone: status === "blocked" ? "error" : undefined };
    }
  }
}
