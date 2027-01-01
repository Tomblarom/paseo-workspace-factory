import type { PluginServerContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { createFactoryTools } from "./server/agent-tools.js";
import { createCoordinatorTools } from "./server/coordinator-tools.js";
import { readToolAdmission } from "./server/agent-tool-admission.js";
import { createConfigLoader } from "./server/config.js";
import { cacheGh, createGh } from "./server/core/github.mjs";
import { registerPromptSettings } from "./server/prompt-settings.js";
import {
  activateSteer,
  applyAssign,
  applyFresh,
  applyPlan,
  applyResumeRpc,
  setLimitPolicy,
  applySteerAddRpc,
  applySwitch,
  handover,
  createResumeBriefBuilder,
  deliverSteerBriefRpc,
  finishQueuedSwitch,
  getCleanup,
  getModelsCatalog,
  getPlan,
  getResume,
  getScopeCandidates,
  hasCoordinatorTools,
  getScopes,
  getStatus,
  getWorkers,
  pickWorker,
  previewAssign,
  previewCheckpoint,
  previewFresh,
  previewSteerAdd,
  previewSwitch,
  runDrain,
  startWorkerRpc,
  writeCheckpointRpc,
} from "./server/handlers.js";
import { listModels } from "./server/models-rpc.js";
import {
  readCleanupSettings,
  startCleanupTimer,
} from "./server/cold-sweep.js";
import { notifySteerFeed, serveSteerSubscription } from "./server/steer-feed.js";
import { readResumeSettings } from "./server/resume-apply.js";
import type { SteerDeliveryDeps } from "./server/steer-delivery.js";
import { adoptContinuation, handleTurnAfter, handleTurnBefore, reportContinuationAssignment } from "./server/turn-hook.js";
import { daemonBootProgress, ensureBootChecked } from "./server/boot-check.js";
import { createWorkerPermissionHook } from "./server/worker-permissions.js";
import { retryOnLockBusy, withLock } from "./server/core/lock.mjs";
import { RESUME_CLEAR_DEFAULTS } from "./shared/idle-cleanup.js";
import {
  handleArchiveAfter,
  handleBootFinished,
  handleCreateAfter,
  recordTakeoverDelivery,
  requestQuotaFailover,
  supervisionQuiet,
  readSupervisionSettings,
  startSupervisionTimer,
} from "./server/supervise.js";
import { startQuotaTimer } from "./server/quota.js";
import { getQuota } from "./server/quota-rpc.js";
import { readZeroSubStatus, readZerosubStateSafe } from "./server/zerosub-runtime.js";
import { isAdvisorSteer, providerIsSensitive } from "./server/core/config.mjs";
import { ROLE_RULES_ID, isolatedSteerEnv, rolePromptForOpen, workerEnvAdditions, WORKER_TOOLS_UNAVAILABLE_PROMPT } from "./server/core/role-prompts.mjs";
import { createPaseoCli, readPaseoAgents } from "./server/core/paseo.mjs";
import { continuedFromId, resolveFactoryLabels } from "./server/core/zerosub.mjs";
import { factoryIdentity } from "./shared/auto-checkpoint.js";
import { shortHolderId } from "./server/core/steer-create.mjs";
import {
  factoryApply,
  factoryAssign,
  factoryAssignPreview,
  factoryCheckpoint,
  factoryCheckpointPreview,
  factoryCleanup,
  factoryDrain,
  factoryFresh,
  factoryFreshPreview,
  factoryHandover,
  factoryModelsCatalog,
  factoryModelsList,
  factoryPlan,
  factoryQuota,
  factoryResume,
  factoryResumeApply,
  factoryScopes,
  factoryScopesCandidates,
  factoryStatus,
  factorySteerActivate,
  factoryLimitPolicy,
  factorySteerAdd,
  factorySteerAddPreview,
  factorySteerBrief,
  factorySteers,
  factorySwitch,
  factorySwitchPreview,
  factoryWorkerPick,
  factoryWorkerStart,
  factoryWorkers,
  factoryZeroSubStatus,
} from "./shared/factory.js";
import {
  factoryCleanupSettings,
  factoryConfigSettings,
  factoryDisplaySettings,
  factoryMetricsSettings,
  factoryResumeSettings,
  factorySteerMenuSettings,
  factorySupervisionSettings,
} from "./shared/settings.js";

export default function contribute(server: PluginServerContext, getDaemonStartedAt?: () => string | null) {
  const { paseo } = server;
  const hostSettings = server.registerSettings(factoryConfigSettings);
  const cleanupSettings = server.registerSettings(factoryCleanupSettings);
  const supervisionSettings = server.registerSettings(factorySupervisionSettings);
  const resumeSettings = server.registerSettings(factoryResumeSettings);
  const steerMenuSettings = server.registerSettings(factorySteerMenuSettings);
  const displaySettings = server.registerSettings(factoryDisplaySettings);
  const metricsSettings = server.registerSettings(factoryMetricsSettings);
  const loader = createConfigLoader(hostSettings, registerPromptSettings(server, displaySettings), paseo);
  const readSettings = () => readCleanupSettings(cleanupSettings);
  const readSupervision = () => readSupervisionSettings(supervisionSettings);
  const isFactoryPaused = async () => {
    const settings = await readSupervision();
    return !settings || settings.paused === true;
  };
  const readQuotaSettings = () => readSupervisionSettings(supervisionSettings);
  const readResume = () => readResumeSettings(resumeSettings);
  const getZerosub = () => readZerosubStateSafe();
  const quotaDisplay = { getZerosub, getQuotaSampleMinutes: async () => (await readQuotaSettings())?.quotaSampleMinutes };
  const buildResumeBrief = createResumeBriefBuilder(loader, quotaDisplay);
  const delivery: SteerDeliveryDeps = {
    workerHandoverCli: (args) => createPaseoCli()(args),
    isFactoryPaused,
    getConfig: () => loader.loadEffectiveConfig(),
    assignmentQuiet: (paseo, sourceIds, targetId) => supervisionQuiet(paseo, [...sourceIds, targetId]),
    onQuotaBlocked: (paseo, workspaceId, agentId, reason, pool) =>
      requestQuotaFailover(paseo, workspaceId, agentId, reason, pool, {
        getSettings: readSupervision, getConfig: () => loader.loadEffectiveConfig(), delivery, getZerosub,
      }),
    getQuotaSampleMinutes: quotaDisplay.getQuotaSampleMinutes,
    getCleanupSettings: readSettings,
    getResumeSettings: readResume,
    getZerosub,
    buildBrief: buildResumeBrief,
    onTakeoverDelivered: async (paseo, batch, agentId) => {
      await recordTakeoverDelivery(paseo, batch, agentId);
    },
    keepChatHistory: async () => {
      if ((await readSettings())?.mode !== "clear") return true;
      const settings = await steerMenuSettings.read();
      return settings.status === "ready" && !settings.values.keepChatHistory ? false : "messages";
    },
  };
  // Dashboard and previews reuse recent repository facts. Confirmed actions read them again.
  const recentGh = cacheGh(createGh(), 60_000);
  const factoryTools = createFactoryTools(loader, hostSettings, delivery);
  const coordinatorTools = createCoordinatorTools(loader, hostSettings, delivery);
  const unavailableTools = new Set<string>();
  const attachTools = (request: PluginSessionOpenRequest, tools: typeof factoryTools.steer) => {
    const available = request.capabilities?.tools
      ? tools.filter(({ name }) => !request.capabilities.disabledTools.includes(name)) : [];
    if (available.length < tools.length) unavailableTools.add(request.agentId);
    else unavailableTools.delete(request.agentId);
    return available.length ? { ...request, tools: [...request.tools, ...available] } : request;
  };
  const automaticDelivery = { ...delivery, automatic: true };
  const bootDeps = {
    getDaemonStartedAt,
    daemonBootProgress: daemonBootProgress(),
    getRecentHours: async () => (await readResume())?.recentHours ?? RESUME_CLEAR_DEFAULTS.recentHours,
    getConfig: () => loader.loadEffectiveConfig(),
    normalizeContinuation: (paseo: any, agent: any) => adoptContinuation(paseo, agent),
    reportContinuation: (paseo: any, agent: any, scope: any, config: unknown) =>
      reportContinuationAssignment(paseo, agent, scope, config, { delivery: automaticDelivery }),
  };
  let bootChained = false;
  const bootOnce = (): void => {
    if (bootChained) return;
    bootChained = true;
    void ensureBootChecked(paseo, bootDeps).then((marks) => {
      if (marks === null) {
        bootChained = false;
        return;
      }
      return handleBootFinished(paseo, marks, { getSettings: readSupervision, getConfig: () => loader.loadEffectiveConfig(), delivery, getZerosub, buildBrief: buildResumeBrief });
    });
  };
  server.handle(factoryStatus, async (input, ctx) => {
    const status = await getStatus(input, ctx, loader, { ...quotaDisplay, gh: recentGh });
    const toolsUnavailable = [...status.steers, ...status.workers]
      .filter(({ id, archivedAt }) => !archivedAt && unavailableTools.has(id))
      .map(({ title, id }) => title || id);
    return { ...status, toolsUnavailable };
  });
  server.handle(factoryPlan, (input, ctx) => getPlan(input, ctx, loader));
  server.handle(factorySwitchPreview, (input, ctx) => previewSwitch(input, ctx, loader, { ...quotaDisplay, gh: recentGh }));
  server.handle(factorySwitch, (input, ctx) => applySwitch(input, ctx, loader, delivery));
  server.handle(factoryCheckpointPreview, (input, ctx) => previewCheckpoint(input, ctx, loader));
  server.handle(factoryCheckpoint, (input, ctx) => writeCheckpointRpc(input, ctx, loader));
  server.handle(factoryApply, (input, ctx) => applyPlan(input, ctx, loader));
  server.handle(factoryScopes, getScopes);
  server.handle(factoryScopesCandidates, getScopeCandidates);
  server.handle(factoryCleanup, getCleanup);
  server.handle(factoryResume, (input, ctx) => getResume(input, ctx, loader, quotaDisplay));
  const freshDeps = {
    ...delivery,
    readResetHistorySetting: async () => {
      const settings = await steerMenuSettings.read();
      if (settings.status !== "ready") throw new Error("Reset Steer could not read the chat history setting.");
      return settings.values.keepChatHistory;
    },
  };
  server.handle(factoryHandover, async (input, ctx) => {
    try {
      return await handover(input, ctx, loader, input.confirmation ? freshDeps : { ...freshDeps, gh: recentGh });
    } finally {
      if (input.confirmation) notifySteerFeed();
    }
  });
  server.handle(factoryFreshPreview, (input, ctx) => previewFresh(input, ctx, loader, { ...freshDeps, gh: recentGh }));
  server.handle(factoryFresh, async (input, ctx) => {
    try {
      return await applyFresh(input, ctx, loader, freshDeps);
    } finally {
      notifySteerFeed();
    }
  });
  server.handle(factoryWorkers, (input, ctx) => getWorkers(input, ctx, loader));
  server.handle(factoryModelsCatalog, getModelsCatalog);
  server.handle(factoryWorkerPick, (input, ctx) => pickWorker(input, ctx, loader, quotaDisplay));
  server.handle(factoryWorkerStart, (input, ctx) => startWorkerRpc(input, ctx, loader, quotaDisplay));
  server.handle(factoryDrain, runDrain);
  server.handle(factoryZeroSubStatus, () => readZeroSubStatus());
  server.handle(factoryQuota, (input, ctx) => getQuota(input, ctx, loader, quotaDisplay));
  server.handle(factoryAssignPreview, (input, ctx) => previewAssign(input, ctx, loader));
  server.handle(factoryAssign, (input, ctx) => applyAssign(input, ctx, loader));
  server.handle(factoryModelsList, (input, ctx) => listModels(input, ctx, loader, hostSettings));
  server.handle(factorySteerAddPreview, (input, ctx) => previewSteerAdd(input, ctx, loader, hostSettings));
  server.handle(factorySteerAdd, (input, ctx) => applySteerAddRpc(input, ctx, loader, hostSettings));
  server.handle(factoryLimitPolicy, setLimitPolicy);
  server.handle(factorySteerBrief, (input, ctx) => deliverSteerBriefRpc(input, ctx, delivery));
  server.handle(factoryResumeApply, (input, ctx) => applyResumeRpc(input, ctx, loader, delivery));
  server.handle(factorySteers, (_input, ctx) => {
    serveSteerSubscription(paseo, ctx, {
      readSettings,
      getConfig: () => loader.loadEffectiveConfig(),
      readSupervision,
      getZerosub,
    });
  });
  server.handle(factorySteerActivate, async (input, ctx) => {
    try {
      return await activateSteer(input, ctx, loader, delivery);
    } finally {
      notifySteerFeed();
    }
  });
  const workerPermissions = createWorkerPermissionHook(paseo, { lock: (name, action) => retryOnLockBusy(() => withLock(name, action)) });
  const removePermissionHook = server.addHook("agent.permission.before", (payload) => workerPermissions.before(payload));
  const removePermissionAfter = server.addHook("agent.permission.after", (payload) => workerPermissions.after(payload));
  const removeTurnBefore = server.addHook("agent.turn.before", async (payload, context) => {
    await handleTurnBefore(payload, context, { getConfig: () => loader.loadEffectiveConfig() });
    notifySteerFeed();
  });
  const removeTurnHook = server.addHook("agent.turn.after", async (payload, context) => {
    await handleTurnAfter(payload, context, {
      getResumeBrief: buildResumeBrief,
      delivery: automaticDelivery,
      getConfig: () => loader.loadEffectiveConfig(),
      getSupervisionSettings: readSupervision,
      supervision: {
        getSettings: readSupervision,
        getConfig: () => loader.loadEffectiveConfig(),
        delivery,
        getZerosub,
        buildBrief: buildResumeBrief,
      },
      getMetricsEnabled: async () => {
        const settings = await metricsSettings.read();
        return settings.status === "ready" && settings.values.enabled === true;
      },
      getZerosub,
    });
    notifySteerFeed();
  });
  const removeCreateHook = server.addHook("agent.create.after", async (payload, context) => {
    await handleCreateAfter(payload, context, { getSettings: readSupervision });
    notifySteerFeed();
  });
  // Stop supervision on archive, retaining completed reports.
  const removeArchiveHook = server.addHook("agent.archive.after", async (payload, context) => {
    unavailableTools.delete(payload.agent.id);
    workerPermissions.forget(payload.agent.id);
    await handleArchiveAfter(payload, context, { getSettings: readSupervision });
    notifySteerFeed();
  });
  const toolsUnavailablePrompt = "If a required Factory tool is unavailable, ask the user to use the Factory panel. This supersedes older Factory terminal instructions.";
  const removeRoleHook = server.addHook("agent.open.before", async ({ request }, context) => {
    if (request.purpose !== "interactive") return;
    workerPermissions.observeOpen(request);
    let labels = request.labels;
    if (labels?.["zerosub.continued-from"] && (!factoryIdentity(labels) || (labels["wsf.role"] === "steer" && !labels["wsf.steer-role"]))) {
      // An established continuation without recoverable role evidence stays read-only.
      if (labels["wsf.role"] === "steer") labels = { ...labels, "wsf.steer-role": "advisor" };
      try {
        const agents = await readPaseoAgents(context.paseo, { includeArchived: true });
        const current = agents.find((agent: any) => agent.id === request.agentId) ??
          (request.reason === "create" ? { ...request, id: request.agentId } : null);
        const resolved = continuedFromId(current) && resolveFactoryLabels(current, agents);
        if (resolved) labels = { ...labels, ...resolved };
      } catch (error) {
        console.error(`[factory] role identity lookup failed (${error instanceof Error ? error.message : String(error)})`);
      }
    }
    if (labels !== request.labels && labels) workerPermissions.observeOpen({ ...request, labels });
    const identity = request.workspaceId && !request.background ? factoryIdentity(labels) : null;
    const config = identity || labels?.["wsf.role"] === "steer" ? await loader.loadEffectiveConfig().catch(() => null) : null;
    const admission = identity && await readToolAdmission(context.paseo, { ...request, id: request.agentId, labels },
      config, request.reason === "create").catch(() => null);
    const eligible = admission && !providerIsSensitive(config, request.provider);
    if (identity && !eligible) unavailableTools.add(request.agentId);
    if (labels?.["wsf.role"] === "worker") {
      const attached = eligible && admission.role === "worker" ? attachTools(request, factoryTools.worker) : request;
      const additions = (workerEnvAdditions as unknown as (args: { labels: unknown; purpose: unknown; env: unknown }) => Record<string, string> | null)({
        labels, purpose: request.purpose, env: request.env,
      });
      const count = additions ? Object.keys(additions).length : 0;
      const workerShortId = (shortHolderId as unknown as (id: unknown) => string)(request.agentId);
      console.log(`[factory] worker env limits set: agent ${workerShortId}, reason ${request.reason}, env ${count}`);
      if (!identity && (!additions || count === 0)) return;
      const instruction = identity && unavailableTools.has(request.agentId)
        ? WORKER_TOOLS_UNAVAILABLE_PROMPT : rolePromptForOpen({ labels, purpose: request.purpose });
      return { ...attached, ...(count ? { env: { ...request.env, ...additions } } : {}),
        ...(identity && instruction ? { appendSystemPrompt: [...(request.appendSystemPrompt ?? []), instruction] } : {}) };
    }
    if (labels?.["wsf.role"] !== "steer") return;
    const role = labels["wsf.steer-role"] ?? request.metadata?.["wsf.steer-role"];
    let isAdvisor = role !== "coordinator";
    if (role === undefined && labels["wsf.slot"] && config) isAdvisor = isAdvisorSteer(config, labels);
    const envDefaults = isolatedSteerEnv(request.env, {
      sensitive: !config || isAdvisor || !request.provider || providerIsSensitive(config, request.provider),
    });
    const text = rolePromptForOpen({
      labels, purpose: request.purpose, isAdvisor,
    });
    if (!text) return;
    const shortId = (shortHolderId as unknown as (id: unknown) => string)(request.agentId);
    console.log(`[factory] role prompt ${ROLE_RULES_ID} appended: agent ${shortId}, reason ${request.reason}, role ${isAdvisor ? "advisor" : "steer"}`);
    const coordinator = !!eligible && !isAdvisor && !!request.workspaceId &&
      await hasCoordinatorTools(context.paseo, request.workspaceId).catch(() => false);
    const attached = eligible && admission.role === "steer" && !isAdvisor ? attachTools(request, coordinator ? coordinatorTools : factoryTools.steer) : request;
    const guidance = identity && !isAdvisor && unavailableTools.has(request.agentId) ? [toolsUnavailablePrompt] : [];
    if (coordinator) guidance.push("Use factory_scopes to find the scopes you coordinate. Pass scope to operate across workspaces. Preview with factory_assign, then confirm using its receipt.");
    return { ...attached, ...(Object.keys(envDefaults).length ? { env: { ...request.env, ...envDefaults } } : {}),
      appendSystemPrompt: [...(request.appendSystemPrompt ?? []), ...guidance, text] };
  });
  const stopCleanupTimer = startCleanupTimer({ paseo, isFactoryPaused, readSettings, getZerosub, getQuotaSettings: async () => ({ ...await readQuotaSettings(), quota: (await loader.loadEffectiveConfig()).quota }), keepChatHistory: delivery.keepChatHistory });
  const stopSupervisionTimer = startSupervisionTimer({ paseo, ensureBoot: bootOnce, retryPermissionWrites: workerPermissions.retry, getSettings: readSupervision, getConfig: () => loader.loadEffectiveConfig(), delivery, getZerosub, buildBrief: buildResumeBrief,
    finishQueuedSwitch: (paseo, workspaceId) => finishQueuedSwitch(paseo, workspaceId, loader, delivery),
  });
  const stopQuotaTimer = startQuotaTimer({ usage: paseo.usage, getSettings: readQuotaSettings });
  bootOnce();
  return () => {
    removePermissionHook();
    removePermissionAfter();
    removeTurnBefore();
    removeTurnHook();
    removeCreateHook();
    removeArchiveHook();
    removeRoleHook();
    stopCleanupTimer();
    stopSupervisionTimer();
    stopQuotaTimer();
  };
}
