import { actionFact } from "./core/action-facts.mjs";
import { readStagedSteerBrief, readSteerAction } from "./core/steer-action.mjs";
// Host-wide steer-state feed: one small
// projection per known steer tab for the persistent composer pill (the pill
// itself subscribes in step 2). Read-only: local metadata reads plus the
// reused quota sampling, no timeline fetches, no provider calls, no
// per-agent polling for the face.
import { AGENTS_KEY, currentFreshHint } from "./core/agent-state.mjs";
import type { PluginSubscriptionContext } from "@getpaseo/plugin/server";
import { isAdvisorSteer } from "./core/config.mjs";
import { activeScopeHolder, resolveScopeHolders, scopeHolderAliases, scopeHolderWarnings, steerTitleSlot } from "./core/discovery.mjs";
import { METADATA_KEY, parentOf, readPaseoState } from "./core/paseo.mjs";
import { classifyProfileFailure, QUOTA_DEFAULTS } from "./core/quota.mjs";
import { listScopes } from "./core/scope.mjs";
import { quotaAdmission } from "./steer-admission.js";
import type { QuotaConfirmation } from "../shared/factory.js";
import { getQuotaSampledAt, getQuotaSnapshot } from "./quota.js";
import { resolveZerosub, zerosubAccountAliases, type ZerosubState } from "./zerosub-runtime.js";
import { applySteerTitleLabels } from "./steer-title-labels.js";
import {
  CLEANUP_DEFAULTS,
  isNeedsResumeReason,
  type CleanupSettings,
} from "../shared/idle-cleanup.js";
import { agentContextInputs } from "./agent-context.js";
import { liveOpenTurnOf } from "../shared/auto-checkpoint.js";
import { CACHE_CHECK_INTERVAL_MS } from "../shared/cache-profiles.js";
import { projectSteer, type SteerMembership } from "../shared/steer-state.js";
import { steerRouteNames } from "../shared/model-label.js";

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

interface SettingsTupleRow {
  provider: string | null;
  model: string | null;
  thinking: string | null;
  speed: string | null;
  sessionId?: string | null;
}

export interface SteerFeedRow {
  scopeId: string;
  workspaceId: string;
  agentId: string;
  slot: string | null;
  title: string | null;
  provider: string | null;
  model: string | null;
  accountAlias?: string;
  /** The name the user gave the account in ZeroSub, without a mail domain. */
  accountName?: string;
  handoverRoute: string;
  liveStatus: string | null;
  advisor: boolean;
  active: boolean;
  activationEpoch: number | null;
  activationMarkerOnly: boolean;
  permissionNeeded: boolean;
  /** A brief is staged for this tab (initialize it from the steer menu). */
  stagedBrief: boolean;
  successor: string | null;
  state: string;
  warmth: string;
  tokens: number | null;
  windowFraction?: number | null;
  large: boolean;
  limited: boolean;
  quotaConfirmation: QuotaConfirmation | null;
  resetAt: string | null;
  resetUnknown: boolean;
  awaitingUpdate: boolean;
  quotaRows: {
    id: string;
    scope: "account" | "model" | "pool";
    usedPct: number | null;
    resetsAt: string | null;
    stale: boolean;
  }[];
  headerFacts: string[];
  primaryAction: string;
  detail: string;
  warnings?: string[];
  nextBoundaryAt: string | null;
  /** Live effective thinking option id (step 4), null for the provider default. */
  thinking: string | null;
  /** Live normalized speed id (step 4), null when the route reports none. */
  speed: string | null;
  /** Live provider session id (step 4), null when unknown. */
  sessionId: string | null;
  /** Turn-end settings baseline from wsf.agents (step 4), null when none. */
  baseline: SettingsTupleRow | null;
}

