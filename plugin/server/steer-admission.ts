import { evaluateQuota, modelMatches, providerCatalogAllows, providerFamily, routeTuple } from "../shared/quota-engine.mjs";
import { accountForAgent, classifyProfileFailure, earliestResetOf, familyAccounts, liveAgentPool, QUOTA_DEFAULTS, quotaEntry } from "./core/quota.mjs";
import { actionFact } from "./core/action-facts.mjs";
import { AGENTS_KEY } from "./core/agent-state.mjs";
import { unsettledAccountMove } from "./core/steer-action.mjs";
import { LABEL, METADATA_KEY, readPaseoAgents, readPaseoWorkspaces } from "./core/paseo.mjs";
import { advisorBriefAdmission, isAdvisorSteer, providerIsSensitive, steerPrivacyAdmission } from "./core/config.mjs";
import { ACCOUNT_METADATA_KEY, continuationOrigin, continuedFromId, resolveFactoryLabels } from "./core/zerosub.mjs";
import { discoveredRepoPublic, steerTitleSlot } from "./core/discovery.mjs";
import { createGh, getRepo, parseRepoInput } from "./core/github.mjs";
import type { QuotaConfirmation } from "../shared/factory.js";
import { isAuthFailure } from "../shared/idle-cleanup.js";
import { getQuotaSampledAt, getQuotaSnapshot } from "./quota.js";
import { resolveZerosub, type ZerosubSource } from "./zerosub-runtime.js";

export interface AdmissionDeps extends ZerosubSource {
  getQuotaSampleMinutes?: () => Promise<number | undefined>;
  getConfig?: () => Promise<any>;
  now?: () => string;
  paseo?: any;
  getScopePublic?: (workspace: any) => Promise<boolean | null>;
  gh?: (args: string[]) => string;
}

/** Every current brief producer includes unverified data. Text and route hints cannot authorize an exception. */
export function privacyAdmission(agent: any, config: any, repoPublic: boolean | null, knownAgents: any[] = []) {
  const target = privacyTarget(agent, config, knownAgents);
  if (agent && !target) return { allowed: false, reason: "continuation role is unknown; inspect the target before delivery" };
  return steerPrivacyAdmission(config, target, repoPublic);
}

export async function scopePublic(workspace: any, deps: AdmissionDeps): Promise<boolean | null> {
  if (deps.getScopePublic) return deps.getScopePublic(workspace);
  const scope = workspace?.metadata?.[METADATA_KEY]?.scope;
  if (scope?.kind !== "github" || typeof scope.locator !== "string") return null;
  try {
    const name = parseRepoInput(scope.locator).fullName;
    if (typeof scope.id !== "string" || scope.id.toLowerCase() !== name.toLowerCase()) return null;
    const repo = getRepo(deps.gh ?? createGh(), name);
    if (repo.fullName?.toLowerCase() !== name.toLowerCase()) return null;
    return discoveredRepoPublic({ github: { fork: { repo } } });
  } catch {
    return null;
  }
}

function privacyTarget(agent: any, config: any, agents: any[]) {
  const slot = agent?.labels?.[LABEL.slot] ?? steerTitleSlot(agent?.title);
  if (slot && !agent?.labels?.[LABEL.slot]) agent = { ...agent, labels: { ...agent.labels, [LABEL.slot]: slot } };
  if (!continuedFromId(agent)) return agent;
  const origin = continuationOrigin(agent, agents);
  if (!origin || (origin.archivedAt && origin.metadata?.[LABEL.steerRole] === undefined)) return null;
  const originSlot = origin.labels?.[LABEL.slot] ?? steerTitleSlot(origin.title);
  return { ...agent, labels: resolveFactoryLabels(agent, agents),
    advisor: agent.advisor === true || !advisorBriefAdmission(config, { ...origin,
      labels: { ...origin.labels, [LABEL.slot]: originSlot },
    }).allowed };
}

