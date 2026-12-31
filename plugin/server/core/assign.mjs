// Hub→scope assignment (S6). Preview first; apply writes the scope checkpoint
// epoch-checked (same per-workspace lock as switches and checkpoints) and
// delivers it to the active scope steer. A busy steer is allowed: unlike a
// switch, an assignment changes neither the active steer nor the epoch, and
// sending only queues a message.
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CHECKPOINT_KEY, STEER_INTERRUPTION_KEY, checkpointRules, composeBrief, steerStatus } from './steer.mjs';
import { activeScopeHolder, discoveredRepoPublic, liveSlotHolders } from './discovery.mjs';
import { steerPrivacyAdmission } from './config.mjs';
import { METADATA_KEY } from './paseo.mjs';
import { retryOnLockBusy, withLock, workspaceLockName } from './lock.mjs';
import { discoveryScopeAliases, guardScope, ScopeGuardError } from './scope-guard.mjs';
import { QUOTA_DEFAULTS, formatQuotaLine } from './quota.mjs';
import { findingsPassage } from './findings.mjs';
import { fileProgress, storeImmutableAuthorization } from './apply.mjs';
import { runtime } from './runtime.mjs';
import { sameScopeId } from './scope.mjs';

export class AssignRefused extends Error {}

/**
 * Who asked for the current assignment and whether the report went out:
 * { by, requesterWorkspaceId, epoch, at, reportedAt }. Kept apart from the checkpoint, which turn
 * hooks overwrite; the plugin turn hook reports a done/blocked CHECKPOINT of
 * the active steer to `by` once and stamps reportedAt.
 */
export const ASSIGNMENT_KEY = `${METADATA_KEY}.assignment`;

const contentHash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const assignmentDir = () => join(runtime().planDir, 'assignments');
export const assignmentCheckpointHash = (metadata) => contentHash(metadata?.[CHECKPOINT_KEY] ?? null);

export function saveAssignmentPreview(payload) {
  const saved = { version: 1, id: randomUUID(), ...payload };
  const hash = contentHash(saved).slice(0, 16);
  storeImmutableAuthorization(assignmentDir(), { hash, ...saved }, () => false);
  return hash;
}