interface SteerFeedDeps {
  /** Null falls back to CLEANUP_DEFAULTS (read-only feed, no send gate). */
  settings: CleanupSettings | null;
  config?: unknown;
  zerosub?: ZerosubState;
  quotaSnapshot?: Record<string, any> | null;
  poolSampledAtMs?: number | null;
  quotaSampleMinutes?: number;
  nowMs?: number;
  /** Queued-wake lookup; supervision wiring lands with the pill (step 2+). */
  queuedWakeFor?: (agentId: string) => boolean;
}

interface ScopeReads {
  mainId: string;
  epoch: number | null;
  activeSteer: string | null;
  activeAgentId: string | null;
  activeBindingEpoch: number | null;
  entries: Record<string, unknown>;
}

function scopeReads(scope: any): ScopeReads | null {
  const mainId = scope?.workspaceId;
  const meta = scope?.workspace?.metadata ?? {};
  const wsf = asRecord(meta[METADATA_KEY]);
  if (typeof mainId !== "string" || !wsf) return null;
  return {
    mainId,
    epoch: typeof wsf.epoch === "number" && Number.isInteger(wsf.epoch) && wsf.epoch >= 0 ? wsf.epoch : null,
    activeSteer: typeof wsf.activeSteer === "string" ? wsf.activeSteer : null,
    activeAgentId: typeof wsf.activeAgentId === "string" ? wsf.activeAgentId : null,
    activeBindingEpoch: typeof wsf.activeBindingEpoch === "number" ? wsf.activeBindingEpoch : null,
    entries: asRecord(meta[AGENTS_KEY]) ?? {},
  };
}

/**
 * Pure assembly of one feed event from an already-read daemon state (see
 * readPaseoState). One row per live titled steer tab (ZeroSub continuations
 * inherit the origin's labels, missing keys only), resolved with the
 * discovery rules; switches stay empty because the face never fetches timelines.
 */
export function collectSteerStates(paseoState: any, deps: SteerFeedDeps): SteerFeedRow[] {
  return collectSteerFeed(paseoState, deps).rows;
}

