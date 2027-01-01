import { nativeProfileProblem } from "../shared/native-profiles.js";
import { profileCatalogLabels } from "../shared/model-label.js";
import { profileKey, profileLabel } from "./core/profile-reference.mjs";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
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
  factoryPlan,
  factoryResume,
  factoryResumeApply,
  factoryScopes,
  factoryScopesCandidates,
  factoryStatus,
  factorySteerActivate,
  factorySteerBrief,
  factorySwitch,
  factorySwitchPreview,
  factoryLimitPolicy,
  factorySteerAdd,
  factorySteerAddPreview,
  factoryWorkerPick,
  factoryWorkerStart,
  factoryWorkers,
} from "../shared/factory.js";
import {
  assignFingerprint,
  checkpointFingerprint,
  freshFingerprint,
  type FreshPreviewIdentity,
  isPlanHash,
  steerAddFingerprint,
  switchFingerprint,
} from "../shared/preview.js";
import {
  applyPlanDomain,
  applyPlanMain,
  applyPlanName,
  normalizePlanAdopt,
  normalizePlanAdoptWorker,
} from "../shared/factory-args.js";
import {
  applyPlans,
  createAuthorization,
  createExecutors,
  fileProgress,
  storeAuthorization,
  withApplyLock,
} from "./core/apply.mjs";
import { AssignRefused, assignmentCheckpointHash, assignScope, saveAssignmentPreview, withAssignmentConfirmation } from "./core/assign.mjs";
import { activeMarker, activeScopeHolder, discoveredRepoPublic, liveSlotHolders, outgoingAssignmentRecords, scopeHolderAliases } from "./core/discovery.mjs";
import { collectCleanupCandidates } from "./core/cleanup.mjs";
import { isAdvisorSteer, providerIsSensitive, workerPriority } from "./core/config.mjs";
import { DRAIN_DEFAULT_TIMEOUT_MS, drain, parseTimeout } from "./core/drain.mjs";
import { createRunner } from "./core/factory.mjs";
import { cacheGh, createGh } from "./core/github.mjs";
import { createGit } from "./core/local.mjs";
import { buildCandidate, flagValue, formatCatalog, parseProviderModel, projectPermissionMode, resolveProfile, resolveWorkerPick, workerListRows, workerModelLine } from "./core/models.mjs";
import { accountExhausted, familyAccounts, profileFamily, QUOTA_DEFAULTS, readProfileHealth, storeProfileFailure } from "./core/quota.mjs";
import { applySteerAdd, formatSteerAddPreview, planSteerAdd } from "./core/steer-add.mjs";
import { planHash, WORKSPACE_REGISTRATION } from "./core/planner.mjs";
import { defaultCreateRewindClient } from "./core/rewind.mjs";
import { deliverSteerBrief, stageSteerBrief } from "./steer-brief.js";
import { formatWorkersText, readWorkers, workersReport } from "./core/supervision.mjs";
import { discoveryScopeAliases, guardScope, scopeHolder, ScopeGuardError } from "./core/scope-guard.mjs";
import { readSteerAction } from "./core/steer-action.mjs";
import { startScopedWorker } from "./core/workers.mjs";
import { formatStatus, scopeCandidates, scopeRows } from "./core/scopes-view.mjs";
import {
  LABEL,
  METADATA_KEY,
  createPaseoCli,
  lookupCreationReceipt,
  readPaseoAgents,
  readPaseoState,
  readPaseoWorkspaces,
} from "./core/paseo.mjs";
import { runtime } from "./core/runtime.mjs";
import { applyResume } from "./resume-apply.js";
import { deliverSteer, finishSteerDelivery, type SteerDeliveryDeps } from "./steer-delivery.js";
import { activationQuotaAdmission, readAdmissionSnapshot, readPrivacyAdmission, scopePublic, steerQuotaAdmission } from "./steer-admission.js";
import { hasActiveAgentWork } from "./agent-context.js";
import { defaultPickAddress, listScopes, sameScopeId } from "./core/scope.mjs";
import { AGENTS_KEY } from "./core/agent-state.mjs";
import {
  applyActiveMarker,
  buildResumeBrief,
  readScopeBriefContext,
  wantsScopeUserMessage,
  freshSteer,
  lastAssistantText,
  parseCheckpointBlock,
  readGitBrief,
  requireFreshPrivacy,
  resolveTargetEntry,
  SwitchRefused,
  steerStatus,
  switchSteer,
  workerResumeAnswer,
  writeCheckpoint,
} from "./core/steer.mjs";
import type { ConfigLoader, HostSettingsReader, HostSettingsState } from "./config.js";
import { collectSteerStates } from "./steer-feed.js";
import { handoverResetRule } from "../shared/steer-state.js";
import { noSuitableSteerPolicy, withWorkspaceLimitPolicy } from "./steer-routing.js";
import { getQuotaSampledAt, getQuotaSnapshot } from "./quota.js";
import { formatSteerQuota } from "./steer-quota-label.js";
import { withLock, workspaceLockName, withWorkspaceLock } from "./core/lock.mjs";
import { LIMIT_POLICY_KEY } from "../shared/limit-policy.js";
import { readZerosubStateSafe, resolveZerosub, zerosubAccountAliases, type ZerosubSource } from "./zerosub-runtime.js";
import { readZerosubState } from "./core/zerosub.mjs";
import { filterStaleWorkerEvents, isExplicitScopeWorker } from "./worker-wakes.js";
import { liveOpenTurnOf } from "../shared/auto-checkpoint.js";

function workspaceIdFromAddress(address: string): string | null {
  const prefixed = address.match(/^(?:workspace|worktree)\s*:\s*(.+)$/i);
  if (prefixed) return prefixed[1].trim() || null;
  if (/^wks_[A-Za-z0-9]+$/.test(address)) return address;
  return null;
}

/** Scope id of one agent snapshot from explicit Factory scope/repo labels. */
function agentScopeId(agent: any): string | null {
  const id = agent?.labels?.[LABEL.scope] ?? agent?.labels?.[LABEL.repo];
  return typeof id === "string" && id ? id : null;
}

/**
 * Resolves a scope address (scope id, wks_ id, path, legacy
 * local/ alias), or the scope of the current workspace when no address is
 * given. A workspace without a scope gets a clear message plus the plan
 * call that would adopt it; anything else passes through to legacy discovery.
 * Callers pass their snapshot so each RPC reads the daemon state once.
 */
async function resolveEntryForAddress(
  paseo: any,
  repo: string | undefined,
  workspaceId: string | undefined,
  state?: any,
): Promise<{ target: any; scope: any; workspaceId: string | null; deprecatedAlias: boolean }> {
  const address = repo?.trim() || (workspaceId ? `workspace:${workspaceId}` : "");
  if (!address) {
    throw new Error(
      "Which project? Pass a scope address (owner/repo, scope id, wks_…, folder path or unique folder/project name), or run the command inside a workspace.",
    );
  }
  const paseoState: any = state ?? (await readPaseoState(paseo));
  const resolved: any = resolveTargetEntry(address, paseoState);
  if (!resolved.scope) {
    const wid = workspaceIdFromAddress(address);
    const ws = wid ? paseoState.workspaces.find((w: any) => w.id === wid) : null;
    if (wid && !ws) throw new Error(
        `Unknown workspace ${JSON.stringify(wid)}. Check the id, or run /factory scopes to see the managed projects.`,
      );
    if (ws) {
      const title = ws.title ?? ws.name ?? ws.id;
      const suggestion =
        scopeCandidates(paseoState).find((c: any) => c.workspaceId === ws.id)?.suggestedPlan ??
        `/factory plan workspace:${ws.id}`;
      throw new Error(
        `Workspace "${title}" is not managed by the factory yet. To set it up, preview a plan: ${suggestion}`,
      );
    }
    // A bare name can only be a managed scope. In particular, a recreated
    // worktree can have a suffixed folder or now use the parent@branch id.
    if (/^[\w-][\w.@ -]*$/.test(address)) {
      const name = address.toLowerCase();
      const nearby = listScopes(paseoState)
        .filter((scope) => {
          if (scope.kind !== "workspace") return false;
          const id = scope.id.toLowerCase();
          return id.endsWith(`@${name}`) || (id.startsWith(`${name}-`) && /^\d+$/.test(id.slice(name.length + 1)));
        })
        .sort((a, b) => a.id.localeCompare(b.id) || a.workspaceId.localeCompare(b.workspaceId))
        .slice(0, 3)
        .map((scope) => `${JSON.stringify(scope.id)} (workspace:${scope.workspaceId})`);
      const hint = nearby.length ? ` Nearby live workspace scopes: ${nearby.join(", ")}.` : "";
      throw new Error(`Unknown scope ${JSON.stringify(address)}.${hint} Run /factory scopes to see the managed projects.`);
    }
  }
  return {
    target: resolved.entry,
    workspaceId: resolved.scope?.workspaceId ?? null,
    scope: resolved.scope ? { id: resolved.scope.id, kind: resolved.scope.kind } : null,
    deprecatedAlias: resolved.deprecatedAlias === true,
  };
}

type QuotaDisplaySource = ZerosubSource & { getQuotaSampleMinutes?: () => Promise<number | undefined>; gh?: (args: string[]) => string };

async function steerQuotaFormatter(config: any, source: QuotaDisplaySource) {
  const [zerosub, quotaSampleMinutes] = await Promise.all([resolveZerosub(source), source.getQuotaSampleMinutes?.()]);
  const sample = {
    config, zerosub, accountAliases: zerosubAccountAliases(zerosub),
    snapshot: getQuotaSnapshot(), quotaSampledAt: getQuotaSampledAt(), now: Date.now(), quotaSampleMinutes,
  };
  return (agent: Parameters<typeof formatSteerQuota>[0]) => formatSteerQuota(agent, sample);
}

export async function getStatus(
  input: RpcInput<typeof factoryStatus>,
  { paseo }: Pick<PluginHandlerContext, "paseo">,
  loader: ConfigLoader,
  quotaSource: QuotaDisplaySource = {},
): Promise<any> {
  const snapshot: any = input.workspaceView && input.workspaceId && !input.repo && !input.agentId
    ? await readPaseoState(paseo) : null;
  if (snapshot) {
    const workspace = snapshot.workspaces.find((entry: any) => entry.id === input.workspaceId && !entry.archivedAt);
    if (!workspace) throw new Error("This workspace is unavailable. Open it again in Paseo.");
    if (!listScopes(snapshot).some((scope: any) => scope.workspaceId === input.workspaceId)) {
      return { repo: workspace.title ?? workspace.name ?? "Workspace", workspace: { id: workspace.id }, steers: [], workers: [], unregistered: true };
    }
  }
  const { config, discovery, scope, deprecatedAlias, status } = await discoverOne(
    paseo,
    loader,
    input.repo,
    input.workspaceId,
    input.agentId ?? null,
    undefined,
    snapshot,
    quotaSource.gh,
  );
  const quota = status.steers.length ? await steerQuotaFormatter(config, quotaSource) : null;
  const limitPolicy = noSuitableSteerPolicy(withWorkspaceLimitPolicy(config, discovery.mainWorkspace?.metadata));
  const result = {
    ...status,
    limitPolicy,
    steers: status.steers.map((steer: any) => steer.superseded || !quota ? steer : { ...steer, quota: quota(steer) }),
    scope,
    deprecatedAlias,
  };
  return { ...result, text: (formatStatus as any)(result, config.usage?.warnContextTokens) };
}

export async function getScopes(
  _input: RpcInput<typeof factoryScopes>,
  { paseo }: PluginHandlerContext,
): Promise<any> {
  return { rows: scopeRows(await readPaseoState(paseo)) };
}

export async function getScopeCandidates(
  _input: RpcInput<typeof factoryScopesCandidates>,
  { paseo }: PluginHandlerContext,
): Promise<any> {
  return { rows: scopeCandidates(await readPaseoState(paseo)) };
}

export async function getCleanup(
  _input: RpcInput<typeof factoryCleanup>,
  { paseo }: PluginHandlerContext,
): Promise<any> {
  const cleanupOptions: any = { git: createGit() };
  return { candidates: collectCleanupCandidates(await readPaseoState(paseo), cleanupOptions) };
}

async function scopeResumeContext(paseo: any, status: any, agentState: any, git: any, agentId: string | null, briefed = false) {
  if (agentId && status.workers?.some((worker: any) => worker.id === agentId)) return null;
  const active = activeScopeHolder((liveSlotHolders as any)(status.steers, status.state?.activeSteer), status.state);
  return readScopeBriefContext(paseo, status, agentState, active?.id ?? null,
    { answer: !briefed, userMessage: wantsScopeUserMessage(status, git) });
}

