import { profileLabel } from "./profile-reference.mjs";
// Pure planner: discovery + config -> ordered operations, conflicts and notes.
// Operations carry stable keys; apply only executes keys confirmed in a dry-run.
// K13: single-workspace enrollment + repair only. No fork/clone/project or
// workspace provisioning, no retitle/rename, no title templates, no multi-repo.
import { createHash } from 'node:crypto';
import { providerIsSensitive, slotOrder, configWarnings } from './config.mjs';
import { resolveProfile } from './models.mjs';
import { CHECKPOINT_KEY, LABEL, METADATA_KEY, describeParent, parentOf, agentUsage } from './paseo.mjs';
import { STEER_DIGIT_TITLE, discoveredRepoPublic, resolveScopeHolders, scopeHolderWarnings, steerTitleSlot } from './discovery.mjs';
import { sameScopeId, validScope } from './scope.mjs';
import { buildSteerCreate, idempotencyKey, requestDigest, steerCreateLabels } from './steer-create.mjs';
import { resolveContinuations, resolveFactoryLabels } from './zerosub.mjs';

export { idempotencyKey, requestDigest };

export const adoptionCheckpointHash = (checkpoint) => createHash('sha256').update(JSON.stringify(checkpoint ?? null)).digest('hex');

export const WORKSPACE_REGISTRATION = 'workspace-registration';

