import { defineAgentTool, type AgentToolContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import type { ConfigLoader, HostSettingsReader } from "./config.js";
import { guardFactoryTools } from "./agent-tool-admission.js";
import { retryOnLockBusy, withWorkspaceLock } from "./core/lock.mjs";
import { METADATA_KEY } from "./core/paseo.mjs";
import { guardScope } from "./core/scope-guard.mjs";
import { sameScopeId } from "./core/scope.mjs";
import {
  applyResumeRpc, applySteerAddRpc, applySwitch, confirmAssign, coordinatorScope, getResume, getStatus, getWorkers,
  listWorkersModels, pickWorker, previewAssign, previewCheckpoint, previewSteerAdd, previewSwitch, startWorkerRpc, writeCheckpointRpc,
} from "./handlers.js";
import { readPrivacyAdmission } from "./steer-admission.js";
import type { SteerDeliveryDeps } from "./steer-delivery.js";

const text = z.string().trim().min(1);
const slot = z.string().regex(/^[A-Za-z]$/);
const scope = text.optional();
const selection = { profile: text.optional(), model: text.optional() };

function checkCancelled(ctx: AgentToolContext) {
  if (ctx.signal.aborted) throw new Error("Factory tool call cancelled.");
}

function ownWorkspace(ctx: AgentToolContext) {
  checkCancelled(ctx);
  if (!ctx.agent.workspaceId || ctx.agent.background) throw new Error("Open your Factory coordinator tab.");
  return ctx.agent.workspaceId;
}

export function createCoordinatorTools(loader: ConfigLoader, hostSettings: HostSettingsReader, delivery: SteerDeliveryDeps) {
  async function checkPrivacy(ctx: AgentToolContext, workspaceId: string) {
    const live = (await ctx.paseo.agents.ref(ctx.agent.id).refresh())?.agent;
    if (!live || live.archivedAt || live.background) throw new Error("Open your live Factory coordinator tab.");
    const privacy = await readPrivacyAdmission(live, { ...delivery, paseo: ctx.paseo }, workspaceId);
    if (!privacy.allowed) throw new Error(privacy.reason ?? "Factory scope is unavailable.");
  }

  async function access(ctx: AgentToolContext, address?: string) {
    const sourceId = ownWorkspace(ctx);
    const found = await coordinatorScope(ctx.paseo, ctx.agent.id, address ?? `workspace:${sourceId}`);
    const workspaceId = found.target.workspaceId;
    await checkPrivacy(ctx, workspaceId);
    return { ...found, workspaceId, repo: `workspace:${workspaceId}` };
  }

  // Hold the active source authority through foreign effects. The normal
  // operation still fences the target epoch and holder with its own lock.
  async function mutate<T>(ctx: AgentToolContext, address: string | undefined, fn: (target: Awaited<ReturnType<typeof access>>, holderId: string) => Promise<T>) {
    const initial = await access(ctx, address);
    function run(target: typeof initial) {
      checkCancelled(ctx);
      const holder = target.holder();
      if (!holder?.id) throw new Error("This scope has no active steer.");
      return fn(target, holder.id);
    }
    if (initial.workspaceId === initial.authority.workspaceId) return run(initial);
    return retryOnLockBusy(() => withWorkspaceLock(initial.authority.workspaceId, async (held: { verify(): void }) => {
      const current = await access(ctx, initial.repo);
      await guardScope({ client: ctx.paseo, held, ...current.authority, config: await loader.loadEffectiveConfig() });
      return run(current);
    }));
  }

  return guardFactoryTools([
    defineAgentTool({
      name: "factory_status", description: "Read status for a coordinated scope. Set json for structured data.",
      input: z.object({ scope, json: z.boolean().optional() }),
      async execute({ scope, json }, ctx) {
        const workspaceId = scope ? (await access(ctx, scope)).workspaceId : ownWorkspace(ctx);
        if (!scope) await checkPrivacy(ctx, workspaceId);
        const { text, scope: _scope, deprecatedAlias: _alias, ...status } = await getStatus({ workspaceId }, ctx, loader, delivery);
        return json ? { text: JSON.stringify(status), structuredContent: status } : { text };
      },
    }),
    defineAgentTool({
      name: "factory_scopes", description: "List scopes coordinated by this hub or domain.",
      input: z.object({ domain: scope }),
      async execute({ domain }, ctx) {
        const { scopes, target } = await access(ctx, domain);
        const rows = domain ? scopes.filter(({ id, domain }) => sameScopeId(id, target.id) || sameScopeId(domain, target.id)) : scopes;
        return { text: rows.map(({ id, kind, workspace }) => {
          const state = workspace.metadata[METADATA_KEY];
          return `${id} (${kind}) · Steer ${state.activeSteer ?? "vacant"} · epoch ${state.epoch ?? "?"}`;
        }).join("\n") };
      },
    }),
    defineAgentTool({
      name: "factory_workers", description: "Read the worker register for a coordinated scope.",
      input: z.object({ scope }),
      async execute({ scope }, ctx) {
        const { workspaceId } = await access(ctx, scope);
        return { text: (await getWorkers({ workspaceId }, ctx, loader)).text };
      },
    }),
    defineAgentTool({
      name: "factory_resume", description: "Read a scope or agent brief. Set resume to continue an interrupted worker.",
      input: z.object({ scope, agent: text.optional(), resume: z.boolean().optional() }),
      async execute({ scope, agent, resume }, ctx) {
        if (resume) {
          if (!agent) throw new Error("Name the worker to resume.");
          return mutate(ctx, scope, async ({ repo, workspaceId }) => {
            const status = await getStatus({ workspaceId }, ctx, loader, delivery);
            if (!status.workers.some((worker: { id: string }) => worker.id === agent)) throw new Error("Name a worker in the selected scope.");
            const result = await applyResumeRpc({ workspaceId, agentId: agent }, ctx, loader, delivery);
            return { text: `${repo}: ${result.detail}`, isError: result.status === "blocked" };
          });
        }
        if (!scope && !agent) {
          return { text: (await getResume({ workspaceId: ownWorkspace(ctx), agentId: ctx.agent.id, callerId: ctx.agent.id }, ctx, loader, delivery)).brief };
        }
        const { repo, workspaceId } = await access(ctx, scope);
        if (agent && (await ctx.paseo.agents.ref(agent).refresh())?.agent?.workspaceId !== workspaceId) {
          throw new Error("The agent is outside the selected scope.");
        }
        return { text: (await getResume({ repo, agentId: agent, callerId: ctx.agent.id }, ctx, loader, delivery)).brief };
      },
    }),
    defineAgentTool({
      name: "factory_worker", description: "Pick or list worker routes, or start a worker with a task. Pass provider/model and an optional ZeroSub account ID or label.",
      input: z.object({ scope, ...selection, list: z.boolean().optional(), task: text.optional(), title: text.optional(),
        failed: text.optional(), reason: text.optional(), account: text.optional(), dryRun: z.boolean().optional(),
        thinking: z.string().optional(), mode: z.string().optional() }),
      async execute({ scope, profile, model, list, task, title, failed, reason, account, dryRun, thinking, mode }, ctx) {
        if (!task && (account || mode !== undefined || thinking !== undefined || dryRun)) throw new Error("Provide a task to use worker start options.");
        if (failed || reason) {
          if (task || list || model) throw new Error("Report the failed profile before choosing another operation.");
          return mutate(ctx, scope, async ({ repo }, agentId) => ({
            text: (await pickWorker({ repo, agentId, profile, failed, reason }, ctx, loader, delivery)).text,
          }));
        }
        if (task) {
          if (list) throw new Error("List routes or start a worker in one call.");
          return mutate(ctx, scope, async ({ repo }, callerId) => ({
            text: (await startWorkerRpc({ repo, callerId, profile, spec: model, task, title, account, thinking, mode, apply: !dryRun }, ctx, loader, delivery)).text,
          }));
        }
        if (model) throw new Error("Use profile to preview a route or add a task to use model.");
        const { repo } = await access(ctx, scope);
        return { text: list ? (await listWorkersModels({ repo }, ctx, loader, delivery)).text :
          (await pickWorker({ repo, profile }, ctx, loader, delivery)).text };
      },
    }),
    defineAgentTool({
      name: "factory_checkpoint", description: "Save the active steer’s last checkpoint or record a task in a coordinated scope.",
      input: z.object({ scope, fromAgent: text.optional(), fromSteer: slot.optional(), task: text.optional(), next: text.optional(),
        tests: z.array(text).optional(), blockers: z.array(text).optional() }),
      async execute({ scope, ...fields }, ctx) {
        return mutate(ctx, scope, async ({ workspaceId }, callerId) => {
          const input = { ...fields, workspaceId, callerId };
          const preview = await previewCheckpoint(input, ctx, loader);
          await writeCheckpointRpc({ ...input, fingerprint: preview.fingerprint }, ctx, loader);
          return { text: `Saved the checkpoint at epoch ${preview.epoch}.` };
        });
      },
    }),
    defineAgentTool({
      name: "factory_assign", description: "Preview assignment with scope, task, slot and epoch. Apply with confirm from the preview.",
      input: z.object({ scope, task: text.optional(), to: slot.optional(), expectEpoch: z.number().int().positive().optional(),
        next: text.optional(), tests: z.array(text).optional(), blockers: z.array(text).optional(), send: z.boolean().optional(), confirm: text.optional() }),
      async execute({ scope, confirm, send, ...fields }, ctx) {
        checkCancelled(ctx);
        if (confirm) {
          if (scope || send !== undefined || Object.values(fields).some((value) => value !== undefined)) throw new Error("Pass only the confirmation from the preview.");
          const result = await confirmAssign({ hash: confirm, callerId: ctx.agent.id }, ctx, loader);
          return { text: `Assigned ${result.scope} to Steer ${result.slot}.${result.deliveryError ? ` ${result.deliveryError}` : ""}`,
            isError: !!result.deliveryError };
        }
        if (!scope || !fields.task) throw new Error("Provide the scope and task to preview.");
        const { workspaceId } = await access(ctx, scope);
        const preview = await previewAssign({ ...fields, workspaceId, task: fields.task,
          callerId: ctx.agent.id, save: { send: send !== false } }, ctx, loader, delivery);
        return { text: `${preview.scope}, Steer ${preview.slot}, epoch ${preview.epoch}\n${preview.packet}\nConfirm with ${preview.confirmationHash}` };
      },
    }),
    defineAgentTool({
      name: "factory_handover", description: "Preview a handover to a slot or agent. Repeat with confirm from the preview to apply.",
      input: z.object({ scope, to: slot.optional(), agent: text.optional(), language: z.enum(["en", "de"]).optional(), confirm: text.optional() }),
      async execute({ scope, to, agent, language, confirm }, ctx) {
        const workspaceId = scope ? (await access(ctx, scope)).workspaceId : ownWorkspace(ctx);
        const input = { workspaceId, to, toAgentId: agent, language, callerId: ctx.agent.id };
        if (!confirm) {
          const preview = await previewSwitch(input, ctx, loader, delivery);
          return { text: `Steer ${preview.from} → ${preview.to} · epoch ${preview.epoch}. Confirm with ${preview.fingerprint}` };
        }
        const result = await applySwitch({ ...input, fingerprint: confirm }, ctx, loader, delivery);
        if (result.queued) return { text: `Handover to Steer ${result.to} is queued. End your turn with a CHECKPOINT.` };
        const summary = `Steer ${result.to} · epoch ${result.epoch}.${result.deliveryError ? ` ${result.deliveryError}` : ""}`;
        if (!result.applied || !result.selfTakeover) return { text: summary };
        const { brief } = await getResume({ workspaceId, agentId: ctx.agent.id, callerId: ctx.agent.id }, ctx, loader, delivery);
        return { text: `${summary}\n\n${brief}` };
      },
    }),
    defineAgentTool({
      name: "factory_steer_add", description: "Create a standby for a coordinated scope. model is provider/model.",
      input: z.object({ scope, slot: slot.optional(), ...selection,
        thinking: z.string().optional(), mode: z.string().optional(), dryRun: z.boolean().optional() }),
      async execute({ scope, slot, profile, model, thinking, mode, dryRun }, ctx) {
        return mutate(ctx, scope, async ({ workspaceId }, requiredCallerId) => {
          const input = { workspaceId, slot, profile, spec: model, thinking, mode };
          const preview = await previewSteerAdd(input, ctx, loader, hostSettings, delivery.getZerosub);
          if (!preview.fingerprint || dryRun) return { text: preview.text, isError: !preview.fingerprint };
          const result = await retryOnLockBusy(() => applySteerAddRpc({ ...input, slot: preview.slot,
            profile: profile && preview.profileId ? `id:${preview.profileId}` : profile,
            fingerprint: preview.fingerprint, revision: preview.revision, creationId: preview.creationId,
          }, ctx, loader, hostSettings, { requiredCallerId }));
          return { text: result.text };
        });
      },
    }),
  ], "steer", loader);
}
