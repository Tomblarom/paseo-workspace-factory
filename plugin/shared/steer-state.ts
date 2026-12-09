// Steer-state projection for the Factory composer pill (docs/design/steer-menu.md,
// step 1). Pure module: it imports only the sibling cache reference (plus one
// erased type), so plain node:test can use it. The server feed
// (server/steer-feed.ts) assembles the input from live state; the pill and
// menu actions (steps 2-5) are not built here.
//
// Reuse map: cache groups and the profile floor come from cache-profiles.ts;
// the needsResume reason union mirrors idle-cleanup.ts (validated by the feed
// with isNeedsResumeReason); freshHint arrives already validated for the
// current idle period (the feed uses currentFreshHint); quota thresholds,
// cadence and staleness come from the shared defaults (the feed passes the
// effective config values). All UI
// text is English.
import {
  effectiveMinContextTokens,
  cacheAgeMs,
  resolveCacheTtl,
  resolveWarmth,
  type CacheTtl,
  type CacheWarmth,
  type ClaudeBilling,
  isCleanupProfile,
  type CacheGroup,
  type CleanupProfile,
} from "./cache-profiles.js";
import type { NeedsResumeReason } from "./idle-cleanup.js";
import { QUOTA_DEFAULTS, QUOTA_SAMPLE_MINUTES } from "./defaults.mjs";
import { evaluateQuota, quotaEntry, quotaStamp } from "./quota-engine.mjs";

/** Face states in priority order (highest first); Unknown is the fallback. */
export const STEER_STATES = [
  "running",
  "limited",
  "waiting",
  "needs-resume",
  "resetted",
  "ready",
  "cold",
  "large",
  "cooling",
  "warm",
  "unknown",
] as const;

export type SteerFaceState = (typeof STEER_STATES)[number];

/** Collapsed-face labels (the pill adds the slot prefix, e.g. "A · Warm"). */
export const STEER_STATE_LABELS: Record<SteerFaceState, string> = {
  running: "Running",
  limited: "Limited",
  waiting: "Waiting",
  "needs-resume": "Needs resume",
  resetted: "Resetted",
  ready: "Ready",
  cold: "Cold",
  large: "Large",
  cooling: "Cooling",
  warm: "Warm",
  unknown: "Unknown",
};

/** Primary-action keys, one per state-table row (menu wiring is step 3). */
export type SteerPrimaryAction =
  | "view-turn"
  | "handoff-or-reset"
  | "view-operation"
  | "preview-recovery"
  | "focus-or-deliver"
  | "preview-refresh"
  | "focus-reuse"
  | "continue"
  | "focus"
  | "reload-or-open";

/** Quota defaults; single source is QUOTA_DEFAULTS in ./defaults.mjs. */
export const STEER_QUOTA_WARN_PCT = QUOTA_DEFAULTS.warnPct;
export const STEER_QUOTA_EXHAUSTED_PCT = QUOTA_DEFAULTS.exhaustedPct;

/** Default quota sampling cadence in minutes (supervision settings floor). */
export const STEER_QUOTA_SAMPLE_MINUTES = QUOTA_SAMPLE_MINUTES;

/** Fallback context floor; mirrors CLEANUP_DEFAULTS in idle-cleanup.ts. */
export const STEER_MIN_CONTEXT_TOKENS = 100_000;