export function planRepository(discovery, config, { adopt, slots, adoptWorker = {}, detach = false, sourceCheckpoint = null, zerosub = null, enrollmentVersion, creationId, accountId = null, profile: initialProfile = null } = {}) {
  const ops = [];
  const conflicts = [];
  const notes = [...(discovery.github?.notes ?? [])];
  if (discovery.steers.holders) {
    notes.push(...scopeHolderWarnings(discovery.steers.holders, discovery.mainWorkspace?.metadata?.[METADATA_KEY]));
  }
  const registration = enrollmentVersion === WORKSPACE_REGISTRATION;
  const complete = () => finish(discovery, config, ops, conflicts, notes, registration ? WORKSPACE_REGISTRATION : 'live-v2');
  const previewAdoptions = registration && adopt === undefined;
  adopt ??= {};
  const add = (key, kind, summary, params = {}) => ops.push({ key, kind, summary, params });
  const conflict = (key, reason, message) => conflicts.push({ key, reason, ...(registration && message ? { message } : {}) });
  const { github, forkName } = discovery;
  const isLocal = Boolean(discovery.local) || github?.local === true || github?.fork?.status === 'local';
  const isWorktree = Boolean(discovery.worktree);

  // 1. GitHub identity (read-only): a missing or conflicting fork is a
  // conflict — create it natively in Paseo/GitHub, then enroll the workspace.
  if (!isLocal) {
    if (github.fork.status === 'conflict') conflict('github.fork', github.fork.reason);
    else if (github.fork.status === 'missing') {
      conflict('github.fork', `Fork ${github.fork.planned} does not exist; create it natively, open the workspace in Paseo, then enroll that workspace`);
    } else if (github.fork.repo.archived) conflict('github.fork', `${forkName} is archived on GitHub`);
  }
  if (!forkName) return complete();

  // 2. Checkout and project: enrollment needs both to exist already (created
  // natively in Paseo). Nothing is cloned or registered here.
  for (const issue of discovery.checkoutIssues) conflict('checkout', issue);
  if (discovery.checkoutIssues.length) return complete();
  if (isLocal && !discovery.checkout) {
    conflict('checkout', `Local path ${discovery.expectedPath} is not available; it must exist as a directory`,
      'The workspace directory is unavailable. Open a workspace with an available directory in Paseo, then select Register workspace.');
    return complete();
  }
  if (!isLocal && !discovery.checkout && !isWorktree) {
    conflict('checkout', `No checkout with origin ${forkName}; clone it natively, open the workspace in Paseo, then enroll that workspace`);
    return complete();
  }
  for (const related of discovery.relatedCheckouts) {
    notes.push(`Related checkout left untouched: ${related.path} (${Object.entries(related.remotes).map(([n, u]) => `${n}=${u}`).join(', ')})`);
  }
  const checkoutPath = discovery.checkout?.path ?? discovery.expectedPath;
  if (!isWorktree && discovery.projects.length > 1) {
    conflict('paseo.project', `Checkout belongs to several Paseo projects: ${discovery.projects.map((p) => p.projectId).join(', ')}`);
  }

  // 2b. Scope identity. The scope id (discovery.scope) names everything the
  // plan writes; collisions with a live scope (or a sibling entry of this run)
  // are conflicts resolved with --name. Without scope data (legacy callers)
  // these checks are skipped.
  const plannedScope = discovery.scope ?? null;
  if (!isLocal && discovery.requestedName) {
    conflict('scope.name', `--name ${JSON.stringify(discovery.requestedName)} is only supported for dir/workspace scopes, not for github ${forkName ?? discovery.input}`);
  }
  if (!isLocal && discovery.requestedHub) {
    conflict('scope.hub', `--hub is only supported for dir/workspace entries, not for github ${forkName ?? discovery.input}`);
  }
  const main = discovery.mainWorkspace;
  const stored = main && validScope(main.metadata?.[METADATA_KEY]?.scope) ? main.metadata[METADATA_KEY].scope : null;
  // Scope ids are case-insensitive (the stored/live spelling is canonical for display).
  const convertingToHub = plannedScope?.kind === 'hub' && (!stored || stored.kind !== 'hub' || !sameScopeId(stored.id, plannedScope.id));
  if (plannedScope && stored && !sameScopeId(stored.id, plannedScope.id) && !convertingToHub) {
    conflict('workspace.main.scope', `Workspace ${main.id} is scoped ${JSON.stringify(stored.id)} (${stored.kind}), but this entry plans scope ${JSON.stringify(plannedScope.id)}; adopt it under its own address instead`);
  }
  if (plannedScope && main?.id) {
    const clash = (discovery.liveScopes ?? []).find((s) => sameScopeId(s.id, plannedScope.id) && s.workspaceId !== main.id);
    if (clash) {
      conflict('scope.id', `Scope id ${JSON.stringify(plannedScope.id)} is already used by workspace ${clash.workspaceId} (${clash.kind}); rerun with --name <id> or a per-entry "name"`);
    }
  } else if (plannedScope) {
    const clash = (discovery.liveScopes ?? []).find((s) => sameScopeId(s.id, plannedScope.id));
    if (clash) {
      conflict('scope.id', `Scope id ${JSON.stringify(plannedScope.id)} is already used by workspace ${clash.workspaceId} (${clash.kind}); rerun with --name <id>`);
    }
  }
  // At most one hub scope lives on a host.
  if (plannedScope?.kind === 'hub') {
    const liveHub = (discovery.liveScopes ?? []).find((s) => s.kind === 'hub' && s.workspaceId !== main?.id);
    if (liveHub) {
      conflict('scope.hub', `Hub scope ${JSON.stringify(liveHub.id)} already lives on workspace ${liveHub.workspaceId}; at most one hub per host`);
    }
  }
  // Domain pointer resolution (used by initial.scope below and 3c-domain): an
  // explicit --domain wins ("" clears), otherwise the planned pointer (stored
  // kept). The pointer must name a live scope; single-entry plans cannot
  // create the domain in the same run. Canonical spelling is the live id.
  const domainWant = plannedScope && discovery.requestedDomain !== undefined
    ? (discovery.requestedDomain === '' ? null : discovery.requestedDomain)
    : undefined;
  const domainLive = typeof domainWant === 'string'
    ? (discovery.liveScopes ?? []).find((s) => sameScopeId(s.id, domainWant)) ?? null
    : null;
  const domainCanonical = domainLive?.id ?? null;
  const domainConflictReason = !plannedScope || domainWant === undefined ? null
    : (plannedScope.kind === 'hub' || stored?.kind === 'hub')
      ? '--domain is not supported for hub scopes (hubs carry no domain)'
      : (domainWant && sameScopeId(domainWant, plannedScope.id))
        ? `Domain scope ${JSON.stringify(domainWant)} is the scope itself`
        : (domainWant && !domainLive)
          ? `Domain scope ${JSON.stringify(domainWant)} is not a live scope; enroll it first or clear with --domain ""`
          : null;
  // Labels and metadata use the stored id when one exists, else the planned one;
  // a hub conversion already labels new steers with the planned hub id.
  const effScopeId = convertingToHub ? plannedScope.id : (stored?.id ?? plannedScope?.id ?? forkName);
  const stateNow = main?.metadata?.[METADATA_KEY];
  const repoPublic = discoveredRepoPublic(discovery);
  const scopeId = stored?.id ?? effScopeId;
  const expectWorktree = discovery.requestedMain && main ? { directory: main.workspaceDirectory } : null;
  const planCreate = (slot, profile, registrationGuard) => {
    const generation = creationId ?? `g${discovery.steers.labelled.filter((agent) =>
      !agent.archivedAt && agent.labels[LABEL.slot] === slot).length + 1}`;
    const { request, idempotencyKey: createKey } = buildSteerCreate({
      keyScope: forkName, repo: effScopeId, scopeId: effScopeId, slot, workspaceId: main.id, profile,
      keyParts: ['steer', slot, generation], accountId: profile.accountId,
    });
    const key = `steer.${slot}`;
    const account = profile.accountId ? ` on ZeroSub account ${profile.accountId}` : '';
    add(key, 'paseo.agent.create', `Create top-level Steer ${slot} (${profile.provider}/${profile.model})${account} without prompt`, {
      ...request, idempotencyKey: createKey,
      steerRole: 'coordinator',
      ...(profile.accountId ? { targetAccountId: profile.accountId } : {}),
      ...(registrationGuard ? { registrationGuard } : { requireEmptyWorkspace: true }),
      ...(expectWorktree ? { expectWorktree } : {}),
    });
    return key;
  };

  const enrollment = main ? planLiveEnrollment({ discovery, config, adopt, slots, adoptWorker, detach, zerosub, accountId, initialProfile, add, conflict, notes, registration, previewAdoptions,
    scopeId, effScopeId, stateNow, repoPublic, expectWorktree, planCreate }) : null;
  const { activeAgentId, holderScopeId, activeSlot = null, activeRuntime, creation } = enrollment ?? {};

  // 3. Main workspace: enrollment adopts one existing workspace. Nothing is
  // created here — open the workspace natively in Paseo first.
  const initialDomain = domainWant === undefined ? plannedScope?.domain : (domainCanonical ?? domainWant);
  const initial = plannedScope
    ? { main: true, activeSteer: activeSlot, epoch: 1, scope: { id: plannedScope.id, kind: plannedScope.kind, locator: plannedScope.locator, ...(plannedScope.parent !== undefined ? { parent: plannedScope.parent } : {}), ...(initialDomain ? { domain: initialDomain } : {}) } }
    : { main: true, activeSteer: activeSlot, epoch: 1 };
  if (activeAgentId) initial.activeAgentId = activeAgentId;
  if (discovery.mainCandidates.length > 1 && !main) {
    conflict('workspace.main', `Several main workspaces use ${checkoutPath}: ${discovery.mainCandidates.map((w) => `${w.id} "${w.title ?? w.name}"`).join(', ')}`);
  } else if (!main) {
    const enrollment = isLocal && !isWorktree
      ? 'Open or create a Paseo workspace titled "Main" (or ending in "· Main"), then enroll it with plan --local <path>.'
      : 'Open or create the Paseo workspace natively, then enroll it (plan workspace:<id> or --local <path>).';
    conflict('workspace.main', `No factory main workspace for ${checkoutPath ?? forkName}. ${enrollment}`);
  } else if (!stateNow && activeSlot && activeAgentId) {
    const summary = isWorktree
      ? `Adopt worktree workspace ${main.id} "${main.title ?? main.name}" as factory main workspace (no new project or workspace)`
      : `Mark existing workspace ${main.id} "${main.title ?? main.name}" as factory main workspace`;
    // --main pins the adoption to the named worktree: apply re-checks that the
    // workspace is still that worktree before writing the github metadata.
    add('workspace.main.adopt', 'paseo.workspace.metadata', summary, {
      workspaceId: main.id, metadata: { [METADATA_KEY]: initial },
      ...(holderScopeId ? { holderScopeId, repoPublic } : {}),
      liveHolder: true,
      ...(activeRuntime ? { holderRuntime: activeRuntime } : {}),
      ...(expectWorktree ? { expectWorktree } : {}),
    });
  }
  if (discovery.otherLocalWorkspaces?.length) {
    notes.push(`Other local workspaces on this checkout stay untouched: ${discovery.otherLocalWorkspaces.map((w) => `${w.id} "${w.title ?? w.name}"`).join(', ')}`);
  }

  // 3c. Scope supplement: an existing main workspace without a scope field gets
  // a non-destructive top-up (other metadata untouched, verified after write).
  if (main && plannedScope && stateNow && !validScope(stateNow.scope) && plannedScope.kind !== 'hub') {
    add('workspace.main.scope', 'paseo.workspace.scope', `Record scope ${JSON.stringify(plannedScope.id)} (${plannedScope.kind}) on workspace ${main.id} (other metadata untouched)`, {
      workspaceId: main.id, scope: initial.scope,
    });
  }

  // 3c-hub. dir→hub conversion rewrites only the scope field (steers, epoch and
  // checkpoint untouched); other stored kinds never convert implicitly.
  if (main && stateNow && plannedScope?.kind === 'hub' && convertingToHub) {
    if (stored && stored.kind !== 'hub' && stored.kind !== 'dir') {
      conflict('scope.convert', `Cannot convert ${stored.kind} scope ${JSON.stringify(stored.id)} on workspace ${main.id} to hub; only dir scopes convert`);
    } else {
      if (stored?.domain) notes.push(`Hub conversion drops domain ${JSON.stringify(stored.domain)} (hubs carry no domain)`);
      add('scope.convert', 'scope.convert', `Convert scope ${JSON.stringify(stored?.id ?? plannedScope.id)} on workspace ${main.id} to kind hub (steers, epoch and checkpoint untouched)`, {
        workspaceId: main.id, scope: { id: plannedScope.id, kind: 'hub', locator: plannedScope.locator },
      });
    }
  }

  // 3c-domain. --domain sets the domain pointer (Hub → Domain → Kind, logical
  // only, never a parent); --domain "" clears it. The op carries the planned
  // epoch and is epoch-checked at apply like assign. Fresh mains and scope
  // supplements inherit a valid pointer through initial.scope above.
  if (discovery.requestedDomain !== undefined && plannedScope) {
    if (domainConflictReason) {
      conflict('scope.domain', domainConflictReason);
    } else if (main && stateNow && validScope(stateNow.scope)) {
      const have = typeof stored?.domain === 'string' && stored.domain ? stored.domain : null;
      const canonical = domainWant ? domainCanonical : null;
      const norm = (v) => (v ? v.toLowerCase() : null);
      if (norm(canonical) !== norm(have)) {
        add('scope.domain', 'scope.domain', domainWant
          ? `Set domain of scope ${JSON.stringify(plannedScope.id)} to ${JSON.stringify(canonical)} (Hub → Domain → Kind; epoch-checked)`
          : `Clear domain of scope ${JSON.stringify(plannedScope.id)} (was ${JSON.stringify(have)})`,
        { workspaceId: main.id, domain: canonical, epoch: stateNow.epoch });
      }
    }
  }

  if (sourceCheckpoint && main) {
    const { workspaceId: sourceId, scopeId: sourceScope, checkpoint } = sourceCheckpoint;
    const target = main.metadata?.[CHECKPOINT_KEY];
    const agentId = Object.values(adopt)[0];
    const candidate = discovery.agents?.find((agent) => agent.id === agentId);
    if (!detach || Object.keys(adopt).length !== 1 || !candidate || candidate.workspaceId !== main.id) {
      conflict('workspace.checkpoint.adopt', '--source-checkpoint requires one local --adopt candidate and --detach');
    } else if (sourceId === main.id) {
      conflict('workspace.checkpoint.adopt', 'Source checkpoint must come from a different scope');
    } else if (target?.adoptedFrom?.workspaceId === sourceId && target.adoptedFrom.agentId === agentId) {
      // The confirmed copy already landed.
    } else if (!sourceId || typeof checkpoint?.task !== 'string' || !checkpoint.task.trim()) {
      conflict('workspace.checkpoint.adopt', 'Source scope has no task checkpoint');
    } else if (target != null) {
      conflict('workspace.checkpoint.adopt', 'Destination already has a checkpoint');
    } else {
      add('workspace.checkpoint.adopt', 'paseo.workspace.checkpoint.adopt', `Copy the checkpoint from ${sourceScope} as historical context`, {
        workspaceId: main.id, scopeId: effScopeId, agentId, slot: Object.keys(adopt)[0], sourceId, sourceScope,
        sourceHash: adoptionCheckpointHash(checkpoint),
      });
    }
  }
  enrollment?.planWorkers();

  // Digit-titled candidates are never auto-assigned; each gets a plan note with
  // the explicit --adopt form. The STEER_DIGIT_TITLE re-check keeps the note in
  // sync with discovery's definition (title suffixes, case).
  for (const candidate of discovery.steers.digitCandidates ?? []) {
    const title = (candidate.title ?? '').trim();
    const digit = title.match(STEER_DIGIT_TITLE)?.[1] ?? '?';
    notes.push(`Rename candidate "Steer ${digit}" ${candidate.id} to a free Steer letter in Paseo, then use --adopt <slot>=${candidate.id}.`);
  }

  // Foreign children are excluded from implicit adoption. Show their current owner.
  for (const worker of discovery.steers.foreignWorkers ?? []) {
    const agent = worker.agent ?? {};
    if (ops.some(({ kind, params }) => kind === 'paseo.agent.adopt' && params.agentId === agent.id)) continue;
    notes.push(`${agent.id ?? '?'} "${agent.title ?? ''}" (${agent.provider}/${agent.model}, ${agent.status}) is ${worker.hint} (${describeParent(agent)}), not a steer candidate`);
  }

  // Half-labelled steers (role=steer without wsf.scope/wsf.repo) are conflicts
  // with a hint: archive the agent in Paseo or complete its labels. Archived
  // and scope-less closed agents are already ignored by discovery.
  for (const agent of discovery.steers.halfLabelled ?? []) {
    if (labelledScope(agent)) continue; // A scope-only label is a native scope projection.
    const rawSlot = agent.labels?.[LABEL.slot] ?? null;
    const slot = typeof rawSlot === 'string' && /^[A-Za-z]$/.test(rawSlot) ? rawSlot.toUpperCase() : null;
    conflict(slot ? `steer.${slot}` : `labels.half.${agent.id}`,
      `Half-labelled Steer ${slot ?? '?'} ${agent.id} (${agent.provider}/${agent.model}, ${agent.status}) has wsf.role without wsf.scope/wsf.repo; archive it in Paseo or complete its labels`);
  }

  if (discovery.workers.length) {
    notes.push(`Workers kept as they are: ${discovery.workers.map((w) => `${w.id} "${w.title}" (parent ${parentOf(w)})`).join(', ')}`);
  }
  // Existing agents of an adopted worktree workspace are only listed here for
  // reuse by id; the plan never renames or archives them.
  if (isWorktree && (discovery.worktreeAgents ?? []).length) {
    notes.push(`Existing worktree agents kept as they are (reuse by id, not renamed or archived): ${discovery.worktreeAgents.map((a) => `${a.id} "${a.title}" (${a.provider}/${a.model}, ${a.status})`).join(', ')}`);
  }
  return creation ? { ...complete(), creation } : complete();
}