export async function readPrivacyAdmission(agent: any, deps: AdmissionDeps, workspaceId?: string) {
  const config = await (deps.getConfig?.() ?? null);
  const knownAgents = deps.paseo && continuedFromId(agent) ? await readPaseoAgents(deps.paseo, { includeArchived: true }) : [];
  if (!providerIsSensitive(config, agent?.provider)) return privacyAdmission(agent, config, null, knownAgents);
  const workspace = deps.paseo && (workspaceId ?? agent?.workspaceId)
    ? await deps.paseo.workspaces.ref(workspaceId ?? agent.workspaceId).refresh() : null;
  return privacyAdmission(agent, config, await scopePublic(workspace, deps), knownAgents);
}

export async function readPrivacyScopes(deps: AdmissionDeps, config: any, workspaces: any[], agents: any[]) {
  const ids = new Set(agents.filter((agent) => providerIsSensitive(config, agent?.provider))
    .map((agent) => agent.workspaceId).filter(Boolean));
  const pairs = await Promise.all([...ids].map(async (id) => {
    const workspace = workspaces.find((item) => item.id === id);
    return [id, workspace ? await scopePublic(workspace, deps) : null] as const;
  }));
  return Object.fromEntries(pairs) as Record<string, boolean | null>;
}

export interface AdmissionSnapshot {
  config: any;
  zerosub: any;
  nowMs: number;
  quota: any;
  quotaSampledAt: number | null;
  quotaSampleMinutes?: number;
  providers?: any[];
  workspaces: any[];
}

/** One observation for all alternatives; effect-time checks take a new one. */
export async function readAdmissionSnapshot(deps: AdmissionDeps, workspaces?: any[]): Promise<AdmissionSnapshot> {
  const [config, zerosub, quotaSampleMinutes, providers] = await Promise.all([
    deps.getConfig?.() ?? null, resolveZerosub(deps), deps.getQuotaSampleMinutes?.(),
    Promise.resolve().then(() => deps.paseo?.providers?.snapshot?.()).catch(() => null),
  ]);
  const observedWorkspaces = workspaces ?? (deps.paseo && Object.keys(zerosub?.agentAccount ?? {}).length
    ? await readPaseoWorkspaces(deps.paseo) : []);
  return structuredClone({ config, zerosub, workspaces: observedWorkspaces,
    nowMs: deps.now ? Date.parse(deps.now()) : Date.now(),
    quota: getQuotaSnapshot(), quotaSampledAt: getQuotaSampledAt(), quotaSampleMinutes, providers: providers?.entries });
}

/** A successful turn is positive evidence for the account and model that actually ran it. */
function quotaSuccessAt(agent: any, entry: any, accountId: string, provider: string, model: string | null): number {
  const success = entry?.quotaSuccess;
  if (success?.accountId === accountId && success.provider === provider && success.model === model) {
    return Date.parse(success.at ?? "");
  }
  // Older entries did not carry an account on the turn record. Use their
  // successful turn only for the matching creation pin and provider session.
  const baseline = entry?.settingsBaseline;
  if (success === undefined && entry?.outcome === "completed" && agent.metadata?.[ACCOUNT_METADATA_KEY] === accountId &&
      baseline?.provider === provider && baseline.model === model && baseline.turnId === entry.lastTurnId &&
      baseline.sessionId && baseline.sessionId === agent.persistence?.sessionId) {
    return Date.parse(entry.lastTurnEndedAt ?? "");
  }
  return Number.NaN;
}

