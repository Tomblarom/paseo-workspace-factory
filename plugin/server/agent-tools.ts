import { defineAgentTool, type AgentToolContext, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { z } from "zod";
import type { ConfigLoader, HostSettingsReader } from "./config.js";
import { guardFactoryTools } from "./agent-tool-admission.js";
import { retryOnLockBusy } from "./core/lock.mjs";
import {
  applySteerAddRpc, applySwitch, confirmAssign, coordinatorScope, getResume, getStatus, pickWorker,
  previewAssign, previewCheckpoint, previewSteerAdd, previewSwitch, startWorkerRpc, writeCheckpointRpc,
} from "./handlers.js";
import { readPrivacyAdmission } from "./steer-admission.js";
import type { SteerDeliveryDeps } from "./steer-delivery.js";

const text = z.string().trim().min(1);
const slot = z.string().regex(/^[A-Za-z]$/);
const checkpoint = {
  task: text,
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
      input: z.object({}),
      async execute(_, ctx) {
        const input = workspace(ctx);
        const live = (await ctx.paseo.agents.ref(ctx.agent.id).refresh())?.agent;
        const privacy = await readPrivacyAdmission(live, { ...delivery, paseo: ctx.paseo }, input.workspaceId);
        if (!privacy.allowed) throw new Error(privacy.reason ?? "Factory status is unavailable.");
        return { text: (await getStatus(input, ctx, loader, delivery)).text };
      },
    }),
    resume,
    defineAgentTool({
      name: "factory_checkpoint",
      description: "Save this scope’s checkpoint as its active steer.",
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
      description: "Pick a route, or start with task, profile or model (provider/model), and optional ZeroSub account ID or label.",
      input: z.object({ task: text.optional(), profile: text.optional(), title: text.optional(),
        failed: text.optional(), reason: text.optional(), model: text.optional(), account: text.optional() }),
      async execute({ task, profile, title, failed, reason, model, account }, ctx) {
        const input = { ...workspace(ctx), agentId: ctx.agent.id, profile };
        if (task) {
          if (failed || reason) throw new Error("Report the failed profile before starting another worker.");
          const result = await startWorkerRpc({ ...input, spec: model, task, title, account, apply: true, callerId: ctx.agent.id }, ctx, loader, delivery);
          return { text: result.text };
        }
        if (account) throw new Error("Provide a task to start a worker with an account.");
        if (model) throw new Error("Use profile to preview a route or add a task to use model.");
        return { text: (await pickWorker({ ...input, failed, reason }, ctx, loader, delivery)).text };
      },
    }),
    defineAgentTool({
      name: "factory_steer_add",
      description: "Create a standby here. Choose a profile or model (provider/model).",
      input: z.object({ slot: slot.optional(), profile: text.optional(), model: text.optional() }),
      async execute({ model, ...args }, ctx) {
        const input = { ...workspace(ctx), ...args, spec: model };
        const preview = await previewSteerAdd(input, ctx, loader, hostSettings, delivery.getZerosub);
        if (!preview.fingerprint) return { text: preview.text, isError: true };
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
      description: "Preview a handover to a slot. Repeat with confirm from the preview to apply.",
      input: z.object({ to: slot, confirm: text.optional() }),
      async execute({ to, confirm }, ctx) {
        const input = { ...workspace(ctx), to, callerId: ctx.agent.id };
        if (!confirm) {
          const preview = await previewSwitch(input, ctx, loader, delivery);
          return { text: `Steer ${preview.from} → ${preview.to} · epoch ${preview.epoch}. Confirm with ${preview.fingerprint}` };
        }
        const result = await applySwitch({ ...input, fingerprint: confirm }, ctx, loader, delivery);
        if (result.queued) return { text: `Handover to Steer ${to} is queued. End this turn with your CHECKPOINT.` };
        const summary = `Steer ${result.to ?? to} · epoch ${result.epoch}.${result.deliveryError ? ` ${result.deliveryError}` : ""}`;
        if (!result.applied || !result.selfTakeover) return { text: summary };
        const { brief } = await getResume({ ...input, agentId: ctx.agent.id }, ctx, loader, delivery);
        return { text: `${summary}\n\n${brief}` };
      },
    }),
    defineAgentTool({
      name: "factory_assign",
      description: "Preview work in this scope. Call again with only confirm to assign it.",
      input: z.object({ scope: text.optional(), task: text.optional(), next: text.optional(), confirm: text.optional() }),
      async execute({ scope, task, next, confirm }, ctx) {
        const { workspaceId } = workspace(ctx);
        if (confirm) {
          if (scope || task || next) throw new Error("Pass only the confirmation from the preview.");
          const result = await confirmAssign({ hash: confirm, callerId: ctx.agent.id, workspaceId }, ctx, loader);
          return { text: `Assigned ${result.scope} to Steer ${result.slot}.${result.deliveryError ? ` ${result.deliveryError}` : ""}`,
            isError: !!result.deliveryError };
        }
        if (!task) throw new Error("Provide a task to preview.");
        if (scope && (await coordinatorScope(ctx.paseo, ctx.agent.id, scope)).target.workspaceId !== workspaceId) {
          throw new Error("A scope steer can assign only in its own workspace.");
        }
        const preview = await previewAssign({ workspaceId, task, next, callerId: ctx.agent.id, save: { send: true } }, ctx, loader, delivery);
        return { text: `${preview.scope}, Steer ${preview.slot}, epoch ${preview.epoch}\n${preview.packet}\nConfirm with ${preview.confirmationHash}` };
      },
    }),
  ];
  return { steer: guardFactoryTools(steer, "steer", loader), worker: guardFactoryTools([resume], "worker", loader) } satisfies Record<string, AgentToolDefinition[]>;
}