export async function getResume(
  input: RpcInput<typeof factoryResume>,
  { paseo }: Pick<PluginHandlerContext, "paseo">,
  loader: ConfigLoader,
  quotaSource: QuotaDisplaySource = {},
): Promise<any> {
  const agentId = input.agentId?.trim() || null;
  const { config, discovery, scope, deprecatedAlias, status, snapshot } = await discoverOne(paseo, loader, input.repo?.trim() || undefined, input.workspaceId, agentId);
  // Tool replies become agent context. An explicit agent ID changes the
  // subject of the brief, while the calling tab still receives its output.
  const recipients = new Set([agentId, input.callerId?.trim()].filter((id): id is string => Boolean(id)));
  const checkRecipients = async () => {
    for (const id of recipients) {
      const live = (await paseo.agents.ref(id).refresh())?.agent;
      if (live?.id !== id || live.archivedAt || live.background === true ||
          (!agentScopeId(live) && !status.steers.some((steer: any) => steer.id === id) &&
           !snapshot.workspaces.some((workspace: any) => (readWorkers as any)(workspace.metadata)[id]))) {
        throw new Error("Resume brief unavailable: the recipient has no verified Factory identity.");
      }
      const privacy = await readPrivacyAdmission(live, { paseo, getConfig: () => loader.loadEffectiveConfig() }, discovery.mainWorkspace?.id);
      if (!privacy.allowed) throw new Error(`Resume brief unavailable: ${privacy.reason}.`);
    }
  };
  if (recipients.size) await checkRecipients();
  const git = createGit();
  const agentState = discovery.mainWorkspace?.metadata?.[AGENTS_KEY] ?? null;
  const gitBrief = status.workspace ? readGitBrief(git, status.workspace.directory, status.checkpoint?.git ?? null) : null;
  const briefOptions: any = {
    agentId,
    cwd: input.cwd,
    context: await scopeResumeContext(paseo, status, agentState, gitBrief, agentId),
    workerLastAnswer: await workerResumeAnswer(paseo, status, agentId),
    promptOptions: await loader.loadPromptOptions(paseo),
    agentState,
    assignments: discovery.assignmentRecords ?? [],
    git: gitBrief,
    scope: discovery.scope ?? scope ?? null,
    config,
    workerModel: await liveWorkerModelLine(config, discovery, quotaSource),
    showSteerQuota: status.steers.length ? await steerQuotaFormatter(config, quotaSource) : null,
  };
  const brief: string = buildResumeBrief(status, briefOptions);
  const restartInterrupted = status.restartInterrupted ?? [];
  if (recipients.size) await checkRecipients();
  return {
    scope: scope?.id ?? status.repo,
    kind: scope?.kind ?? null,
    epoch: status.state?.epoch ?? null,
    agentId,
    brief,
    openWorkers: status.openWorkers ?? [],
    interrupted: status.checkpoint?.interrupted ?? null,
    ...(restartInterrupted.length ? { restartInterrupted } : {}),
    deprecatedAlias,
    scopeInfo: scope,
  };
}

/**
 * Builds the resume brief for one agent (shared by the resume RPC and the
 * turn hook, which sends the brief after a verified resume clear). Scope
 * resolution mirrors getResume: the agent's scope label wins, else the
 * workspace address.
 */
export function createResumeBriefBuilder(loader: ConfigLoader, quotaSource: QuotaDisplaySource = {}) {
  return async (paseo: any, workspaceId: string, agentId: string, options?: { briefed?: boolean }): Promise<string> => {
    const { config, discovery, scope, status, snapshot } = await discoverOne(paseo, loader, undefined, workspaceId, agentId);
    const metadata = discovery.mainWorkspace?.metadata;
    status.openWorkers = await filterStaleWorkerEvents(paseo, metadata,
      (status.openWorkers ?? []).map((entry: any) => ({ ...entry, workerId: entry.id })));
    const git = createGit();
    const gitBrief = status.workspace ? readGitBrief(git, status.workspace.directory, status.checkpoint?.git ?? null) : null;
    const briefOptions: any = {
      agentId,
      briefed: options?.briefed,
      context: await scopeResumeContext(paseo, status, metadata?.[AGENTS_KEY], gitBrief, agentId, options?.briefed),
      workerLastAnswer: await workerResumeAnswer(paseo, status, agentId),
      promptOptions: await loader.loadPromptOptions(paseo),
      agentState: metadata?.[AGENTS_KEY] ?? null,
      assignments: discovery.assignmentRecords ?? outgoingAssignmentRecords(snapshot.workspaces, status.workspace?.id,
        (discovery.steers?.labelled ?? []).map((steer: any) => steer.id)),
      git: gitBrief,
      scope: discovery.scope ?? scope ?? null,
      config,
      quotaSnapshot: getQuotaSnapshot(),
      zerosub: await resolveZerosub(quotaSource),
      workerModel: await liveWorkerModelLine(config, discovery, quotaSource),
    };
    return buildResumeBrief(status, briefOptions);
  };
}

export async function applyResumeRpc(
  input: RpcInput<typeof factoryResumeApply>,
  { paseo }: Pick<PluginHandlerContext, "paseo">,
  loader: ConfigLoader,
  extra?: SteerDeliveryDeps,
): Promise<any> {
  let tookOver: { from: string; to: string; epoch: number } | null = null;
  let takeoverSkipped: string | null = null;
  const applied = await applyResume(
    paseo,
    {
      workspaceId: input.workspaceId,
      agentId: input.agentId,
      ...(input.fingerprint ? { fingerprint: input.fingerprint } : {}),
    },
    {
      ...extra,
      getConfig: () => loader.loadEffectiveConfig(),
      buildBrief: extra?.buildBrief ?? createResumeBriefBuilder(loader, extra),
      refreshWorker: async (workspaceId, workerId) => {
        const { options } = await freshRpcOptions({ workspaceId, workerId }, paseo, loader, extra);
        return freshSteer({ ...options, apply: true, requireRefreshMode: "rewind" });
      },
      beforeDelivery: input.takeover === true ? async () => {
        try {
          tookOver = await takeoverIfNonActive(paseo, loader, input.agentId);
        } catch (error) {
          takeoverSkipped = error instanceof Error ? error.message : String(error);
        }
      } : undefined,
    },
  );
  const switched = tookOver as { from: string; to: string; epoch: number } | null;
  return {
    ...applied,
    tookOver,
    takeoverSkipped,
    detail:
      `${applied.detail}` +
      (switched ? ` Steer ${switched.to} is now in charge (was ${switched.from}, round ${switched.epoch}).` : "") +
      (takeoverSkipped ? ` Takeover skipped: ${takeoverSkipped}` : ""),
  };
}

/**
 * Self-takeover after a resume: makes the steer the active one when it is
 * not. Returns null when it already is. Advisors refuse (they never
 * coordinate), as does any other switch refusal.
 */
async function takeoverIfNonActive(
  paseo: any,
  loader: ConfigLoader,
  agentId: string,
): Promise<{ from: string; to: string; epoch: number } | null> {
  const snapshot: any = await readPaseoState(paseo);
  const found: any = snapshot.agents.find((a: any) => a.id === agentId);
  const scopeId = agentScopeId(found);
  const slot = found?.labels?.[LABEL.slot];
  if (!scopeId) throw new Error("agent has no factory scope label");
  if (typeof slot !== "string" || !/^[A-Z]$/.test(slot)) throw new Error("agent has no steer slot label");
  const config = await loader.loadEffectiveConfig();
  if (isAdvisorSteer(config, found.labels, found.metadata)) {
    throw new Error("advisor steers never coordinate");
  }
  const { target } = await resolveEntryForAddress(paseo, scopeId, undefined, snapshot);
  const runnerOptions: any = { config, client: paseo, gh: createGh(), git: createGit() };
  const [discovery] = await createRunner(runnerOptions).discoverAll([target], { state: snapshot });
  const status: any = steerStatus(discovery);
  if (status.state?.activeSteer === slot) return null;
  const switchOptions: any = {
    client: paseo,
    discovery,
    promptOptions: await loader.loadPromptOptions(paseo),
    toSlot: slot,
    apply: true,
    send: false,
    git: createGit(),
    config,
    callerId: agentId,
    paseoCli: createPaseoCli(),
  };
  const switched: any = await switchSteer(switchOptions);
  return { from: switched.from, to: switched.to, epoch: switched.epoch };
}

function freshPrivacyReader(paseo: any, loader: ConfigLoader, deps?: SteerDeliveryDeps) {
  return (agent: any, workspaceId: string) => readPrivacyAdmission(agent, {
    ...deps, paseo, getConfig: () => loader.loadEffectiveConfig(),
  }, workspaceId);
}

type FreshInput = RpcInput<typeof factoryFreshPreview>;
type FreshDeps = SteerDeliveryDeps & {
  lookupFreshReceipt?: typeof lookupCreationReceipt;
  readResetHistorySetting?: () => Promise<boolean>;
};

async function readResetHistory(deps?: FreshDeps) {
  if (!deps?.readResetHistorySetting) throw new Error("Reset Steer could not read the chat history setting.");
  return deps.readResetHistorySetting();
}

async function freshPolicy(paseo: any, loader: ConfigLoader, deps: FreshDeps | undefined, discovery: any, config?: any) {
  const [snapshot, providers, workspace] = await Promise.all([
    readAdmissionSnapshot({ ...deps, getConfig: () => config ?? loader.loadEffectiveConfig() }),
    config ? discovery.providers : paseo.providers.snapshot().then((result: any) => result.entries ?? []),
    config ? discovery.mainWorkspace : paseo.workspaces.ref(discovery.mainWorkspace.id).refresh(),
  ]);
  const scope = workspace?.metadata?.[METADATA_KEY]?.scope;
  const repoPublic = scope ? scope.kind === "github" ? await scopePublic(workspace, deps ?? {}) : null
    : discoveredRepoPublic(discovery);
  const quotaSnapshot = snapshot.quotaSampledAt !== null && snapshot.nowMs >= snapshot.quotaSampledAt &&
    snapshot.nowMs - snapshot.quotaSampledAt <= 30 * 60_000 ? snapshot.quota : null;
  return { config: snapshot.config, providers, repoPublic, quotaSnapshot, zerosub: snapshot.zerosub,
    quotaExhaustedPct: snapshot.config.quota?.exhaustedPct };
}

async function freshRpcOptions(input: FreshInput, paseo: any, loader: ConfigLoader, deps?: FreshDeps) {
  const resetting = input.resetQuota !== undefined;
  const resetHistory = resetting ? await readResetHistory(deps) : null;
  const found = await discoverOne(paseo, loader, input.repo, input.workspaceId, input.workerId, undefined, undefined, deps?.gh);
  const { config, discovery } = found;
  if (input.resetQuota !== undefined && (!input.slot || input.workerId)) {
    throw new Error("Reset Steer requires a steer slot.");
  }
  if (resetting && (input.keepChatHistory !== undefined || input.provider || input.model)) {
    throw new Error("Reset Steer uses the current chat history setting and provider route.");
  }
  const policy = await freshPolicy(paseo, loader, deps, discovery, config);
  const options: any = {
    client: paseo, discovery, config, slot: input.slot ?? null, workerId: input.workerId ?? null,
    provider: input.provider ?? null, model: input.model ?? null,
    ...(resetHistory || input.keepChatHistory === true ? { requireRefreshMode: "new-agent" } : {}),
    git: createGit(), rewindClient: deps?.rewindClient ?? defaultCreateRewindClient,
    promptOptions: await loader.loadPromptOptions(paseo), admitTarget: freshPrivacyReader(paseo, loader, deps),
    quotaSnapshot: policy.quotaSnapshot, zerosub: policy.zerosub, repoPublic: policy.repoPublic,
    readPolicy: () => freshPolicy(paseo, loader, deps, discovery),
    lookupReceipt: deps?.lookupFreshReceipt ?? lookupCreationReceipt,
    moveResetWorkers: resetting, paseoCli: deps?.workerHandoverCli,
    ...(deps?.lock ? { lock: deps.lock } : {}),
  };
  return { ...found, options, resetHistory };
}

async function confirmResetQuota(
  input: FreshInput, sourceId: unknown, found: Awaited<ReturnType<typeof freshRpcOptions>>, paseo: any, deps?: FreshDeps,
) {
  if (input.resetQuota === undefined) return;
  const source = found.snapshot.agents.find((agent: any) => agent.id === sourceId);
  if (!source) throw new Error("Reset Steer source is unavailable.");
  const entries = found.discovery.mainWorkspace.metadata?.[AGENTS_KEY] ?? {};
  const quota = await steerQuotaAdmission(source, entries[source.id], { ...deps, paseo, getConfig: async () => found.config }, entries);
  if (quota.pendingMove) throw new Error("Reset Steer waits for the account move to settle.");
  if ((quota.confirmation ?? "available") !== input.resetQuota) {
    throw new Error("Something changed since the Reset Steer confirmation. Review the current quota and confirm again.");
  }
}

export async function previewFresh(
  input: RpcInput<typeof factoryFreshPreview>,
  { paseo }: PluginHandlerContext,
  loader: ConfigLoader,
  deps?: FreshDeps,
): Promise<any> {
  const found = await freshRpcOptions(input, paseo, loader, deps);
  const dry: any = await freshSteer(found.options);
  if (dry.refreshMode !== "noop") await confirmResetQuota(input, dry.from, found, paseo, deps);
  const { scope, deprecatedAlias } = found;
  return {
    repo: dry.repo,
    workspaceId: dry.workspaceId,
    slot: dry.slot,
    kind: dry.kind,
    workerId: dry.workerId,
    from: dry.from,
    epoch: dry.epoch,
    profile: dry.profile,
    provider: dry.provider,
    model: dry.model,
    routeEvidence: dry.routeEvidence,
    packet: dry.packet,
    packetChars: dry.packetChars,
    checkpoint: dry.checkpoint,
    checkpointAt: dry.checkpointAt ?? null,
    warnings: Array.isArray(dry.warnings) ? dry.warnings : [],
    refreshMode: dry.refreshMode ?? "new-agent",
    keepsMessages: dry.keepsMessages === true,
    workerCount: dry.workerCount,
    fingerprint: freshFingerprint(freshIdentityOf(dry)),
    scope,
    deprecatedAlias,
  };
}

