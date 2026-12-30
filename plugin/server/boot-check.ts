// Reconcile pre-restart turn markers and unfinished native preparations.
import { actionEntry, readCleanupAction, readEffectReceipt, readSteerAction } from "./core/steer-action.mjs";
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileProgress } from "./core/apply.mjs";
import { runtime } from "./core/runtime.mjs";
import { METADATA_KEY, paseoBinary, readPaseoState } from "./core/paseo.mjs";
import { listScopes } from "./core/scope.mjs";
import { LockBusy, retryOnLockBusy, withWorkspaceLock } from "./core/lock.mjs";
import { createGit } from "./core/local.mjs";
import { lastAssistantText, readGitSnapshot } from "./core/steer.mjs";
import {
  buildRestartInterrupted,
  isOpenTurnBeforeRestart,
} from "./core/agent-state.mjs";
import { isAdvisorSteer } from "./core/config.mjs";
import { factoryIdentity, isStaleOpenTurn, openTurnOf } from "../shared/auto-checkpoint.js";
import { RESUME_CLEAR_DEFAULTS, bootResumeReason } from "../shared/idle-cleanup.js";
import { continuedFromId, resolveFactoryLabels, resolveContinuations } from "./core/zerosub.mjs";
import { readWorkers } from "./core/supervision.mjs";
import { isExplicitScopeWorker } from "./worker-wakes.js";

const CHECKPOINT_KEY = `${METADATA_KEY}.checkpoint`;
const AGENTS_KEY = `${METADATA_KEY}.agents`;

interface BootMark {
  agentId: string;
  scopeId: string;
  workspaceId: string;
  /** "closed" marks a steer that only needs resume (no interrupted turn). */
  cause?: "interrupted" | "closed";
}

interface BootCheckDeps {
  getDaemonStartedAt?: () => Promise<string | null> | string | null;
  daemonBootProgress?: { load(): unknown; save(state: { daemonStartedAt: string }): void };
  now?: () => string;
  lock?: (
    name: string,
    fn: (held: { verify: () => void }) => Promise<unknown>,
  ) => Promise<unknown>;
  readExcerpt?: (paseo: unknown, agentId: string, openTurnId: string | null) => Promise<string | null>;
  readGit?: (scope: {
    directory?: string | null;
  }) => { branch: string; sha: string; changes: number } | null;
  log?: (message: string) => void;
  /** Hours an active steer's last turn may predate the daemon start; default 24. */
  getRecentHours?: () => Promise<number | null | undefined> | number | null | undefined;
  /** Effective config for advisor slots. Absent: no advisors known; throwing: all steers treated as advisors (fail closed). */
  getConfig?: () => Promise<unknown>;
  normalizeContinuation?: (paseo: any, agent: any) => Promise<any | null>;
  reportContinuation?: (paseo: any, agent: any, scope: any, config: unknown) => Promise<void>;
}

export function daemonBootProgress(stateDir = runtime().stateDir) {
  const progress = fileProgress(join(stateDir, "daemon-boot.json"));
  return {
    load: progress.load,
    save(state: { daemonStartedAt: string }) {
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      progress.save(state);
    },
  };
}