function stampMs(value: unknown): number | null {
  if (typeof value !== "string" || !value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function finiteNumber(value: unknown): number | null {
  const number = typeof value === "number" ? value : Number.NaN;
  return Number.isFinite(number) ? number : null;
}

// ---------------------------------------------------------------------------
// Cache TTL and warmth
// ---------------------------------------------------------------------------

export { cacheAgeMs, coolingMinutesForTtl, resolveCacheTtl, resolveWarmth } from "./cache-profiles.js";
export type { ClaudeBilling, CacheTtl, CacheWarmth, WarmthResult } from "./cache-profiles.js";

// ---------------------------------------------------------------------------
// Context size
// ---------------------------------------------------------------------------

/**
 * Context size in tokens: the live agent's finite, nonnegative
 * usage.usedTokens, then the last stored contextTokens for the same
 * session/generation. Missing stays unknown (null).
 */
export function resolveContextTokens(args: {
  liveUsedTokens: unknown;
  storedTokens: unknown;
  storedSameSession?: boolean;
}): number | null {
  const live = finiteNumber(args.liveUsedTokens);
  if (live !== null && live >= 0) return live;
  const stored = finiteNumber(args.storedTokens);
  if (args.storedSameSession === true && stored !== null && stored >= 0) return stored;
  return null;
}

/** At half the known window, preserve room for a substantial follow-up. */
export const LARGE_CONTEXT_FRACTION = 0.5;

/** A context is large once it reaches the profile's configured floor. */
export function isLargeContext(
  tokens: number | null,
  profile: unknown,
  configuredMin: number,
): boolean {
  if (tokens === null || tokens === undefined) return false;
  const clean: CleanupProfile = isCleanupProfile(profile) ? profile : "balanced";
  const floor =
    Number.isFinite(configuredMin) && configuredMin > 0 ? configuredMin : STEER_MIN_CONTEXT_TOKENS;
  return tokens >= effectiveMinContextTokens(clean, floor);
}

// ---------------------------------------------------------------------------
// Quota
// ---------------------------------------------------------------------------

export type ZerosubWaiting = "idle" | "turn" | "background" | "restart";

const ZEROSUB_WAITING: ReadonlySet<string> = new Set(["idle", "turn", "background", "restart"]);

/** Explicit ZeroSub state versions the projection understands (missing = v1). */
const SUPPORTED_ZEROSUB_VERSIONS: ReadonlySet<string> = new Set(["1", "v1"]);

export interface SteerZerosubWindow {
  id: string;
  usedPct: number | null;
  resetsAt: string | null;
  minutes?: number;
  label?: string;
  /** Model restriction when present; absent means a whole-account window. */
  models?: string[];
}

export interface SteerZerosubAccount {
  id: string;
  status?: string;
  sampledAt?: string | null;
  cooldownUntil?: string | null;
  limitedUntil?: string | null;
  windows?: SteerZerosubWindow[];
  maxUsedPct?: number | null;
  exhausted?: boolean;
}

export interface SteerZerosubState {
  version?: unknown;
  accounts?: SteerZerosubAccount[];
  agentAccount?: Record<string, string>;
  pending?: Record<string, string>;
  waiting?: Record<string, string>;
}

export interface SteerPoolEntry {
  sessionPct?: unknown;
  usedPct?: unknown;
  weeklyPct?: unknown;
  resetsAt?: unknown;
  limitUntil?: unknown;
}

/** True for a supported (or missing = v1) ZeroSub state version. */
export function zerosubSupported(zerosub: SteerZerosubState | null | undefined): boolean {
  if (!zerosub || typeof zerosub !== "object") return false;
  const version = (zerosub as { version?: unknown }).version;
  if (version === null || version === undefined) return true;
  if (typeof version === "number") return version === 1;
  return typeof version === "string" && SUPPORTED_ZEROSUB_VERSIONS.has(version.trim().toLowerCase());
}

function waitingOf(zerosub: SteerZerosubState, agentId: string): ZerosubWaiting | null {
  const raw = zerosub.waiting?.[agentId];
  if (typeof raw !== "string") return null;
  const value = raw.trim().toLowerCase();
  return ZEROSUB_WAITING.has(value) ? (value as ZerosubWaiting) : null;
}

export interface QuotaBlocker {
  label: string;
  resetsAt: string | null;
}

export interface QuotaRow {
  id: string;
  scope: "account" | "model" | "pool";
  minutes?: number;
  label?: string;
  usedPct: number | null;
  resetsAt: string | null;
  stale: boolean;
}

export interface QuotaInput {
  nowMs: number;
  agentId: string;
  /** Live model id for model-window matching. */
  model?: string | null;
  zerosub?: SteerZerosubState | null;
  /** Read time of the ZeroSub state; a live read defaults to nowMs (fresh). */
  zerosubSampledAtMs?: number | null;
  /** Effective live provider/model pool for the usage-snapshot fallback. */
  pool?: string | null;
  quotaSnapshot?: Record<string, SteerPoolEntry> | null;
  poolSampledAtMs?: number | null;
  quotaSampleMinutes?: number;
  warnPct?: number;
  exhaustedPct?: number;
  needsResumeReason?: NeedsResumeReason | null;
  needsResumeAt?: string | null;
  /** Explicitly recovered limit flag (recovery still needs handling). */
  limitRecovered?: boolean;
}

export interface QuotaResult {
  source: "account" | "pool" | "none";
  /** Live route: pendingAccountId wins (it is the current session). */
  accountId: string | null;
  /** Move destination while a move is pending, else null. */
  destinationAccountId: string | null;
  waiting: ZerosubWaiting | null;
  pendingMove: boolean;
  limited: boolean;
  limitedReasons: string[];
  blockers: QuotaBlocker[];
  /** Single timer: the latest known blocking reset, else null. */
  resetAt: string | null;
  /** True when limited and any blocker has no known reset time. */
  resetUnknown: boolean;
  /** Percentage data exists but none of it is fresh ("Awaiting quota update"). */
  awaitingUpdate: boolean;
  unavailableReason: string | null;
  /** A past reset or newer usable evidence cleared the limit inference. */
  limitCleared: boolean;
  rows: QuotaRow[];
}

/**
 * Per-steer quota decision. Prefers a supported ZeroSub state version and the
 * matching live route (pendingAccountId = current session, accountId = its
 * destination), else falls back to the effective live provider/model pool in
 * the cached usage sample. Percentage data is stale after two source
 * sampling intervals, or as soon as a reported window resets without a fresh
 * reading for that window. Whole-account windows apply to every steer;
 * model-only windows only when they govern the selected model. A normal
 * resetsAt on a usable account never creates a hold by itself.
 */
export function resolveQuota(input: QuotaInput): QuotaResult {
  const now = input.nowMs;
  const state = zerosubSupported(input.zerosub) ? input.zerosub : null;
  const pendingId = state?.pending?.[input.agentId] || null;
  const routeId = state?.agentAccount?.[input.agentId] || null;
  const accountId = pendingId ?? routeId;
  const account = accountId ? state?.accounts?.find((item) => item?.id === accountId) : null;
  const pool = !accountId && input.pool ? quotaEntry(input.quotaSnapshot, input.pool) : null;
  const exhaustedPct = Number.isFinite(input.exhaustedPct) ? input.exhaustedPct : STEER_QUOTA_EXHAUSTED_PCT;
  const evaluation = evaluateQuota(account ?? pool, {
    kind: account ? "account" : "pool", now, model: input.model ?? "", exhaustedPct,
    sampledAt: account ? input.zerosubSampledAtMs : input.poolSampledAtMs ?? null,
    statusSampledAt: input.zerosubSampledAtMs, sampleMinutes: input.quotaSampleMinutes,
  });
  const needsLimitRecovery = input.needsResumeReason === "limit";
  const failedAt = quotaStamp(input.needsResumeAt);
  const limitCleared = needsLimitRecovery && !evaluation.unavailableReason && (
    (evaluation.usedPct !== null && !evaluation.limited) ||
    (failedAt !== null && evaluation.rows.some(({ resetsAt }) => {
      const ms = quotaStamp(resetsAt);
      return ms !== null && ms > failedAt && ms <= now;
    }))
  );
  const flagged = needsLimitRecovery && !input.limitRecovered && !limitCleared && !evaluation.unavailableReason;
  const blockers = [...evaluation.blockers, ...(flagged ? [{ label: "Provider limit flagged", resetsAt: null }] : [])];
  const stamps = blockers.map(({ resetsAt }) => quotaStamp(resetsAt));
  const latest = Math.max(-Infinity, ...stamps.flatMap((stamp) => stamp === null ? [] : [stamp]));
  return {
    source: account ? "account" : pool ? "pool" : "none",
    accountId,
    destinationAccountId: pendingId && routeId !== pendingId ? routeId : null,
    waiting: state ? waitingOf(state, input.agentId) : null,
    pendingMove: pendingId !== null,
    limited: !evaluation.unavailableReason && blockers.length > 0,
    limitedReasons: [...evaluation.reasons, ...(flagged ? ["Provider limit flagged"] : [])],
    blockers,
    resetAt: Number.isFinite(latest) ? new Date(latest).toISOString() : null,
    resetUnknown: stamps.includes(null),
    awaitingUpdate: evaluation.awaitingUpdate,
    unavailableReason: evaluation.unavailableReason,
    limitCleared,
    rows: evaluation.rows as QuotaRow[],
  };
}

// ---------------------------------------------------------------------------
// Face priority
// ---------------------------------------------------------------------------

export type SteerMembership = "resolved" | "ambiguous" | "unknown";

export interface SteerProjectionInput {
  nowMs: number;
  agentId: string;
  /** False renders Unknown (transient disconnect keeps the last verified push). */
  connected?: boolean;
  membership?: SteerMembership;
  liveStatus?: string | null;
  /** Current-generation open turn: not ended, not marked interrupted. */
  openTurn?: boolean;
  permissionNeeded?: boolean;
  provider?: string | null;
  model?: string | null;
  lastTurnEndedAt?: string | null;
  /** Newest confirmed cache request start (Claude); wins over the turn end. */
  cacheStartAt?: string | null;
  /** Usable, matching session/config baseline for the cache age. */
  baselineValid?: boolean;
  /** Known prefix break (model/config change) with retained history. */
  prefixBreakRetained?: boolean;
  claudeBilling?: ClaudeBilling;
  openaiExtendedRetention?: boolean;
  cacheTtl?: CacheTtl;
  /** "Other" providers stay Unknown unless their route/baseline is supported. */
  otherRouteSupported?: boolean;
  liveUsedTokens?: unknown;
  contextWindowMaxTokens?: unknown;
  storedTokens?: unknown;
  storedSameSession?: boolean;
  cleanupProfile?: unknown;
  minContextTokens?: number;
  /** Stored recommendation valid for the current idle period, else null. */
  freshHint?: string | null;
  /** Unresolved Factory operation on this holder. */
  resumeFallback?: string | null;
  pendingOperation?: boolean;
  accountAliases?: ReadonlyMap<string, string>;
  /** Queued wake addressed to this holder. */
  queuedWake?: boolean;
  /** Proven history-free current session. */
  historyFree?: boolean;
  /** Verified context reset, first brief still to stage, no active operation. */
  resetAwaitingBrief?: boolean;
  needsResume?: NeedsResumeReason | null;
  needsResumeAt?: string | null;
  limitRecovered?: boolean;
  /** Current-generation interrupted record without verified recovery. */
  interruptedUnrecovered?: boolean;
  zerosub?: SteerZerosubState | null;
  zerosubSampledAtMs?: number | null;
  pool?: string | null;
  quotaSnapshot?: Record<string, SteerPoolEntry> | null;
  poolSampledAtMs?: number | null;
  quotaSampleMinutes?: number;
  warnPct?: number;
  exhaustedPct?: number;
}

export interface SteerProjection {
  state: SteerFaceState;
  label: string;
  warmth: CacheWarmth;
  warmthSource: "ttl" | "prefix-break" | "none";
  ttlMinutes: number;
  cacheGroup: CacheGroup;
  billingUnconfirmed: boolean;
  ageMs: number | null;
  tokens: number | null;
  windowFraction: number | null;
  large: boolean;
  freshHint: string | null;
  quota: QuotaResult;
  /** Lower-priority facts for the expanded header. */
  headerFacts: string[];
  primaryAction: SteerPrimaryAction;
  /** Running turn with a pending interaction: label it "Review request". */
  reviewRequest: boolean;
  /** Waiting on a ZeroSub move that needs a session restart. */
  restartAction: boolean;
  /** Needs-resume with a large, cold or uncertain context: compact brief. */
  compactBrief: boolean;
  /** Cold: preview a refresh (else focus the composer with a reuse estimate). */
  refreshPreview: boolean;
  /** Next local state boundary (cache boundary or known reset), else null. */
  nextBoundaryAt: string | null;
  /** One-line English reason for the state. */
  detail: string;
}

/** Short countdown: "45m", "1h 12m", "2d 3h". */
export function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 60_000));
  const days = Math.floor(total / 1440);
  const hours = Math.floor((total % 1440) / 60);
  const minutes = total % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