/** Legacy records use their saved runtime baseline when one is available. */
export function steerRouteFailure(agent: any, entry: any, accountId: string | null) {
  if (!entry || entry.routeFailure === null) return null;
  const legacy = [entry.interrupted, actionFact(entry, "lastActionFailed")]
    .filter((record) => record?.error)
    .sort((a, b) => Date.parse(b.at ?? "") - Date.parse(a.at ?? ""))[0];
  const recorded = entry.routeFailure;
  const failure = recorded ?? legacy;
  const kind = recorded?.kind ?? classifyProfileFailure(legacy?.error);
  const failureKind = kind === "other" && (entry.needsResume?.reason === "auth" || isAuthFailure(legacy?.error)) ? "auth" : kind;
  if (failureKind !== "model" && failureKind !== "auth") return null;
  const runtime = recorded ?? entry.settingsBaseline;
  if (runtime?.provider && providerFamily(runtime.provider) !== providerFamily(agent.provider)) return null;
  // Compare exact model strings: stripping a broken proxy prefix (e.g. anthropic/claude-opus -> claude-opus) is a fix.
  if (runtime?.model && String(runtime.model).trim().toLowerCase() !== String(agent.model ?? "").trim().toLowerCase()) return null;
  if (recorded && accountId && recorded.accountId !== accountId) return null;
  if (!recorded) {
    const failedAt = Date.parse(failure?.at ?? entry.needsResume?.at ?? "");
    if (entry.outcome === "completed" && Date.parse(entry.lastTurnEndedAt ?? "") > failedAt) return null;
  }
  return failureKind;
}

/** Quota is fail-soft when unknown, except for an unresolved provider limit. */
export function quotaAdmission(agent: any, entry: any, observed: AdmissionSnapshot, entries: Record<string, any> = {}) {
  const { config, zerosub, nowMs: now, workspaces } = observed;
  const threshold = config?.quota?.exhaustedPct ?? QUOTA_DEFAULTS.exhaustedPct;
  const accountId = zerosub?.agentAccount?.[agent.id] ?? agent.metadata?.[ACCOUNT_METADATA_KEY] ?? null;
  const account = zerosub?.accounts?.find((item: any) => item.id === accountId) ?? null;
  const provider = String(agent.provider ?? "").toLowerCase();
  const model = agent.model ?? null;
  const pool = liveAgentPool(agent, config);
  if (unsettledAccountMove(entry?.action)) {
    return { allowed: false, pendingMove: true, confirmation: null, reason: "account move needs reconciliation",
      pool, accountId: entry.action.accountMove.fromAccountId ?? null, resetAt: null };
  }
  const pendingRuntimeAccount = zerosub?.pending?.[agent.id];
  if (pendingRuntimeAccount) {
    // ZeroSub's accountId is the destination during a move. The live session
    // still uses pendingAccountId until the reload lands.
    return {
      allowed: false, pendingMove: true, confirmation: null, reason: "account move pending",
      pool, accountId: pendingRuntimeAccount, resetAt: null,
    };
  }
  const source = accountId ? account : quotaEntry(observed.quota, pool);
  const evaluation = evaluateQuota(source, {
    kind: accountId ? "account" : "pool", now, model, exhaustedPct: threshold,
    sampledAt: accountId ? null : observed.quotaSampledAt,
    sampleMinutes: observed.quotaSampleMinutes,
  });
  const { known, sampledAt } = evaluation;
  const exhausted = evaluation.limited || evaluation.unavailableReason !== null;
  const failure = steerRouteFailure(agent, entry, accountId);
  if (failure || !providerCatalogAllows(observed.providers, agent.provider, model, account)) {
    const reason = failure === "auth" ? "authentication failed" : failure ? "model failed" : "model unavailable";
    return { confirmation: null, allowed: false, pendingMove: false,
      reason: `${reason} ${routeTuple(agent.provider, model, accountId)}`, pool, accountId, resetAt: null };
  }
  const ownLimit = entry?.quotaLimit ?? (entry?.needsResume?.reason === "limit" ? entry.needsResume : null);
  const successAt = accountId ? quotaSuccessAt(agent, entry, accountId, provider, model) : Number.NaN;
  const limitApplies = (limit: any, shared = false) => {
    if (!limit || (limit.provider && providerFamily(limit.provider) !== providerFamily(provider)) ||
        (limit.model && !modelMatches(limit.model, model)) || (limit.accountId && accountId && limit.accountId !== accountId)) return false;
    const failedAt = Date.parse(limit.at ?? "");
    const resetAt = Date.parse(limit.resetAt ?? "");
    if (Number.isFinite(resetAt) && resetAt > failedAt && resetAt <= now) return false;
    if (shared && !Number.isFinite(resetAt) && successAt <= now && successAt > failedAt) return false;
    const healthy = known && !exhausted && (!limit.accountId || accountId === limit.accountId);
    return !(healthy && sampledAt != null && sampledAt > failedAt);
  };
  const hasSharedLimit = (candidateEntries: Record<string, any>) => Object.entries(candidateEntries)
    .some(([id, other]) => id !== agent.id && other?.quotaLimit?.accountId === accountId &&
      other.quotaLimit.provider && other.quotaLimit.model && limitApplies(other.quotaLimit, true));
  const hardLimit = limitApplies(ownLimit) || (!!accountId &&
    (hasSharedLimit(entries) || workspaces.some((workspace: any) => hasSharedLimit(workspace?.metadata?.[AGENTS_KEY] ?? {}))));
  const confirmation: QuotaConfirmation | null = exhausted || hardLimit ? "depleted" : known ? null : "unknown";
  return {
    confirmation,
    allowed: !exhausted && !hardLimit,
    pendingMove: false,
    reason: source?.cooldownUntil && Date.parse(source.cooldownUntil) > now ? "account cooldown" :
      hardLimit ? "provider limit" : exhausted ? "quota exhausted" : null,
    pool, accountId,
    resetAt: evaluation.limitedUntil ?? earliestResetOf(account ? [account] : [], { now, model }),
  };
}