/** Live enrollment uses a tab's durable role or its running model on first adoption. */
export function enrollmentRole(config, agent) {
  const evidence = [agent.labels?.[LABEL.steerRole], agent.metadata?.[LABEL.steerRole]].filter((value) => value !== undefined);
  if (evidence.length) return evidence.every((role) => role === 'coordinator') ? 'coordinator' : 'advisor';
  if (agent.labels?.[LABEL.role] === 'steer' && config.legacyAdvisorSlots?.includes(agent.labels[LABEL.slot])) return 'advisor';
  return Object.values(config.profiles ?? {}).some((p) => !p.nativeId && p.advisor === true && p.provider === agent.provider && p.model === agent.model)
    ? 'advisor' : 'coordinator';
}

export function enrollmentRuntime(agent) {
  return { provider: agent.provider ?? null, model: agent.model ?? null };
}

export function enrollmentState(state) {
  return state ? { scopeId: state.scope?.id ?? null, epoch: state.epoch ?? null, activeSlot: state.activeSteer ?? null,
    persistedHolderId: state.activeAgentId ?? null } : null;
}

const labelledScope = (agent) => agent.labels?.[LABEL.scope] ?? agent.labels?.[LABEL.repo];
const matchesScope = (agent, scopeId, aliases) => [scopeId, ...aliases].some((id) => sameScopeId(labelledScope(agent), id));

