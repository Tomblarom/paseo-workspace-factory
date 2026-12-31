import { defineAgentTool, type AgentToolContext, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { z } from "zod";
import type { ConfigLoader, HostSettingsReader } from "./config.js";
import { guardFactoryTools } from "./agent-tool-admission.js";
import { retryOnLockBusy } from "./core/lock.mjs";
import {
  applySteerAddRpc, applySwitch, confirmAssign, coordinatorScope, getResume, getStatus, listWorkersModels, pickWorker,
  previewAssign, previewCheckpoint, previewSteerAdd, previewSwitch, startWorkerRpc, writeCheckpointRpc,
} from "./handlers.js";
import { readPrivacyAdmission } from "./steer-admission.js";
import type { SteerDeliveryDeps } from "./steer-delivery.js";

const text = z.string().trim().min(1);
const slot = z.string().regex(/^[A-Za-z]$/);
const checkpoint = {
  task: text.optional(),
  fromAgent: text.optional(),
  fromSteer: slot.optional(),
  tests: z.array(text).optional(),
  blockers: z.array(text).optional(),
  next: text.optional(),
};

function checkCancelled({ signal }: AgentToolContext) {
  if (signal.aborted) throw new Error("Factory tool call cancelled.");
}

function workspace(ctx: AgentToolContext) {
  checkCancelled(ctx);
  const { agent } = ctx;
  if (!agent.workspaceId || agent.background) throw new Error("Open an interactive Factory workspace agent.");
  return { workspaceId: agent.workspaceId };
}

export function createFactoryTools(loader: ConfigLoader, hostSettings: HostSettingsReader, delivery: SteerDeliveryDeps) {
  const resume = defineAgentTool({
    name: "factory_resume",
    description: "Read this agent’s saved work and continuation brief.",
    input: z.object({}),
    async execute(_, ctx) {
      const { workspaceId } = workspace(ctx);
      const result = await getResume({ repo: `workspace:${workspaceId}`, agentId: ctx.agent.id, callerId: ctx.agent.id }, ctx, loader, delivery);
      return { text: result.brief };
    },
  });
  const steer = [
    defineAgentTool({
      name: "factory_status",
      description: "See this scope’s active steer, epoch, checkpoint and workers.",
      input: z.object({ json: z.boolean().optional() }),
      async execute({ json }, ctx) {
        const input = workspace(ctx);
        const live = (await ctx.paseo.agents.ref(ctx.agent.id).refresh())?.agent;
        const privacy = await readPrivacyAdmission(live, { ...delivery, paseo: ctx.paseo }, input.workspaceId);
        if (!privacy.allowed) throw new Error(privacy.reason ?? "Factory status is unavailable.");
        const { text, scope: _scope, deprecatedAlias: _alias, ...status } = await getStatus(input, ctx, loader, delivery);
        return json ? { text: JSON.stringify(status), structuredContent: status } : { text };
      },
    }),
    resume,
    defineAgentTool({
      name: "factory_checkpoint",
      description: "Save a task or the active steer’s last checkpoint with fromAgent.",
      input: z.object(checkpoint),
      async execute(fields, ctx) {
        const input = { ...workspace(ctx), ...fields, callerId: ctx.agent.id };
        const preview = await previewCheckpoint(input, ctx, loader);
        checkCancelled(ctx);
        await writeCheckpointRpc({ ...input, fingerprint: preview.fingerprint }, ctx, loader);
        return { text: `Saved the checkpoint at epoch ${preview.epoch}.` };
      },
    }),
    defineAgentTool({
      name: "factory_worker",
      description: "Pick or list worker routes, or start with task and profile or model (provider/model). Set dryRun to preview.",
      input: z.object({ task: text.optional(), profile: text.optional(), title: text.optional(),
        failed: text.optional(), reason: text.optional(), model: text.optional(), account: text.optional(),
        list: z.boolean().optional(), dryRun: z.boolean().optional(), thinking: z.string().optional(), mode: z.string().optional() }),
      async execute({ task, profile, title, failed, reason, model, account, list, dryRun, thinking, mode }, ctx) {
        const input = { ...workspace(ctx), agentId: ctx.agent.id, profile };
        if (task) {
          if (failed || reason || list) throw new Error("Start a worker, list routes or report a failure in separate calls.");
          const result = await startWorkerRpc({ ...input, spec: model, task, title, account, thinking, mode, apply: !dryRun,
            callerId: ctx.agent.id }, ctx, loader, delivery);
          return { text: result.text };
        }
        if (account || mode !== undefined || thinking !== undefined || dryRun) {
          throw new Error("Provide a task to use worker start options.");
        }
        if (list) {
          if (profile || failed || reason || model) throw new Error("List all routes or pick a route in separate calls.");
          return { text: (await listWorkersModels(input, ctx, loader, delivery)).text };
        }
        if (model) throw new Error("Use profile to preview a route or add a task to use model.");
        return { text: (await pickWorker({ ...input, failed, reason }, ctx, loader, delivery)).text };
      },
    }),
    defineAgentTool({
      name: "factory_steer_add",
      description: "Create a standby here. Choose a profile or model (provider/model).",
      input: z.object({ slot: slot.optional(), profile: text.optional(), model: text.optional(),
        thinking: z.string().optional(), mode: z.string().optional(), dryRun: z.boolean().optional() }),
      async execute({ model, dryRun, ...args }, ctx) {
        const input = { ...workspace(ctx), ...args, spec: model };
        const preview = await previewSteerAdd(input, ctx, loader, hostSettings, delivery.getZerosub);
        if (!preview.fingerprint || dryRun) return { text: preview.text, isError: !preview.fingerprint };
        const result = await retryOnLockBusy(() => {
          checkCancelled(ctx);
          return applySteerAddRpc({
            ...input, slot: preview.slot, profile: args.profile && preview.profileId ? `id:${preview.profileId}` : args.profile,
            fingerprint: preview.fingerprint, revision: preview.revision, creationId: preview.creationId,
          }, ctx, loader, hostSettings, { requiredCallerId: ctx.agent.id });
        });
        return { text: result.text };
      },
    }),
    defineAgentTool({
      name: "factory_handover",
      description: "Preview a handover to a slot or agent. Repeat with confirm from the preview to apply.",
      input: z.object({ to: slot.optional(), agent: text.optional(), language: z.enum(["en", "de"]).optional(), confirm: text.optional() }),
      async execute({ to, agent, language, confirm }, ctx) {
        const input = { ...workspace(ctx), to, toAgentId: agent, language, callerId: ctx.agent.id };
        if (!confirm) {
          const preview = await previewSwitch(input, ctx, loader, delivery);
          return { text: `Steer ${preview.from} → ${preview.to} · epoch ${preview.epoch}. Confirm with ${preview.fingerprint}` };
        }
        const result = await applySwitch({ ...input, fingerprint: confirm }, ctx, loader, delivery);
        if (result.queued) return { text: `Handover to Steer ${result.to} is queued. End this turn with your CHECKPOINT.` };
        const summary = `Steer ${result.to ?? to} · epoch ${result.epoch}.${result.deliveryError ? ` ${result.deliveryError}` : ""}`;
        if (!result.applied || !result.selfTakeover) return { text: summary };
        const { brief } = await getResume({ ...input, agentId: ctx.agent.id }, ctx, loader, delivery);
        return { text: `${summary}\n\n${brief}` };
      },
    }),
    defineAgentTool({
      name: "factory_assign",
      description: "Preview work in this scope. Call again with only confirm to assign it.",
      input: z.object({ scope: text.optional(), task: text.optional(), to: slot.optional(), expectEpoch: z.number().int().positive().optional(),
        next: text.optional(), tests: z.array(text).optional(), blockers: z.array(text).optional(), send: z.boolean().optional(), confirm: text.optional() }),
      async execute({ scope, confirm, send, ...fields }, ctx) {
        const { workspaceId } = workspace(ctx);
        if (confirm) {
          if (scope || send !== undefined || Object.values(fields).some((value) => value !== undefined)) throw new Error("Pass only the confirmation from the preview.");
          const result = await confirmAssign({ hash: confirm, callerId: ctx.agent.id, workspaceId }, ctx, loader);
          return { text: `Assigned ${result.scope} to Steer ${result.slot}.${result.deliveryError ? ` ${result.deliveryError}` : ""}`,
            isError: !!result.deliveryError };
        }
        if (!fields.task) throw new Error("Provide a task to preview.");
        if (scope && (await coordinatorScope(ctx.paseo, ctx.agent.id, scope)).target.workspaceId !== workspaceId) {
          throw new Error("A scope steer can assign only in its own workspace.");
        }
        const preview = await previewAssign({ ...fields, workspaceId, task: fields.task, callerId: ctx.agent.id, save: { send: send !== false } }, ctx, loader, delivery);
        return { text: `${preview.scope}, Steer ${preview.slot}, epoch ${preview.epoch}\n${preview.packet}\nConfirm with ${preview.confirmationHash}` };
      },
    }),
  ];
  return { steer: guardFactoryTools(steer, "steer", loader), worker: guardFactoryTools([resume], "worker", loader) } satisfies Record<string, AgentToolDefinition[]>;
}
