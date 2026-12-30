import type { PluginAgentCommandContext } from "@getpaseo/plugin/client";
import {
  factoryApply,
  factoryAssignPreview,
  factoryCheckpointPreview,
  factoryCleanup,
  factoryDrain,
  factoryFreshPreview,
  factoryModelsCatalog,
  factoryModelsList,
  factoryPlan,
  factoryQuota,
  factoryResume,
  factoryResumeApply,
  factoryScopes,
  factoryScopesCandidates,
  factoryStatus,
  factorySteerAddPreview,
  factorySwitchPreview,
  factoryWorkerPick,
  factoryWorkers,
} from "../shared/factory.js";
import { factoryHelp, parseFactoryArgs } from "../shared/factory-args.js";
import { formatModelList } from "../shared/models-format.js";
import type { FactoryResultStore } from "./factory-store.js";

interface SubmitContext {
  rpc: PluginAgentCommandContext["rpc"];
  workspaceId: string;
  agentId?: string;
  setFactoryResult: FactoryResultStore["setResult"];
}

const CURRENT_WORKSPACE = "(current workspace)";

/**
 * Runs one /factory invocation: parse, call the matching RPC, publish the
 * result. The scope address is optional everywhere; without one the server
 * resolves the scope of the current workspace. Writes stay two-stage: apply
 * quotes the stored plan hash, while checkpoint, switch and a foreign resume
 * only preview here and apply from the panel button. Errors propagate to the
 * caller, which shows them as an error toast.
 */