export async function withAssignmentConfirmation({ hash, callerId, apply }) {
  if (!/^[0-9a-f]{16}$/.test(hash)) throw new AssignRefused('Expected the 16-character assignment preview hash');
  const dir = assignmentDir();
  let authorization;
  try {
    authorization = JSON.parse(readFileSync(join(dir, `${hash}.json`), 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw new AssignRefused('Saved assignment preview is unreadable; run a new preview');
    throw new AssignRefused('Unknown assignment preview hash; run a new preview');
  }
  const { hash: storedHash, ...saved } = authorization ?? {};
  if (storedHash !== hash || saved.version !== 1 || contentHash(saved).slice(0, 16) !== hash) {
    throw new AssignRefused('Saved assignment does not match the confirmation hash; run a new preview');
  }
  if (saved.callerId !== callerId) throw new AssignRefused('Confirm the assignment from the same caller as the preview');
  return withLock(`assignment-${hash}`, async (held) => {
    const progress = fileProgress(join(dir, `${hash}.progress.json`));
    if (progress.load() !== null) throw new AssignRefused('Assignment confirmation already used; check the target before making a new preview');
    return apply(saved, () => {
      // Send has no receipt here. Consume before the first write so a lost
      // response or interruption can never make a retry send the packet twice.
      held.verify();
      progress.save({ started: true });
    });
  });
}

/** Deterministic assignment packet (pass the same `now` so preview == delivery). */
export function buildAssignment(status, { slot, steerId, epoch, task, goal, tests, blockers, next, workerModel = null, config = null, quotaSnapshot = null, quotaWarnPct = QUOTA_DEFAULTS.warnPct, zerosub = null, reportTo = null, promptOptions, cwd, now = Date.now() }) {
  const findings = findingsPassage(promptOptions);
  const target = liveSlotHolders(status.steers, slot).find((steer) => steer.id === steerId);
  const quotaLine = target && formatQuotaLine(config, quotaSnapshot, { agent: target, warnPct: quotaWarnPct, zerosub, now });
  const lines = [
    `Assignment for ${status.repo} (epoch ${epoch}).`,
    `Active steer ${slot} (${steerId}): this assignment replaces the recorded checkpoint.`,
    ...(status.domain ? [`Domain ${status.domain}: prefix blockers for the domain steer with \`domain:\`, for the hub with \`hub:\`.`] : []),
    ...((status.domainChildren ?? []).length ? [`Domain scope for ${status.domainChildren.length} child scope(s) (${status.domainChildren.join(', ')}); lifecycle (create/archive/delete) stays with the hub.`] : []),
    ...(workerModel ? [workerModel] : []),
    ...(quotaLine ? [quotaLine] : []),
  ];
  return composeBrief(status, {
    header: lines, body: [checkpointRules({ reportTo }), ...(findings ? [findings] : [])],
    checkpoint: { task, goal, tests, blockers, next, epoch }, checkpointHeading: 'Task checkpoint:',
    epoch, deriveNext: false, promptOptions, cwd, agentCwd: target?.cwd,
  });
}

/**
 * Preview returns the assignment and its packet; apply, under the workspace
 * lock: re-read, check the expected epoch and active steer (plus the optional
 * --expect-epoch from the preview), write, read back, release; delivery
 * for confirmed tool requests runs under the same lock as the write.
 */
export async function assignScope({ client, discovery, task, tests = [], blockers = [], next = null, apply = false, send = true, expectEpoch, toSlot, assignedBy = null, requester = null, reportTo = assignedBy, lock = withLock, now = () => new Date(), workerModel = null, config = null, quotaSnapshot = null, quotaWarnPct = config?.quota?.warnPct ?? QUOTA_DEFAULTS.warnPct, zerosub = null, promptOptions, cwd, admitTarget = null, confirmation = null }) {
  const status = steerStatus(discovery);
  if (!status.workspace || !status.state) throw new AssignRefused('No factory main workspace with steer state; run the factory first');
  const expected = status.state;
  if (toSlot && toSlot !== expected.activeSteer) {
    throw new AssignRefused(`Steer ${toSlot} is not active in ${status.repo} (active: ${expected.activeSteer ?? 'vacant'}). Ask the active or authorized domain/hub steer to switch to ${toSlot}, then preview the assignment again.`);
  }
  if (confirmation && (confirmation.workspaceId !== status.workspace.id || !sameScopeId(confirmation.preview.scope, status.repo) ||
      confirmation.preview.epoch !== expected.epoch || confirmation.preview.slot !== expected.activeSteer)) {
    throw new AssignRefused('Assignment target changed since the preview; run a new preview');
  }
  if (typeof task !== 'string' || !task.trim()) throw new AssignRefused('An assignment needs a task');
  const holders = liveSlotHolders(status.steers, expected.activeSteer);
  if (!holders.length) throw new AssignRefused(`No live Steer ${expected.activeSteer} to assign to for ${status.repo}; plan and apply one first`);
  const target = activeScopeHolder(holders, expected);
  if (!target) throw new AssignRefused(`Steer ${expected.activeSteer} has several live agents (${holders.map((s) => s.id).join(', ')}); resolve the duplicate titles in Paseo, then rerun`);
  if (confirmation && confirmation.preview.steerId !== target.id) {
    throw new AssignRefused('Assignment target changed since the preview; run a new preview');
  }
  if (target.parent) throw new AssignRefused(`Steer ${expected.activeSteer} has parent ${target.parent}; refusing to assign to a subagent`);
  if (target.workspaceId !== status.workspace.id) throw new AssignRefused(`Steer ${expected.activeSteer} is not in the main workspace`);
  if (expectEpoch !== undefined && expectEpoch !== expected.epoch) {
    throw new AssignRefused(`Scope epoch is ${expected.epoch}, expected ${expectEpoch} (--expect-epoch from the preview); re-run the preview`);
  }

  const fields = { task: task.trim(), tests, blockers, next: next?.trim() || null };
  const report = typeof reportTo === 'string' && reportTo.trim() && reportTo.trim() !== target.id ? reportTo.trim() : null;
  const packet = confirmation?.preview.packet ?? buildAssignment(status, { slot: target.slot, steerId: target.id, epoch: expected.epoch, workerModel, config, quotaSnapshot, quotaWarnPct, zerosub, reportTo: report, promptOptions, cwd, now: now().getTime(), ...fields });
  const result = {
    scope: status.repo, epoch: expected.epoch, slot: target.slot, steerId: target.id,
    domain: status.domain ?? null, domainChildren: [...(status.domainChildren ?? [])],
    fields, reportTo: report, packet, packetChars: packet.length, previous: status.checkpoint?.task ?? null,
    applied: false, delivered: false, deliveryError: null,
  };
  if (!apply) return result;

  const workspace = client.workspaces.ref(status.workspace.id);
  const deliver = async () => {
    try {
      const live = (await client.agents.ref(target.id).refresh())?.agent;
      if (live?.id !== target.id || live.workspaceId !== status.workspace.id || live.archivedAt || live.background === true) {
        throw new AssignRefused('The assignment target is no longer available.');
      }
      const admission = admitTarget ? await admitTarget(live) : steerPrivacyAdmission(config, live, discoveredRepoPublic(discovery));
      if (!admission.allowed) throw new AssignRefused(admission.reason);
      await client.agents.ref(target.id).send(packet, { activeTurnBehavior: 'queue' });
      result.delivered = true;
    } catch (error) {
      result.deliveryError = error.message; // the assignment stands; resend the packet manually
    }
  };
  const write = async (held) => {
    const { state: fresh, metadata, holder } = await guardScope({ client, held, workspaceId: status.workspace.id, scopeId: expected.scope?.id ?? status.repo, epoch: expected.epoch, agentId: target.id, slot: expected.activeSteer, aliases: discoveryScopeAliases(discovery), config });
    if (requester?.workspaceId === status.workspace.id) {
      await guardScope({ client, held, ...requester, config });
    }
    if (confirmation && assignmentCheckpointHash(metadata) !== confirmation.checkpointHash) {
      throw new AssignRefused('Checkpoint changed since the assignment preview; run a new preview');
    }
    if (confirmation) {
      if (requester.workspaceId !== status.workspace.id && requester.kind !== 'hub' && !sameScopeId(fresh.scope?.domain, requester.scopeId)) {
        throw new AssignRefused('Assignment target moved outside the requester’s domain; run a new preview');
      }
      await confirmation.admitCaller?.();
      const admission = admitTarget ? await admitTarget(holder) : steerPrivacyAdmission(config, holder, discoveredRepoPublic(discovery));
      if (!admission.allowed) throw new AssignRefused(admission.reason);
    }
    const stamp = now().toISOString();
    const checkpoint = { ...fields, epoch: fresh.epoch, updatedAt: stamp, source: 'assign', assignedBy, capturedAt: stamp, interrupted: null };
    held.verify(); // the lock file must still be the locked inode right before the write
    confirmation?.consume();
    await workspace.setMetadata({ [CHECKPOINT_KEY]: checkpoint,
      ...(metadata[STEER_INTERRUPTION_KEY] ? { [STEER_INTERRUPTION_KEY]: null } : {}),
      [ASSIGNMENT_KEY]: report ? { by: report, ...(report === requester?.agentId ? { requesterWorkspaceId: requester.workspaceId } : {}), epoch: fresh.epoch, at: stamp, reportedAt: null } : null });
    const written = (await workspace.refresh())?.metadata?.[CHECKPOINT_KEY];
    if (written?.task !== checkpoint.task || written?.epoch !== checkpoint.epoch) throw new Error('Assignment checkpoint not verifiable after write');
    result.checkpoint = checkpoint;
    if (confirmation && send) await deliver();
  };
  await retryOnLockBusy(async () => {
    if (requester && requester.workspaceId !== status.workspace.id) {
      await lock(workspaceLockName(requester.workspaceId), async (held) => {
        try {
          const { state: source } = await guardScope({ client, held, ...requester, config });
          if (confirmation && source.scope?.kind !== requester.kind) throw new ScopeGuardError('Requester scope kind changed');
        } catch (error) {
          if (!(error instanceof ScopeGuardError)) throw error;
          throw new AssignRefused(`Requester ${requester.agentId} in scope ${requester.scopeId} cannot assign target scope ${status.repo}: ${error.message}. Retry from the active steer of ${requester.scopeId}.`, { cause: error });
        }
        await lock(workspaceLockName(status.workspace.id), write);
      });
    } else {
      await lock(workspaceLockName(status.workspace.id), write);
    }
  });
  result.applied = true;
  if (!confirmation && send) await deliver();
  return result;
}