/** Cache and size projection also used by cleanup, attention, and worker resume. */
export function projectAgentContext(input: Pick<SteerProjectionInput,
  "nowMs" | "provider" | "model" | "claudeBilling" | "openaiExtendedRetention" |
  "cacheTtl" | "otherRouteSupported" | "lastTurnEndedAt" | "cacheStartAt" |
  "baselineValid" | "prefixBreakRetained" | "liveUsedTokens" | "storedTokens" |
  "storedSameSession" | "cleanupProfile" | "minContextTokens" | "contextWindowMaxTokens"
>) {
  const nowMs = input.nowMs;
  const ttl = input.cacheTtl ?? resolveCacheTtl({
    provider: input.provider ?? null,
    model: input.model ?? null,
    claudeBilling: input.claudeBilling ?? "unknown",
    openaiExtendedRetention: input.openaiExtendedRetention === true,
  });
  const supported = ttl.group === "other" ? input.otherRouteSupported === true : true;
  const ageMs = cacheAgeMs({
    nowMs,
    lastTurnEndedAt: input.lastTurnEndedAt ?? null,
    cacheStartAt: input.cacheStartAt ?? null,
  });
  const warmth = resolveWarmth({
    nowMs,
    ageMs,
    ttlMinutes: ttl.ttlMinutes,
    baselineValid: input.baselineValid === true,
    supported,
    prefixBreakRetained: input.prefixBreakRetained === true,
  });
  const tokens = resolveContextTokens({
    liveUsedTokens: input.liveUsedTokens,
    storedTokens: input.storedTokens,
    storedSameSession: input.storedSameSession === true,
  });
  const window = finiteNumber(input.contextWindowMaxTokens);
  const windowFraction = tokens !== null && window !== null && window > 0 ? tokens / window : null;
  const reusable = warmth.warmth === "warm" || warmth.warmth === "cooling";
  const large = reusable && windowFraction !== null ? windowFraction >= LARGE_CONTEXT_FRACTION : isLargeContext(
    tokens,
    input.cleanupProfile,
    Number.isFinite(input.minContextTokens) ? (input.minContextTokens as number) : STEER_MIN_CONTEXT_TOKENS,
  );
  return { ttl, warmth, ageMs, tokens, windowFraction, large };
}

