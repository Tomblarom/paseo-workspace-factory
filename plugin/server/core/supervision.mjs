// Worker supervision core (S-A): the wsf.workers register plus pure rules for
// state transitions, wake planning, failover and escalation. Pure functions
// have no IO so the plugin (S-B) reuses them by importing this module; register
// writes go through the workspace lock like checkpoints (see agent-state.mjs).
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { activeScopeHolder, liveSlotHolders } from './discovery.mjs';
import { CHECKPOINT_KEY, LABEL, METADATA_KEY } from './paseo.mjs';
import { QUOTA_DEFAULTS, allAccountsExhausted, earliestFamilyReset, earliestReset, familyExhausted } from './quota.mjs';
import { withLock, workspaceLockName } from './lock.mjs';

export const WORKERS_KEY = `${METADATA_KEY}.workers`;
const WORKER_STATES = ['running', 'done', 'partial', 'blocked', 'interrupted', 'stale'];
const WORKER_EVENTS = ['created', 'adopted', 'checkpoint-done', 'checkpoint-none', 'checkpoint-partial', 'checkpoint-blocked', 'advisor-request', 'turn-no-checkpoint', 'turn-failed', 'turn-canceled', 'restart-daemon', 'restart-planned', 'stale', 'reassigned', 'archived'];
export const TASK_MAX = 300;
export const REPORT_MAX = 2000;
const WORKERS_MAX = 100;
export const SUPERVISION_DEFAULTS = { batchMinutes: 0, wakeDebounceSeconds: 20, watchdogMinutes: 15, staleMinutes: 60, answerMinutes: 10, maxAutoResumes: 2, zerosubPendingMinutes: 10 };

/** Worker register transitions; `archived` removes the entry (null). `stale` is handled in nextWorkerState (running only). */
const TRANSITIONS = {
  created: 'running',
  adopted: 'running',
  'checkpoint-done': 'done',
  'checkpoint-none': 'done',
  'checkpoint-partial': 'partial',
  'checkpoint-blocked': 'blocked',
  'advisor-request': 'blocked',
  'turn-no-checkpoint': 'partial',
  'turn-failed': 'interrupted',
  'turn-canceled': 'interrupted',
  'restart-daemon': 'interrupted',
  'restart-planned': 'interrupted',
  reassigned: 'running',
  archived: null,
};

export function nextWorkerState(state, event) {
  if (event === 'stale') return state === 'running' ? 'stale' : state;
  if (!(event in TRANSITIONS)) throw new Error(`Unknown worker event ${JSON.stringify(event)} (expected one of ${WORKER_EVENTS.join(', ')})`);
  return TRANSITIONS[event];
}

/** `- status:` value an event stores; null keeps the previous status (only CHECKPOINT and ADVISOR-REQUEST events set it). */
export function statusForEvent(event) {
  if (event === 'checkpoint-done' || event === 'checkpoint-none') return 'done';
  if (event === 'checkpoint-partial') return 'partial';
  if (event === 'checkpoint-blocked' || event === 'advisor-request') return 'blocked';
  return null;
}

/**
 * A checkpoint with blockers needs the steer, even if the turn was interrupted.
 * An explicit `done` still reports a result; its wake carries the blocker text.
 * Otherwise failed/canceled turns report interruption and a status-less
 * checkpoint reports completion.
 */
export function turnEndEvent({ outcome = 'completed', hasCheckpoint = false, status = null, advisorRequest = false, hasBlockers = false } = {}) {
  if (outcome === 'completed' && advisorRequest) return 'advisor-request';
  if (hasCheckpoint && hasBlockers && status !== 'done') return status === 'partial' ? 'checkpoint-partial' : 'checkpoint-blocked';
  if (outcome === 'failed') return 'turn-failed';
  if (outcome === 'canceled') return 'turn-canceled';
  if (!hasCheckpoint) return 'turn-no-checkpoint';
  if (status === 'partial') return 'checkpoint-partial';
  if (status === 'blocked') return 'checkpoint-blocked';
  return status === null || status === undefined ? 'checkpoint-none' : 'checkpoint-done';
}

/** Restart mark reason to register event; null for anything else (never throws). */
export function eventForRestartReason(reason) {
  if (reason === 'daemon-restart') return 'restart-daemon';
  if (reason === 'planned-restart') return 'restart-planned';
  return null;
}

/** Task excerpt: single line, clipped to TASK_MAX, never rejected. */
export function clipTask(task) {
  const text = String(task ?? '').trim().replace(/\s+/g, ' ');
  return text.length > TASK_MAX ? text.slice(0, TASK_MAX) : text;
}