function collectSteerFeed(paseoState: any, deps: SteerFeedDeps) {
  const nowMs = typeof deps.nowMs === "number" ? deps.nowMs : Date.now();
  const settings = deps.settings ?? CLEANUP_DEFAULTS;
  const agents: any[] = Array.isArray(paseoState?.agents) ? paseoState.agents : [];
  const quota = (deps.config as Record<string, any> | null)?.quota ?? {};
  const warnPct = finiteNumber(quota.warnPct) ?? QUOTA_DEFAULTS.warnPct;
  const exhaustedPct = finiteNumber(quota.exhaustedPct) ?? QUOTA_DEFAULTS.exhaustedPct;
  const queuedWakeFor = deps.queuedWakeFor ?? (() => false);
  const accountAliases = zerosubAccountAliases(deps.zerosub);
  const accounts = new Map(deps.zerosub?.accounts.map((account) => [account.id, account]) ?? []);

  const warnings: { scopeId: string; workspaceId: string; detail: string }[] = [];
  const rows: SteerFeedRow[] = [];
  for (const scope of listScopes(paseoState)) {
    const reads = scopeReads(scope);
    if (!reads) continue;
    const membership = resolveScopeHolders({ agents, workspaceId: reads.mainId, scopeId: scope.id, aliases: scopeHolderAliases(scope) });
    const details = scopeHolderWarnings(membership, reads);
    warnings.push(...details.map((detail) => ({ scopeId: scope.id, workspaceId: reads.mainId, detail })));
    const holder = activeScopeHolder(membership.bySlot.get(reads.activeSteer) ?? [], reads);
    for (const agent of membership.steers) {
      const slot = agent.labels["wsf.slot"];
      const contenders = membership.bySlot.get(slot) ?? [];
      const ambiguous = contenders.length > 1 && holder?.id !== agent.id;
      const membershipState: SteerMembership = ambiguous ? "ambiguous" : "resolved";
      const entry = asRecord(reads.entries[agent.id]);
      const status = typeof agent.status === "string" ? agent.status : null;
      const permissionNeeded =
        Array.isArray(agent.pendingPermissions) && agent.pendingPermissions.length > 0;
      const openTurn = liveOpenTurnOf(agent, entry, nowMs) !== null;
      const context = agentContextInputs(agent, entry, settings, deps.zerosub ?? null, nowMs, paseoState.providers);
      const { provider, model, lastTurnEndedAt, cleanedAfter, liveThinking, liveSpeed, liveSessionId, baseline } = context;
      const needsResume = isNeedsResumeReason(asRecord(entry?.needsResume)?.reason)
        ? ((asRecord(entry?.needsResume)?.reason as "daemon-restart" | "limit" | "auth" | "failed" | "cold"))
        : null;
      const refreshed = asRecord(actionFact(entry, "refreshed"));
      const replacementReset = refreshed?.mode === "new-agent" &&
        typeof refreshed.at === "string" &&
        (lastTurnEndedAt === null || Date.parse(refreshed.at) >= Date.parse(lastTurnEndedAt));
      const projection = projectSteer({
        membership: membershipState,
        liveStatus: status,
        openTurn,
        permissionNeeded,
        ...context,
        freshHint: status === "idle" ? currentFreshHint(entry) : null,
        queuedWake: queuedWakeFor(agent.id),
        historyFree: lastTurnEndedAt === null && !openTurn && status === "idle",
        resetAwaitingBrief: (cleanedAfter || replacementReset) && !context.pendingOperation && !openTurn && status === "idle",
        needsResume,
        needsResumeAt: typeof asRecord(entry?.needsResume)?.at === "string"
          ? (asRecord(entry?.needsResume)?.at as string)
          : null,
        interruptedUnrecovered: entry?.interrupted !== null && entry?.interrupted !== undefined,
        zerosub: deps.zerosub ?? null,
        accountAliases,
        pool: provider,
        quotaSnapshot: deps.quotaSnapshot ?? null,
        poolSampledAtMs: deps.poolSampledAtMs ?? null,
        quotaSampleMinutes: deps.quotaSampleMinutes,
        warnPct,
        exhaustedPct,
      });
      const action = readSteerAction(entry);
      const active = agent.id === holder?.id;
      let activationEpoch: number | null = null;
      const titleHasActiveMarker = typeof agent.title === "string" && agent.title.trimStart().startsWith("▷");
      if (reads.epoch !== null && !agent.background && !parentOf(agent) && agent.workspaceId === reads.mainId) {
        if ((active && (!titleHasActiveMarker || (reads.activeAgentId && reads.activeAgentId !== agent.id))) || (reads.activeSteer && slot !== reads.activeSteer)) activationEpoch = reads.epoch;
        if (active && action?.kind === "activate" && action.epoch === reads.epoch && action.phase !== "done" && reads.epoch > 0) {
          activationEpoch = reads.epoch - 1;
        }
      }
      const admission = quotaAdmission(agent, entry, {
        config: deps.config, zerosub: deps.zerosub, nowMs, quota: deps.quotaSnapshot,
        quotaSampledAt: deps.poolSampledAtMs ?? null, quotaSampleMinutes: deps.quotaSampleMinutes,
        providers: paseoState.providers, workspaces: paseoState.workspaces,
      }, reads.entries);
      const { accountId } = projection.quota;
      const accountAlias = accountId ? accountAliases.get(accountId) : undefined;
      const accountLabel = accountId ? accounts.get(accountId)?.label : undefined;
      const accountName = typeof accountLabel === "string" ? accountLabel.trim().replace(/\s+/g, " ").replace(/@.*$/, "") : "";
      const models = paseoState.providers?.find((entry: any) => entry.provider === provider)?.models;
      const route = steerRouteNames(model, liveThinking, models);
      // The daemon can publish the failed turn before the turn hook records its quota flag.
      const failure = status === "error" ? classifyProfileFailure(agent.lastError) : null;
      rows.push({
        scopeId: scope.id,
        workspaceId: reads.mainId,
        agentId: agent.id,
        slot,
        title: typeof agent.title === "string" ? agent.title : null,
        provider,
        model,
        ...(accountAlias ? { accountAlias } : {}),
        ...(accountName ? { accountName } : {}),
        handoverRoute: [route.modelName, route.thinkingName, accountName || accountAlias ? `ZeroSub ${accountName || accountAlias}` : null].filter(Boolean).join(", "),
        liveStatus: status,
        advisor: slot !== null && isAdvisorSteer(deps.config, agent.labels, agent.metadata),
        active,
        activationEpoch,
        activationMarkerOnly: active && activationEpoch === reads.epoch && (!reads.activeAgentId || reads.activeAgentId === agent.id),
        permissionNeeded,
        stagedBrief: readStagedSteerBrief(entry) !== null,
        successor: null,
        state: projection.state,
        warmth: projection.warmth,
        tokens: projection.tokens,
        ...(projection.windowFraction !== null ? { windowFraction: projection.windowFraction } : {}),
        large: projection.large,
        limited: admission.confirmation === "depleted" || failure === "limit" || failure === "quota",
        quotaConfirmation: admission.confirmation,
        resetAt: projection.quota.resetAt,
        resetUnknown: projection.quota.resetUnknown,
        awaitingUpdate: projection.quota.awaitingUpdate,
        quotaRows: projection.quota.rows,
        headerFacts: projection.headerFacts,
        primaryAction: projection.primaryAction,
        detail: [projection.detail, ...details].filter(Boolean).join(" · "),
        ...(details.length ? { warnings: details } : {}),
        nextBoundaryAt: projection.nextBoundaryAt,
        thinking: liveThinking,
        speed: liveSpeed,
        sessionId: liveSessionId,
        baseline,
      });
    }
  }
  rows.sort((a, b) =>
    a.scopeId.localeCompare(b.scopeId) ||
    (a.slot ?? "~").localeCompare(b.slot ?? "~") ||
    a.agentId.localeCompare(b.agentId)
  );
  return { rows, warnings };
}