async function healReloadOpenTurns(paseo: any, scopes: any[], agents: any[], at: string,
  takeLock: NonNullable<BootCheckDeps["lock"]>, marked: BootMark[]) {
  const agentsById = new Map(agents.map((agent) => [agent.id, agent]));
  const nowMs = Date.parse(at);
  const stale = (agent: any, entry: any) => agent && !agent.archivedAt &&
    ((entry?.openTurnId && entry.openTurnId === entry.lastTurnId && !agent.activeTurn &&
        agent.status !== "running" && agent.status !== "initializing") ||
      isStaleOpenTurn(agent, entry, nowMs));
  for (const scope of scopes) {
    const observed = scope.workspace?.metadata?.[AGENTS_KEY] ?? {};
    const candidates = Object.keys(observed).filter((id) => stale(agentsById.get(id), observed[id]));
    if (!candidates.length) continue;
    await retryOnLockBusy(() => takeLock(scope.workspaceId, async (held) => {
      const workspace = paseo.workspaces.ref(scope.workspaceId);
      const metadata = (await workspace.refresh())?.metadata ?? {};
      const entries = { ...metadata[AGENTS_KEY] };
      const workers = readWorkers(metadata);
      const interrupted: BootMark[] = [];
      let changed = false;
      for (const id of candidates) {
        const entry = entries[id];
        if (entry?.openTurnId !== observed[id].openTurnId || entry?.turnStartedAt !== observed[id].turnStartedAt) continue;
        const live = (await paseo.agents.ref(id).refresh())?.agent;
        if (!stale(live, entry)) continue;
        entries[id] = { ...entry, openTurnId: null, turnStartedAt: null };
        // A supervisor restart can retain startedAt. A closed worker with an
        // unmatched turn marker still needs the normal post-boot wake.
        const turnId = openTurnOf(entry);
        if (turnId && live.status === "closed" && !live.activeTurn && isExplicitScopeWorker(live, scope.id) &&
            workers[id]?.state === "running" && !workers[id].retired) {
          entries[id] = {
            ...entries[id], lastTurnId: turnId, lastTurnEndedAt: at, outcome: "canceled",
            interrupted: buildRestartInterrupted({ at, reason: "daemon-restart", error: "Worker closed before its turn outcome was recorded" }),
          };
          interrupted.push({ agentId: id, scopeId: scope.id, workspaceId: scope.workspaceId, cause: "interrupted" });
        }
        changed = true;
      }
      if (changed) {
        held.verify();
        await workspace.setMetadata({ [AGENTS_KEY]: entries });
        marked.push(...interrupted);
      }
    }));
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function restartAction(entry: unknown, metadata: Record<string, unknown>, daemonStartedAt: string) {
  const action = readSteerAction(entry);
  if (!action || readEffectReceipt(metadata, action)) return null;
  const cleanup = readCleanupAction(entry);
  if (!(Date.parse(cleanup?.at ?? action.rewindAttempt?.at ?? action.queuedAt) < Date.parse(daemonStartedAt))) return null;
  if (action.phase === "rewinding") {
    return { ...action, phase: "uncertain", lastError: "Paseo restarted before the rewind outcome was confirmed. Inspect the agent before recovery." };
  }
  // Confirmed sends and exact send replays belong to the delivery reconciler.
  if (action.kind === "fresh-delivery" ||
      !(action.phase === "renewing" || (action.phase === "blocked" && cleanup && !cleanup.uncertain))) return null;
  const detail = cleanup || action.kind === "cleanup"
    ? "Paseo restarted before cleanup was confirmed. Inspect the agent before recovery."
    : "Paseo restarted before context renewal was confirmed. Retry recovery or use Fresh.";
  return {
    ...action, phase: "blocked", lastError: detail,
    ...(cleanup ? { cleanup: { ...cleanup, uncertain: true, error: cleanup.error ?? detail } } : {}),
  };
}

/**
 * Parses `paseo daemon status --json` output: field `startedAt` (Paseo 0.16.2).
 * Returns null when the output has no usable startedAt.
 */
function parseDaemonStartedAt(output: string): string | null {
  const status = output.trim() ? (JSON.parse(output) as { startedAt?: unknown } | null) : null;
  const startedAt = status?.startedAt;
  return typeof startedAt === "string" && startedAt ? startedAt : null;
}

type DaemonStatusRunner = (binary: string, args: string[]) => string;

/**
 * Daemon start time from `paseo daemon status --json`. Deliberately run
 * WITHOUT `--host`: with an explicit host the CLI reports the connected
 * client view (host, serverId, connectedDaemon, ...) and no `startedAt`; only
 * the local-home view has it. Errors are logged (message only, short) and the
 * result is null (fail closed: no marks).
 */
export function readDaemonStartedAtViaCli(
  run: DaemonStatusRunner = (binary, args) =>
    execFileSync(binary, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 15_000,
    }),
  log: (message: string) => void = console.log,
  binary?: string,
): string | null {
  try {
    const bin = binary ?? (paseoBinary as unknown as () => string)();
    const startedAt = parseDaemonStartedAt(run(bin, ["daemon", "status", "--json"]));
    if (!startedAt) log("[factory] boot check: daemon status has no startedAt field");
    return startedAt;
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    log(`[factory] boot check: daemon status failed (${raw.replace(/\s+/g, " ").slice(0, 200)})`);
    return null;
  }
}

async function defaultReadExcerpt(paseo: any, agentId: string, openTurnId: string | null): Promise<string | null> {
  try {
    const page: any = await paseo.agents.ref(agentId).timeline.refetch({
      direction: "tail",
      limit: 1,
      wholeTurns: true,
    });
    const all = Array.isArray(page?.entries) ? page.entries : [];
    const entries = openTurnId ? all.filter((e: any) => e.turnId === undefined || e.turnId === openTurnId) : all;
    return (lastAssistantText as unknown as (p: unknown) => string | null)({ entries });
  } catch {
    return null;
  }
}

function defaultReadGit(scope: { directory?: string | null }): {
  branch: string;
  sha: string;
  changes: number;
} | null {
  try {
    const git = (createGit as unknown as () => unknown)() as never;
    return (readGitSnapshot as unknown as (g: unknown, p: unknown) => {
      branch: string;
      sha: string;
      changes: number;
    } | null)(git, scope.directory ?? null);
  } catch {
    return null;
  }
}

/**
 * Marks every factory agent whose open turn started before the daemon
 * started. One workspace lock per scope; fresh metadata is re-read under the
 * lock and each candidate is re-checked, so a concurrent turn.before/after
 * cannot be overwritten. Returns the marked agents.
 */
export async function runBootCheck({
  paseo,
  getDaemonStartedAt,
  daemonBootProgress,
  now,
  lock,
  readExcerpt,
  readGit,
  log,
  getRecentHours,
  getConfig,
  normalizeContinuation,
  reportContinuation,
}: BootCheckDeps & { paseo: any }, marked: BootMark[] = []): Promise<BootMark[]> {
  const logFn = log ?? console.log;
  const nowFn = now ?? (() => new Date().toISOString());
  let daemonStartedAt: string | null;
  try {
    const raw = getDaemonStartedAt ? await getDaemonStartedAt() : readDaemonStartedAtViaCli(undefined, logFn);
    daemonStartedAt = typeof raw === "string" && Number.isFinite(Date.parse(raw)) ? raw : null;
  } catch (error) {
    logFn(`[factory] boot check: daemon start lookup failed (${error instanceof Error ? error.message.slice(0, 200) : "error"})`);
    daemonStartedAt = null;
  }
  const state: any = await readPaseoState(paseo);
  const continuations = (state.agents ?? []).filter((agent: any) => continuedFromId(agent) && !agent.archivedAt && resolveFactoryLabels(agent, state.agents));
  if (normalizeContinuation) {
    for (const agent of continuations) {
      if (factoryIdentity(agent.labels)) continue;
      try {
        const updated = await normalizeContinuation(paseo, agent);
        if (updated) Object.assign(agent, updated);
      } catch (error) {
        logFn(`[factory] boot check: continuation ${agent.id} normalization failed (${error instanceof Error ? error.message : String(error)})`);
      }
    }
  }
  const scopes: any[] = listScopes(state);
  const byId = new Map<string, any>(scopes.map((s: any) => [s.id, s]));
  const excerptOf = readExcerpt ?? defaultReadExcerpt;
  const gitOf = readGit ?? defaultReadGit;
  const takeLock = (lock ??
    withWorkspaceLock) as unknown as (
    workspaceId: string,
    fn: (held: { verify: () => void }) => Promise<unknown>,
  ) => Promise<unknown>;

  let recentHours: number = RESUME_CLEAR_DEFAULTS.recentHours;
  try {
    const raw = getRecentHours ? await getRecentHours() : null;
    if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) recentHours = raw;
  } catch {
    // default stands
  }
  let config: unknown = {};
  let configFailed = false;
  if (getConfig) {
    try {
      config = await getConfig();
    } catch {
      configFailed = true;
    }
  }
  if (reportContinuation) {
    const superseded = new Set(resolveContinuations(state.agents).superseded);
    for (const agent of continuations) {
      if (superseded.has(agent.id)) continue;
      const labels = resolveFactoryLabels(agent, state.agents);
    const identity = factoryIdentity(labels);
      const scope = identity ? byId.get(identity.scopeId) : null;
      if (!scope) continue;
      try {
        await reportContinuation(paseo, agent, scope, configFailed ? false : config);
      } catch (error) {
        logFn(`[factory] boot check: continuation ${agent.id} report failed (${error instanceof Error ? error.message : String(error)})`);
      }
    }
  }
  if (!daemonStartedAt) {
    logFn("[factory] boot check: daemon start unknown; skip restart marks");
    return marked;
  }
  if (asRecord(daemonBootProgress?.load())?.daemonStartedAt === daemonStartedAt) {
    await healReloadOpenTurns(paseo, scopes, state.agents ?? [], nowFn(), takeLock, marked);
    return marked;
  }

  // Candidates grouped by main workspace so each scope is locked once. A
  // closed steer is never a reason by itself (after a daemon restart nearly
  // everything is closed): steers qualify via bootResumeReason (open turn, or
  // any steer with a recent last turn). Workers only matter with an open
  // turn (interrupted record, no needsResume). Stale daemon-restart flags of
  // steers that no longer qualify are removed in the same pass.
  type Candidate = {
    agentId: string;
    entry: Record<string, unknown> | null;
    role: string;
    open: boolean;
    resumeWhenClosed: boolean;
  };
  const grouped = new Map<string, { scope: any; agents: Candidate[]; stale: string[]; renewals: string[] }>();
  const groupOf = (scope: any) => {
    const mainId: string = scope.workspaceId;
    const group = grouped.get(mainId) ?? { scope, agents: [], stale: [], renewals: [] };
    grouped.set(mainId, group);
    return group;
  };
  const qualified = new Set<string>();
  const reasonCounts = { "open-turn": 0, "active-recent": 0, recent: 0 };
  const superseded = new Set(resolveContinuations(state.agents).superseded);
  for (const agent of state.agents ?? []) {
    if (agent?.archivedAt || superseded.has(agent.id)) continue;
    const labels = resolveFactoryLabels(agent, state.agents);
    const identity = factoryIdentity(labels);
    if (!identity) continue;
    const scope = byId.get(identity.scopeId) ?? null;
    if (!scope) continue;
    const scopeMeta = asRecord(scope.workspace?.metadata?.[METADATA_KEY]);
    const entries = asRecord(scope.workspace?.metadata?.[AGENTS_KEY]) ?? {};
    const entry = asRecord(entries[agent.id]);
    const preRestart = entry
      ? (isOpenTurnBeforeRestart as unknown as (e: unknown, d: string) => boolean)(
          entry,
          daemonStartedAt,
        )
      : false;
    const alreadyEnded = !!entry?.openTurnId && entry.openTurnId === entry.lastTurnId;
    let resumeWhenClosed = false;
    if (identity.role === "steer") {
      if (!identity.slot) continue;
      const advisor = configFailed
        ? true
        : isAdvisorSteer(config, labels, agent.metadata);
      const reason = (bootResumeReason as unknown as (a: unknown) => string | null)({
        openTurn: preRestart && !alreadyEnded,
        active: scopeMeta?.activeSteer === identity.slot,
        advisor,
        lastTurnEndedAt: typeof entry?.lastTurnEndedAt === "string" ? entry.lastTurnEndedAt : null,
        daemonStartedAt,
        recentHours,
      });
      if (reason) {
        resumeWhenClosed = reason !== "open-turn";
        qualified.add(agent.id);
        reasonCounts[reason as "open-turn" | "active-recent" | "recent"] += 1;
      } else if (!preRestart) continue;
    } else if (!preRestart) {
      continue;
    }
    groupOf(scope).agents.push({ agentId: agent.id, entry, role: identity.role, open: preRestart, resumeWhenClosed });
  }
  for (const scope of scopes) {
    const entries = asRecord(scope.workspace?.metadata?.[AGENTS_KEY]) ?? {};
    for (const [agentId, raw] of Object.entries(entries)) {
      if (restartAction(raw, scope.workspace?.metadata ?? {}, daemonStartedAt)) {
        groupOf(scope).renewals.push(agentId);
      }
      const reason = asRecord(asRecord(raw)?.needsResume)?.reason;
      if (reason === "daemon-restart" && !qualified.has(agentId)) groupOf(scope).stale.push(agentId);
    }
  }
  if (!grouped.size) {
    daemonBootProgress?.save({ daemonStartedAt });
    logFn("[factory] boot check: marked 0 steer(s) (open turn 0, active recent 0, recent 0); no stale flags");
    return marked;
  }

  let staleTotal = 0;
  for (const [mainId, group] of grouped) {
    // Deterministic order: earliest turn start first, then agent id. The
    // scope flag names the first one when several died in one scope.
    const ordered = [...group.agents].sort((a, b) => {
      const aMs = Date.parse(String(a.entry?.turnStartedAt ?? ""));
      const bMs = Date.parse(String(b.entry?.turnStartedAt ?? ""));
      if (Number.isFinite(aMs) && Number.isFinite(bMs) && aMs !== bMs) return aMs - bMs;
      return a.agentId.localeCompare(b.agentId);
    });
    // Excerpts and git are read before the lock (best effort); the lock only
    // re-checks the open-turn condition and writes. Closed-only steers need
    // neither: they get needsResume without an interrupted record.
    const prepared: {
      agentId: string;
      role: string;
      open: boolean;
      resumeWhenClosed: boolean;
      openTurnId: string | null;
      turnStartedAt: unknown;
      excerpt: string | null;
      git: { branch: string; sha: string; changes: number } | null;
    }[] = [];
    for (const candidate of ordered) {
      const openTurnId =
        typeof candidate.entry?.openTurnId === "string" ? candidate.entry.openTurnId : null;
      let excerpt: string | null = null;
      let git: { branch: string; sha: string; changes: number } | null = null;
      if (candidate.open && (!openTurnId || openTurnId !== candidate.entry?.lastTurnId)) {
        try {
          excerpt = await excerptOf(paseo, candidate.agentId, openTurnId);
        } catch {
          excerpt = null;
        }
        try {
          git = gitOf(group.scope);
        } catch {
          git = null;
        }
      }
      prepared.push({ agentId: candidate.agentId, role: candidate.role, open: candidate.open,
        resumeWhenClosed: candidate.resumeWhenClosed, openTurnId, turnStartedAt: candidate.entry?.turnStartedAt, excerpt, git });
    }
    const at = nowFn();
    await retryOnLockBusy(() => takeLock(mainId, async (held: any) => {
      const workspaceMarks: BootMark[] = [];
      const freshSnap: any = await paseo.workspaces.ref(mainId).refresh();
      if (!freshSnap) throw new Error(`Workspace ${mainId} is unavailable during restart recovery`);
      const freshMeta = freshSnap?.metadata ?? {};
      const freshAgents = asRecord(freshMeta[AGENTS_KEY]) ?? {};
      const freshCheckpoint = asRecord(freshMeta[CHECKPOINT_KEY]);
      const nextAgents: Record<string, unknown> = { ...freshAgents };
      let firstMarked: string | null = null;
      let resumeMarked = 0;
      let staleRemoved = 0;
      let terminalMarkersCleared = 0;
      // An existing flag (e.g. limit from before the restart) wins over the
      // generic daemon-restart: only flag steers without needsResume.
      const flagResume = (agentId: string, role: string): void => {
        if (role !== "steer") return;
        const current = asRecord(nextAgents[agentId]);
        if (current?.needsResume) return;
        nextAgents[agentId] = {
          ...(current ?? {}),
          needsResume: { reason: "daemon-restart", at },
        };
        resumeMarked += 1;
        workspaceMarks.push({ agentId, scopeId: group.scope.id, workspaceId: mainId, cause: "closed" });
      };
      for (const item of prepared) {
        const freshEntry = asRecord(nextAgents[item.agentId]);
        if (!item.open) {
          flagResume(item.agentId, item.role);
          continue;
        }
        const stillOpen = (isOpenTurnBeforeRestart as unknown as (e: unknown, d: string) => boolean)(
          freshEntry,
          daemonStartedAt,
        );
        if (!stillOpen || !freshEntry || (freshEntry.openTurnId ?? null) !== item.openTurnId ||
            freshEntry.turnStartedAt !== item.turnStartedAt) continue;
        if (item.openTurnId && freshEntry.lastTurnId === item.openTurnId) {
          nextAgents[item.agentId] = { ...freshEntry, openTurnId: null, turnStartedAt: null };
          terminalMarkersCleared += 1;
          if (item.resumeWhenClosed) flagResume(item.agentId, item.role);
          continue;
        }
        const interrupted = buildRestartInterrupted({
          at,
          reason: "daemon-restart",
          error: "daemon restarted during turn",
          excerpt: item.excerpt,
          git: item.git,
        });
        nextAgents[item.agentId] = {
          ...freshEntry,
          lastTurnId: item.openTurnId ?? freshEntry.lastTurnId ?? null,
          lastTurnEndedAt: at,
          outcome: "canceled",
          openTurnId: null,
          turnStartedAt: null,
          interrupted,
        };
        workspaceMarks.push({ agentId: item.agentId, scopeId: group.scope.id, workspaceId: mainId, cause: "interrupted" });
        if (!firstMarked) firstMarked = item.agentId;
        // An interrupted steer resumes instead of continuing cold.
        if (item.role === "steer" && !asRecord(nextAgents[item.agentId])?.needsResume) {
          nextAgents[item.agentId] = {
            ...(asRecord(nextAgents[item.agentId]) ?? {}),
            needsResume: { reason: "daemon-restart", at },
          };
          resumeMarked += 1;
        }
      }
      // Migration: daemon-restart flags that no longer satisfy the rule go away.
      for (const agentId of group.stale) {
        const current = asRecord(nextAgents[agentId]);
        if (!current || asRecord(current.needsResume)?.reason !== "daemon-restart") continue;
        const { needsResume: _dropped, ...rest } = current;
        nextAgents[agentId] = rest;
        staleRemoved += 1;
      }
      let renewalsInterrupted = 0;
      for (const agentId of group.renewals) {
        const entry = asRecord(nextAgents[agentId]);
        const action = restartAction(entry, freshMeta, daemonStartedAt);
        if (!action) continue;
        nextAgents[agentId] = actionEntry(entry, action);
        renewalsInterrupted += 1;
      }
      staleTotal += staleRemoved;
      if (!firstMarked && !resumeMarked && !staleRemoved && !renewalsInterrupted && !terminalMarkersCleared) return;
      const patch: Record<string, unknown> = { [AGENTS_KEY]: nextAgents };
      if (
        firstMarked &&
        freshCheckpoint &&
        typeof freshCheckpoint.task === "string" &&
        freshCheckpoint.task.trim() !== ""
      ) {
        patch[CHECKPOINT_KEY] = {
          ...freshCheckpoint,
          interrupted: { agentId: firstMarked, at, reason: "daemon-restart" },
        };
      }
      held.verify();
      await paseo.workspaces.ref(mainId).setMetadata(patch);
      marked.push(...workspaceMarks);
    }));
  }
  daemonBootProgress?.save({ daemonStartedAt });
  logFn(
    `[factory] boot check: marked ${marked.filter((m) => m.cause !== "closed").length} interrupted turn(s) (daemon-restart); needsResume steers: ${reasonCounts["open-turn"]} open turn, ${reasonCounts["active-recent"]} active recent, ${reasonCounts.recent} recent; ${staleTotal} stale flag(s) removed`,
  );
  return marked;
}

let checked = false;
let checking = false;
const bootMarks: BootMark[] = [];

/**
 * Runs the boot check once per plugin process using the server's daemon
 * handle. Null means the check still needs to finish.
 */
export async function ensureBootChecked(paseo: any, deps: BootCheckDeps = {}): Promise<BootMark[] | null> {
  if (checked) return [];
  if (checking) return null;
  checking = true;
  try {
    await runBootCheck({ paseo, ...deps }, bootMarks);
  } catch (error) {
    console.error(
      `[factory] boot check failed (${error instanceof Error ? error.message : String(error)})`,
    );
    if (error instanceof LockBusy || deps.daemonBootProgress) return null;
  } finally {
    checking = false;
  }
  checked = true;
  return bootMarks.splice(0);
}

/** Clears the once-flag; tests only. */
export function resetBootCheckForTests(): void {
  checked = false;
  checking = false;
  bootMarks.length = 0;
}