/**
 * One steer tab's face state. For a connected host with resolved membership
 * the first matching state-table row wins; otherwise the face is Unknown.
 * Lower-priority facts (large context, pending reset, warmth expiry,
 * estimates) stay in headerFacts.
 */
export function projectSteer(input: SteerProjectionInput): SteerProjection {
  const nowMs = input.nowMs;
  const status =
    typeof input.liveStatus === "string" ? input.liveStatus.trim().toLowerCase() : "";
  const isRunning = status === "running" || input.openTurn === true;
  const projected = projectAgentContext(input);
  const ttl = projected.ttl;
  // A running turn is actively using its cache; never mark it cooling/cold from
  // the elapsed time since the previous turn ended.
  const warmth =
    isRunning && projected.warmth.source === "ttl"
      ? { warmth: "warm" as const, source: "ttl" as const, boundaryAtMs: null }
      : projected.warmth;
  const ageMs = isRunning && projected.warmth.source === "ttl" ? 0 : projected.ageMs;
  const tokens = projected.tokens;
  const large = projected.large;
  const group = ttl.group;
  const quota = resolveQuota({
    nowMs,
    agentId: input.agentId,
    model: typeof input.model === "string" ? input.model : null,
    zerosub: input.zerosub ?? null,
    zerosubSampledAtMs: input.zerosubSampledAtMs,
    pool: input.pool ?? null,
    quotaSnapshot: input.quotaSnapshot ?? null,
    poolSampledAtMs: input.poolSampledAtMs ?? null,
    quotaSampleMinutes: input.quotaSampleMinutes,
    warnPct: input.warnPct,
    exhaustedPct: input.exhaustedPct,
    needsResumeReason: input.needsResume ?? null,
    needsResumeAt: input.needsResumeAt ?? null,
    limitRecovered: input.limitRecovered === true,
  });
  const needsResume = input.needsResume ?? null;
  const limitEffectiveRecovered = input.limitRecovered === true || quota.limitCleared;
  const freshHint = typeof input.freshHint === "string" && input.freshHint ? input.freshHint : null;

  const base = {
    warmth: warmth.warmth,
    warmthSource: warmth.source,
    ttlMinutes: ttl.ttlMinutes,
    cacheGroup: group,
    billingUnconfirmed: ttl.billingUnconfirmed,
    ageMs,
    tokens,
    windowFraction: projected.windowFraction,
    large,
    freshHint,
    quota,
  };
  const finish = (
    state: SteerFaceState,
    detail: string,
    primaryAction: SteerPrimaryAction,
  ): SteerProjection => {
    const headerFacts: string[] = [];
    if (ttl.billingUnconfirmed) headerFacts.push("Billing path unconfirmed");
    if (warmth.source === "ttl") headerFacts.push("Estimated");
    if (large && state !== "large") headerFacts.push("Large context");
    if (
      state === "large" &&
      (warmth.warmth === "warm" || warmth.warmth === "cooling") &&
      warmth.boundaryAtMs !== null
    ) {
      const left = formatCountdown(warmth.boundaryAtMs - nowMs);
      headerFacts.push(warmth.warmth === "warm" ? `Warm · cooling in ${left}` : `Cooling · cold in ${left}`);
    }
    if (quota.limited && state !== "limited") {
      headerFacts.push(quota.resetUnknown || !quota.resetAt ? "Waiting for reset · reset unknown" : "Waiting for reset");
    }
    if (freshHint) headerFacts.push("Refresh recommended");
    let nextBoundaryAt: string | null = null;
    const candidates: number[] = [];
    if (warmth.boundaryAtMs !== null) candidates.push(warmth.boundaryAtMs);
    for (const blocker of quota.blockers) {
      const ms = stampMs(blocker.resetsAt);
      if (ms !== null && ms > nowMs) candidates.push(ms);
    }
    if (candidates.length) nextBoundaryAt = new Date(Math.min(...candidates)).toISOString();
    return {
      ...base,
      state,
      label: STEER_STATE_LABELS[state],
      headerFacts,
      primaryAction,
      reviewRequest: state === "running" && input.permissionNeeded === true,
      restartAction: state === "waiting" && quota.waiting === "restart",
      compactBrief:
        state === "needs-resume" &&
        (large || warmth.warmth === "cold" || warmth.warmth === "unknown" || tokens === null),
      refreshPreview:
        state === "cold" && (large || tokens === null || freshHint !== null),
      nextBoundaryAt,
      detail,
    };
  };

  if (input.connected === false || (input.membership ?? "resolved") !== "resolved") {
    if (input.connected === false) return finish("unknown", "Host disconnected", "reload-or-open");
    if (input.membership === "ambiguous") return finish("unknown", "Membership ambiguous", "reload-or-open");
    return finish("unknown", "Membership unknown", "reload-or-open");
  }

  if (status === "running" || input.openTurn === true) {
    return finish(
      "running",
      input.permissionNeeded === true ? "Turn running · review requested" : "Turn running",
      "view-turn",
    );
  }
  if (quota.limited) {
    return finish("limited", quota.limitedReasons.join("; ") || "Quota limited", "handoff-or-reset");
  }
  if (input.resumeFallback) return finish("needs-resume", input.resumeFallback, "preview-recovery");
  if (
    status === "initializing" ||
    input.pendingOperation === true ||
    input.queuedWake === true ||
    quota.pendingMove
  ) {
    let detail = "Agent initializing";
    if (quota.pendingMove) {
      const alias = quota.destinationAccountId ? input.accountAliases?.get(quota.destinationAccountId) : undefined;
      const dest = alias ? ` to ${alias}` : "";
      detail = quota.waiting === "restart"
        ? `Account move${dest} needs a session restart`
        : `Account move${dest} in progress`;
    } else if (input.pendingOperation === true) {
      detail = "Factory operation in progress";
    } else if (input.queuedWake === true) {
      detail = "Wake queued";
    }
    return finish("waiting", detail, "view-operation");
  }
  if (
    needsResume === "daemon-restart" ||
    needsResume === "auth" ||
    needsResume === "failed" ||
    (needsResume === "limit" && limitEffectiveRecovered) ||
    input.interruptedUnrecovered === true
  ) {
    let detail = "Turn interrupted · recovery pending";
    if (needsResume === "daemon-restart") detail = "Paseo restarted · recovery pending";
    else if (needsResume === "auth") detail = "Authentication failed · check credentials";
    else if (needsResume === "failed") detail = "Last reply failed · recovery pending";
    else if (needsResume === "limit") detail = "Usage limit hit · recovery pending";
    return finish("needs-resume", detail, "preview-recovery");
  }
  if (input.resetAwaitingBrief === true) {
    return finish("resetted", "Context reset · brief to stage", "focus-or-deliver");
  }
  if (input.historyFree === true) {
    return finish(
      "ready",
      "Empty session · ready",
      "focus-or-deliver",
    );
  }
  if (warmth.warmth === "cold" || needsResume === "cold") {
    let detail = `Idle past the ${ttl.ttlMinutes}m cache window`;
    if (input.prefixBreakRetained === true) detail = "Settings changed · cached context no longer reusable";
    else if (needsResume === "cold" && warmth.warmth !== "cold") detail = "Idle chat · refresh recommended";
    const refresh = large || tokens === null || freshHint !== null;
    return finish("cold", detail, refresh ? "preview-refresh" : "focus-reuse");
  }
  if (large) {
    return finish(
      "large",
      tokens !== null ? `Large context (${tokens} tokens)` : "Large context",
      "preview-refresh",
    );
  }
  if (warmth.warmth === "cooling" && warmth.boundaryAtMs !== null) {
    return finish("cooling", `Cache cooling · cold in ${formatCountdown(warmth.boundaryAtMs - nowMs)}`, "continue");
  }
  if (warmth.warmth === "warm" && warmth.boundaryAtMs !== null) {
    return finish("warm", `Cache warm · cooling in ${formatCountdown(warmth.boundaryAtMs - nowMs)}`, "focus");
  }
  if (warmth.warmth === "cooling" || warmth.warmth === "warm") {
    return finish(warmth.warmth, warmth.warmth === "cooling" ? "Cache cooling" : "Cache warm", warmth.warmth === "cooling" ? "continue" : "focus");
  }
  return finish("unknown", "Not enough data", "reload-or-open");
}