interface SteerServeDeps {
  readSettings: () => Promise<CleanupSettings | null>;
  getConfig?: () => Promise<unknown>;
  readSupervision?: () => Promise<{ quotaSampleMinutes?: unknown } | null>;
  getZerosub?: () => Promise<ZerosubState>;
  intervalMs?: number;
}

// K10: one shared timer broadcasts to all subscribers; every push re-reads settings.
const steerPushes = new Set<(event: any) => Promise<void>>();
let steerTimer: ReturnType<typeof setInterval> | null = null;
let steerPaseo: PluginSubscriptionContext["paseo"] | null = null;
let steerDeps: SteerServeDeps | null = null;
let agentWatch: AbortController | null = null;
let pushing = false;
let refreshPending = false;

/** Fields whose native updates can change the pill without a completed turn. */
function steerAgentObservation(agent: any): string {
  return JSON.stringify([agent.title, agent.status, agent.lastError, agent.activeTurn, agent.pendingPermissions,
    agent.provider, agent.model, agent.effectiveThinkingOptionId, agent.thinkingOptionId,
    agent.options, agent.persistence?.sessionId, agent.lastUsage, agent.labels]);
}

/** Listen to the daemon's agent directory while the feed has subscribers. */
async function watchSteerAgents(paseo: PluginSubscriptionContext["paseo"], signal: AbortSignal): Promise<void> {
  try {
    const { subscription } = await paseo.agents.list({ scope: "active", sync: {}, subscribe: {}, signal });
    if (signal.aborted) {
      await subscription.release();
      return;
    }
    const observed = new Map<string, string>();
    const unsubscribe = subscription.subscribe({
      snapshot({ entries }) {
        observed.clear();
        for (const { agent } of entries) {
          if (agent.title && steerTitleSlot(agent.title)) observed.set(agent.id, steerAgentObservation(agent));
        }
        notifySteerFeed();
      },
      update(message) {
        if (message.type !== "agent_update") return;
        const update = message.payload;
        const id = update.kind === "upsert" ? update.agent.id : update.agentId;
        const previous = observed.get(id);
        const title = update.kind === "upsert" && !update.agent.archivedAt ? update.agent.title : null;
        const current = update.kind === "upsert" && title && steerTitleSlot(title)
          ? steerAgentObservation(update.agent) : undefined;
        if (previous === current) return;
        if (current) observed.set(id, current);
        else observed.delete(id);
        notifySteerFeed();
      },
    });
    signal.addEventListener("abort", () => {
      unsubscribe();
      void subscription.release().catch(() => {});
    }, { once: true });
  } catch (error) {
    if (!signal.aborted) console.error("[factory] steer agent observation failed", error);
  }
}

