// Hub overview, read-only: one row per live scope plus adoption candidates.
// Pure functions over a Paseo state snapshot ({ workspaces, agents, projects }).
import { basename } from 'node:path';
import { listScopes, sameScopeId } from './scope.mjs';
import { LABEL, METADATA_KEY, parentOf, restartMessage } from './paseo.mjs';
import { AGENTS_KEY } from './agent-state.mjs';
import { archiveSuggestions, openWorkers, readWorkers } from './supervision.mjs';
import { CHECKPOINT_KEY, agentUsage, isHeuristicRestart, restartInterruptions } from './steer.mjs';
import { isAdvisorSteer, providerIsSensitive } from './config.mjs';
import { MAIN_TITLE, applyContinuations, isWorktreeWorkspace, activeScopeHolder, resolveScopeHolders, scopeHolderAliases, scopeHolderWarnings } from './discovery.mjs';

/** One row per live scope: id, kind, active steer, epoch, checkpoint, usage, hints. */
export function scopeRows(paseoState, { now = () => Date.now(), daemonStartedAt = null, lastTurnCheckpoints = null, config = null, zerosubSwitches = [] } = {}) {
  const agents = (paseoState?.agents ?? []).filter((agent) => !agent.archivedAt);
  const scopes = listScopes(paseoState);
  const showingInterruption = new Set(agents.filter((agent) => !agent.activeTurn &&
    agent.status !== 'running' && agent.status !== 'initializing').map((agent) => agent.id));
  // Live continuation tabs inherit their origin's slot/scope labels (see
  // zerosub.mjs); the heuristic scan below runs over the resolved list so the
  // live tab — not the superseded origin — is checked, without duplicates.
  const resolvedAll = applyContinuations(agents, agents, zerosubSwitches);
  const lower = (v) => (typeof v === 'string' ? v.toLowerCase() : null);
  const blockersOf = new Map(scopes.map((s) => {
    const blockers = s.workspace.metadata?.[CHECKPOINT_KEY]?.blockers;
    return [s.id, Array.isArray(blockers) ? blockers : []];
  }));
  return scopes.map((scope) => {
    const meta = scope.workspace.metadata?.[METADATA_KEY];
    const state = meta && typeof meta === 'object' ? meta : null;
    const checkpoint = scope.workspace.metadata?.[CHECKPOINT_KEY] ?? null;
    const agentState = scope.workspace.metadata?.[AGENTS_KEY] ?? null;
    const membership = resolveScopeHolders({ agents: paseoState?.agents, workspaceId: scope.workspaceId,
      scopeId: scope.id, aliases: scopeHolderAliases(scope), switches: zerosubSwitches });
    const active = activeScopeHolder(membership.bySlot.get(state?.activeSteer) ?? [], state);
    const updatedAt = checkpoint?.updatedAt ?? null;
    const updatedMs = updatedAt ? Date.parse(updatedAt) : NaN;
    const ageMs = Number.isFinite(updatedMs) ? Math.max(0, now() - updatedMs) : null;
    const blockers = blockersOf.get(scope.id) ?? [];
    const marked = restartInterruptions({ checkpoint, agentState }).filter(({ agentId }) => showingInterruption.has(agentId));
    const markedIds = new Set(marked.map((m) => m.agentId));
    const heuristic = [];
    const checkpointAt = checkpoint?.capturedAt ?? checkpoint?.updatedAt ?? null;
    if (daemonStartedAt && lastTurnCheckpoints && typeof lastTurnCheckpoints === 'object' && checkpointAt) {
      for (const a of resolvedAll) {
        if (!a || a.archivedAt || markedIds.has(a.id)) continue;
        if (a.continuedFrom && markedIds.has(a.continuedFrom)) continue;
        const scopeId = a.labels?.[LABEL.scope];
        if (!sameScopeId(scopeId, scope.id)) continue;
        const role = a.labels?.[LABEL.role];
        if (role !== 'steer' && role !== 'worker') continue;
        if (isHeuristicRestart({ daemonStartedAt, checkpointAt, agentStatus: a.status, lastTurnHadCheckpoint: lastTurnCheckpoints[a.id] })) {
          heuristic.push({ agentId: a.id, reason: 'daemon-restart', at: null, heuristic: true });
        }
      }
      heuristic.sort((a, b) => a.agentId.localeCompare(b.agentId));
    }
    const restartInterrupted = [...marked, ...heuristic].sort((a, b) => a.agentId.localeCompare(b.agentId));
    const legacyAlias = (scope.kind === 'dir' || scope.kind === 'workspace') && scope.directory
      ? `local/${basename(scope.directory)}`
      : null;
    // Domain role: the pointer up (`domain`), the children down, and the inbox
    // of escalated blockers (`domain:` from direct children for a domain, all
    // `hub:` for the hub since `hub:` passes through the domain level).
    const domain = typeof scope.domain === 'string' && scope.domain ? scope.domain : null;
    const children = scopes.filter((s) => lower(s.domain) !== null && lower(s.domain) === lower(scope.id)).map((s) => s.id);
    const inbox = scope.kind === 'hub'
      ? scopes.filter((s) => lower(s.id) !== lower(scope.id)).flatMap((s) => (blockersOf.get(s.id) ?? []).filter((b) => typeof b === 'string' && b.startsWith('hub:')).map((b) => `${s.id}: ${b}`))
      : children.flatMap((id) => (blockersOf.get(id) ?? []).filter((b) => typeof b === 'string' && b.startsWith('domain:')).map((b) => `${id}: ${b}`));
    const activeSlot = active?.labels?.[LABEL.slot] ?? null;
    const warnings = scopeHolderWarnings(membership, state);
    if (config && active && activeSlot && isAdvisorSteer(config, active.labels, active.metadata)) {
      warnings.push(`Active steer ${activeSlot} is an advisor; advisors never coordinate`);
    }
    const register = readWorkers(scope.workspace.metadata);
    const archive = archiveSuggestions(membership.steers, agents.filter((agent) => register[agent.id]), {
      activeSlot: state?.activeSteer, epoch: state?.epoch, checkpoint, register, now: now(),
    });
    return {
      id: scope.id,
      kind: scope.kind,
      workspaceId: scope.workspaceId,
      domain,
      children,
      active: active ? { slot: active.labels[LABEL.slot], id: active.id, model: `${active.provider}/${active.model}`, status: active.status, ...(active.continuedFrom ? { continuedFrom: active.continuedFrom } : {}), ...(config ? { advisor: isAdvisorSteer(config, active.labels, active.metadata), sensitive: providerIsSensitive(config, active.provider) } : {}) } : null,
      ...(config || warnings.length ? { warnings } : {}),
      epoch: state?.epoch ?? null,
      openWorkers: openWorkers(register).length,
      ...(archive.length ? { archiveSuggestions: archive } : {}),
      checkpoint: checkpoint?.task
        ? {
          updatedAt, ageMs, next: checkpoint.next ?? null,
          escalations: blockers.filter((b) => typeof b === 'string' && b.startsWith('hub:')),
          domainEscalations: blockers.filter((b) => typeof b === 'string' && b.startsWith('domain:')),
          ...(showingInterruption.has(checkpoint.interrupted?.agentId) ? { interrupted: checkpoint.interrupted } : {}),
        }
        : null,
      usage: agentUsage(active),
      ...(restartInterrupted.length ? { restartInterrupted } : {}),
      ...(inbox.length ? { inbox } : {}),
      ...(legacyAlias ? { legacyAlias } : {}),
    };
  });
}

