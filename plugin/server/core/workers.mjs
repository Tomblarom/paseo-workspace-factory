// Scoped worker creation plus the git-state reader the archive guards use.
// Accepted workers are archived natively in Paseo (`paseo archive`); there is
// Paseo owns agent archiving.
import { createPaseoCli, LABEL, METADATA_KEY, PARENT_LABEL, WORKER_CREATOR_KEY, parentOf } from './paseo.mjs';
import { activeScopeHolder, liveSlotHolders, steerTitleSlot } from './discovery.mjs';
import { idempotencyKey, profileAgentConfig, requestDigest } from './steer-create.mjs';
import { findingsPassage } from './findings.mjs';
import { WORKER_ROLE_PROMPT } from './role-prompts.mjs';
import { retryOnLockBusy, withWorkspaceLock, workspaceLockName } from './lock.mjs';
import { guardScope } from './scope-guard.mjs';
import { createExecutors } from './apply.mjs';
import { sameScopeId } from './scope.mjs';
import { clipTask, updateWorkerEntry } from './supervision.mjs';

export function planWorkerHandover({ agents, scopeId, workspaceId, fromId, fromSlot, aliases }) {
  if (!fromId) return [];
  return agents.flatMap((agent) => {
    if (agent.archivedAt || agent.background || !agent.workspaceId || steerTitleSlot(agent.title)) return [];
    const labels = agent.labels ?? {};
    const scope = labels[LABEL.scope] ?? labels[LABEL.repo];
    const parent = parentOf(agent);
    if (agent.workspaceId === workspaceId && !labels[LABEL.role] && !scope && parent === fromId) {
      return [{ id: agent.id, parent, workspaceId: agent.workspaceId, unlabelledChild: true }];
    }
    if (labels[LABEL.role] !== 'worker' ||
        !scope || ![scopeId, ...aliases].some((id) => sameScopeId(id, scope))) return [];
    const detachedWorker = !parent && agent.workspaceId === workspaceId && scope &&
      labels[LABEL.role] === 'worker' && labels[LABEL.owner] === fromSlot;
    return parent === fromId || detachedWorker ? [{ id: agent.id, parent, workspaceId: agent.workspaceId, unlabelledChild: false, expectedScope: scope }] : [];
  });
}

/** Finish the native links reserved with the authority change. The same update
 * leaves the worker's tab, runtime and session intact and has no parentless gap. */
export async function finishWorkerHandover({ client, workspaceId, state, held, paseoCli }) {
  const pending = state?.workerHandover;
  if (!pending || pending.epoch !== state.epoch || pending.toId !== state.activeAgentId) return;
  await moveHandoverWorkers({ client, workspaceId, held, paseoCli, owner: state.activeSteer, ...pending });
  const workspace = client.workspaces.ref(workspaceId);
  const { workerHandover, ...settled } = (await workspace.refresh())?.metadata?.[METADATA_KEY] ?? {};
  if (settled.epoch !== pending.epoch || settled.activeAgentId !== pending.toId) throw new Error('Authority changed during worker handover');
  held.verify();
  await workspace.setMetadata({ [METADATA_KEY]: settled });
}

export async function moveHandoverWorkers({ client, workspaceId, held, paseoCli, owner, toId, scopeId, workers }) {
  const applyLabels = paseoCli ?? createPaseoCli();
  const target = (await client.agents.ref(toId).refresh())?.agent;
  if (!target || target.archivedAt || parentOf(target) || target.workspaceId !== workspaceId) {
    throw new Error('The new steer is no longer available for worker handover');
  }
  for (const { id, parent, workspaceId: workerWorkspaceId, unlabelledChild = false, expectedScope = scopeId } of workers) {
    const handle = client.agents.ref(id);
    const current = (await handle.refresh())?.agent;
    if (!current || current.archivedAt) continue;
    if (current.workspaceId !== workerWorkspaceId || (unlabelledChild && workerWorkspaceId !== workspaceId) || current.background ||
        ![parent, toId].includes(parentOf(current))) continue; // a newer native placement wins
    if (steerTitleSlot(current.title)) continue;
    if (unlabelledChild && (current.labels?.[LABEL.role] || current.labels?.[LABEL.scope] || current.labels?.[LABEL.repo])) continue;
    if (!unlabelledChild && (current.labels?.[LABEL.role] !== 'worker' ||
        !sameScopeId(current.labels?.[LABEL.scope] ?? current.labels?.[LABEL.repo], expectedScope))) continue;
    const labels = unlabelledChild ? { [PARENT_LABEL]: toId } : {
      [PARENT_LABEL]: toId, [LABEL.scope]: scopeId, [LABEL.role]: 'worker', [LABEL.owner]: owner,
    };
    const matches = (agent) => agent && Object.entries(labels).every(([key, value]) => agent.labels?.[key] === value);
    if (matches(current)) continue;
    held.verify();
    applyLabels(['agent', 'update', id, '--label', Object.entries(labels).map(([key, value]) => `${key}=${value}`).join(',')]);
    if (!matches((await handle.refresh())?.agent)) throw new Error('Paseo did not confirm the worker handover');
  }
}