async function pushSteerFeed(): Promise<void> {
  const paseo = steerPaseo, deps = steerDeps;
  if (!paseo || !deps || steerPushes.size === 0) return;
  try {
    const settings = await deps.readSettings();
    const config = deps.getConfig ? await deps.getConfig().catch(() => null) : null;
    const supervision = deps.readSupervision ? await deps.readSupervision().catch(() => null) : null;
    const quotaSampleMinutes = finiteNumber(supervision?.quotaSampleMinutes) ?? undefined;
    const zerosub = deps.getZerosub ? await resolveZerosub({ getZerosub: deps.getZerosub }) : null;
    const paseoState = await readPaseoState(paseo);
    if (config) await applySteerTitleLabels(paseo, paseoState, { config });
    const nowMs = Date.now();
    const { rows, warnings } = collectSteerFeed(paseoState, {
      nowMs,
      settings,
      config,
      zerosub,
      quotaSnapshot: getQuotaSnapshot(),
      poolSampledAtMs: getQuotaSampledAt(),
      quotaSampleMinutes,
    });
    const event = { steers: rows, warnings, updatedAt: new Date(nowMs).toISOString() };
    await Promise.allSettled([...steerPushes].map((push) => push(event)));
  } catch {
    // A failed push surfaces through the subscription lifecycle; retry next tick.
  }
}

/** Coalesce refreshes arriving during a push and publish snapshots in order. */
export function notifySteerFeed(): void {
  if (steerPushes.size === 0) return;
  if (pushing) {
    refreshPending = true;
    return;
  }
  pushing = true;
  void pushSteerFeed().finally(() => {
    pushing = false;
    if (refreshPending) {
      refreshPending = false;
      notifySteerFeed();
    }
  });
}

/**
 * Serves the factory.steers subscription: pushes the host-wide projection on
 * subscribe, on lifecycle events, and every minute after (one shared timer).
 * Returns void — settling a promise would close the subscription. Countdown
 * ticks stay local to the pill (step 2), which re-renders at nextBoundaryAt.
 */
export function serveSteerSubscription(
  paseo: PluginSubscriptionContext["paseo"],
  context: PluginSubscriptionContext<any>,
  deps: SteerServeDeps,
): void {
  steerPaseo = paseo;
  steerDeps = deps;
  const push = context.push;
  steerPushes.add(push);
  notifySteerFeed();
  if (!steerTimer) {
    agentWatch = new AbortController();
    void watchSteerAgents(steerPaseo, agentWatch.signal);
    steerTimer = setInterval(notifySteerFeed, deps.intervalMs ?? CACHE_CHECK_INTERVAL_MS);
    if (typeof (steerTimer as unknown as { unref?: unknown }).unref === "function") {
      (steerTimer as unknown as { unref: () => void }).unref();
    }
  }
  context.signal.addEventListener(
    "abort",
    () => {
      steerPushes.delete(push);
      if (steerPushes.size === 0 && steerTimer) {
        clearInterval(steerTimer);
        steerTimer = null;
        agentWatch?.abort();
        agentWatch = null;
        steerPaseo = null;
        steerDeps = null;
      }
    },
    { once: true },
  );
}