/** Workspaces without factory metadata: adoption candidates with a plan suggestion. Read-only. */
export function scopeCandidates(paseoState) {
  const agents = (paseoState?.agents ?? []).filter((agent) => !agent.archivedAt);
  const byId = new Map(agents.map((a) => [a.id, a]));
  const projects = new Map((paseoState?.projects ?? []).map((p) => [p.projectId, p]));
  const liveWorkspaces = (paseoState?.workspaces ?? []).filter((w) => !w.archivedAt);
  const dirCounts = new Map();
  for (const w of liveWorkspaces) {
    const dir = w.workspaceDirectory ?? null;
    if (dir) dirCounts.set(dir, (dirCounts.get(dir) ?? 0) + 1);
  }
  return liveWorkspaces
    .filter((w) => !w.metadata?.[METADATA_KEY] || typeof w.metadata[METADATA_KEY] !== 'object')
    .map((w) => {
      const live = agents.filter((a) => a.workspaceId === w.id && !a.archivedAt);
      const project = projects.get(w.projectId) ?? null;
      const worktree = isWorktreeWorkspace(w);
      const directory = w.workspaceDirectory ?? null;
      const sharedDirectory = Boolean(directory && (dirCounts.get(directory) ?? 0) > 1);
      let directoryArg = directory;
      if (directory && !/^[\p{L}\p{N}/_.:-]+$/u.test(directory)) {
        directoryArg = JSON.stringify(directory);
      }
      const mainTitled = MAIN_TITLE.test((w.title ?? w.name ?? '').trim());
      return {
        workspaceId: w.id,
        title: w.title ?? w.name ?? null,
        directory,
        projectKind: project?.kind ?? project?.projectKind ?? null,
        worktree,
        agents: live.map((a) => {
          const parent = parentOf(a) ? byId.get(parentOf(a)) : null;
          const scope = parent?.labels?.[LABEL.scope] ?? parent?.labels?.[LABEL.repo] ?? null;
          const slot = parent?.labels?.[LABEL.slot] ?? null;
          const hint = (parent && parent.labels?.[LABEL.role] === 'steer' && typeof scope === 'string' && scope && typeof slot === 'string' && slot)
            ? `Worker von ${scope} Steer ${slot}`
            : null;
          return { id: a.id, title: a.title ?? null, provider: a.provider ?? null, model: a.model ?? null, status: a.status ?? null, parentId: parentOf(a), ...(hint ? { hint } : {}) };
        }),
        suggestedPlan: worktree || !directory || sharedDirectory || !mainTitled ? `/factory plan workspace:${w.id}` : `/factory plan --local ${directoryArg}`,
      };
    });
}