export async function retryWorkerHandover(client, workspaceId, lock, paseoCli) {
  const workspace = client.workspaces.ref(workspaceId);
  return lock(workspaceLockName(workspaceId), async (held) => {
    const live = (await workspace.refresh())?.metadata?.[METADATA_KEY];
    await finishWorkerHandover({ client, workspaceId, state: live, held, paseoCli });
  });
}

export async function startScopedWorker({ client, status, callerId, aliases = [], profile, accountId, targetAccountId = null, prompt, title, apply = false, promptOptions, config, bindRoute = false, execute = null }) {
  const { state, workspace, repo, steers } = status;
  const slot = state?.activeSteer;
  const holders = liveSlotHolders(steers, slot);
  const parent = activeScopeHolder(holders, state);
  if (!workspace?.id || !parent || parent.id !== callerId || parent.advisor || parent.parent || parent.workspaceId !== workspace.id) {
    throw new Error('Only the active steer can start a worker in this scope');
  }
  if (!prompt?.trim()) throw new Error('worker start needs --task <text>');
  const scopeId = state.scope?.id ?? repo;
  const labels = { [LABEL.scope]: scopeId, [LABEL.role]: 'worker', [LABEL.owner]: slot };
  const findings = findingsPassage(promptOptions);
  const request = {
    title: title?.trim() || 'Worker',
    parent: parent.id,
    prompt: [prompt, WORKER_ROLE_PROMPT, findings || null].filter(Boolean).join('\n\n'),
    labels,
    config: profileAgentConfig(profile),
  };
  const result = { scope: scopeId, workspaceId: workspace.id, parentId: parent.id, profile: profile.name, provider: request.config.provider, accountId: accountId ?? null };
  if (!apply) return result;

  // The same assignment keeps its key when prompt settings change between retries: the digest covers the raw task, not the appended role text.
  const key = idempotencyKey(scopeId, 'worker', slot, `e${state.epoch}`, requestDigest({ parentId: parent.id, title: request.title, prompt, ...(bindRoute ? { config: request.config } : {}), ...(targetAccountId ? { targetAccountId } : {}) }));
  const run = execute ?? createExecutors({ client });
  const created = await retryOnLockBusy(() => withWorkspaceLock(workspace.id, async (held) => {
    await guardScope({ client, held, workspaceId: workspace.id, scopeId, epoch: state.epoch, agentId: parent.id, aliases, config });
    held.verify();
    const created = await run({ key, kind: 'paseo.agent.createWorker', params: { ...request, workspaceId: workspace.id,
      metadata: { [WORKER_CREATOR_KEY]: parent.id }, idempotencyKey: key, ...(targetAccountId ? { targetAccountId } : {}) } }, config);
    if (!created?.agentId) throw new Error('Worker creation returned no agent id');
    // A provider can fail before Paseo puts the opening prompt in the timeline.
    // Keep the assignment in the existing worker register for the retry brief.
    await updateWorkerEntry({
      client, workspaceId: workspace.id, workerId: created.agentId, event: 'created',
      eventDetails: { startedBy: slot, epoch: state.epoch },
      patch: (entry) => !entry?.retired && (!entry?.task || entry.task === clipTask(request.title) ||
        entry.task === clipTask(request.prompt)) ? { task: prompt.trim() } : null,
      lock: (_name, update) => update(held),
    });
    return created;
  }));
  return { ...result, accountId: created.accountId ?? null, agentId: created.agentId };
}

export function readGitState(git, path) {
  try {
    const lines = git(path, ['status', '--porcelain', '--ignored']).split('\n').filter(Boolean);
    const untracked = lines.filter((l) => l.startsWith('??')).length;
    const ignored = lines.filter((l) => l.startsWith('!!')).length;
    const dirty = lines.length - untracked - ignored > 0;
    let detached = false;
    try {
      git(path, ['symbolic-ref', '-q', 'HEAD']);
    } catch {
      detached = true;
    }
    let ahead = null;
    try {
      ahead = Number(git(path, ['rev-list', '--count', '@{upstream}..HEAD']).trim());
    } catch {
      ahead = null;
    }
    return { dirty, untracked, ignored, detached, ahead };
  } catch {
    return null;
  }
}