/** Index titled tabs and valid continuations of this exact workspace. */
export function enrollmentTabs(agents, workspaceId, scopeId, aliases = []) {
  const local = agents.filter((a) => a.workspaceId === workspaceId);
  const { steers } = resolveScopeHolders({ agents, workspaceId, scopeId, aliases });
  const superseded = new Set(resolveContinuations(local).superseded);
  const tabs = new Map();
  for (const agent of local) {
    if (agent.archivedAt || agent.background === true || agent.superseded || superseded.has(agent.id)) continue;
    const labels = resolveFactoryLabels(agent, local) ?? agent.labels;
    if (labels?.[LABEL.role] && labels[LABEL.role] !== 'steer') continue;
    if (enrollmentForeignParent(agent, agents, scopeId, aliases)) continue;
    const slot = steerTitleSlot(agent.title);
    if (slot) tabs.set(agent.id, { slot, agent, registered: false });
  }
  for (const agent of steers) {
    if (agent.background === true) continue;
    tabs.set(agent.id, { slot: agent.labels[LABEL.slot], agent, registered: true });
  }
  return Map.groupBy(tabs.values(), ({ slot }) => slot);
}

export function enrollmentHolder(tabs, slot, config, repoPublic) {
  const entries = tabs.get(slot) ?? [];
  if (entries.length !== 1 || !entries[0].registered) return null;
  const agent = entries[0].agent;
  return !parentOf(agent) && enrollmentRole(config, agent) === 'coordinator' && agent.provider &&
    (!providerIsSensitive(config, agent.provider) || repoPublic === true) ? agent : null;
}