/** Lenient entry bounds (clip, never reject): valid state, known status, non-negative resumes. */
function clipWorkerEntry(entry) {
  const clipped = { ...entry };
  if (typeof clipped.task !== 'string') clipped.task = '';
  if (!WORKER_STATES.includes(clipped.state)) clipped.state = 'running';
  if (typeof clipped.reportExcerpt === 'string') clipped.reportExcerpt = clipped.reportExcerpt.trim().slice(0, REPORT_MAX);
  if (!['done', 'partial', 'blocked'].includes(clipped.status)) clipped.status = null;
  if (!Number.isInteger(clipped.resumes) || clipped.resumes < 0) clipped.resumes = 0;
  return clipped;
}

export function createWorkerEntry({ task = '', startedBy = null, startedAt = null, epoch = null, state = 'running', status = null, now = () => new Date().toISOString() } = {}) {
  return clipWorkerEntry({
    task: clipTask(task),
    startedBy: startedBy ?? null,
    startedAt: startedAt ?? now(),
    epoch: epoch ?? null,
    state,
    status: status ?? null,
    resumes: 0,
    lastWakeAt: null,
    pendingWake: null,
  });
}

/** Register map from workspace metadata (a copy); {} when missing or malformed. */
export function readWorkers(metadata) {
  const map = metadata?.[WORKERS_KEY];
  return map && typeof map === 'object' && !Array.isArray(map) ? { ...map } : {};
}

/** True for every state except `done`: the entries supervision still shows. */
export function isOpenWorkerState(state) {
  return state !== 'done';
}

