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
  warnings?: string[];
  tone?: "error" | "conflict";
  confirmation?: { label: string; press: () => void };
}

function lines(...values: unknown[]): string {
  return values.flat(Infinity).filter((value): value is string => typeof value === "string" && Boolean(value.trim())).join("\n");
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
      return { title: "Managed projects", output: lines(result.scopes.rows.map(({ id }) => id)) || "No projects yet." };
    case "scopeCandidates":
      return { title: "Available workspaces",
        output: lines(result.candidates.rows.map(({ title, directory }) => [title, directory].filter(Boolean).join(" · "))) || "No candidates." };
    case "cleanup":
      return { title: "Cleanup report",
        output: lines(result.cleanup.candidates.map(({ title, path, detail }) => [title ?? path, detail].filter(Boolean).join(" · "))) ||
          "Nothing to clean up." };
    case "quota": {
      const percent = (value: number | null | undefined) => value == null ? null : `${Math.round(value)}% used`;
      const { pools, accounts } = result.quota;
      return { title: "Quota", output: lines(
        pools.map(({ pool, sessionPct, weeklyPct }) => [pool, percent(sessionPct), weeklyPct != null && `Weekly ${percent(weeklyPct)}`]
          .filter(Boolean).join(" · ")),
        accounts?.map(({ label: name, family, usedPct, state }) => [name ?? family, state === "exhausted" ? "Limit reached" : percent(usedPct)]
          .filter(Boolean).join(" · ")),
      ) || "No quota data available." };
    }
    case "plan": {
      const { hash, plans } = result.plan;
      const writes = plans.reduce((sum, plan) => sum + plan.ops.length, 0);
      return {
        title: "Proposed changes",
        output: lines(plans.map(({ repo, ops, notes }) => lines(repo, ops.map((op) => record(op)?.summary), notes))),
        warnings: plans.flatMap(({ conflicts }) => conflicts.map(planConflictMessage)),
        confirmation: writes > 0 && plans.every(({ status }) => status === "pending")
          ? { label: "Apply changes", press: () => actions.apply(hash) } : undefined,
      };
    }
    case "applied": {
      const rows = Array.isArray(result.applied.report) ? result.applied.report.map(record) : [];
      return { title: "Changes applied",
        tone: rows.some((row) => row?.status === "failed") ? "conflict" : undefined,
        output: lines(rows.map((row) => lines(row?.repo, row?.error, row?.status === "complete" ? "Complete" : null))) };
    }
    case "checkpointPreview": {
      const fields = record(result.preview.fields);
      return { title: "Save current work",
        output: lines(fields?.task, fields?.next, fields?.tests, fields?.blockers),
        confirmation: { label: "Save checkpoint", press: actions.confirmCheckpoint } };
    }
    case "checkpointWritten": {
      const checkpoint = record(result.written.checkpoint);
      return { title: "Checkpoint saved", output: lines(checkpoint?.task, checkpoint?.next) };
    }
    case "switchPreview": {
      const { from, to, packet, checkpoint } = result.preview;
      return { title: "Hand over", summary: `Steer ${from} → Steer ${to}`, output: packet,
        warnings: checkpoint ? [] : ["No task checkpoint. Confirm it with the user first."],
        confirmation: { label: "Hand over", press: actions.confirmSwitch } };
    }
    case "switched": {
      const { from, to, applied, delivered, deliveryPending, deliveryError } = result.result;
      return { title: applied ? "Handover complete" : "Handover preview", summary: `Steer ${from} → Steer ${to}`,
        output: delivered ? "Handoff delivered." : deliveryPending ? "Handoff queued pending context renewal." : "Handoff not delivered.",
        warnings: label(deliveryError) ? [String(deliveryError)] : [] };
    }
    case "freshPreview": {
      const { kind, slot, refreshMode, provider, model, packet, warnings, checkpoint } = result.preview;
      const target = kind === "worker" ? "worker" : `Steer ${slot}`;
      if (refreshMode === "noop") return { title: "Reset preview", summary: `${target} is already empty.` };
      const replacement = refreshMode === "new-agent";
      return { title: "Reset preview", summary: [`${replacement ? "Replace" : "Rewind"} ${target}`, [provider, model].filter(Boolean).join("/")].filter(Boolean).join(" · "), output: packet,
        warnings: [...(replacement ? ["The previous agent will be archived. Paseo may route the replacement to a different account."] : []),
          ...(checkpoint ? [] : ["No task checkpoint. Confirm it with the user first."]), ...(warnings ?? [])],
        confirmation: { label: replacement ? "Replace steer" : "Reset and send brief", press: actions.confirmFresh } };
    }
    case "assignPreview": {
      const { slot, previous, packet } = result.preview;
      return { title: "Assignment preview", summary: `Steer ${slot}`, output: packet,
        warnings: previous ? [`Replaces task: ${previous}`] : [],
        confirmation: { label: "Assign and deliver", press: actions.confirmAssign } };
    }
    case "steerAddPreview":
      return { title: "New steer preview", summary: result.preview.profile ? `Steer ${result.preview.slot} · ${result.preview.profile}` : "No available profile.",
        output: lines(result.preview.model, result.preview.warnings),
        confirmation: result.preview.fingerprint ? { label: "Create steer", press: actions.confirmSteerAdd } : undefined };
    case "steerAdded":
      return { title: "Steer created", summary: `Steer ${result.added.slot} · ${result.added.profile}` };
    case "resume":
      return { title: "Resume brief", output: result.resume.brief };
    case "resumePreview":
      return { title: "Resume work",
        output: "Confirming saves a checkpoint, clears the context and sends the resume brief. The saved session keeps the old history. A standby steer also takes over coordination.",
        confirmation: { label: "Confirm resume", press: actions.confirmResume } };
    case "resumeApplied": {
      const { detail, status, tookOver } = result.applied;
      return { title: "Resume result",
        summary: tookOver ? `Steer ${tookOver.to} took over from ${tookOver.from}` : undefined,
        output: detail, tone: status === "blocked" ? "error" : undefined };
    }
  }
}