export function enrollmentTabSnapshot(tabs, config) {
  return [...tabs].sort(([a], [b]) => a.localeCompare(b)).map(([slot, entries]) => [slot,
    entries.map(({ agent, registered }) => ({ id: agent.id, registered, parent: parentOf(agent), role: enrollmentRole(config, agent), ...enrollmentRuntime(agent) }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  ]);
}

export function enrollmentAdoptionProblem({ agent, agents, tabs, workspaceId, scopeId, aliases, slot, config, repoPublic, detach = false }) {
  if (!agent || agent.archivedAt || agent.workspaceId !== workspaceId || agent.background === true) {
    return 'must name a live foreground tab in the main workspace';
  }
  const foreignParent = enrollmentForeignParent(agent, agents, scopeId, aliases);
  const foreignLabels = [LABEL.scope, LABEL.repo].some((label) => agent.labels?.[label] &&
    ![scopeId, ...aliases].some((id) => sameScopeId(agent.labels[label], id)));
  if (resolveFactoryLabels(agent, agents)?.[LABEL.role] || agent.labels?.[LABEL.role]) {
    return 'already has a Factory role';
  }
  if (foreignParent && !detach) return `is a worker of ${foreignParent} (${describeParent(agent)}); use --detach for explicit cross-scope adoption`;
  if (foreignLabels && !detach) return 'already belongs to another scope; use --detach for explicit cross-scope adoption';
  if ((foreignParent || foreignLabels) && (['running', 'initializing'].includes(agent.status) || agent.pendingPermissions?.length)) {
    return 'finish the running turn or pending interaction before cross-scope adoption';
  }
  const entries = (tabs.get(slot) ?? []).filter(({ agent: tab }) => tab.id !== agent.id);
  if (steerTitleSlot(agent.title) === slot && !agent.superseded && !resolveContinuations(agents).superseded.includes(agent.id) &&
      (detach || tabs.get(slot)?.some((entry) => entry.agent.id === agent.id && !entry.registered))) {
    entries.push({ agent, registered: false });
  }
  if (entries.length > 1) return `several live agents are titled Steer ${slot}: ${entries.map(({ agent: rival }) => rival.id).join(', ')}`;
  if (entries.length !== 1 || entries[0].agent.id !== agent.id || entries[0].registered) {
    return `must name the unique unregistered tab titled Steer ${slot} in the main workspace`;
  }
  if (!agent.provider) return 'has an unknown runtime provider';
  if (providerIsSensitive(config, agent.provider) && repoPublic !== true) {
    return `${agent.provider} agents are restricted to public code; scope visibility is ${repoPublic === false ? 'private' : 'unknown'}`;
  }
  return null;
}

function enrollmentForeignParent(agent, agents, scopeId, aliases) {
  const parentId = parentOf(agent);
  if (!parentId) return null;
  const parent = agents.find((item) => item.id === parentId);
  const labels = resolveFactoryLabels(parent, agents) ?? parent?.labels;
  const id = labelledScope({ labels });
  return labels?.[LABEL.role] === 'steer' && id && !matchesScope({ labels }, scopeId, aliases)
    ? `${id} Steer ${labels[LABEL.slot] ?? '?'}` : null;
}

function planLiveEnrollment({ discovery, config, adopt, slots, adoptWorker, detach, zerosub, accountId, initialProfile, add, conflict, notes, registration, previewAdoptions,
  scopeId, effScopeId, stateNow, repoPublic, expectWorktree, planCreate }) {
  const workspaceId = discovery.mainWorkspace.id;
  const agents = discovery.agents ?? discovery.steers.labelled;
  const aliases = discovery.steers.aliases ?? [];
  const tabs = enrollmentTabs(agents, workspaceId, scopeId, aliases);
  // The first steer this plan creates; its profile stays open to the user's choice.
  let creation = null;
  if (previewAdoptions && !stateNow) {
    adopt = Object.fromEntries([...tabs].sort(([a], [b]) => a.localeCompare(b))
      .filter(([, entries]) => entries.length === 1 && !entries[0].registered)
      .map(([slot, [entry]]) => [slot, entry.agent.id]));
  }
  const projected = new Map(tabs);
  const expectedState = enrollmentState(stateNow);
  const adoptions = [];
  const requestedIds = new Set();
  const requestedInitial = slots?.[0];
  if (slots !== undefined && (slots.length !== 1 || !/^[A-Z]$/.test(requestedInitial))) {
    conflict('workspace.main', '--slots expects one live coordinator letter A-Z for initial enrollment');
  } else if (requestedInitial && stateNow && stateNow.activeSteer !== requestedInitial) {
    conflict('workspace.main', `Scope already has active Steer ${stateNow.activeSteer}; use switch to change it`);
  }

  for (const [slot, id] of Object.entries(adopt)) {
    const key = `steer.${slot}`;
    const candidate = agents.find((agent) => agent.id === id);
    if (!/^[A-Z]$/.test(slot) || requestedIds.has(id)) {
      conflict(key, `--adopt ${slot}=${id} must assign one distinct tab per letter A-Z`);
      continue;
    }
    requestedIds.add(id);
    const entries = tabs.get(slot) ?? [];
    if (entries.length === 1 && entries[0].registered && entries[0].agent.id === id && !parentOf(entries[0].agent)) continue;
    const problem = enrollmentAdoptionProblem({ agent: candidate, agents, tabs, workspaceId, scopeId, aliases, slot, config, repoPublic, detach });
    if (problem) {
      const action = problem.includes('restricted to public code')
        ? `Steer ${slot} uses a provider restricted to public workspaces. Change its model or rename the tab, then select Register workspace again.`
        : `Factory could not verify Steer ${slot} as an available tab in this workspace. Check its title and model, then select Register workspace again.`;
      conflict(key, `Cannot adopt ${id} as Steer ${slot}: ${problem}`, action);
      continue;
    }
    const parent = parentOf(candidate);
    if (parent && !detach) {
      conflict(key, `Candidate ${id} has ${describeParent(candidate)}; confirm with --detach to plan a native detach first`,
        `Steer ${slot} is a child agent. Detach it in Paseo or rename its tab, then select Register workspace again.`);
      continue;
    }
    const role = enrollmentRole(config, candidate);
    const labels = { ...steerCreateLabels(effScopeId, effScopeId, slot), [LABEL.steerRole]: role };
    projected.set(slot, [{ slot, registered: true, agent: { ...candidate, labels, parent: null } }]);
    adoptions.push({ slot, candidate, labels, parent });
  }

  for (const [slot, entries] of tabs) {
    const key = `steer.${slot}`;
    if (entries.length > 1) {
      if (!adopt[slot]) conflict(key, `Several live agents are titled Steer ${slot}: ${entries.map(({ agent }) => agent.id).join(', ')}; resolve the ambiguity in Paseo`,
        `Several tabs are named Steer ${slot}. Rename or archive the extra tabs in Paseo, then select Register workspace again.`);
    } else if (!adopt[slot]) {
      const [{ agent, registered }] = entries;
      const parent = parentOf(agent);
      if (registered) {
        if (parent) conflict(key, `Steer ${slot} (${agent.id}) must be top-level; it has ${describeParent(agent)}`,
          `Steer ${slot} is a child agent. Detach it in Paseo, then select Register workspace again.`);
        continue;
      }
      if (agent.labels?.[LABEL.role] || enrollmentForeignParent(agent, agents, scopeId, aliases)) {
        if (parent && agent.labels?.[LABEL.role] === 'steer' && matchesScope(agent, scopeId, aliases)) {
          conflict(key, `Steer ${slot} (${agent.id}) must be top-level; it has ${describeParent(agent)}`);
        }
        continue;
      }
      const hint = `Unlabelled candidate "${agent.title}" ${agent.id}${parent ? ` has ${describeParent(agent)}` : ''}; confirm with --adopt ${slot}=${agent.id}${parent ? ' --detach' : ''} or rename/archive it`;
      if (!stateNow || stateNow.activeSteer === slot) conflict(key, hint,
        `The tab named Steer ${slot} changed since setup was reviewed. Select Register workspace again.`);
      else notes.push(hint);
    }
  }

  const coordinator = (slot) => enrollmentHolder(projected, slot, config, repoPublic);
  const coordinators = [...projected.keys()].filter(coordinator);
  let activeSlot = stateNow?.activeSteer ?? requestedInitial ?? Object.keys(adopt).find(coordinator) ?? null;
  let active = activeSlot ? coordinator(activeSlot) : null;
  let activeAgentId = active?.id;
  let holderScopeId = active ? labelledScope(active) : undefined;
  if (stateNow) {
    if (active && stateNow.activeAgentId && stateNow.activeAgentId !== active.id && stateNow.activeAgentId !== active.continuedFrom) {
      conflict('workspace.main', `Steer ${activeSlot} no longer resolves to the controlling agent ${stateNow.activeAgentId}`);
    } else if (!active) {
      conflict('workspace.main', `The existing scope has no eligible holder for active Steer ${activeSlot} in the main workspace; resolve the current authority in Paseo`);
    }
  } else if (activeSlot && !active) {
    conflict('workspace.main', `Steer ${activeSlot} must be one live eligible coordinator in the main workspace`);
  } else if (!active && (coordinators.length === 1 || (registration && coordinators.length > 1))) {
    // A previous registration may have applied its adoptions before recording
    // scope authority. Offer one of those holders in the new review.
    [activeSlot] = coordinators.sort();
    active = coordinator(activeSlot);
    activeAgentId = active.id;
    holderScopeId = labelledScope(active);
  } else if (!active && coordinators.length > 1) {
    conflict('workspace.main', `Several live coordinators (${coordinators.map((slot) => `Steer ${slot}`).join(', ')}); select one with --slots <letter>`,
      'Several registered steers could take control. Open Steers to review the workspace before trying setup again.');
  } else if (!active && !registration && agents.some((agent) => agent.workspaceId === workspaceId && !agent.archivedAt)) {
    conflict('workspace.main', 'The workspace has live agents but no coordinating steer; enroll a coordinator explicitly');
  } else if (!active && (registration ? !adoptions.some(({ labels }) => labels[LABEL.steerRole] === 'coordinator') : !Object.keys(adopt).length) && slots === undefined) {
    const freeSlot = registration ? [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].find((slot) => !tabs.has(slot)) : 'A';
    const exclusions = [];
    creation = { profileId: null };
    const { profile, skipped } = resolveProfile(config, discovery.providers, initialProfile ? [initialProfile] : enrollmentPriority(config, freeSlot), { targetAccountId: accountId, role: 'steer', repoPublic, zerosub, liveProviderPrivacy: true,
      onSkip: (_index, code) => exclusions.push(code) });
    if (!freeSlot) {
      conflict('workspace.main', 'No free steer letter for the initial coordinator',
        'All steer letters are in use. Rename or archive a steer tab in Paseo, then select Register workspace again.');
    } else if (!profile) {
      const quota = exclusions.some((code) => code === 'accounts-exhausted' || code === 'pool-exhausted');
      conflict(`steer.${freeSlot}`, `No coordinator profile is startable (tried ${skipped.map(({ name, reason }) => `"${profileLabel(config, name)}" (${reason})`).join('; ') || 'no profiles configured'})`, quota
        ? 'No configured steer model can start right now and some accounts are out of quota. Check Usage in Paseo or change Steer models in Factory Settings, then try again.'
        : 'No configured steer model can start in this workspace. Review Steer models in Factory Settings, then select Register workspace again.');
    } else {
      activeSlot = freeSlot;
      creation.profileId = profile.nativeId ?? null;
      activeAgentId = { ref: planCreate(activeSlot, profile, registration ? { scopeId, aliases, repoPublic, tabs: enrollmentTabSnapshot(tabs, config) } : undefined) };
      holderScopeId = effScopeId;
      for (const { name, reason } of skipped) notes.push(`Skipped coordinator profile "${profileLabel(config, name)}": ${reason}`);
    }
  }

  // Repair the active tab before touching standby tabs. No scope metadata is
  // written until the planned holder can be read back as a live coordinator.
  adoptions.sort((a, b) => Number(b.slot === activeSlot) - Number(a.slot === activeSlot));
  const guard = { workspaceId, scopeId, aliases, expectedState, ...(expectWorktree ? { expectWorktree } : {}), repoPublic,
    activeSlot, activeHolderId: activeAgentId ?? null };
  for (const { slot, candidate, labels, parent } of adoptions) {
    const key = `steer.${slot}`;
    const enrollmentGuard = { ...guard, slot, runtime: enrollmentRuntime(candidate), role: labels[LABEL.steerRole],
      ...(detach ? { detach, sourceLabels: [candidate.labels?.[LABEL.scope] ?? null, candidate.labels?.[LABEL.repo] ?? null] } : {}) };
    if (parent) add(`${key}.detach`, 'agent.detach', `Detach candidate ${candidate.id} from ${describeParent(candidate)}`, { agentId: candidate.id, parent, enrollmentGuard });
    add(key, 'paseo.agent.adopt', `Adopt ${candidate.id} (${candidate.provider}/${candidate.model}) as Steer ${slot} (${labels[LABEL.steerRole]})`, {
      agentId: candidate.id, labels, enrollmentGuard,
    });
    const usage = agentUsage(candidate);
    const warn = config.usage?.warnContextTokens;
    if (warn > 0 && usage?.usedTokens >= warn) notes.push(`Adopted Steer ${slot} context ${usage.usedTokens}/${usage.maxTokens} tokens reaches usage.warnContextTokens=${warn}; consider fresh after the takeover (docs/saving-context.md)`);
  }

  return { activeSlot, activeAgentId, holderScopeId, creation,
    activeRuntime: active && (requestedInitial || adopt[activeSlot]) ? enrollmentRuntime(active) : null,
    planWorkers() {
      for (const [agentId, slot] of Object.entries(adoptWorker)) {
        const key = `worker.${agentId}`;
        const agent = agents.find((a) => a.id === agentId);
        const owner = slot ?? activeSlot;
        const role = resolveFactoryLabels(agent, agents)?.[LABEL.role] ?? agent?.labels?.[LABEL.role];
        const labels = { [LABEL.scope]: effScopeId, [LABEL.role]: 'worker', [LABEL.owner]: owner };
        const holderId = coordinator(owner)?.id ?? (owner === activeSlot ? activeAgentId : null);
        if (!agent?.workspaceId || agent.archivedAt) {
          conflict(key, `--adopt-worker ${agentId}: ${agent ? 'agent is archived or has no workspace' : 'agent not found'}`);
        } else if (role !== 'worker' && (role || requestedIds.has(agentId) || labelledScope(agent) || steerTitleSlot(agent.title))) {
          conflict(key, `--adopt-worker ${agentId}: agent ${role ? `is already labelled ${role}` : 'has steer or scope membership'}`);
        } else if (!holderId || holderId === agentId) {
          conflict(key, `--adopt-worker ${agentId}: owner Steer ${owner ?? '?'} must be one live eligible coordinator in the main workspace`);
        } else if (role === 'worker') {
          if (Object.entries(labels).every(([k, value]) => agent.labels?.[k] === value)) notes.push(`Worker ${agentId} "${agent.title}" is already adopted for Steer ${owner} (kept)`);
          else conflict(key, `--adopt-worker ${agentId}: agent is already labelled worker; reassignment is not automatic`);
        } else {
          const workerState = expectedState ? { ...expectedState, scopeId: effScopeId } :
            { scopeId: effScopeId, epoch: 1, activeSlot, persistedHolderId: activeAgentId };
          add(key, 'paseo.agent.worker', `Adopt ${agentId} as worker of Steer ${owner} (${typeof holderId === 'string' ? holderId : 'planned creation'})`, {
            agentId, workspaceId: agent.workspaceId, labels,
            enrollmentGuard: { ...guard, scopeId: effScopeId, expectedState: workerState, activeHolderId: activeAgentId, ownerHolderId: holderId },
          });
        }
      }
    },
  };
}

function finish(discovery, config, ops, conflicts, notes, enrollment) {
  notes = [...notes, ...configWarnings(config)];
  const status = conflicts.length ? 'conflict' : ops.length ? 'pending' : 'complete';
  const main = discovery.mainWorkspace;
  // Observation only (not hashed): lets apply reconcile an attempted agent
  // create it could not record.
  const labelled = discovery.steers?.labelled ?? [];
  const steers = Object.fromEntries(labelled.filter((a) => !a.archivedAt && a.workspaceId === main?.id)
    .map((a) => [a.labels[LABEL.slot], a.id]));
  const observed = { mainWorkspace: main ? { id: main.id, directory: main.workspaceDirectory, title: main.title ?? main.name, metadata: main.metadata ?? {}, createdAt: main.createdAt ?? null } : null, steers };
  return { repo: discovery.forkName ?? discovery.input, input: discovery.input, status, ops, conflicts, notes, observed, enrollment };
}

/** Hash over everything apply would do; the dry-run prints it, apply must quote it. */
export function planHash(plans, config) {
  const material = {
    // K13: only the owner still matters (scope identity + visibility); the
    // retired clone/title knobs are ignored so old configs keep hashing.
    config: { github: { owner: config?.github?.owner }, checkoutRoot: config.checkoutRoot, profiles: config.profiles,
      steers: { priority: enrollmentPriority(config) }, legacyAdvisorSlots: config.legacyAdvisorSlots ?? [], exhaustedPct: config.quota?.exhaustedPct ?? null },
    plans: plans.map((p) => ({ repo: p.repo, status: p.status, ops: p.ops.map(({ key, kind, params, implies }) => ({ key, kind, params, implies: implies ?? [] })), conflicts: p.conflicts, enrollment: p.enrollment })),
  };
  return createHash('sha256').update(JSON.stringify(material)).digest('hex').slice(0, 16);
}

function enrollmentPriority(config, slot = null) {
  const preferred = slot ? config.steers.slots[slot] : null;
  return config.steers.priority ?? [...new Set([preferred, ...slotOrder(config).map((letter) => config.steers.slots[letter])].filter(Boolean))];
}