/** Register entries with their id, sorted by id for deterministic output. */
export function workersReport(register) {
  return Object.entries(register ?? {})
    .filter(([, entry]) => entry && typeof entry === 'object')
    .map(([id, entry]) => ({ id, ...entry }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** Open entries (all but `done`) with task and state for status/resume/handoff. */
export function openWorkers(register) {
  return workersReport(register).filter((entry) => !entry.retired && isOpenWorkerState(entry.state));
}

/**
 * Keeps only what recognizes a handled request again; the text is no longer needed.
 * @param {{ kind: string, queuedAt: string, pending?: boolean }} alert
 * @param {string} deliveredAt
 */
export function closedAlert({ kind, queuedAt, pending }, deliveredAt) {
  return { kind, queuedAt, ...(pending === undefined ? {} : { pending }), deliveredAt };
}

function hasPendingAlerts(entry) {
  return Object.values(entry?.alerts ?? {}).some((alert) => !alert.deliveredAt);
}

/** Prunes the oldest completed entries first and keeps every undelivered alert. */
export function pruneWorkers(register, max = WORKERS_MAX) {
  const ids = Object.keys(register ?? {});
  if (ids.length <= max) return { ...(register ?? {}) };
  const byAge = ids
    .filter((id) => !hasPendingAlerts(register[id]))
    .map((id) => ({ id, at: register[id]?.startedAt ?? '' }))
    .sort((a, b) => String(a.at).localeCompare(String(b.at)) || a.id.localeCompare(b.id));
  const drop = new Set();
  for (const { id } of byAge) {
    if (ids.length - drop.size <= max) break;
    if (register[id]?.state === 'done' || register[id]?.retired) drop.add(id);
  }
  for (const { id } of byAge) {
    if (ids.length - drop.size <= max) break;
    drop.add(id);
  }
  const next = { ...register };
  for (const id of drop) delete next[id];
  return next;
}

/**
 * Pure read-modify step for one register entry: applies the event (state,
 * status, resumes reset on `reassigned`, task/epoch refresh on
 * created/adopted/reassigned), clips bounds and prunes. Unknown entries start
 * from the event (created/adopted carry task/startedBy/epoch in details).
 */
export function applyWorkerEvent(register, workerId, event, details = {}) {
  const next = { ...(register ?? {}) };
  if (event === 'archived') {
    const current = next[workerId];
    if ((details.retainReport && current?.reportExcerpt) || hasPendingAlerts(current)) next[workerId] = { ...current, retired: true, pendingWake: null };
    else delete next[workerId];
    return next;
  }
  const current = next[workerId] ?? null;
  if (current && (event === 'created' || event === 'adopted')) {
    next[workerId] = clipWorkerEntry({
      ...current,
      task: current.task || clipTask(details.task),
      startedBy: current.startedBy ?? details.startedBy ?? null,
      epoch: current.epoch ?? details.epoch ?? null,
    });
    return pruneWorkers(next);
  }
  const state = nextWorkerState(current?.state ?? 'running', event);
  if (!current) {
    next[workerId] = clipWorkerEntry(createWorkerEntry({
      task: details.task ?? '',
      startedBy: details.startedBy ?? null,
      startedAt: details.startedAt ?? details.now ?? new Date().toISOString(),
      epoch: details.epoch ?? null,
      state,
      status: statusForEvent(event),
    }));
    return pruneWorkers(next);
  }
  const entry = { ...current, state };
  const status = statusForEvent(event);
  if (status !== null || event === 'turn-no-checkpoint') entry.status = status;
  if (event.startsWith('checkpoint-')) entry.missingCheckpointReminded = false;
  if (event === 'reassigned') {
    entry.resumes = 0;
    entry.pendingWake = null;
    entry.missingCheckpointReminded = false;
    entry.lastReportedTurnId = null;
    entry.lastReportedState = null;
    entry.reportedDigests = [];
    entry.lastFinishedTurnId = null;
    entry.lastFinishedAt = null;
    entry.followUpAt = null;
    entry.wakeNeedsAnswer = false;
    delete entry.retired;
    delete entry.autoResume;
    if (details.task !== undefined) entry.task = clipTask(details.task);
    if (details.epoch !== undefined) entry.epoch = details.epoch;
    if (details.startedBy !== undefined) entry.startedBy = details.startedBy;
  }
  next[workerId] = clipWorkerEntry(entry);
  return pruneWorkers(next);
}

/** Keeps delivery history when the worker starts a follow-up. */
export function startWorkerTurn(register, workerId, at) {
  const entry = register[workerId];
  if (!entry || entry.retired) return register;
  return { ...register, [workerId]: {
    ...entry,
    state: 'running',
    status: null,
    pendingWake: entry.pendingWake ?? null,
    wakeNeedsAnswer: false,
    followUpAt: entry.lastFinishedAt || entry.lastWakeAt || entry.state !== 'running' ? at : null,
    lastReportedState: entry.lastReportedState ?? (entry.state === 'done' && entry.lastWakeAt ? 'done' : null),
  } };
}

export function workerReportDigest({ event, checkpoint, answer, error = null, turnId = null }) {
  const content = event.startsWith('checkpoint-')
    ? { ...checkpoint, status: checkpoint?.status ?? 'done' }
    : String(answer ?? '').trim().replace(/\s+/g, ' ');
  const kind = event === 'checkpoint-none' ? 'checkpoint-done' : event;
  const retryTurn = (event === 'turn-failed' || event === 'turn-canceled') && turnId ? [turnId] : [];
  return createHash('sha256').update(JSON.stringify([kind, content, ...(error ? [error] : []), ...retryTurn])).digest('hex');
}

export function isWorkerAcknowledgment(answer) {
  return typeof answer === 'string' && answer.length <= 100 &&
    /^(?:(?:ok(?:ay)?|ack(?:nowledged)?|verstanden|alles klar|noted|got it|understood|will do|thanks|thank you|danke|no further action|no changes)[.! ,]*)+$/i.test(answer.trim());
}

/** Queues a wake event during the short debounce window. */
export function queuePendingWake(entry, { state, queuedAt, ...report }) {
  return { ...entry, pendingWake: { state, queuedAt, ...report } };
}

/** Pending batched wakes, sorted by worker id. */
export function collectPendingWakes(register) {
  return workersReport(register).flatMap((entry) => {
    const wake = entry.pendingWake;
    const alerts = Object.entries(entry.alerts ?? {}).flatMap(([alertId, alert]) => alert.deliveredAt ? [] :
      [{ workerId: entry.id, state: 'blocked', queuedAt: alert.queuedAt, alertId }]);
    if (!entry.retired && wake && typeof wake === 'object') {
      alerts.push({ ...wake, workerId: entry.id, state: wake.state ?? entry.state, queuedAt: wake.queuedAt ?? null });
    }
    return alerts;
  });
}

/** Marks a wake as sent (sets lastWakeAt, clears the pending event by default). */
export function markWakeSent(entry, { at, clearPending = true, report = null, takeover = false } = {}) {
  const latest = !entry.lastWakeAt || entry.lastWakeAt <= at;
  const next = { ...entry, lastWakeAt: latest ? at : entry.lastWakeAt, pendingWake: clearPending ? null : entry.pendingWake };
  if (report?.alertId) {
    const alert = entry.alerts?.[report.alertId];
    return alert && !alert.deliveredAt
      ? { ...next, alerts: { ...entry.alerts, [report.alertId]: closedAlert(alert, at) } }
      : entry;
  }
  if (latest && !takeover) {
    next.wakeNeedsAnswer = report?.state !== 'overdue' && !report?.missingCheckpoint &&
      !(report?.turnId && entry.followUpAt && entry.lastFinishedTurnId !== report.turnId);
  }
  if (report?.digest) {
    next.reportedDigests = [...new Set([...(entry.reportedDigests ?? []), report.digest])];
    if (latest) {
      if (report.turnId) next.lastReportedTurnId = report.turnId;
      next.lastReportedState = report.state;
    }
    if (report.missingCheckpoint) {
      next.missingCheckpointReminded = true;
      if (next.pendingWake?.missingCheckpoint) next.pendingWake = null;
    }
  }
  return next;
}

/**
 * Watchdog rule: a `running` entry whose worker was last active beyond
 * staleMinutes goes `stale`. Fails closed (no mark without both timestamps).
 */
export function shouldMarkStale({ entry, nowMs, lastActiveMs, staleMinutes = SUPERVISION_DEFAULTS.staleMinutes } = {}) {
  if (entry?.state !== 'running') return false;
  if (!Number.isFinite(nowMs) || !Number.isFinite(lastActiveMs)) return false;
  return nowMs - lastActiveMs > staleMinutes * 60_000;
}

/** Protects workers whose result or checkpoint still needs attention. Accepts a state or a register entry. */
export function isCleanupProtected(stateOrEntry) {
  if (stateOrEntry?.retired) return false;
  if (hasPendingAlerts(stateOrEntry)) return true;
  const state = typeof stateOrEntry === 'string' ? stateOrEntry : stateOrEntry?.state;
  return state === 'running' || state === 'blocked' || state === 'interrupted' ||
    (state === 'partial' && stateOrEntry?.status === null);
}

/**
 * Ignore rule: an agent is ignored only when archived or without a scope
 * assignment. `closed` is never ignored (a restart closes live agents too).
 */
export function isIgnoredAgent(agent, scopeId = agent?.labels?.[LABEL.scope]) {
  if (!agent || typeof agent !== 'object') return true;
  if (agent.archivedAt) return true;
  return !(typeof scopeId === 'string' && scopeId.trim());
}

/** Never woken or escalated: ignored agents plus `background` agents. */
export function canWakeAgent(agent, scopeId) {
  if (isIgnoredAgent(agent, scopeId)) return false;
  return agent.background !== true;
}

/** Every worker outcome needs the steer, except a wait for the user; only simultaneous outcomes debounce. */
export function isImmediateWakeState(state) {
  return state === 'done' || state === 'partial' || state === 'blocked' || state === 'interrupted' || state === 'stale';
}

/** True when the debounce window has passed (or no wake was ever sent). */
export function isBatchDue({ nowMs, lastWakeAt, batchMinutes = SUPERVISION_DEFAULTS.batchMinutes, wakeDebounceSeconds = SUPERVISION_DEFAULTS.wakeDebounceSeconds } = {}) {
  if (!lastWakeAt) return true;
  const last = Date.parse(lastWakeAt);
  if (!Number.isFinite(last)) return true;
  const now = typeof nowMs === 'string' ? Date.parse(nowMs) : nowMs;
  if (!Number.isFinite(now)) return true;
  const windowMs = wakeDebounceSeconds > 0 ? wakeDebounceSeconds * 1_000 : batchMinutes * 60_000;
  return now - last >= windowMs;
}

/** Quiet periods: no wakes while `drain` runs or before the boot check finished. */
export function isQuietPeriod({ draining = false, bootCheckDone = true } = {}) {
  return draining === true || bootCheckDone !== true;
}

/**
 * One wake decision: `immediate` (window due), `defer` (inside the debounce
 * window, or while ZeroSub moves the agent to another account) or `skip`
 * (ineligible/quiet). Pure; the caller resolves the target at send time and
 * delivers the text. With `zerosub` (normalized ZeroSub state), a pending
 * account move for the woken agent defers as `wait-zerosub` until the route
 * clears or `zerosubPendingMinutes` pass; without it the order is unchanged.
 */
export function planWake({ agent, scopeId, newState, nowMs = Date.now(), lastWakeAt = null, batchMinutes = SUPERVISION_DEFAULTS.batchMinutes, wakeDebounceSeconds = SUPERVISION_DEFAULTS.wakeDebounceSeconds, draining = false, bootCheckDone = true, zerosub = null, zerosubPendingSince = null, zerosubPendingMinutes = SUPERVISION_DEFAULTS.zerosubPendingMinutes } = {}) {
  if (!canWakeAgent(agent, scopeId)) return { action: 'skip', reason: 'ineligible' };
  if (isQuietPeriod({ draining, bootCheckDone })) return { action: 'skip', reason: draining === true ? 'drain' : 'boot' };
  if (!isImmediateWakeState(newState)) return { action: 'skip', reason: 'not-actionable' };
  if (zerosub && zerosubMoveDecision({ zerosub, agentId: agent?.id ?? null, pendingSince: zerosubPendingSince, nowMs, zerosubPendingMinutes }).decision === 'wait-zerosub') {
    return { action: 'defer', reason: 'wait-zerosub' };
  }
  if (isBatchDue({ nowMs, lastWakeAt, batchMinutes, wakeDebounceSeconds })) return { action: 'immediate', reason: newState };
  return { action: 'defer', reason: 'debounce-window' };
}

/** Pending ZeroSub account-move target of an agent, or null when no move is in flight. */
export function zerosubPendingTarget(zerosub, agentId) {
  const target = typeof agentId === 'string' ? zerosub?.pending?.[agentId] : null;
  return typeof target === 'string' && target ? target : null;
}

function stampMs(value) {
  if (Number.isFinite(value)) return value;
  if (typeof value === 'string' && value) {
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

/**
 * ZeroSub coexistence: while a route carries `pendingAccountId` for the agent,
 * ZeroSub itself is moving the agent to another account, so supervision
 * wake/failover waits (`wait-zerosub`) instead of reacting to the exhausted
 * old account. `pendingSince` (ms or ISO stamp of the first sighting) starts
 * the window; unknown counts as just seen. After `zerosubPendingMinutes`
 * (default 10) the move is assumed stuck and supervision proceeds
 * (`zerosub-timeout`). Pure; failover callers consult this before stepping the
 * chain, exactly like planWake does for wakes. Returns
 * { decision: 'wait-zerosub'|'proceed', pending, reason?, waitUntilMs? }.
 */
export function zerosubMoveDecision({ zerosub = null, agentId = null, pendingSince = null, nowMs = Date.now(), zerosubPendingMinutes = SUPERVISION_DEFAULTS.zerosubPendingMinutes } = {}) {
  const pending = zerosubPendingTarget(zerosub, agentId);
  if (!pending) return { decision: 'proceed', pending: null, reason: 'no-pending-move' };
  const minutes = Number.isFinite(zerosubPendingMinutes) && zerosubPendingMinutes >= 0 ? zerosubPendingMinutes : SUPERVISION_DEFAULTS.zerosubPendingMinutes;
  const now = stampMs(nowMs) ?? Date.now();
  const since = stampMs(pendingSince) ?? now;
  if (now - since >= minutes * 60_000) return { decision: 'proceed', pending, reason: 'zerosub-timeout' };
  return { decision: 'wait-zerosub', pending, waitUntilMs: since + minutes * 60_000 };
}

/**
 * Exhausted-quota wake: when every account is exhausted (one `family`, or all
 * accounts without it), supervision wakes at the earliest future resetsAt
 * (`wait-reset` with `wakeAt`) instead of polling. `proceed` keeps the legacy
 * behavior: room left, no ZeroSub state, or no future reset known. Pure.
 */
export function exhaustedWakeDecision({ zerosub = null, family = null, now = Date.now(), exhaustedPct = QUOTA_DEFAULTS.exhaustedPct } = {}) {
  if (!zerosub?.accounts?.length) return { decision: 'proceed', reason: 'no-zerosub', wakeAt: null };
  const exhausted = family ? familyExhausted(zerosub, family, { exhaustedPct, now }) : allAccountsExhausted(zerosub, { exhaustedPct, now });
  if (!exhausted) return { decision: 'proceed', reason: 'has-room', wakeAt: null };
  const wakeAt = family ? earliestFamilyReset(zerosub, family, { now }) : earliestReset(zerosub, { now });
  if (!wakeAt) return { decision: 'proceed', reason: 'no-reset-known', wakeAt: null };
  return { decision: 'wait-reset', reason: family ? `family-exhausted:${family}` : 'all-accounts-exhausted', wakeAt };
}

/**
 * Wake target at send time: the single live holder of the scope's active slot.
 * Null when the slot is empty or ambiguous (no wake; failover decides next).
 * Closed or interrupted holders stay eligible (a wake reopens them).
 */
export function resolveWakeTarget(scopeState, steers) {
  const holders = liveSlotHolders(steers, scopeState?.activeSteer);
  return activeScopeHolder(holders, scopeState)?.id ?? null;
}

export function checkpointIsStale(checkpoint, epoch) {
  return Boolean(checkpoint?.task && (checkpoint.adoptedFrom ||
    (checkpoint.epoch != null && epoch != null && checkpoint.epoch !== epoch)));
}

export function checkpointNextStep(checkpoint) {
  if (typeof checkpoint?.task !== 'string' || !checkpoint.task.trim()) return null;
  const next = typeof checkpoint.next === 'string' ? checkpoint.next.trim().replace(/[.!]+$/, '').replace(/\s+/g, ' ') : '';
  if (checkpoint.status === 'done' || /^(?:done|nothing left(?: to do)?|erledigt|nichts mehr(?: zu tun)?)$/i.test(next)) return 'done';
  if (/^(?:wait(?:ing)?|await(?:ing)?)(?: for)? (?:the )?user(?:['’]s)?(?: (?:input|decision|response|reply|confirmation|approval|instructions))?$/i.test(next) ||
    /^(?:wait(?:ing)? for|await(?:ing)?) (?:the )?(?:input|decision|response|reply|confirmation|approval|instructions) from (?:the )?user$/i.test(next) ||
    /^(?:auf )?(?:die )?(?:nutzerangabe|nutzereingabe|nutzerentscheidung|nutzerantwort|nutzerfreigabe|(?:antwort|rückmeldung|freigabe|entscheidung)(?: (?:des nutzers|vom nutzer))?|den nutzer) (?:ab)?warten$/i.test(next)) return 'user';
  if (/^(?:none|keine?|n\/a|-)?$/i.test(next)) {
    return checkpoint.blockers?.some((blocker) => /(?:^|;)\s*(?:[-*]\s+)?user\s*:/i.test(blocker)) ? 'user' : 'missing';
  }
  return 'action';
}

/** Closed tabs with a finished task that the user can choose to archive. */
export function archiveSuggestions(steers, workers, { activeSlot, checkpoint, epoch, register, now }) {
  const cutoff = now - 7 * 86_400_000;
  const oldClosed = (agent) => agent.status === 'closed' && !agent.archivedAt && !agent.activeTurn && !agent.pendingPermissions?.length &&
    Date.parse(agent.updatedAt ?? '') <= cutoff;
  const complete = !checkpointIsStale(checkpoint, epoch) && checkpointNextStep(checkpoint) === 'done';
  return [
    ...steers.filter((agent) => complete && agent.labels?.[LABEL.slot] !== activeSlot && oldClosed(agent)),
    ...workers.filter((agent) => register[agent.id]?.state === 'done' && !register[agent.id]?.pendingWake && !hasPendingAlerts(register[agent.id]) && oldClosed(agent)),
  ].map((agent) => agent.id).sort();
}

export const CHECKPOINT_NEXT_TEXT = {
  en: {
    user: 'User decision needed',
    done: 'Work complete',
    missing: 'Derive the next step from the task, blockers and tests and record it in the checkpoint',
  },
  de: {
    user: 'Nutzerentscheidung erforderlich',
    done: 'Arbeit abgeschlossen',
    missing: 'Leite den nächsten Schritt aus Aufgabe, Blockern und Tests ab und halte ihn im Checkpoint fest',
  },
};

/** Wake text from the design; null without events (nothing to say). */
export function formatWakeMessage({ events, metadata = null, workerNames = {}, maxAutoResumes = 2 } = {}) {
  if (!events?.length) return null;
  const lines = events.map(({ workerId, state, missingCheckpoint, alertId, blockers }) => {
    const worker = metadata?.[WORKERS_KEY]?.[workerId];
    if (alertId) {
      const alert = worker?.alerts?.[alertId];
      if (!alert) return '';
      const subject = alert.kind === 'legacy-blocker' ? 'Unresolved worker blocker' :
        alert.kind === 'question' ? (alert.pending ? 'Worker question still pending in Paseo' : 'Worker question redirected to the steer') :
          'Worker approval pending in Paseo';
      const request = alert.requestId ? `, request ${alert.requestId}` : '';
      const questions = (alert.questions ?? []).flatMap(({ text, options }) => [
        text, ...options.map(({ label, description }) => description ? `- ${label}: ${description}` : `- ${label}`),
      ]);
      const detail = [...(alert.text ? [alert.text] : []), ...questions].join('\n');
      return `[factory] ${subject} (agent ${workerId}${request}).\n${detail.split('\n').map((line) => `> ${line}`).join('\n')}`;
    }
    const name = clipTask(workerNames[workerId]).slice(0, 100) || 'Worker';
    const task = clipTask(worker?.task).slice(0, 120);
    const subject = task && task !== name ? `${name} (${task})` : name;
    const incomplete = state === 'partial' && worker?.status === null;
    const stateText = incomplete ? 'incomplete checkpoint' :
      state === 'done' ? 'result reported' : state === 'overdue' ? 'turn still running past the stale threshold' : state;
    let followup = '';
    if (state === 'done') followup = ' Review the result.';
    else if (state !== 'overdue' && worker?.resumes >= maxAutoResumes) followup = ' Seek an independent assessment before continuing.';
    else if (incomplete && (missingCheckpoint || !worker?.missingCheckpointReminded)) {
      followup = ` Ask the worker (${workerId}) to record its result, tests, blockers and next step in a checkpoint.`;
    }
    else if (state === 'interrupted') followup = ' Check whether the worker can continue.';
    else if (state === 'blocked' || state === 'partial') followup = ' Review the checkpoint.';
    else if (state === 'stale') followup = ' Check worker progress.';
    const detail = blockers ? `\n> ${blockers}` : '';
    return `[factory] ${subject}: ${stateText}.${followup}${metadata && !task ? ' Assignment missing.' : ''}${detail}`;
  }).filter(Boolean);
  const checkpoint = metadata?.[CHECKPOINT_KEY];
  const step = checkpointIsStale(checkpoint, metadata?.[METADATA_KEY]?.epoch) ? null : checkpointNextStep(checkpoint);
  if (step === 'missing' || step === 'user') lines.push(`${CHECKPOINT_NEXT_TEXT.en[step]}.`);
  return lines.join('\n');
}

/**
 * Failover candidate chain after an unanswered wake: the next live steers of
 * the scope in slot order (circular after the failed active slot, skipping
 * archived/interrupted/advisor ones), then the domain steer, then the
 * hub steer. Domain/hub entries are { steerId, scopeId } or null when absent;
 * an advisor on domain or hub level is skipped like any advisor id.
 * The shared route policy checks quota for each candidate's account and model.
 * Continuation tabs count as the same
 * slot: a slot appears once (its first entry in the final order), so no
 * duplicate candidate is asked twice.
 */
export function failoverChain({ steers = [], activeSlot = null, interruptedIds = [], advisorIds = [], domainSteer = null, domainSteers = null, hubSteer = null, hubSteers = null, failingPool = null } = {}) {
  const interrupted = new Set(interruptedIds ?? []);
  const advisors = new Set(advisorIds ?? []);
  const live = (steers ?? [])
    .filter((s) => s && s.slot !== activeSlot && !s.archivedAt && !s.superseded && !s.advisor && !interrupted.has(s.id) && !s.interrupted && !advisors.has(s.id))
    .sort((a, b) => String(a.slot).localeCompare(String(b.slot)));
  const ordered = typeof activeSlot === 'string' && activeSlot
    ? [...live.filter((s) => String(s.slot) > activeSlot), ...live.filter((s) => String(s.slot) <= activeSlot)]
    : live;
  if (failingPool) {
    ordered.sort((a, b) => Number((a.pool ?? a.provider) === failingPool) - Number((b.pool ?? b.provider) === failingPool)
      || String(a.slot).localeCompare(String(b.slot)));
  }
  const chain = [];
  const seenSlots = new Set();
  for (const s of ordered) {
    const key = s.slot ?? s.id;
    if (seenSlots.has(key)) continue;
    seenSlots.add(key);
    chain.push({ kind: 'steer', slot: s.slot, steerId: s.id });
  }
  const seenRemote = new Set();
  const domainList = Array.isArray(domainSteers) ? domainSteers : domainSteer ? [domainSteer] : [];
  for (const d of domainList) {
    if (!d?.steerId || advisors.has(d.steerId) || seenRemote.has(d.steerId)) continue;
    seenRemote.add(d.steerId);
    chain.push({ kind: 'domain', steerId: d.steerId, scopeId: d.scopeId ?? null });
  }
  const hubList = Array.isArray(hubSteers) ? hubSteers : hubSteer ? [hubSteer] : [];
  for (const h of hubList) {
    if (!h?.steerId || advisors.has(h.steerId) || seenRemote.has(h.steerId)) continue;
    seenRemote.add(h.steerId);
    chain.push({ kind: 'hub', steerId: h.steerId, scopeId: h.scopeId ?? null });
  }
  return chain;
}

/**
 * Locked read-modify-write of one register entry (event or shallow patch),
 * bounded and verified by re-reading. Returns the entry, or null when the
 * event removed it (`archived`) or a patch removed it (`{ remove: true }`).
 */
export async function updateWorkerEntry({ client, workspaceId, workerId, patch = null, event = null, eventDetails = {}, lock = withLock }) {
  if (!workerId) throw new Error('updateWorkerEntry needs a workerId');
  if (event === null && patch === null) throw new Error('updateWorkerEntry needs an event or a patch');
  const workspace = client.workspaces.ref(workspaceId);
  return lock(workspaceLockName(workspaceId), async (held) => {
    const metadata = (await workspace.refresh())?.metadata ?? {};
    let state = { ...(metadata[WORKERS_KEY] ?? {}) };
    const entryPatch = typeof patch === 'function' ? patch(state[workerId] ?? null, metadata) : patch;
    if (event === null && entryPatch === null) return state[workerId] ?? null;
    if (event !== null) {
      state = applyWorkerEvent(state, workerId, event, eventDetails);
      if (entryPatch && entryPatch.remove !== true && state[workerId]) {
        const { remove: _remove, ...rest } = entryPatch;
        state[workerId] = clipWorkerEntry({ ...state[workerId], ...rest });
      }
    } else if (entryPatch.remove === true) {
      delete state[workerId];
    } else {
      const { remove: _remove, ...rest } = entryPatch;
      const base = state[workerId] ?? createWorkerEntry({});
      state[workerId] = clipWorkerEntry({ ...base, ...rest });
      state = pruneWorkers(state);
    }
    held.verify(); // the lock file must still be the locked inode right before the write
    await workspace.setMetadata({ [WORKERS_KEY]: state });
    const written = (await workspace.refresh())?.metadata?.[WORKERS_KEY] ?? null;
    if (!isDeepStrictEqual(written, state)) throw new Error(`Worker register not verifiable after write in workspace ${workspaceId}`);
    return written[workerId] ?? null;
  });
}

/** Registers a worker as `running` (created by a scope steer or adopted). */
export async function registerWorker({ client, workspaceId, workerId, task = '', startedBy = null, epoch = null, lock = withLock, now = () => new Date().toISOString() }) {
  return updateWorkerEntry({ client, workspaceId, workerId, event: 'created', eventDetails: { task, startedBy, epoch, startedAt: now() }, lock });
}

/** Stops tracking an archived worker, optionally preserving its last report. */
export async function removeWorker({ client, workspaceId, workerId, lock = withLock, retainReport = false }) {
  return updateWorkerEntry({ client, workspaceId, workerId, event: 'archived', eventDetails: { retainReport }, lock });
}

/** Register IDs absent from the live daemon list, for explicit pruning. */
export function staleWorkerEntries(register, agents) {
  const live = new Set((agents ?? []).filter((agent) => agent && !agent.archivedAt).map((agent) => agent.id));
  return workersReport(register).map(({ id }) => id).filter((id) => !live.has(id));
}

/**
 * Locked removal of stale worker entries (see staleWorkerEntries): re-reads
 * the register under the workspace lock, removes every stale id through the
 * `archived` register event, writes back and verifies by re-reading.
 * Returns { removed, register }. Never touches state files directly.
 */
export async function pruneWorkerRegister({ client, workspaceId, agents = null, lock = withLock }) {
  if (!workspaceId) throw new Error('pruneWorkerRegister needs a workspaceId');
  const workspace = client.workspaces.ref(workspaceId);
  return lock(workspaceLockName(workspaceId), async (held) => {
    const metadata = (await workspace.refresh())?.metadata ?? {};
    const register = readWorkers(metadata);
    const stale = staleWorkerEntries(register, agents);
    let state = { ...register };
    for (const id of stale) {
      state = applyWorkerEvent(state, id, 'archived');
    }
    if (stale.length) {
      held.verify(); // the lock file must still be the locked inode right before the write
      await workspace.setMetadata({ [WORKERS_KEY]: state });
      const written = (await workspace.refresh())?.metadata?.[WORKERS_KEY] ?? null;
      if (!isDeepStrictEqual(written, state)) throw new Error(`Worker register not verifiable after write in workspace ${workspaceId}`);
    }
    return { removed: stale, register: state };
  });
}

/** Human-readable output for `workers --prune` (dry-run preview or applied result). */
export function formatWorkersPruneText(scopeId, epoch, stale, { applied = false, factoryCmd = 'paseo-factory' } = {}) {
  const count = stale ?? 0;
  const head = applied
    ? `Workers of ${scopeId} · epoch ${epoch ?? '-'} · pruned ${count} stale entr${count === 1 ? 'y' : 'ies'}`
    : `Workers of ${scopeId} · epoch ${epoch ?? '-'} · prune preview: ${count} stale entr${count === 1 ? 'y' : 'ies'}`;
  if (!count) return applied ? `${head}\n(nothing to prune)` : `${head}\n(nothing to prune)`;
  return applied ? head : `${head}\nApply: ${factoryCmd} workers ${JSON.stringify(scopeId)} --prune --apply`;
}

/** Human-readable register for `workers [scope]`, including retained reports. */
export function formatWorkersText(scopeId, epoch, entries) {
  const list = entries ?? [];
  const open = list.filter((e) => !e.retired && isOpenWorkerState(e.state)).length;
  const head = `Workers of ${scopeId} · epoch ${epoch ?? '-'} · ${open} open / ${list.length} total`;
  if (!list.length) return `${head}\n(no supervised workers)`;
  return [head, ...list.map((e) => {
    const parts = [`- ${e.id} ${e.state} "${clipTask(e.task) || '(no task)'}"`, `started by ${e.startedBy ?? '?'} epoch ${e.epoch ?? '?'}`, `resumes ${e.resumes ?? 0}`];
    if (e.status) parts.push(`status ${e.status}`);
    if (e.lastWakeAt) parts.push(`last wake ${e.lastWakeAt}`);
    if (e.pendingWake) parts.push('pending wake');
    if (e.retired) parts.push('retained report');
    return [parts.join(' · '), ...(e.reportExcerpt ? [`  Report: ${e.reportExcerpt.replace(/\n/g, '\n  ')}`] : [])].join('\n');
  })].join('\n');
}