/** Activation needs consent for the currently observed quota condition. */
export function activationQuotaAdmission(admission: ReturnType<typeof quotaAdmission>, confirmed?: QuotaConfirmation) {
  if (admission.pendingMove || !admission.confirmation || admission.reason === "account cooldown") return admission;
  if (admission.confirmation === confirmed) return { ...admission, allowed: true, reason: null };
  return { ...admission, allowed: false, reason: admission.reason ?? "quota is unknown and needs confirmation" };
}

/** Standalone effect-time admission deliberately never reuses a planning snapshot. */
export async function steerQuotaAdmission(agent: any, entry: any, deps: AdmissionDeps, entries: Record<string, any> = {}) {
  return quotaAdmission(agent, entry, await readAdmissionSnapshot(deps), entries);
}

/** A move needs account-specific fresh evidence, not the fail-soft pool fallback. */
export function movedAccountAdmission(agent: any, entry: any, observed: AdmissionSnapshot, entries: Record<string, any> = {}) {
  const move = entry?.action?.accountMove;
  const accountId = observed.zerosub?.agentAccount?.[agent.id];
  if (!move || !accountId || observed.zerosub?.pending?.[agent.id] ||
      agent.archivedAt || agent.background === true || !["idle", "error"].includes(agent.status) ||
      agent.activeTurn || agent.pendingPermissions?.length ||
      agent.provider !== move.provider || agent.model !== move.model ||
      agent.persistence?.sessionId !== move.sessionId) return { status: "pending" as const };
  const account = accountForAgent(observed.zerosub, agent.id);
  if (!account || !familyAccounts(observed.zerosub, providerFamily(agent.provider)).some((item: any) => item.id === accountId)) {
    return { status: "pending" as const };
  }
  if (isAdvisorSteer(observed.config, agent.labels, agent.metadata)) return { status: "replan" as const };
  const quota = evaluateQuota(account, { now: observed.nowMs, model: agent.model, sampledAt: null, sampleMinutes: observed.quotaSampleMinutes });
  const effectiveEntry = { ...entry, action: { ...entry.action, accountMove: { ...move, phase: "settled" } } };
  const admission = quotaAdmission(agent, effectiveEntry, observed, entries);
  if (!admission.allowed) return { status: "replan" as const, admission };
  // Explicit limits and unavailability settle the move even without metrics.
  if (!quota.known) return { status: "pending" as const };
  return { status: "ready" as const, admission, accountId };
}