function freshIdentityOf(dry: any): FreshPreviewIdentity {
  return {
    repo: dry.repo,
    workspaceId: typeof dry.workspaceId === "string" ? dry.workspaceId : null,
    slot: dry.slot,
    from: typeof dry.from === "string" ? dry.from : null,
    epoch: dry.epoch,
    refreshMode: typeof dry.refreshMode === "string" ? dry.refreshMode : null,
    provider: typeof dry.provider === "string" ? dry.provider : null,
    model: typeof dry.model === "string" ? dry.model : null,
    checkpointAt: typeof dry.checkpointAt === "string" ? dry.checkpointAt : null,
    routeBinding: dry.routeBinding ?? null,
  };
}

/**
 * Stages the applied packet for later delivery: on deliver=stage, or after a
 * send that was attempted and failed (partial apply: the state stands, the
 * retry stays available through factory.steer.brief). A staging failure never
 * fails the apply; it is only reported.
 */
async function stageAppliedPacket(
  paseo: any,
  args: { workspaceId: unknown; agentId: unknown; packet: unknown; kind: string; epoch: number; deliver: unknown; deliveryError: unknown },
  deps?: FreshDeps,
): Promise<{ staged: boolean; stagedTo: string | null; stagingError: string | null; stageId?: string }> {
  const quiet = { staged: false, stagedTo: null, stagingError: null };
  const packet = typeof args.packet === "string" && args.packet.trim() ? args.packet : null;
  const agentId = typeof args.agentId === "string" && args.agentId ? args.agentId : null;
  const workspaceId = typeof args.workspaceId === "string" && args.workspaceId ? args.workspaceId : null;
  if (!packet || !agentId || !workspaceId) return quiet;
  if (args.deliver !== "stage" && (args.deliveryError === null || args.deliveryError === undefined)) return quiet;
  try {
    const { stageId } = await stageSteerBrief(paseo, { workspaceId, agentId, packet, kind: args.kind, epoch: args.epoch }, deps);
    return { staged: true, stagedTo: agentId, stagingError: null, stageId };
  } catch (error) {
    return { staged: false, stagedTo: null, stagingError: error instanceof Error ? error.message : String(error) };
  }
}