function formatStatusUsage(usage) {
  if (!usage) return 'ctx n/a';
  const pct = usage.maxTokens > 0 ? ` (${Math.round((usage.usedTokens / usage.maxTokens) * 100)}%)` : '';
  return `ctx ${usage.usedTokens}/${usage.maxTokens}${pct}`;
}

export function formatArchiveSuggestions(count) {
  return `${count} old closed ${count === 1 ? 'agent' : 'agents'} with finished work · review for archiving in Paseo`;
}

/** Human-readable `status` output: checkpoint, steers, workers, warnings. */
export function formatStatus(status, warnContextTokens) {
  const domain = status.domain ? ` · domain ${status.domain}` : '';
  const children = (status.domainChildren ?? []).length ? ` · domain of ${status.domainChildren.length} (${status.domainChildren.join(', ')})` : '';
  const lines = [`${status.repo} · workspace ${status.workspace?.id ?? '(none)'}${status.worktree ? ' (worktree)' : ''} · active Steer ${status.state?.activeSteer ?? '-'} (epoch ${status.state?.epoch ?? '-'})${domain}${children}`];
  if (status.limitPolicy) lines.push(`  Limit policy: ${status.limitPolicy}`);
  if (status.state?.queuedSwitch) {
    const { to, waitingFor } = status.state.queuedSwitch;
    lines.push(`  Handoff to Steer ${to} queued, waiting for ${waitingFor ?? 'the final CHECKPOINT'}.`);
  }
  const archive = new Set(status.archiveSuggestions ?? []);
  const cp = status.checkpoint;
  if (cp?.task) {
    const stale = cp.adoptedFrom ? ` · historical checkpoint from scope ${cp.adoptedFrom.scopeId}` :
      cp.carriedFrom ? ` · carried from epoch ${cp.carriedFrom.epoch ?? "?"}` :
      cp.epoch !== status.state?.epoch ? ` · from epoch ${cp.epoch}, older than the current one` : '';
    lines.push(`  checkpoint ${cp.updatedAt}${stale}`, `    task: ${cp.task}`);
    if (cp.next) lines.push(`    next: ${cp.next}`);
    if (cp.source === 'failover' && cp.failover) lines.push(`    failover from ${cp.failover.previousSteer ?? '?'}: ${cp.failover.reason ?? 'no reason recorded'}`);
    if (cp.interrupted) lines.push(typeof cp.interrupted === 'object' ? `    ! interrupted: ${cp.interrupted.agentId ?? 'unknown agent'} at ${cp.interrupted.at ?? 'unknown time'} — run resume for the last answer tail` : '    ! interrupted — run resume for details');
  } else {
    lines.push('  checkpoint: none');
  }
  for (const r of status.restartInterrupted ?? []) {
    lines.push(`  ! ${restartMessage(r.agentId)} (${r.reason}${r.heuristic ? ', vermutet' : ''})`);
  }
  for (const w of status.warnings ?? []) lines.push(`  ! ${w}`);
  for (const s of status.steers) {
    if (archive.has(s.id)) continue;
    const tags = `${s.advisor ? ' [advisor]' : ''}${s.sensitive ? ' [sensitive]' : ''}`;
    lines.push(`  Steer ${s.slot}${tags}  ${s.id}  ${s.provider}/${s.model}  ${s.status}  ${formatStatusUsage(s.usage)}${s.continuedFrom ? `  continued-from ${s.continuedFrom}` : ''}${s.parent ? `  PARENT ${s.parent}` : ''}${s.quota ? ` · quota: ${s.quota}` : ''}`);
  }
  for (const c of status.candidates ?? []) lines.push(`  candidate "${c.title}" ${c.id} ${c.provider}/${c.model} ${c.status}  ${formatStatusUsage(c.usage)} → adopt with --adopt ${c.slot ?? '<slot>'}=${c.id}${c.parent ? ` (has parent ${c.parent}; needs --detach)` : ''}`);
  const supervised = new Map((status.openWorkers ?? []).map((e) => [e.id, e]));
  for (const w of status.workers) {
    if (archive.has(w.id)) continue;
    const displayState = w.status === 'running' ? 'running' : (w.supervisedState ?? w.status);
    const sup = supervised.get(w.id);
    lines.push(`  worker ${w.id} "${w.title}" ${w.provider}/${w.model} ${displayState}  ${formatStatusUsage(w.usage)}${(w.parentSlot ?? w.owner) ? ` ← Steer ${w.parentSlot ?? w.owner}` : w.parentCandidate ? ` ← candidate "${w.parentCandidate.title}" ${w.parentCandidate.id}` : ' ← Steer ?'}${w.workspaceId && status.workspace && w.workspaceId !== status.workspace.id ? ` · workspace ${w.workspaceId}` : ''}${w.continuedFrom ? ` · continued-from ${w.continuedFrom}` : ''}${sup && sup.state !== displayState ? ` · supervised ${sup.state}` : ''}${displayState === 'done' ? ` · report: ${w.reportExcerpt ? w.reportExcerpt.replace(/\s+/g, ' ').slice(0, 160) : 'see worker register'}` : ''}`);
  }
  for (const e of (status.openWorkers ?? []).filter((entry) => !status.workers.some((w) => w.id === entry.id))) lines.push(`  worker ${e.id} (agent not live) · supervised ${e.state} "${(e.task ?? '').slice(0, 120)}"`);
  if (archive.size) lines.push(`  ${formatArchiveSuggestions(archive.size)}`);
  for (const warn of status.usageWarnings ?? []) {
    if (archive.has(warn.id)) continue;
    lines.push(warn.kind === 'steer'
      ? `  ! Steer ${warn.slot} context ${warn.usedTokens}/${warn.maxTokens} tokens exceeds usage.warnContextTokens=${warnContextTokens}; consider checkpoint + switch/fresh (docs/saving-context.md)`
      : `  ! worker ${warn.id} context ${warn.usedTokens}/${warn.maxTokens} tokens exceeds usage.warnContextTokens=${warnContextTokens}; consider retiring and recreating it`);
  }
  return lines.join('\n');
}