export async function submitFactoryCommand(
  args: string,
  ctx: SubmitContext,
): Promise<boolean> {
  const { setFactoryResult } = ctx;
  const parsed = parseFactoryArgs(args);
  const at = new Date().toISOString();
  if (parsed.command === "help") {
    if (!args.trim()) return true;
    setFactoryResult({ kind: "info", at, text: factoryHelp(parsed.topic) });
    return true;
  }
  if (parsed.command === "worker" || parsed.command === "steer") {
    return submitModels(parsed, ctx, at);
  }
  if (parsed.command === "steerAdd") {
    const inputs = {
      ...(parsed.slot !== undefined ? { slot: parsed.slot } : {}),
      ...(parsed.accountId !== undefined ? { accountId: parsed.accountId } : {}),
      ...(parsed.spec !== undefined ? { spec: parsed.spec } : {}),
      ...(parsed.thinking !== undefined ? { thinking: parsed.thinking } : {}),
      ...(parsed.mode !== undefined ? { mode: parsed.mode } : {}),
      ...(parsed.profile !== undefined ? { profile: parsed.profile } : {}),
    };
    const preview = await ctx.rpc(factorySteerAddPreview, {
      workspaceId: ctx.workspaceId,
      ...inputs,
    });
    if (parsed.dryRun) {
      setFactoryResult({ kind: "info", at, text: preview.text });
      return true;
    }
    const selected = preview.profileId && (inputs.profile || (inputs.spec && !inputs.spec.includes("/")))
      ? { ...inputs, spec: undefined, profile: `id:${preview.profileId}` }
      : inputs;
    // Confirm creation in the workspace resolved by the preview.
    setFactoryResult({
      kind: "steerAddPreview",
      workspaceId: preview.workspaceId,
      at,
      inputs: selected,
      preview,
    });
    return true;
  }
  if (parsed.command === "status") {
    const status = await ctx.rpc(
      factoryStatus,
      parsed.repo ? { repo: parsed.repo } : { workspaceId: ctx.workspaceId, workspaceView: true },
    );
    setFactoryResult({ kind: "status", repo: parsed.repo ?? CURRENT_WORKSPACE, at, status });
    return true;
  }
  if (parsed.command === "scopes") {
    if (parsed.candidates) {
      const candidates = await ctx.rpc(factoryScopesCandidates, {});
      setFactoryResult({ kind: "scopeCandidates", at, candidates });
      return true;
    }
    const scopes = await ctx.rpc(factoryScopes, {});
    setFactoryResult({ kind: "scopes", at, scopes });
    return true;
  }
  if (parsed.command === "cleanup") {
    const cleanup = await ctx.rpc(factoryCleanup, {});
    setFactoryResult({ kind: "cleanup", at, cleanup });
    return true;
  }
  if (parsed.command === "workers") {
    const workers = await ctx.rpc(
      factoryWorkers,
      parsed.repo ? { repo: parsed.repo } : { workspaceId: ctx.workspaceId },
    );
    setFactoryResult({ kind: "info", at, text: workers.text });
    return true;
  }
  if (parsed.command === "models") {
    const catalog = await ctx.rpc(factoryModelsCatalog, {});
    setFactoryResult({ kind: "info", at, text: catalog.text });
    return true;
  }
  if (parsed.command === "drain") {
    const drain = await ctx.rpc(
      factoryDrain,
      parsed.timeout === undefined ? {} : { timeout: parsed.timeout },
    );
    setFactoryResult({ kind: "info", at, text: drain.text });
    return true;
  }
  if (parsed.command === "quota") {
    const quota = await ctx.rpc(factoryQuota, {});
    setFactoryResult({ kind: "quota", at, quota });
    return true;
  }
  if (parsed.command === "fresh") {
    const { command: _command, repo, ...options } = parsed;
    const input = { ...(repo ? { repo } : { workspaceId: ctx.workspaceId }), ...options };
    const preview = await ctx.rpc(factoryFreshPreview, input);
    setFactoryResult({ kind: "freshPreview", input, at, preview });
    return true;
  }
  if (parsed.command === "assign") {
    const address = parsed.repo ? { repo: parsed.repo } : { workspaceId: ctx.workspaceId };
    const inputs = {
      task: parsed.task,
      tests: parsed.tests,
      blockers: parsed.blockers,
      ...(parsed.next ? { next: parsed.next } : {}),
    };
    const preview = await ctx.rpc(factoryAssignPreview, { ...address, ...inputs });
    setFactoryResult({
      kind: "assignPreview",
      repo: parsed.repo,
      workspaceId: ctx.workspaceId,
      at,
      inputs,
      preview,
    });
    return true;
  }
  if (parsed.command === "resume") {
    if (parsed.brief) {
      const resume = await ctx.rpc(factoryResume, {
        ...(parsed.repo ? { repo: parsed.repo } : { workspaceId: ctx.workspaceId }),
        ...(parsed.agentId ?? ctx.agentId ? { agentId: (parsed.agentId ?? ctx.agentId) as string } : {}),
      });
      setFactoryResult({ kind: "resume", repo: parsed.repo ?? CURRENT_WORKSPACE, at, resume });
      return true;
    }
    const target = parsed.agentId ?? ctx.agentId;
    if (!target) throw new Error("/factory resume needs an agent: run it in a steer chat.");
    if (parsed.agentId && parsed.agentId !== ctx.agentId) {
      // A foreign agent is never cleared on a bare command: preview in the
      // panel and confirm there.
      setFactoryResult({ kind: "resumePreview", workspaceId: ctx.workspaceId, agentId: target, at });
      return true;
    }
    const applied = await ctx.rpc(factoryResumeApply, {
      workspaceId: ctx.workspaceId,
      agentId: target,
      takeover: true,
    });
    setFactoryResult({ kind: "resumeApplied", workspaceId: ctx.workspaceId, agentId: target, at, applied });
    return applied.status === "blocked" || applied.status === "pending";
  }
  if (parsed.command === "plan") {
    const plan = await ctx.rpc(factoryPlan, {
      ...(parsed.repos.length || parsed.local?.length || parsed.hub?.length ? {} : { workspaceId: ctx.workspaceId }),
      ...(parsed.repos.length ? { repos: parsed.repos } : {}),
      ...(parsed.slots ? { slots: parsed.slots } : {}),
      ...(parsed.accountId !== undefined ? { accountId: parsed.accountId } : {}),
      ...(parsed.adopt ? { adopt: parsed.adopt } : {}),
      ...(parsed.local?.length ? { local: parsed.local } : {}),
      ...(parsed.hub?.length ? { hub: parsed.hub } : {}),
      ...(parsed.name !== undefined ? { name: parsed.name } : {}),
      ...(parsed.main !== undefined ? { main: parsed.main } : {}),
      ...(parsed.domain !== undefined ? { domain: parsed.domain } : {}),
      ...(parsed.adoptWorker ? { adoptWorker: parsed.adoptWorker } : {}),
      ...(parsed.detach ? { detach: true as const } : {}),
      ...(parsed.sourceCheckpoint ? { sourceCheckpoint: parsed.sourceCheckpoint } : {}),
    });
    setFactoryResult({ kind: "plan", repos: [...parsed.repos, ...(parsed.local ?? []), ...(parsed.hub ?? [])], at, plan });
    return true;
  }
  if (parsed.command === "apply") {
    const applied = await ctx.rpc(factoryApply, { hash: parsed.hash });
    setFactoryResult({ kind: "applied", at, applied });
    return true;
  }
  if (parsed.command === "checkpoint") {
    const inputs = {
      ...(parsed.task ? { task: parsed.task } : {}),
      ...(parsed.fromAgent ? { fromAgent: parsed.fromAgent } : {}),
      ...(parsed.fromSteer ? { fromSteer: parsed.fromSteer } : {}),
      tests: parsed.tests,
      blockers: parsed.blockers,
      ...(parsed.next ? { next: parsed.next } : {}),
    };
    const address = parsed.repo ? { repo: parsed.repo } : { workspaceId: ctx.workspaceId };
    const preview = await ctx.rpc(factoryCheckpointPreview, { ...address, ...inputs });
    setFactoryResult({
      kind: "checkpointPreview",
      repo: parsed.repo,
      workspaceId: ctx.workspaceId,
      at,
      inputs,
      preview,
    });
    return true;
  }
  if (parsed.command !== "switch") throw new Error(`Unhandled /factory command ${parsed.command}`);
  const address = parsed.repo ? { repo: parsed.repo } : { workspaceId: ctx.workspaceId };
  const preview = await ctx.rpc(factorySwitchPreview, { ...address, to: parsed.to });
  setFactoryResult({
    kind: "switchPreview",
    repo: parsed.repo,
    workspaceId: ctx.workspaceId,
    to: parsed.to,
    requestedApply: parsed.apply,
    at,
    preview,
  });
  return true;
}

async function submitModels(
  parsed: Extract<ReturnType<typeof parseFactoryArgs>, { command: "worker" | "steer" }>,
  ctx: SubmitContext,
  at: string,
): Promise<boolean> {
  const { setFactoryResult } = ctx;
  if (parsed.action === "list") {
    const list = await ctx.rpc(factoryModelsList, {});
    const text = formatModelList(parsed.command, list as any);
    setFactoryResult({ kind: "info", at, text });
    return true;
  }
  const pick = await ctx.rpc(
    factoryWorkerPick,
    { ...(parsed.repo ? { repo: parsed.repo } : { workspaceId: ctx.workspaceId }),
      ...(parsed.profile ? { profile: parsed.profile } : {}) },
  );
  setFactoryResult({ kind: "info", at, text: pick.text });
  return true;
}