export async function applyFresh(
  input: RpcInput<typeof factoryFresh>,
  { paseo }: PluginHandlerContext,
  loader: ConfigLoader,
  deps?: FreshDeps,
  omitBrief = false,
): Promise<any> {
  const found = await freshRpcOptions(input, paseo, loader, deps);
  const { discovery, options: dryOptions } = found;
  const confirmPreview = (candidate: any) => {
    if (freshFingerprint(freshIdentityOf(candidate)) !== input.fingerprint) {
      throw new Error("Something changed since the Fresh preview. Open the preview again and confirm the new route.");
    }
  };
  const dry: any = await freshSteer(dryOptions);
  if (Boolean(input.archivePrevious) !== (dry.refreshMode === "new-agent")) {
    throw new Error(input.resetQuota === undefined ? "Confirm the archive action shown in the Fresh preview." :
      "Something changed since the Reset Steer preview. Review the current rewind or archive action and confirm again.");
  }
  confirmPreview(dry);
  if (dry.refreshMode !== "noop") await confirmResetQuota(input, dry.from, found, paseo, deps);
  const lookupReceipt = deps?.lookupFreshReceipt ?? lookupCreationReceipt;
  const stage = !omitBrief && (input.deliver === "stage" || input.resetQuota === "unknown" || input.resetQuota === "depleted");
  if (stage && dry.kind === "worker" && dry.refreshMode === "new-agent") {
    throw new Error("For a replacement worker, confirm delivery to the new agent.");
  }
  const applyOptions: any = {
    ...dryOptions, apply: true,
    confirmPreview: input.resetQuota === undefined ? confirmPreview : async (candidate: any) => {
      confirmPreview(candidate);
      if (candidate.refreshMode !== "noop" && await readResetHistory(deps) !== found.resetHistory) {
        throw new Error("Something changed since the Reset Steer preview. Review the current chat history setting and confirm again.");
      }
    },
    send: !omitBrief && !stage,
    stageRewind: stage,
    ...(stage ? { stageReplacement: (args: { workspaceId: string; agentId: string; packet: string; epoch: number }) =>
      stageSteerBrief(paseo, { ...args, kind: "fresh" }, deps) } : {}),
    archivePrevious: input.archivePrevious === true,
    lookupReceipt,
    execute: (createExecutors as any)({ client: paseo, getZerosub: () => resolveZerosub(deps ?? {}),
      lookupReceipt }),
    requireRefreshMode: dry.refreshMode,
  };
  let applied: any;
  try {
    applied = await freshSteer(applyOptions);
  } catch (error) {
    const packet = (error as { packet?: unknown } | null)?.packet;
    const from = typeof dry.from === "string" && dry.from ? dry.from : null;
    const workspaceId = typeof dry.workspaceId === "string" && dry.workspaceId ? dry.workspaceId : null;
    if (!omitBrief && typeof packet === "string" && packet.trim() && from && workspaceId) {
      try {
        await stageSteerBrief(paseo, { workspaceId, agentId: from, packet, kind: "fresh", epoch: dry.epoch });
      } catch {
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`${message} The brief is staged for this tab; open Review brief in Factory.`);
    }
    throw error;
  }
  const { routeBinding: _internalRoute, recordingError, ...result } = applied;
  if (omitBrief || !applied.applied) return { ...result, ...(recordingError ? { stagingError: recordingError } : {}) };
  const destination = typeof applied.to === "string" && applied.to ? applied.to : applied.from;
  const staged = applied.stageId ? { staged: true, stagedTo: destination, stagingError: null, stageId: applied.stageId } :
    recordingError && applied.refreshMode === "rewind" ? { staged: false, stagedTo: null, stagingError: recordingError } :
    await stageAppliedPacket(paseo, {
      workspaceId: dry.workspaceId,
      agentId: destination,
      packet: applied.packet,
      kind: "fresh",
      epoch: applied.epoch,
      deliver: stage ? "stage" : input.deliver,
      deliveryError: applied.deliveryError,
    }, deps);
  // Keep the packet in Factory state if the destination changed during Fresh.
  // Composer insertion rechecks admission when it fetches the stage.
  if (staged.staged || applied.deliveryError || recordingError) {
    try {
      await requireFreshPrivacy({ client: paseo, workspaceId: dry.workspaceId,
        scopeId: discovery.mainWorkspace?.metadata?.[METADATA_KEY]?.scope?.id,
        epoch: applied.epoch, agentId: destination, admitTarget: dryOptions.admitTarget,
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return { ...result, packet: "", packetChars: 0, staged: false, stagedTo: null, stagingError: detail,
        deliveryError: applied.deliveryError ?? detail };
    }
  }
  return {
    ...result,
    ...staged,
    stagingError: recordingError ?? staged.stagingError,
  };
}

export async function deliverSteerBriefRpc(
  input: RpcInput<typeof factorySteerBrief>,
  { paseo }: PluginHandlerContext,
  delivery?: SteerDeliveryDeps,
): Promise<any> {
  return deliverSteerBrief(paseo, input, delivery);
}

function checkedEnrollmentSlots(raw: string[] | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  if (raw.length !== 1) throw new Error("--slots expects one live coordinator letter A-Z for initial enrollment");
  return [checkedSlot(raw[0], "--slots")];
}

/** Paseo profiles in the configured steer order, followed by the rest. */
async function sortedNativeProfiles(paseo: PluginHandlerContext["paseo"], config: any) {
  const priority: string[] = config.steers?.priority ?? [];
  const order = (id: string) => {
    const index = priority.indexOf(config.nativeProfileIds?.[id]);
    return index < 0 ? Infinity : index;
  };
  return [...(await paseo.config.get()).config.agentProfiles ?? []].sort((a, b) => order(a.id) - order(b.id));
}

function profileChoice(profile: Awaited<ReturnType<typeof sortedNativeProfiles>>[number], catalog: Parameters<typeof profileCatalogLabels>[1], reason: string | null) {
  const [, model, thinking] = profileCatalogLabels(profile, catalog);
  return { id: profile.id, name: profile.name.trim() || profile.id, provider: profile.provider,
    icon: profile.icon, color: profile.color, model, thinking, reason };
}

export async function getPlan(
  input: RpcInput<typeof factoryPlan>,
  { paseo }: PluginHandlerContext,
  loader: ConfigLoader,
  extra?: ZerosubHandlerExtra,
): Promise<any> {
  const registration = input.registerWorkspace === true;
  if (registration && (!input.workspaceId ||
      Object.keys(input).some((key) => !["workspaceId", "registerWorkspace", "accountId", "profileId"].includes(key)))) {
    throw new Error("Open Factory in the workspace you want to register.");
  }
  const config = await loader.loadEffectiveConfig();
  const profile = input.profileId === undefined ? undefined : config.nativeProfileIds?.[input.profileId];
  if (input.profileId !== undefined && (!registration || !profile)) throw new Error("This Paseo profile is no longer available. Choose another one.");
  const slots = checkedEnrollmentSlots(input.slots);
  const repos = input.repos ?? [];
  const localFlags = input.local ?? [];
  const hubFlags = input.hub ?? [];
  if (repos.length + localFlags.length + hubFlags.length + (input.workspaceId ? 1 : 0) > 1) {
    throw new Error("plan takes at most one workspace address; enroll one existing workspace at a time");
  }
  for (const flag of localFlags) {
    if (!flag?.trim()) throw new Error("--local needs a directory path");
    const abs = resolve(flag);
    try {
      if (!statSync(abs).isDirectory()) throw new Error();
    } catch {
      throw new Error(`--local path ${flag} does not exist or is not a directory`);
    }
  }
  // --hub plans a hub-kind scope: a directory path or a
  // worktree workspace id (workspace:<id>, worktree:<id> or bare wks_…).
  const hubEntries = hubFlags.map((flag) => {
    if (!flag?.trim()) throw new Error("--hub needs a directory path or workspace:<id>");
    const trimmed = flag.trim();
    const prefixed = trimmed.match(/^(?:workspace|worktree)\s*:\s*(.+)$/i);
    if (prefixed) {
      const workspace = prefixed[1].trim();
      if (!workspace) throw new Error(`--hub needs a workspace id, got ${flag}`);
      return { workspace, hub: true };
    }
    if (/^wks_[A-Za-z0-9]+$/.test(trimmed)) return { workspace: trimmed, hub: true };
    const abs = resolve(trimmed);
    try {
      if (!statSync(abs).isDirectory()) throw new Error();
    } catch {
      throw new Error(`--hub path ${flag} does not exist or is not a directory`);
    }
    return { local: abs, hub: true };
  });
  // No address: plan the scope of the current workspace (one shared snapshot).
  const snapshot: any = repos.length || localFlags.length || hubEntries.length ? null : await readPaseoState(paseo);
  let entries: any[] = input.workspaceId ? [{ workspaceId: input.workspaceId }]
    : snapshot
    ? [(await resolveEntryForAddress(paseo, undefined, input.workspaceId, snapshot)).target]
    : [...repos, ...localFlags.map((p) => ({ local: resolve(p) })), ...hubEntries];
  // Single-entry options attach in order (name, main, domain); each helper
  // re-validates count and conflicts for direct RPC callers.
  if (input.name !== undefined) entries = applyPlanName(entries, input.name) as any[];
  if (input.main !== undefined) entries = applyPlanMain(entries, input.main) as any[];
  if (input.domain !== undefined) entries = applyPlanDomain(entries, input.domain) as any[];
  const adopt = normalizePlanAdopt(input.adopt ?? {}, entries.length);
  const adoptWorker = normalizePlanAdoptWorker(input.adoptWorker ?? {}, entries.length);
  const detach = input.detach ?? false;
  const sourceCheckpoint = input.sourceCheckpoint;
  const runnerOptions: any = { config, client: paseo, gh: createGh(), git: createGit(), getZerosub: () => readHandlerZerosub(extra) };
  const runner = createRunner(runnerOptions);
  const creationId = randomUUID();
  const planOptions: any = { adopt, adoptWorker, detach, sourceCheckpoint, creationId, accountId: input.accountId, profile, ...(slots ? { slots } : {}), ...(snapshot ? { state: snapshot } : {}),
    ...(registration ? { enrollmentVersion: WORKSPACE_REGISTRATION } : {}) };
  const plans = await runner.runPlans(entries, planOptions);
  const hash = planHash(plans, config);
  if (registration ? plans[0].status === "pending" : plans.some((p: any) => p.ops.length)) {
    const authOptions: any = {
      entries,
      adopt,
      adoptWorker,
      detach,
      sourceCheckpoint,
      creationId,
      accountId: input.accountId,
      profile,
      ...(slots ? { slots } : {}),
    };
    storeAuthorization(runtime().planDir, createAuthorization(plans, config, authOptions), config);
  }
  let profiles;
  if (registration && (plans[0] as any)?.creation) {
    const [native, { entries: catalog }] = await Promise.all([sortedNativeProfiles(paseo, config), paseo.providers.snapshot()]);
    profiles = native.map((entry) => profileChoice(entry, catalog,
      nativeProfileProblem(entry) ?? (config.profiles[config.nativeProfileIds?.[entry.id]]?.advisor ? "Advisor only" : null)));
  }
  return { hash, profiles, plans: plans.map((plan: any) => ({
    ...plan,
    ops: plan.ops.map((op: any) => {
      if (op.kind !== "paseo.agent.create" || !op.params.config) return op;
      const { systemPrompt, options, ...config } = op.params.config;
      return { ...op, params: { ...op.params, config } };
    }),
  })) };
}

export async function setLimitPolicy({ workspaceId, policy }: RpcInput<typeof factoryLimitPolicy>, { paseo }: PluginHandlerContext) {
  return withLock(workspaceLockName(workspaceId), async (held: { verify: () => void }) => {
    const workspace = paseo.workspaces.ref(workspaceId);
    if (!(await workspace.refresh())?.metadata?.[METADATA_KEY]) throw new Error("Register this workspace first.");
    held.verify();
    await workspace.setMetadata({ [LIMIT_POLICY_KEY]: policy });
    return { policy };
  });
}

function checkedSlot(raw: string, what: string): string {
  const slot = String(raw).trim().toUpperCase();
  if (!/^[A-Z]$/.test(slot)) throw new Error(`${what} expects a single slot letter A-Z`);
  return slot;
}

/** One snapshot per RPC: config, state, scope resolution, discovery, status. Explicit address wins, else the agent's scope label, else the caller workspace. */
async function discoverOne(
  paseo: any,
  loader: ConfigLoader,
  repo: string | undefined,
  workspaceId?: string,
  agentId?: string | null,
  settingsState?: HostSettingsState,
  observedSnapshot?: any,
  gh: (args: string[]) => string = createGh(),
): Promise<any> {
  const config = await loader.loadEffectiveConfig(settingsState);
  const snapshot: any = observedSnapshot ?? await readPaseoState(paseo);
  const agent: any = agentId ? (snapshot.agents ?? []).find((a: any) => a?.id === agentId) ?? null : null;
  const workerWs = !repo && agentId && !agentScopeId(agent)
    ? (snapshot.workspaces ?? []).find((w: any) => (readWorkers as any)(w.metadata)[agentId]) ?? null
    : null;
  const address = repo?.trim() || (agent ? agentScopeId(agent) ?? (workerWs ? `workspace:${workerWs.id}` : undefined) : undefined);
  const { target, scope, workspaceId: scopeWorkspaceId, deprecatedAlias } = await resolveEntryForAddress(paseo, address, workspaceId, snapshot);
  const runner = createRunner({ config, client: paseo, gh, git: createGit() } as any);
  // An enrolled scope already names its workspace, so only that checkout is read.
  const directory = scopeWorkspaceId && (snapshot.workspaces ?? []).find((w: any) => w.id === scopeWorkspaceId)?.workspaceDirectory;
  const scan: any = { state: snapshot, scanRoots: !scope, ...(directory ? { knownDirs: [directory] } : {}) };
  const [discovery] = await runner.discoverAll([target], scan);
  return {
    config,
    runner,
    discovery,
    scope,
    deprecatedAlias,
    snapshot,
    agent,
    status: (steerStatus as any)(discovery, { config, warnContextTokens: config.usage?.warnContextTokens }),
  };
}

function switchIdentityOf(dry: any, toAgentId: string | null, callerId?: string | null, authority?: any, language?: "en" | "de"): {
  repo: string;
  workspaceId: string | null;
  from: string;
  to: string;
  fromId: string | null;
  toId: string | null;
  epoch: number;
  checkpointAt: string | null;
  requestingTurn?: string;
  explicitTarget?: true;
  callerId?: string;
  language?: "en" | "de";
  requester?: { workspaceId: string; scopeId: string; epoch: number; kind: string };
} {
  return {
    repo: dry.repo,
    workspaceId: typeof dry.workspaceId === "string" ? dry.workspaceId : null,
    from: dry.from,
    to: dry.to,
    fromId: typeof dry.fromId === "string" ? dry.fromId : null,
    toId: typeof dry.toId === "string" ? dry.toId : null,
    epoch: dry.epoch,
    checkpointAt: typeof dry.checkpointAt === "string" ? dry.checkpointAt : null,
    ...(toAgentId ? { explicitTarget: true } : {}),
    ...(callerId ? { callerId } : {}),
    ...(language ? { language } : {}),
    ...(authority ? { requester: { workspaceId: authority.workspaceId, scopeId: authority.scopeId, epoch: authority.epoch, kind: authority.kind } } : {}),
    ...(dry.requestingTurn ? { requestingTurn: dry.requestingTurn } : {}),
  };
}

type ActivationResult = { status: "sent" | "pending" | "blocked"; detail: string };
const pendingActivations = new Map<string, Promise<ActivationResult>>();

export function activateSteer(
  input: RpcInput<typeof factorySteerActivate>,
  context: PluginHandlerContext,
  loader: ConfigLoader,
  delivery?: SteerDeliveryDeps,
): Promise<ActivationResult> {
  const key = JSON.stringify([input.workspaceId, input.agentId, input.epoch, input.confirmQuota]);
  const pending = pendingActivations.get(key);
  if (pending) return pending;
  // A pill can remount while activation is in progress. Both callers should
  // receive the same outcome. Later retries use the durable activation receipt.
  const activation = applySteerActivation(input, context, loader, delivery)
    .finally(() => { pendingActivations.delete(key); });
  pendingActivations.set(key, activation);
  return activation;
}

async function applySteerActivation(
  input: RpcInput<typeof factorySteerActivate>,
  { paseo }: PluginHandlerContext,
  loader: ConfigLoader,
  delivery?: SteerDeliveryDeps,
): Promise<ActivationResult> {
  const { workspaceId, agentId, epoch } = input;
  const { config, discovery, status, snapshot } = await discoverOne(paseo, loader, undefined, workspaceId);
  const scope = status.state;
  const target = status.steers.find((steer: any) => steer.id === agentId && !steer.superseded);
  if (status.workspace?.id !== workspaceId || !scope || target?.workspaceId !== workspaceId) {
    throw new Error("This tab is no longer a live steer in this Factory workspace.");
  }
  const live = (scopeHolder as any)({ agents: snapshot.agents, workspaceId, scopeId: scope.scope?.id ?? status.repo,
    slot: target.slot, aliases: discoveryScopeAliases(discovery), state: scope });
  if (live.id !== agentId || live.background || isAdvisorSteer(config, live.labels, live.metadata)) {
    throw new Error("Only a live coordinator steer can be activated in its own tab.");
  }
  if (scope.epoch === epoch && scope.activeSteer === target.slot &&
      (!scope.activeAgentId || scope.activeAgentId === agentId)) {
    return (delivery?.lock ?? withLock)(workspaceLockName(workspaceId), async (held: any) => {
      const { holder } = await (guardScope as any)({ client: paseo, held, workspaceId,
        scopeId: scope.scope?.id ?? status.repo, epoch, agentId, slot: target.slot,
        aliases: discoveryScopeAliases(discovery), config });
      held.verify();
      const error = applyActiveMarker({ paseoCli: delivery?.workerHandoverCli ?? createPaseoCli(),
        marker: activeMarker(config), mark: { id: agentId, slot: target.slot, title: holder.title }, unmark: null });
      if (error) throw new Error(`Could not update the active steer title: ${error}`);
      return { status: "sent", detail: `Steer ${target.slot} is active. Tab marker updated.` };
    });
  }
  const deps = { ...delivery, confirmActivationQuota: input.confirmQuota, getConfig: () => loader.loadEffectiveConfig(),
    buildBrief: delivery?.buildBrief ?? createResumeBriefBuilder(loader, delivery) };
  const entries = discovery.mainWorkspace.metadata?.[AGENTS_KEY] ?? {};
  const receipt = readSteerAction(entries[agentId]);
  if (scope.epoch === epoch + 1 && scope.activeSteer === target.slot && scope.activeAgentId === agentId &&
      receipt?.kind === "activate" && receipt.epoch === scope.epoch) {
    return (await finishSteerDelivery(paseo, { workspaceId, agentId, epoch: scope.epoch, actionId: receipt.wakeId }, deps)) ??
      { status: "pending", detail: "Activation was applied. The continuation receipt is being reconciled." };
  }
  const switched = await switchSteer({
    client: paseo, discovery, config, toSlot: target.slot, apply: true,
    ...(scope.activeSteer === target.slot ? { toAgentId: agentId } : {}),
    ...(deps.lock ? { lock: deps.lock } : {}),
    paseoCli: deps.workerHandoverCli ?? createPaseoCli(),
    admitTarget: (agent: any) => readPrivacyAdmission(agent, { ...deps, paseo }, workspaceId),
    activation: {
      agentId, epoch,
      async check({ target, holder, entries }: any) {
        if (target.background || hasActiveAgentWork(target, entries[target.id])) {
          throw new Error("This steer is busy. Resolve any permission request or wait for its turn to finish.");
        }
        if (holder && hasActiveAgentWork(holder, entries[holder.id])) {
          throw new Error("The active steer is busy. Resolve any permission request or stop its turn before activating this steer.");
        }
        const observed = await steerQuotaAdmission(target, entries[target.id], { ...deps, paseo }, entries);
        const quota = activationQuotaAdmission(observed, input.confirmQuota);
        if (!quota.allowed) throw new Error(`This steer cannot be activated: ${quota.reason}.`);
      },
    },
    deliverSteer: (args: Parameters<typeof deliverSteer>[1]) => deliverSteer(paseo, args, deps),
  } as any);
  return {
    status: switched.delivered ? "sent" : switched.deliveryBlocked ? "blocked" : "pending",
    detail: switched.delivered && !switched.deliveryDetail ? `Steer ${target.slot} is active and received the continuation brief.` :
      `Steer ${target.slot} is active. ${switched.deliveryDetail ?? switched.deliveryError ?? "Continuation is pending."}`,
  };
}

function switchTargetAgent(input: { to?: string; toAgentId?: string }): string | null {
  const agentId = input.toAgentId?.trim();
  if ((input.to !== undefined) === Boolean(agentId)) throw new Error("switch needs exactly one of --to <slot> or --to-agent <id>");
  return agentId || null;
}

function switchRequester(snapshot: any, discovery: any, dry: any, callerId?: string | null) {
  if (!callerId || callerId === dry.fromId || callerId === dry.toId) return null;
  const requester = activeCallerAuthority(snapshot, callerId, "switch")!;
  if (requester.workspaceId === dry.workspaceId ||
      (requester.kind !== "hub" && !sameScopeId(discovery.scope?.domain, requester.scopeId))) {
    throw new Error(`Requester ${callerId} is not authorized to switch target scope ${discovery.scope?.id ?? discovery.forkName}`);
  }
  return requester;
}

export async function previewSwitch(
  input: RpcInput<typeof factorySwitchPreview>,
  { paseo }: Pick<PluginHandlerContext, "paseo">,
  loader: ConfigLoader,
  quotaSource: QuotaDisplaySource = {},
): Promise<any> {
  const { config, discovery, scope, deprecatedAlias, snapshot } = await discoverOne(paseo, loader, input.repo, input.workspaceId, null, undefined, undefined, quotaSource.gh);
  const to = input.to === undefined ? null : checkedSlot(input.to, "--to");
  const toAgentId = switchTargetAgent(input);
  const switchOptions: any = {
    client: paseo,
    discovery,
    promptOptions: await loader.loadPromptOptions(paseo),
    toSlot: to,
    toAgentId,
    apply: false,
    git: createGit(),
    config,
    workerModel: await liveWorkerModelLine(config, discovery, quotaSource),
    callerId: input.callerId ?? null,
    cwd: input.cwd,
    language: input.language ?? runtime().handoffLanguage,
  };
  const dry: any = await switchSteer(switchOptions);
  const authority = switchRequester(snapshot, discovery, dry, input.callerId);
  return {
    repo: dry.repo,
    workspaceId: dry.workspaceId,
    from: dry.from,
    to: dry.to,
    fromId: dry.fromId ?? null,
    toId: dry.toId,
    epoch: dry.epoch,
    packet: dry.packet,
    packetChars: dry.packetChars,
    checkpoint: dry.checkpoint,
    checkpointAt: dry.checkpointAt ?? null,
    ...(dry.requestingTurn ? { requestingTurn: dry.requestingTurn } : {}),
    fingerprint: switchFingerprint(switchIdentityOf(dry, toAgentId, input.callerId, authority, input.language)),
    scope,
    deprecatedAlias,
  };
}

export async function applySwitch(
  input: RpcInput<typeof factorySwitch>,
  { paseo }: Pick<PluginHandlerContext, "paseo">,
  loader: ConfigLoader,
  delivery?: SteerDeliveryDeps,
  queuedSwitch?: QueuedSwitch,
): Promise<any> {
  const { config, discovery, snapshot } = await discoverOne(paseo, loader, input.repo, input.workspaceId, null, undefined, undefined, delivery?.gh);
  const to = input.to === undefined ? null : checkedSlot(input.to, "--to");
  const toAgentId = switchTargetAgent(input);
  const git = createGit();
  const promptOptions = await loader.loadPromptOptions(paseo);
  const language = input.language ?? runtime().handoffLanguage;
  const workerModel = await liveWorkerModelLine(config, discovery, delivery);
  const callerId = input.callerId ?? null;
  const dryOptions: any = { client: paseo, discovery, promptOptions, toSlot: to, toAgentId, apply: false, git, config, workerModel, callerId, language, queuedSwitch, cwd: input.cwd };
  const dry: any = await switchSteer(dryOptions);
  const parentAuthority = switchRequester(snapshot, discovery, dry, callerId);
  if (!queuedSwitch && switchFingerprint(switchIdentityOf(dry, toAgentId, callerId, parentAuthority, input.language)) !== input.fingerprint) {
    throw new Error(
      "Something changed since the switch preview (for example another switch or checkpoint). Run /factory switch again and confirm the new preview.",
    );
  }
  const applyOptions: any = {
    client: paseo,
    discovery,
    promptOptions,
    config,
    toSlot: to,
    toAgentId,
    apply: true,
    send: input.deliver !== "stage" && input.deliver !== "none",
    stage: input.deliver === "stage",
    notifyPrevious: input.notifyPrevious === true,
    wait: input.wait === true,
    callerId,
    parentAuthority,
    expectedCheckpointAt: dry.checkpointAt,
    cwd: input.cwd,
    queuedSwitch,
    checkSelfTakeover: async () => {
      if (await delivery?.isFactoryPaused?.()) throw new Error("Factory is paused. Activate this steer from its tab.");
    },
    language,
    workerModel,
    git,
    paseoCli: delivery?.workerHandoverCli ?? createPaseoCli(),
    admitTarget: (agent: any) => readPrivacyAdmission(agent, {
      ...delivery, paseo, getConfig: () => loader.loadEffectiveConfig(),
    }, dry.workspaceId),
    deliverSteer: (args: Parameters<typeof deliverSteer>[1]) => deliverSteer(paseo, args, {
      ...delivery, getConfig: () => loader.loadEffectiveConfig(),
      buildBrief: delivery?.buildBrief ?? createResumeBriefBuilder(loader, delivery),
    }),
  };
  const applied: any = await switchSteer(applyOptions);
  if (applied.applied && (input.deliver === "stage" || applied.deliveryPending || applied.deliveryBlocked || applied.deliveryError)) {
    const live = (await paseo.agents.ref(applied.toId).refresh())?.agent;
    const privacy = await applyOptions.admitTarget(live);
    if (!privacy.allowed) return { ...applied, packet: "", packetChars: 0, staged: false, stagedTo: null, stageId: undefined,
      stagingError: privacy.reason, deliveryError: applied.deliveryError ?? privacy.reason };
  }
  if (applied.applied && input.deliver === "stage") return { ...applied, staged: !!applied.stageId, stagedTo: applied.stageId ? applied.toId : null, stagingError: null };
  if (!applied.applied || applied.deliveryPending || applied.deliveryBlocked) return applied;
  return {
    ...applied,
    ...(await stageAppliedPacket(paseo, {
      workspaceId: dry.workspaceId,
      agentId: dry.toId,
      packet: applied.packet,
      kind: "switch",
      epoch: applied.epoch,
      deliver: input.deliver,
      deliveryError: applied.deliveryError,
    })),
  };
}

export async function handover(
  { workspaceId, callerId, targetId, confirmation }: RpcInput<typeof factoryHandover>,
  context: PluginHandlerContext,
  loader: ConfigLoader,
  deps: FreshDeps,
): Promise<RpcOutput<typeof factoryHandover>> {
  const { paseo } = context;
  deps = { ...deps, gh: cacheGh(deps.gh ?? createGh()) };
  const { config, discovery, snapshot } = await discoverOne(paseo, loader, undefined, workspaceId, null, undefined, undefined, deps.gh);
  const rows = collectSteerStates(snapshot, {
    config, settings: await deps.getCleanupSettings?.() ?? null, zerosub: await resolveZerosub(deps), nowMs: deps.now ? Date.parse(deps.now()) : undefined,
  });
  const receiver = rows.find((row) => row.workspaceId === workspaceId && row.agentId === targetId);
  if (!receiver?.slot || receiver.active || receiver.advisor) throw new Error("Choose an available standby steer.");
  const slot = receiver.slot;
  const switchInput = { workspaceId, callerId, toAgentId: targetId };
  let preview = await previewSwitch(switchInput, context, loader, deps);
  if (preview.fromId !== callerId || preview.toId !== targetId) throw new Error("The current steer or destination changed.");
  let rule = handoverResetRule(receiver);
  let freshPlan: Awaited<ReturnType<typeof previewFresh>>;
  let resetError: unknown;
  const resetInput = { workspaceId, slot, resetQuota: "available" as "available" | "unknown" | "depleted" };
  if (rule !== "keep") {
    const target = snapshot.agents.find((agent: any) => agent.id === targetId);
    const entries = discovery.mainWorkspace?.metadata?.[AGENTS_KEY] ?? {};
    const quota = await steerQuotaAdmission(target, entries[targetId], { ...deps, paseo, getConfig: async () => config }, entries);
    resetInput.resetQuota = quota.confirmation ?? "available";
    try {
      freshPlan = await previewFresh(resetInput, context, loader, deps);
      if (freshPlan.from !== targetId) throw new Error("The destination changed.");
      rule = handoverResetRule(receiver, freshPlan.refreshMode === "noop");
    } catch (error) {
      resetError = error;
    }
  }
  if (!confirmation || confirmation.rule !== rule) return { slot, rule };
  if ((rule === "keep" && confirmation.reset) || (rule === "reset" && !confirmation.reset)) return { slot, rule };
  if (confirmation.reset) {
    if (resetError) throw resetError;
    const reset = await applyFresh({ ...resetInput, fingerprint: freshPlan.fingerprint,
      archivePrevious: freshPlan.refreshMode === "new-agent" }, context, loader, deps, true);
    if ((!reset.applied && !reset.idempotent) || reset.deliveryError || reset.stagingError || reset.resetStatusError) {
      throw new Error(reset.deliveryError ?? reset.stagingError ?? reset.resetStatusError ?? "The reset could not be confirmed.");
    }
    switchInput.toAgentId = reset.to ?? targetId;
    preview = await previewSwitch(switchInput, context, loader, deps);
    if (preview.fromId !== callerId || preview.toId !== switchInput.toAgentId) throw new Error("The current steer or destination changed.");
  }
  const result = await applySwitch({ ...switchInput, fingerprint: preview.fingerprint, deliver: "send" }, context, loader, deps);
  if (!result.applied) throw new Error(result.deliveryError ?? "The handover could not be confirmed.");
  const problem = result.deliveryError ?? result.stagingError ?? (result.workerHandoverPending ? "Worker transfer is pending." :
    result.deliveryPending ? "The continuation brief is queued." : result.deliveryBlocked ? "The continuation brief could not be sent." : null);
  return { slot, rule, detail: [`Steer ${slot} is now active.`, problem].filter(Boolean).join(" "), needsAttention: Boolean(problem || result.stageId) };
}

type QueuedSwitch = {
  epoch: number;
  fromId: string;
  toSlot: string;
  toId: string;
  explicitTarget?: boolean;
  turnId: string;
  language: "en" | "de";
  send: boolean;
  notifyPrevious: boolean;
  requestedAt: string;
  sourceMessageAt: string | null;
  checkpointAt?: string;
};

const CHECKPOINT_HOOK_GRACE_MS = 60_000;

/** Recover the user's requested handoff through the ordinary guarded switch. */
export async function finishQueuedSwitch(
  paseo: PluginHandlerContext["paseo"], workspaceId: string, loader: ConfigLoader, delivery: SteerDeliveryDeps,
): Promise<boolean> {
  const workspace = paseo.workspaces.ref(workspaceId);
  const metadata: any = (await workspace.refresh())?.metadata;
  const state = metadata?.[METADATA_KEY];
  const request: QueuedSwitch | null = state?.queuedSwitch ?? null;
  if (!request || await delivery.isFactoryPaused?.()) return false;
  const entry = metadata[AGENTS_KEY]?.[request.fromId];
  const holder = (await paseo.agents.ref(request.fromId).refresh())?.agent;
  const turn = liveOpenTurnOf(holder, entry);
  const laterTurnEnded = entry?.lastTurnId !== request.turnId && Date.parse(entry?.lastTurnEndedAt) >= Date.parse(request.requestedAt);
  const discard = async (reason: string) => {
    await withWorkspaceLock(workspaceId, async (held: { verify(): void }) => {
      const current: any = (await workspace.refresh())?.metadata?.[METADATA_KEY];
      if (!current || !isDeepStrictEqual(current.queuedSwitch, request)) return;
      const { queuedSwitch: _removed, ...next } = current;
      held.verify();
      await workspace.setMetadata({ [METADATA_KEY]: next });
      console.log(`[factory] queued handoff for ${workspaceId} canceled (${reason})`);
    });
  };
  if (!holder || holder.archivedAt || state.epoch !== request.epoch || (turn && turn !== request.turnId) || laterTurnEnded) {
    await discard("the active steer, epoch or turn changed");
    return false;
  }
  if (entry?.lastTurnId !== request.turnId) {
    // The native idle transition and the after-hook can arrive in either order.
    const lastActivity = Math.max(Date.parse(request.requestedAt), Date.parse(holder.updatedAt ?? "") || 0);
    if (!holder.activeTurn && !holder.pendingPermissions?.length && ["idle", "closed", "error"].includes(holder.status) &&
        Date.now() - lastActivity >= CHECKPOINT_HOOK_GRACE_MS) await discard("the requesting turn ended without a recorded hook result");
    return false;
  }
  if (hasActiveAgentWork(holder, entry)) return false;
  if (!request.checkpointAt || entry.outcome !== "completed") {
    await discard("the requesting turn ended without a verified final CHECKPOINT");
    return false;
  }
  try {
    const switched = await applySwitch({ workspaceId, ...(request.explicitTarget ? { toAgentId: request.toId } : { to: request.toSlot }), callerId: request.fromId,
      fingerprint: "", language: request.language, deliver: request.send ? "send" : "none", notifyPrevious: request.notifyPrevious,
    }, { paseo } as PluginHandlerContext, loader, delivery, request);
    console.log(`[factory] queued handoff for ${workspaceId} switched to Steer ${switched.to} (epoch ${switched.epoch})`);
    return true;
  } catch (error) {
    if (!(error instanceof SwitchRefused || error instanceof ScopeGuardError)) throw error;
    await discard(error.message);
    return false;
  }
}

interface CheckpointArgs {
  task?: string;
  fromAgent?: string;
  fromSteer?: string;
  tests?: string[];
  blockers?: string[];
  next?: string;
}

async function resolveCheckpointFields(
  paseo: any,
  status: any,
  discovery: any,
  input: CheckpointArgs,
): Promise<{ task: string; goal?: string; tests: string[]; blockers: string[]; next: string | null; agentId?: string }> {
  const hasTask = typeof input.task === "string" && input.task.trim() !== "";
  const hasAgent = typeof input.fromAgent === "string" && input.fromAgent.trim() !== "";
  const hasSteer = typeof input.fromSteer === "string" && input.fromSteer.trim() !== "";
  if ((hasTask ? 1 : 0) + (hasAgent ? 1 : 0) + (hasSteer ? 1 : 0) !== 1) {
    throw new Error("checkpoint needs exactly one of a task, --from-steer or --from-agent");
  }
  if (hasAgent || hasSteer) {
    let steer: any;
    if (hasSteer) {
      const slot = (input.fromSteer as string).trim().toUpperCase();
      const matches = (liveSlotHolders as any)(status.steers, slot);
      steer = slot === status.state?.activeSteer ? activeScopeHolder(matches, status.state) : matches.length === 1 ? matches[0] : null;
      if (!steer && matches.length > 1) throw new Error(`Steer ${slot} has several live agents (${matches.map((s: any) => s.id).join(", ")})`);
      if (!steer) throw new Error(`Steer ${slot} is not a live steer of ${discovery.forkName}`);
    } else {
      const ref = (input.fromAgent as string).trim();
      const matches = status.steers.filter((s: any) => s.id === ref || s.id.startsWith(ref));
      if (matches.length > 1) throw new Error(`${ref} matches several steers; use the full agent id`);
      steer = matches[0];
      if (!steer) throw new Error(`${ref} is not a steer of ${discovery.forkName}`);
    }
    const text = lastAssistantText(
      await paseo.agents.ref(steer.id).timeline.refetch({ direction: "tail", limit: 20 }),
    );
    const fields: any = parseCheckpointBlock(text);
    if (!fields) {
      throw new Error(`The last answer of Steer ${steer.slot} has no CHECKPOINT block with a task line`);
    }
    return {
      agentId: steer.id,
      task: fields.task,
      ...(fields.goal ? { goal: fields.goal } : {}),
      tests: fields.tests ?? [],
      blockers: fields.blockers ?? [],
      next: input.next?.trim() ? (input.next as string).trim() : (fields.next ?? null),
    };
  }
  return {
    task: (input.task as string).trim(),
    tests: input.tests ?? [],
    blockers: input.blockers ?? [],
    next: input.next?.trim() ? (input.next as string).trim() : null,
  };
}

export async function previewCheckpoint(
  input: RpcInput<typeof factoryCheckpointPreview>,
  { paseo }: Pick<PluginHandlerContext, "paseo">,
  loader: ConfigLoader,
): Promise<any> {
  const { discovery, scope, deprecatedAlias, status } = await discoverOne(paseo, loader, input.repo, input.workspaceId);
  if (!status.workspace || !status.state) {
    throw new Error(
      "This project is not set up by the factory yet (no main workspace with steers). Run /factory plan, then /factory apply <hash>.",
    );
  }
  const fields = await resolveCheckpointFields(paseo, status, discovery, input);
  const epoch = status.state.epoch ?? null;
  return {
    repo: status.repo,
    workspaceId: status.workspace.id,
    epoch,
    fields,
    scope,
    deprecatedAlias,
    fingerprint: checkpointFingerprint({
      repo: status.repo,
      workspaceId: status.workspace.id,
      epoch,
      agentId: fields.agentId ?? null,
      holderId: (liveSlotHolders as any)(status.steers, status.state.activeSteer).map((s: any) => s.id).join(","),
      task: fields.task,
      ...(fields.goal ? { goal: fields.goal } : {}),
      tests: fields.tests,
      blockers: fields.blockers,
      next: fields.next,
    }),
  };
}

export async function writeCheckpointRpc(
  input: RpcInput<typeof factoryCheckpoint>,
  { paseo }: Pick<PluginHandlerContext, "paseo">,
  loader: ConfigLoader,
): Promise<any> {
  const { config, discovery, status } = await discoverOne(paseo, loader, input.repo, input.workspaceId);
  if (!status.workspace || !status.state) {
    throw new Error(
      "This project is not set up by the factory yet (no main workspace with steers). Run /factory plan, then /factory apply <hash>.",
    );
  }
  const fields = await resolveCheckpointFields(paseo, status, discovery, input);
  const epoch = status.state.epoch ?? null;
  const fresh = checkpointFingerprint({
    repo: status.repo,
    workspaceId: status.workspace.id,
    epoch,
    agentId: fields.agentId ?? null,
    holderId: (liveSlotHolders as any)(status.steers, status.state.activeSteer).map((s: any) => s.id).join(","),
    task: fields.task,
    ...(fields.goal ? { goal: fields.goal } : {}),
    tests: fields.tests,
    blockers: fields.blockers,
    next: fields.next,
  });
  if (fresh !== input.fingerprint) {
    throw new Error(
      "Something changed since the checkpoint preview (steer state or the agent's answer). Run /factory checkpoint again and confirm the new preview.",
    );
  }
  const writeOptions: any = {
    client: paseo,
    discovery,
    config,
    ...fields,
    ...(input.callerId ? { callerId: input.callerId } : {}),
  };
  const checkpoint = await writeCheckpoint(writeOptions);
  return { checkpoint };
}

export async function applyPlan(
  input: RpcInput<typeof factoryApply>,
  { paseo }: PluginHandlerContext,
  loader: ConfigLoader,
): Promise<any> {
  if (!isPlanHash(input.hash)) {
    throw new Error("apply needs the 16-character plan hash shown at the end of /factory plan");
  }
  const config = await loader.loadEffectiveConfig();
  const planDir = runtime().planDir;
  const journalDir = runtime().journalDir;
  const lockOptions: any = undefined;
  const result: any = await withApplyLock(async (held: any) => {
    let authorization: any;
    try {
      authorization = JSON.parse(readFileSync(join(planDir, `${input.hash}.json`), "utf8"));
    } catch {
      throw new Error(
        `No saved plan with hash ${input.hash}. Run /factory plan, check the preview, then apply the hash it shows.`,
      );
    }
    if (authorization?.kind === "cleanup") {
      throw new Error(
        "This is a stored cleanup plan, and cleanup plans are no longer applied; use the read-only cleanup report and archive natively (paseo archive, paseo workspace archive, paseo project delete).",
      );
    }
    mkdirSync(journalDir, { recursive: true, mode: 0o700 });
    const journalFile = join(journalDir, `${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`);
    const executeOptions: any = {
      client: paseo,
      paseoCli: createPaseoCli(),
      getZerosub: readZerosubState,
      lookupReceipt: lookupCreationReceipt,
      };
    const applyOptions: any = {
      authorization,
      config,
      confirm: input.hash,
      lookupReceipt: lookupCreationReceipt,
      progress: fileProgress(join(planDir, `${input.hash}.progress.json`)),
      guard: () => held.verify(),
      runPlans: (list: any, options: any) => {
        const runnerOptions: any = { config, client: paseo, gh: createGh(), git: createGit(), getZerosub: readZerosubStateSafe };
        return createRunner(runnerOptions).runPlans(list, options);
      },
      execute: createExecutors(executeOptions),
      journal: (event: any) => {
        held.verify();
        appendFileSync(journalFile, `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`, {
          mode: 0o600,
        });
      },
    };
    const outcome: any = await applyPlans(applyOptions);
    held.verify();
    return { ...outcome, journal: journalFile };
  }, lockOptions);
  return result;
}

export async function getModelsCatalog(
  _input: RpcInput<typeof factoryModelsCatalog>,
  { paseo }: PluginHandlerContext,
): Promise<any> {
  const entries = ((await paseo.providers.snapshot()) as any)?.entries ?? [];
  return { text: (formatCatalog as any)(entries) };
}

export async function getWorkers(
  input: RpcInput<typeof factoryWorkers>,
  { paseo }: Pick<PluginHandlerContext, "paseo">,
  loader: ConfigLoader,
): Promise<any> {
  const { discovery, scope, deprecatedAlias, status } = await discoverOne(
    paseo,
    loader,
    input.repo,
    input.workspaceId,
    input.agentId ?? null,
  );
  const scopeId = discovery.scope?.id ?? status.repo;
  const epoch = discovery.mainWorkspace?.metadata?.[METADATA_KEY]?.epoch ?? null;
  const agentById = new Map<string, any>((discovery.agents ?? []).map((agent: any) => [agent.id, agent]));
  const report = (workersReport as any)((readWorkers as any)(discovery.mainWorkspace?.metadata ?? null))
    .filter(({ id, reportExcerpt }: any) => reportExcerpt || isExplicitScopeWorker(agentById.get(id), scopeId));
  return {
    scope: scopeId,
    epoch,
    workers: report,
    deprecatedAlias,
    scopeInfo: scope,
    text: (formatWorkersText as any)(scopeId, epoch, report),
  };
}

interface ZerosubHandlerExtra extends QuotaDisplaySource {
  getZerosub?: () => Promise<any>;
  lookupReceipt?: (kind: string, key: string) => Promise<any>;
}

function readHandlerZerosub(extra?: ZerosubHandlerExtra) {
  return resolveZerosub({ getZerosub: extra?.getZerosub ?? readZerosubStateSafe });
}

function workerQuotaOptions(zerosub: any, quotaSampleMinutes?: number) {
  return { zerosub, quotaSampleMinutes, quotaSnapshot: getQuotaSnapshot(), quotaSampledAt: getQuotaSampledAt() };
}

async function liveWorkerModelLine(config: any, discovery: any, source: QuotaDisplaySource = {}) {
  const [zerosub, quotaSampleMinutes] = await Promise.all([
    resolveZerosub(source),
    source.getQuotaSampleMinutes?.(),
  ]);
  return workerModelLine(config, discovery, workerQuotaOptions(zerosub, quotaSampleMinutes));
}

async function resolveWorkerSelection(
  paseo: any,
  loader: ConfigLoader,
  input: { repo?: string; workspaceId?: string; agentId?: string; cwd?: string; failed?: string; reason?: string; profile?: string },
  extra?: ZerosubHandlerExtra,
) {
  if (input.failed !== undefined && !input.reason) {
    throw new Error("A failed profile needs a reason");
  }
  if (input.reason !== undefined && input.failed === undefined) {
    throw new Error("A failure reason needs a profile selector");
  }
  const config = await loader.loadEffectiveConfig();
  const snapshot: any = await readPaseoState(paseo);
  const scopeAddress = input.repo?.trim() || (defaultPickAddress as any)(snapshot, {
    agentId: input.agentId,
    workspaceId: input.workspaceId,
    cwd: input.cwd ?? null,
  });
  let entries: any[];
  let repoPublic: boolean | null = null;
  let discovery: any = null;
  let scope: any = null;
  if (scopeAddress) {
    const resolved = resolveTargetEntry(scopeAddress, snapshot);
    scope = resolved.scope;
    const runner = createRunner({ config, client: paseo, gh: createGh(), git: createGit() } as any);
    [discovery] = await runner.discoverAll([resolved.entry], { state: snapshot });
    entries = discovery.providers ?? [];
    repoPublic = scope && scope.kind !== "github" ? null : discoveredRepoPublic(discovery);
  } else {
    entries = snapshot.providers ?? [];
  }
  const requestedProfileKey = input.profile ? profileKey(config, input.profile) : null;
  let profileHealth = readProfileHealth(discovery?.mainWorkspace?.metadata);
  if (input.failed !== undefined) {
    if (!scopeAddress) throw new Error("Reporting a profile failure requires a scope");
    const key = profileKey(config, input.failed, workerPriority(config));
    const failed = config.profiles?.[key];
    if (!failed) throw new Error(config.nativeProfileProblems?.[key] ?? `Unknown profile "${input.failed}"`);
    const workspace = discovery?.mainWorkspace;
    const state = workspace?.metadata?.[METADATA_KEY];
    if (!scope || !workspace || !state) {
      throw new Error("Reporting a profile failure requires a Factory workspace");
    }
    if (!input.agentId) throw new Error("Only the active steer can report a failed profile.");
    const record: any = await (storeProfileFailure as any)({
      client: paseo,
      workspaceId: workspace.id,
      profile: { ...failed, name: key },
      text: input.reason,
      guard: (held: any) => guardScope({ client: paseo, held, workspaceId: workspace.id,
        scopeId: scope.id, epoch: state.epoch, agentId: input.agentId, slot: state.activeSteer,
        aliases: discoveryScopeAliases(discovery), config }),
    });
    profileHealth = { ...(profileHealth ?? {}), [record.profile]: record };
  }
  const [zerosub, quotaSampleMinutes] = await Promise.all([readHandlerZerosub(extra), extra?.getQuotaSampleMinutes?.()]);
  const nowMs = Date.now();
  const options = { ...workerQuotaOptions(zerosub, quotaSampleMinutes), repoPublic, profileHealth, now: nowMs };
  const selection: any = requestedProfileKey
    ? (resolveProfile as any)(config, entries, [requestedProfileKey], options)
    : (resolveWorkerPick as any)(config, entries, options);
  return { config, discovery, scope, entries, repoPublic, selection, zerosub, options, requestedProfileKey };
}

export async function pickWorker(
  input: RpcInput<typeof factoryWorkerPick> & { failed?: string; reason?: string },
  { paseo }: Pick<PluginHandlerContext, "paseo">,
  loader: ConfigLoader,
  extra?: ZerosubHandlerExtra,
): Promise<any> {
  const { config, repoPublic, selection } = await resolveWorkerSelection(paseo, loader, input, extra);
  const { profile, skipped, zerosubAccount } = selection;
  if (!profile) {
    const tried = skipped.length
      ? skipped.map((s: any) => `"${profileLabel(config, s.name)}" (${s.reason})`).join("; ")
      : "no worker profiles configured";
    throw new Error(`No startable worker profile (tried ${tried})`);
  }
  const sensitive = providerIsSensitive(config, profile.provider);
  const label = profileLabel(config, profile.name);
  const selector = profile.nativeId ? `id:${profile.nativeId}` : config.nativeProfileIds ? `legacy:${profile.name}` : profile.name;
  const text = [
    `Worker pick: "${label}" (${profile.provider}/${profile.model})${sensitive ? " [sensitive: give only sanitized technical tasks]" : ""}${zerosubAccount ? ` [quota candidate ${zerosubAccount}]` : ""}`,
    ...(profile.mode ? [`Mode: ${profile.mode}`] : []),
    ...(profile.thinking ? [`Thinking: ${profile.thinking}`] : []),
    ...(config.nativeProfileIds ? [`Profile selector: ${selector}`] : []),
    ...skipped.map((s: any) => `skipped "${profileLabel(config, s.name)}": ${s.reason}`),
  ].join("\n");
  return {
    profile: label,
    selector,
    ...(profile.nativeId ? { profileId: profile.nativeId } : {}),
    provider: profile.provider,
    model: profile.model,
    thinking: profile.thinking ?? null,
    mode: profile.mode ?? null,
    sensitive,
    zerosubAccount: zerosubAccount ?? null,
    skipped: skipped.map((entry: any) => ({ ...entry, name: profileLabel(config, entry.name) })),
    repoPublic,
    text,
  };
}

export async function listWorkersModels(
  input: Pick<RpcInput<typeof factoryWorkerPick>, "repo" | "workspaceId">,
  { paseo }: Pick<PluginHandlerContext, "paseo">,
  loader: ConfigLoader,
  extra?: ZerosubHandlerExtra,
): Promise<any> {
  const { config, entries, repoPublic, selection, options } = await resolveWorkerSelection(paseo, loader, input, extra);
  const rows: any[] = (workerListRows as any)(config, entries, selection, options);
  const priority: string[] = (workerPriority as any)(config).map((key: string) => profileLabel(config, key));
  const lines = [`Worker priority (default "${priority[0] ?? "-"}", → currently picked):`];
  for (const row of rows) {
    const tags = `${row.advisor ? " [advisor]" : ""}${row.sensitive ? " [sensitive]" : ""}`;
    lines.push(`${row.chosen ? "→" : " "} ${row.position}. ${row.profile}${tags} ${row.startable ? "✓" : "✗"} ${row.provider}/${row.model}${row.startable ? "" : ` (${row.issues.join("; ")})`}`);
  }
  if (!rows.length) lines.push("(no worker profiles configured)");
  return {
    defaultProfile: priority[0] ?? null,
    priority,
    chosen: selection.profile ? profileLabel(config, selection.profile.name) : null,
    repoPublic,
    entries: rows,
    text: lines.join("\n"),
  };
}

function projectModeHolder(discovery: any, status: any) {
  const holder = activeScopeHolder(liveSlotHolders(status.steers, status.state?.activeSteer), status.state);
  return discovery.agents?.find((agent: any) => agent.id === holder?.id) ?? null;
}

function workerAccountId(selector: string, target: { provider: string; model: string } | null, options: any, config: any): string {
  const name = selector.toLowerCase();
  const accounts: { id: string; label?: string }[] = options.zerosub?.accounts ?? [];
  const matches = accounts.filter(({ label }) => label?.trim().toLowerCase() === name);
  const byId = accounts.find(({ id }) => id.toLowerCase() === name);
  if (!byId && matches.length > 1) throw new Error("ZeroSub account label is ambiguous. Use the account ID.");
  const account = byId ?? matches[0];
  if (!account) throw new Error("Unknown ZeroSub account ID or label.");
  if (!target) throw new Error("Choose a worker profile or model for this ZeroSub account.");
  if (!familyAccounts(options.zerosub, profileFamily(target)).some(({ id }: { id: string }) => id === account.id)) {
    throw new Error(`The ZeroSub account belongs to another provider. This worker uses ${target.provider}.`);
  }
  if (accountExhausted(account, { model: target.model, now: options.now,
    sampledAt: options.quotaSampledAt === undefined ? undefined : null, sampleMinutes: options.quotaSampleMinutes,
    exhaustedPct: config.quota?.exhaustedPct })) {
    throw new Error("The selected ZeroSub account is exhausted or unavailable for this model.");
  }
  return account.id;
}

export async function startWorkerRpc(
  input: RpcInput<typeof factoryWorkerStart>,
  { paseo }: Pick<PluginHandlerContext, "paseo">,
  loader: ConfigLoader,
  extra?: ZerosubHandlerExtra,
): Promise<any> {
  if (!input.task?.trim()) throw new Error("worker start needs --task <text>");
  if (!input.callerId?.trim()) throw new Error("Run worker start from the active steer");
  if (input.profile && input.spec) throw new Error("Use either --model or --profile");
  const { config, discovery, selection: defaultSelection, entries, options, requestedProfileKey } = await resolveWorkerSelection(paseo, loader, input, extra);
  if (!discovery) throw new Error("worker start needs a Factory scope");
  const status = (steerStatus as any)(discovery, { config });
  const key = requestedProfileKey ?? defaultSelection.profile?.name ?? (input.account ? workerPriority(config)[0] : undefined);
  const base = requestedProfileKey || input.account && !defaultSelection.profile ? config.profiles?.[key] : defaultSelection.profile;
  const target = input.spec ? parseProviderModel(input.spec) : base;
  const mode = input.mode === undefined
    ? (input.spec ? undefined : base?.mode ?? undefined) ?? (!input.spec && base?.nativeId ? undefined : projectPermissionMode(projectModeHolder(discovery, status), target?.provider))
    : flagValue(input.mode);
  const overridden = target && (input.spec || input.thinking !== undefined || mode !== undefined && mode !== base?.mode);
  const targetAccountId = input.account ? workerAccountId(input.account, target ?? null, options, config) : null;
  const routeOptions = { ...options, role: "worker", ...(targetAccountId ? { targetAccountId } : {}) };
  const name = input.spec ?? key;
  const selection = overridden
    ? (resolveProfile as any)({
      ...config, profiles: { ...config.profiles, [name]: {
        ...(!input.spec && base?.nativeId ? {
          ...base,
          thinking: input.thinking === undefined ? base.thinking : flagValue(input.thinking),
          mode: input.mode === undefined ? base.mode : mode,
        } : (buildCandidate as any)(input.spec ? null : base, target.provider, target.model, flagValue(input.thinking), mode, { providerEntries: entries })),
        ...(!input.spec && base?.options ? { options: base.options } : {}),
      } },
    }, entries, [name], { ...routeOptions, liveProviderPrivacy: Boolean(input.spec) })
    : targetAccountId ? (resolveProfile as any)(config, entries, [name], routeOptions) : defaultSelection;
  const { profile, skipped, zerosubAccount } = selection;
  if (!profile) {
    const tried = skipped.length
      ? skipped.map((s: any) => `"${profileLabel(config, s.name)}" (${s.reason})`).join("; ")
      : "no worker profiles configured";
    throw new Error(`No startable worker profile (tried ${tried})`);
  }
  const result: any = await (startScopedWorker as any)({
    client: paseo,
    status,
    bindRoute: Boolean(overridden || profile.nativeId),
    callerId: input.callerId,
    aliases: (discoveryScopeAliases as any)(discovery),
    profile,
    config,
    accountId: zerosubAccount,
    targetAccountId,
    prompt: input.task,
    title: input.title,
    apply: Boolean(input.apply),
    promptOptions: await loader.loadPromptOptions(paseo),
    execute: (createExecutors as any)({ client: paseo, getZerosub: () => readHandlerZerosub(extra), lookupReceipt: extra?.lookupReceipt ?? lookupCreationReceipt }),
  });
  const text = result.agentId
    ? `Started worker ${result.agentId} (${result.provider}) in ${result.scope}`
    : `Dry-run: worker in ${result.scope} (${result.provider}${profile.thinking ? ` · thinking ${profile.thinking}` : ""}${profile.mode ? ` · mode ${profile.mode}` : ""})${result.accountId ? ` · quota candidate ${result.accountId}` : ""}`;
  const skips = skipped.map((entry: any) => ({ ...entry, name: profileLabel(config, entry.name) }));
  const unavailable = skipped.filter((entry: any) => config.nativeProfileProblems?.[entry.name])
    .map((entry: any) => `Skipped "${profileLabel(config, entry.name)}": ${entry.reason}`);
  return {
    ...result,
    profile: profileLabel(config, profile.name),
    ...(profile.nativeId ? { profileId: profile.nativeId } : {}),
    ...(skips.length ? { skipped: skips } : {}),
    text: [text, ...unavailable].join("\n"),
  };
}

export async function runDrain(
  input: RpcInput<typeof factoryDrain>,
  { paseo }: PluginHandlerContext,
): Promise<any> {
  const timeoutMs = input.timeout === undefined ? (DRAIN_DEFAULT_TIMEOUT_MS as number) : (parseTimeout as any)(input.timeout);
  const result: any = await (drain as any)({ client: paseo, timeoutMs, git: createGit() });
  return { ...result, text: formatDrainText(result) };
}

function formatDrainText(result: any): string {
  const waited = `${Math.round((result.waitedMs ?? 0) / 1000)}s`;
  const timeout = `${Math.round((result.timeoutMs ?? 0) / 1000)}s`;
  const initial = result.initial ?? [];
  if (result.clean && !initial.length) return "Drain: no running factory agents — safe to restart.";
  if (result.clean) return `Drain: ${initial.length} factory agent(s) idle after ${waited} — safe to restart.`;
  const markedIds = new Set((result.marked ?? []).map((m: any) => m.agentId));
  const lines = [
    `Drain: timeout after ${waited} (limit ${timeout}), ${result.running.length} still running — marked planned-restart:`,
  ];
  for (const a of result.running) {
    const what = a.role === "steer" && a.slot ? `steer ${a.slot}` : a.role;
    lines.push(
      `  - ${a.id} ${what} in ${a.scopeId} ${a.status}${markedIds.has(a.id) ? " — marked planned-restart" : " — NOT marked (scope gone)"}`,
    );
  }
  lines.push("Restart would interrupt them; run status/resume for the last answer tails.");
  return lines.join("\n");
}

function activeCallerAuthority(snapshot: any, callerId: string | null | undefined, action: "assign" | "switch" | "coordinate") {
  if (!callerId) return null;
  const caller = (snapshot.agents ?? []).find((agent: any) => agent.id === callerId);
  const source = (listScopes(snapshot) as any[]).find((item: any) => item.workspaceId === caller?.workspaceId);
  const sourceState = source?.workspace?.metadata?.[METADATA_KEY];
  const hint = action === "switch" ? "Run switch from the active steer or an authorized domain/hub steer." :
    action === "assign" ? "Run assign from the active steer of an enrolled scope." : "Run this tool from the active coordinator.";
  const fail = (message: string): never => {
    if (action === "assign") throw new AssignRefused(message);
    throw new Error(message);
  };
  if (!caller || !source || !Number.isInteger(sourceState?.epoch)) {
    fail(`Requester ${callerId} is not a registered Factory steer. ${hint}`);
  }
  const aliases = (scopeHolderAliases as any)(source);
  const holder = (scopeHolder as any)({ agents: snapshot.agents, workspaceId: source.workspaceId,
    scopeId: source.id, slot: sourceState.activeSteer, state: sourceState, aliases, allowVacant: true });
  if (holder?.id !== callerId) {
    fail(`Requester ${callerId} is not the active Factory steer of ${source.id} (active: ${holder?.id ?? "vacant"}). ${hint}`);
  }
  return {
    workspaceId: source.workspaceId,
    scopeId: source.id,
    kind: source.kind,
    epoch: sourceState.epoch,
    agentId: caller.id,
    aliases,
  };
}

function assignmentRequester(snapshot: any, callerId: string | null | undefined) {
  return activeCallerAuthority(snapshot, callerId, "assign");
}

function coordinatesScope(source: any, target: any) {
  return source.workspaceId === target.workspaceId || source.kind === "hub" || sameScopeId(target.domain, source.id);
}

export async function hasCoordinatorTools(paseo: PluginHandlerContext["paseo"], workspaceId: string) {
  const scopes = listScopes({ workspaces: await readPaseoWorkspaces(paseo) });
  const source = scopes.find((scope) => scope.workspaceId === workspaceId);
  return !!source && (source.kind === "hub" || scopes.some((scope) => sameScopeId(scope.domain, source.id)));
}

export async function coordinatorScope(paseo: PluginHandlerContext["paseo"], callerId: string, address: string, observedSnapshot?: any) {
  const snapshot = observedSnapshot ?? await readPaseoState(paseo);
  const authority = activeCallerAuthority(snapshot, callerId, "coordinate")!;
  const scopes = listScopes(snapshot);
  const source = scopes.find(({ workspaceId }) => workspaceId === authority.workspaceId)!;
  const resolved = (resolveTargetEntry(address, snapshot) as any).scope;
  if (!resolved || !coordinatesScope(source, resolved)) throw new Error("This scope is outside your hub or domain authority.");
  const target = scopes.find(({ workspaceId }) => workspaceId === resolved.workspaceId)!;
  const state = target.workspace.metadata[METADATA_KEY];
  const holder = () => scopeHolder({ agents: snapshot.agents, workspaceId: target.workspaceId, scopeId: target.id,
    slot: state.activeSteer, aliases: scopeHolderAliases(target), state, allowVacant: true });
  return { authority, source, target, holder, scopes: scopes.filter((scope) => coordinatesScope(source, scope)) };
}

async function prepareAssign(input: RpcInput<typeof factoryAssignPreview>, paseo: any, loader: ConfigLoader, extra?: ZerosubHandlerExtra) {
  const { config, discovery, scope, deprecatedAlias, snapshot } = await discoverOne(paseo, loader, input.repo, input.workspaceId);
  const requester = assignmentRequester(snapshot, input.callerId);
  const zerosub = await readHandlerZerosub(extra);
  const options = {
    client: paseo,
    discovery,
    config,
    promptOptions: await loader.loadPromptOptions(paseo),
    cwd: input.cwd,
    task: input.task,
    tests: input.tests ?? [],
    blockers: input.blockers ?? [],
    next: input.next ?? null,
    assignedBy: input.callerId ?? null,
    reportTo: input.reportTo ?? input.callerId ?? null,
    workerModel: await liveWorkerModelLine(config, discovery, { ...extra, zerosub }),
    quotaSnapshot: getQuotaSnapshot(),
    quotaWarnPct: config.quota?.warnPct ?? QUOTA_DEFAULTS.warnPct,
    zerosub,
    expectEpoch: input.expectEpoch,
    toSlot: input.to === undefined ? undefined : checkedSlot(input.to, "--to"),
  };
  const dry: any = await (assignScope as any)(options);
  const fingerprint = assignFingerprint({
    scope: dry.scope, epoch: dry.epoch, steerId: dry.steerId,
    task: dry.fields.task, tests: dry.fields.tests, blockers: dry.fields.blockers, next: dry.fields.next,
  });
  return { options, dry, fingerprint, requester, deprecatedAlias, scope };
}

export async function previewAssign(
  input: RpcInput<typeof factoryAssignPreview> & { save?: { send: boolean } },
  { paseo }: Pick<PluginHandlerContext, "paseo">,
  loader: ConfigLoader,
  extra?: ZerosubHandlerExtra,
): Promise<any> {
  const { options: { discovery }, dry, fingerprint, requester, deprecatedAlias, scope } = await prepareAssign(input, paseo, loader, extra);
  const confirmationHash = input.save ? saveAssignmentPreview({
    workspaceId: discovery.mainWorkspace.id,
    checkpointHash: assignmentCheckpointHash(discovery.mainWorkspace.metadata),
    callerId: input.callerId ?? null,
    requester,
    send: input.save.send,
    preview: dry,
  }) : undefined;
  return {
    scope: dry.scope,
    epoch: dry.epoch,
    slot: dry.slot,
    steerId: dry.steerId,
    domain: dry.domain,
    domainChildren: dry.domainChildren,
    fields: dry.fields,
    reportTo: dry.reportTo,
    previous: dry.previous,
    packet: dry.packet,
    packetChars: dry.packetChars,
    applied: false,
    delivered: false,
    deliveryError: null,
    deprecatedAlias,
    scopeInfo: scope,
    ...(input.save ? { confirmationHash, send: input.save.send } : {}),
    fingerprint,
  };
}

export async function confirmAssign(
  input: { hash: string; callerId: string; workspaceId?: string },
  { paseo }: Pick<PluginHandlerContext, "paseo">,
  loader: ConfigLoader,
): Promise<any> {
  await loader.loadEffectiveConfig(); // initialize the runtime path before looking up the saved preview
  return withAssignmentConfirmation({
    hash: input.hash,
    callerId: input.callerId,
    apply: async (saved: any, consume: () => void) => {
      if (input.workspaceId && input.workspaceId !== saved.workspaceId) throw new Error("This assignment is outside your workspace.");
      const { config, discovery, snapshot } = await discoverOne(paseo, loader, undefined, saved.workspaceId);
      await coordinatorScope(paseo, saved.callerId, `workspace:${saved.workspaceId}`, snapshot);
      if (!isDeepStrictEqual(assignmentRequester(snapshot, saved.callerId), saved.requester)) {
        throw new Error("Assignment requester changed since the preview; run a new preview");
      }
      return (assignScope as any)({
        client: paseo,
        discovery,
        config,
        ...saved.preview.fields,
        apply: true,
        send: saved.send,
        assignedBy: saved.callerId,
        requester: saved.requester,
        reportTo: saved.preview.reportTo,
        admitTarget: (agent: any) => readPrivacyAdmission(agent, { paseo, getConfig: () => loader.loadEffectiveConfig() }, saved.workspaceId),
        confirmation: { ...saved, consume, admitCaller: async () => {
          const caller = (await paseo.agents.ref(input.callerId).refresh())?.agent;
          if (!caller || caller.archivedAt || caller.background || caller.workspaceId !== saved.requester?.workspaceId) {
            throw new Error("Assignment requester changed since the preview; run a new preview");
          }
          const privacy = await readPrivacyAdmission(caller, { paseo, getConfig: () => loader.loadEffectiveConfig() }, saved.workspaceId);
          if (!privacy.allowed) throw new Error(privacy.reason ?? "Assignment requester is no longer admitted.");
        } },
      });
    },
  });
}

export async function applyAssign(
  input: RpcInput<typeof factoryAssign>,
  { paseo }: Pick<PluginHandlerContext, "paseo">,
  loader: ConfigLoader,
  extra?: ZerosubHandlerExtra,
): Promise<any> {
  const { options, dry, fingerprint, requester } = await prepareAssign(input, paseo, loader, extra);
  if (fingerprint !== input.fingerprint) {
    throw new Error(
      "Something changed since the assign preview (for example a switch). Run /factory assign again and confirm the new preview.",
    );
  }
  return (assignScope as any)({
    ...options,
    apply: true,
    send: input.send !== false,
    admitTarget: (agent: any) => readPrivacyAdmission(agent, { paseo, getConfig: () => loader.loadEffectiveConfig() }, options.discovery.mainWorkspace?.id),
    expectEpoch: input.expectEpoch ?? dry.epoch,
    requester,
  });
}

export async function previewSteerAdd(
  input: RpcInput<typeof factorySteerAddPreview>,
  { paseo }: Pick<PluginHandlerContext, "paseo">,
  loader: ConfigLoader,
  hostSettings: HostSettingsReader | null,
  readZerosub: () => Promise<any> = readZerosubStateSafe,
): Promise<any> {
  if (!hostSettings) throw new Error("Factory settings are not available; open Factory settings and save them again");
  const state = structuredClone(await hostSettings.read());
  if (state.status !== "ready") {
    throw new Error(`Factory settings are ${state.status}: ${(state as any).error ?? "unreadable"}; open the settings page and save them again`);
  }
  const { config, discovery, status } = await discoverOne(paseo, loader, input.repo, input.workspaceId, null, state);
  if (!status.workspace || !status.state) {
    throw new Error(
      "This project is not set up by the factory yet (no main workspace with steers). Run /factory plan, then /factory apply <hash>.",
    );
  }
  const scopeId = discovery.scope?.id ?? discovery.forkName;
  const repo = discovery.forkName;
  const workspaceId = status.workspace.id;
  const quotaSnapshot = getQuotaSnapshot();
  const profileHealth = readProfileHealth(discovery.mainWorkspace?.metadata);
  const zerosub = await readZerosub().catch(() => null);
  const creationId = randomUUID();
  const planFor = (profile = input.profile): any => (planSteerAdd as any)(config, discovery.providers ?? [], discovery.agents ?? [], {
    slot: input.slot ?? null,
    spec: input.spec ?? null,
    thinking: input.thinking,
    accountId: input.accountId,
    mode: input.mode,
    projectHolder: projectModeHolder(discovery, status),
    profile,
    scopeId,
    workspaceId,
    repo,
    repoPublic: discoveredRepoPublic(discovery),
    creationId,
    aliases: discoveryScopeAliases(discovery),
    resolvedSteers: discovery.steers?.labelled ?? [],
    epoch: status.state.epoch,
    activeSlot: status.state.activeSteer,
    settingsRevision: state.revision ?? "",
    quotaSnapshot,
    profileHealth,
    zerosub,
  });
  const plan = planFor();
  const profiles = input.pickProfile ? (await sortedNativeProfiles(paseo, config)).map((profile) => {
      let reason = nativeProfileProblem(profile);
      let fingerprint = null;
      if (!reason) {
        const candidate = planFor(`id:${profile.id}`);
        const skipped = candidate.skipped?.[0]?.reason ?? "";
        if (candidate.advisorSlot) reason = "Advisor only";
        else if (candidate.fingerprintInput) fingerprint = steerAddFingerprint(candidate.fingerprintInput);
        else if (skipped.includes("exhausted")) reason = "Quota depleted";
        else if (skipped.startsWith("sensitive profile")) reason = "Public work only";
        else reason = skipped.startsWith("recently failed") ? "Recently failed" : "Unavailable on this host";
      }
      return { ...profileChoice(profile, discovery.providers ?? [], reason), fingerprint };
    }) : undefined;
  const text = (formatSteerAddPreview as any)(plan, { scopeId });
  return {
    scope: scopeId,
    repo,
    workspaceId,
    slot: plan.slot,
    profile: plan.profileName,
    ...(plan.profile?.nativeId ? { profileId: plan.profile.nativeId } : {}),
    provider: plan.profile?.provider ?? null,
    model: plan.profile?.model ?? null,
    advisor: plan.advisorSlot === true,
    account: plan.zerosubAccount,
    skipped: plan.skipped,
    earliestReset: plan.earliestReset,
    summary: plan.summary,
    notes: plan.notes,
    warnings: plan.warnings,
    text,
    fingerprint: plan.fingerprintInput ? (steerAddFingerprint as any)(plan.fingerprintInput) : null,
    revision: (state as any).revision ?? "",
    creationId,
    values: state.values,
    profiles,
  };
}

const STEER_ADD_PENDING_KEY = `${METADATA_KEY}.steer-add-pending`;
type SteerAddPending = { key: string; fingerprint: string; slot: string };

export async function applySteerAddRpc(
  input: RpcInput<typeof factorySteerAdd>,
  { paseo }: Pick<PluginHandlerContext, "paseo">,
  loader: ConfigLoader,
  hostSettings?: HostSettingsReader | null,
  { lookupReceipt = lookupCreationReceipt, readZerosub = readZerosubStateSafe, getZerosub = readZerosubState, requiredCallerId = undefined as string | undefined } = {},
): Promise<any> {
  const slot = input.slot?.trim().toUpperCase();
  if (!slot) throw new Error("Steer creation requires a slot. Review the preview and select a steer slot.");
  const workspaceId = input.workspaceId ?? (await resolveEntryForAddress(paseo, input.repo, undefined)).workspaceId;
  if (!workspaceId) throw new Error("Steer creation requires an enrolled workspace.");
  return withWorkspaceLock(workspaceId, async (held: { verify(): void }) => {
    const state = await hostSettings?.read();
    if (input.revision !== undefined && input.revision !== (state?.revision ?? "")) {
      throw new Error("Factory settings changed. Review the steer creation preview again.");
    }
    const { config, discovery, status } = await discoverOne(paseo, loader, input.repo, workspaceId, null, state);
    if (!status.workspace || !status.state) {
      throw new Error(
        "This project is not set up by the factory yet (no main workspace with steers). Run /factory plan, then /factory apply <hash>.",
      );
    }
    if (status.workspace.id !== workspaceId) throw new Error("The creation target changed. Review the preview again.");
    const callerId = requiredCallerId ?? input.callerId;
    if (callerId && activeScopeHolder(liveSlotHolders(status.steers, status.state.activeSteer), status.state)?.id !== callerId) {
      throw new Error(requiredCallerId
        ? "Only the active steer can add a standby in this scope."
        : "The current steer changed. Open handover from the active steer.");
    }
    const workspace = paseo.workspaces.ref(workspaceId);
    const agents = discovery.agents ?? [];
    let pending: SteerAddPending | null = discovery.mainWorkspace?.metadata?.[STEER_ADD_PENDING_KEY] ?? null;
    const writePending = async (value: SteerAddPending | null) => {
      held.verify();
      await workspace.setMetadata({ [STEER_ADD_PENDING_KEY]: value });
      const written = (await workspace.refresh())?.metadata?.[STEER_ADD_PENDING_KEY] as SteerAddPending | null | undefined;
      if ((written?.key ?? null) !== (value?.key ?? null) || (written?.fingerprint ?? null) !== (value?.fingerprint ?? null) ||
          (written?.slot ?? null) !== (value?.slot ?? null)) {
        throw new Error("Steer creation journal could not be verified.");
      }
      pending = value;
    };
    if (pending && pending.fingerprint !== input.fingerprint) {
      const receipt = await lookupReceipt("agent", pending.key);
      const agent = agents.find((entry: any) => entry.id === receipt?.agentId);
      if (receipt?.phase !== "completed" || receipt.outcomeUnknown || agent?.workspaceId !== workspaceId ||
          agent.labels?.[LABEL.role] !== "steer" || agent.labels?.[LABEL.slot] !== pending.slot) {
        throw new Error(`Creation of Steer ${pending.slot} is still pending. Retry its original confirmation or reconcile the creation in Paseo.`);
      }
      await writePending(null);
    }
    const executeOptions: any = {
      client: paseo,
      paseoCli: createPaseoCli(),
      getZerosub,
      lookupReceipt,
    };
    const result = await (applySteerAdd as any)(config, discovery.providers ?? [], agents, {
      slot,
      spec: input.spec ?? null,
      thinking: input.thinking,
      accountId: input.accountId,
      mode: input.mode,
      projectHolder: projectModeHolder(discovery, status),
      profile: input.profile,
      scopeId: discovery.scope?.id ?? discovery.forkName,
      workspaceId: status.workspace.id,
      repo: discovery.forkName,
      repoPublic: discoveredRepoPublic(discovery),
      fingerprint: input.fingerprint,
      fingerprintOf: steerAddFingerprint,
      creationId: input.creationId,
      aliases: discoveryScopeAliases(discovery),
      resolvedSteers: discovery.steers?.labelled ?? [],
      epoch: status.state.epoch,
      activeSlot: status.state.activeSteer,
      settingsRevision: state?.revision ?? "",
      quotaSnapshot: getQuotaSnapshot(),
      profileHealth: readProfileHealth(discovery.mainWorkspace?.metadata),
      zerosub: await readZerosub().catch(() => null),
      lookupReceipt,
      pendingKey: pending?.key,
      execute: (op: any, effectiveConfig: any, { newCreation = false } = {}) => (createExecutors as any)({
        ...executeOptions,
        beforeSteerCreate: async () => {
          if (newCreation && !pending) await writePending({ slot, key: op.params.idempotencyKey, fingerprint: input.fingerprint });
          held.verify();
        },
      })(op, effectiveConfig),
    });
    if (pending) await writePending(null);
    return result;
  });
}
