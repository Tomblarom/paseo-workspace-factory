// Controlled apply. The dry-run stores the complete plan; apply executes only
// operations of that stored, hash-confirmed plan. Rediscovery after each step is an
// observation: the next pending operation must match the authorized one exactly
// (after resolving symbolic references from verified results of this plan), and the
// authorized operation, not the rediscovered one, is what runs. Progress is stored
// so an interrupted run resumes the same plan.
import { mkdirSync, writeFileSync, linkSync, unlinkSync, readFileSync, renameSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { withLock, workspaceLockName } from './lock.mjs';
import { adoptionCheckpointHash, enrollmentAdoptionProblem, enrollmentHolder, enrollmentRole, enrollmentRuntime, enrollmentState, enrollmentTabs, enrollmentTabSnapshot, planHash, WORKSPACE_REGISTRATION } from './planner.mjs';
import { checkedCreationReceipt, confirmCreationReceipt, lookupCreation, verifySteerPlacement } from './steer-create.mjs';
import { CHECKPOINT_KEY, LABEL, METADATA_KEY, WORKER_CREATOR_KEY, parentOf, readPaseoAgents } from './paseo.mjs';
import { sameScopeId, validScope } from './scope.mjs';
import { activeMarker, isWorktreeWorkspace, markSteerTitle, steerTitleSlot } from './discovery.mjs';
import { scopeHolder } from './scope-guard.mjs';
import { accountCatalogAllows, routeTuple } from '../../shared/quota-engine.mjs';
import { accountExhausted, familyAccounts, profileFamily } from './quota.mjs';
import { ACCOUNT_METADATA_KEY, resolveFactoryLabels } from './zerosub.mjs';
import { isAdvisorSlot, isAdvisorSteer, providerIsSensitive } from './config.mjs';

export class ApplyRefused extends Error {}
class NotAuthorized extends Error {}
class RecoveryRefused extends Error {}

// K13: only agent creates are reconciled (enrollment creates steers in an
// existing workspace). Workspace provisioning kinds are retired below.
const CREATE_KINDS = { 'paseo.agent.create': 'agent' };

// Operation kinds retired by K13 (bulk provisioning). Old stored plans
// containing them are refused with a clear message instead of crashing.
const RETIRED_KINDS = new Set([
  'github.fork', 'paseo.clone', 'git.remote.add', 'paseo.project.add',
  'paseo.workspace.create', 'paseo.workspace.retitle', 'paseo.project.rename',
]);

function refuse(key, why) {
  throw new RecoveryRefused(`Recovery stopped: ${key} was attempted without a stored result and ${why}. Check manually and run a new dry-run.`);
}

async function readReceipt(op, lookupReceipt) {
  return lookupCreation(lookupReceipt, CREATE_KINDS[op.kind], op.params.idempotencyKey, (message) => refuse(op.key, message));
}

function completedId(op, receipt) {
  const fail = (message) => refuse(op.key, message);
  return checkedCreationReceipt(receipt, op.params.idempotencyKey, fail);
}

/**
 * Reconciles one authorized agent-create operation that was attempted but has
 * no stored result (lost response, process death). Identity comes only from
 * the daemon receipt of the authorized idempotency key:
 * - no receipt: the request never reached the daemon (it persists the receipt before
 *   creating anything). A fresh execution is allowed only while discovery still lists
 *   the operation as pending and nothing it would create is observed; otherwise stop.
 * - completed receipt: the identical authorized request is re-sent (same key and
 *   request: the daemon returns the existing object, creates nothing) and must return
 *   the receipt's id; observed objects must match it.
 * - outcomeUnknown, failed, ambiguous or contradicting receipt: stop, nothing re-sent.
 * @returns { result } to record, or { retry: true } to allow one normal execution
 */
async function reconcileAttempt({ op, pending, observed = {}, authorization, lookupReceipt, execute, config }) {
  const receipt = await readReceipt(op, lookupReceipt);
  const seen = observed.steers?.[op.params.labels?.[LABEL.slot]];
  if (!receipt) {
    if (!pending) refuse(op.key, 'the daemon has no receipt although discovery no longer lists it as pending, so whatever exists was not created by this plan');
    if (seen) refuse(op.key, `the daemon has no receipt but ${seen} is observed`);
    return { retry: true };
  }
  const id = completedId(op, receipt);
  if (seen && seen !== id) refuse(op.key, `its receipt names ${id} but ${seen} is observed`);
  const { confirmed } = await confirmCreationReceipt(execute, op, config, id, (message) => refuse(op.key, message), {
    idOf: (result) => result?.agentId,
  });
  return { result: { ...confirmed, recovered: true, via: 'receipt' } };
}

const authorizationFs = { mkdirSync, writeFileSync, linkSync, unlinkSync, readFileSync };

/**
 * Stores an authorization without ever replacing one: a new file is linked into
 * place atomically (link fails if the name exists). An existing authorization with
 * the same hash is kept unchanged (original createdAt) after a consistency check;
 * a damaged or different one aborts.
 */
export function storeAuthorization(dir, authorization, config, fs = authorizationFs) {
  return storeImmutableAuthorization(dir, authorization, (existing) =>
    // Retired K13 options (allowFork, retitle, renameProject) are ignored:
    // old authorizations may carry them, new ones never do.
    existing?.hash === authorization.hash
      && planHash(existing.plans ?? [], config) === authorization.hash
      && isDeepStrictEqual(existing.entries, authorization.entries)
      && isDeepStrictEqual(existing.adopt, authorization.adopt)
      && isDeepStrictEqual(existing.slots ?? null, authorization.slots ?? null)
      && isDeepStrictEqual(existing.adoptWorker ?? {}, authorization.adoptWorker ?? {})
      && (existing.detach ?? false) === (authorization.detach ?? false)
      && (existing.sourceCheckpoint ?? null) === (authorization.sourceCheckpoint ?? null)
      && Number.isFinite(Date.parse(existing.createdAt)), fs);
}

export function storeImmutableAuthorization(dir, authorization, matches, fs = authorizationFs) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = join(dir, `${authorization.hash}.json`);
  const temporary = join(dir, `.${authorization.hash}.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(temporary, `${JSON.stringify(authorization, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  try {
    fs.linkSync(temporary, target);
    return { status: 'created', authorization, file: target };
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    let existing;
    try {
      existing = JSON.parse(fs.readFileSync(target, 'utf8'));
    } catch (parseError) {
      throw new ApplyRefused(`Stored authorization ${target} is unreadable (${parseError.message}); not replacing it`);
    }
    if (!matches(existing)) throw new ApplyRefused(`Stored authorization ${target} differs from this dry-run or is damaged; not replacing it`);
    return { status: 'kept', authorization: existing, file: target };
  } finally {
    fs.unlinkSync(temporary);
  }
}

/** Progress file written atomically (temporary file + rename). */
export function fileProgress(path) {
  return {
    load: () => {
      try {
        return JSON.parse(readFileSync(path, 'utf8'));
      } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw new ApplyRefused(`Progress file ${path} is unreadable (${error.message})`);
      }
    },
    save: (state) => {
      const temporary = `${path}.${process.pid}.tmp`;
      writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
      renameSync(temporary, path);
    },
  };
}

/** One factory apply at a time on this host (global flock, see lock.mjs). */
const APPLY_LOCK = 'factory-apply';
export function withApplyLock(fn, options) {
  return withLock(APPLY_LOCK, fn, options);
}

/** Everything apply may later do, frozen at dry-run time. */
export function createAuthorization(plans, config, { entries, adopt = {}, slots, adoptWorker = {}, detach = false, sourceCheckpoint, creationId, accountId, profile } = {}) {
  if (plans[0]?.enrollment === WORKSPACE_REGISTRATION) {
    // Replay the tabs actually proposed in the confirmation. Newly titled tabs
    // must never silently join a plan that is already authorized.
    adopt = { '*': Object.fromEntries(plans[0].ops.filter(({ kind }) => kind === 'paseo.agent.adopt')
      .map(({ params }) => [params.labels[LABEL.slot], params.agentId])) };
  }
  return { version: 1, hash: planHash(plans, config), createdAt: new Date().toISOString(), entries, adopt, adoptWorker, detach, ...(sourceCheckpoint ? { sourceCheckpoint } : {}), ...(slots !== undefined ? { slots } : {}), ...(creationId ? { creationId } : {}), ...(accountId ? { accountId } : {}), ...(profile ? { profile } : {}), plans: structuredClone(plans) };
}

function authorizedOps(plan) {
  const map = new Map();
  for (const op of plan.ops) {
    map.set(op.key, op);
    for (const implied of op.implies ?? []) map.set(implied.key, implied);
  }
  return map;
}

/** Resolves symbolic references only from verified results of this plan's own operations. */
function resolveAuthorized(op, results) {
  const params = structuredClone(op.params);
  const initial = op.kind === 'paseo.workspace.metadata' ? params.metadata?.[METADATA_KEY] : null;
  const resolveHolder = (value) => {
    if (typeof value?.ref !== 'string') return value;
    const holderId = results[value.ref]?.agentId;
    if (typeof holderId !== 'string' || !holderId) throw new NotAuthorized(`${op.key}: initial holder was not verified by this plan`);
    return holderId;
  };
  if (initial?.activeAgentId) initial.activeAgentId = resolveHolder(initial.activeAgentId);
  if (params.enrollmentGuard) {
    const guard = params.enrollmentGuard;
    guard.activeHolderId = resolveHolder(guard.activeHolderId);
    if (op.kind === 'paseo.agent.worker') {
      guard.ownerHolderId = resolveHolder(guard.ownerHolderId);
      guard.expectedState.persistedHolderId = resolveHolder(guard.expectedState.persistedHolderId);
    }
  }
  return { key: op.key, kind: op.kind, params };
}

/** Effect-relevant comparison; the idempotency key is derived and stays the authorized one. */
function authorizationMismatch(observed, authorized) {
  if (observed.kind !== authorized.kind) return [`kind ${observed.kind} instead of ${authorized.kind}`];
  const strip = ({ idempotencyKey, ...rest }) => {
    if (observed.kind !== 'paseo.agent.create' || !rest.metadata) return rest;
    const { [ACCOUNT_METADATA_KEY]: ignored, ...other } = rest.metadata;
    if (Object.keys(other).length) return { ...rest, metadata: other };
    const { metadata, ...withoutMetadata } = rest;
    return withoutMetadata;
  };
  const a = strip(observed.params ?? {});
  const b = strip(authorized.params ?? {});
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => !isDeepStrictEqual(a[k], b[k])).map((k) => `${k} differs`);
}

function observationHash(plans, config) {
  const copy = structuredClone(plans);
  const stripPin = (op) => {
    if (op.kind === 'paseo.agent.create' && op.params?.metadata) {
      delete op.params.metadata[ACCOUNT_METADATA_KEY];
      if (!Object.keys(op.params.metadata).length) delete op.params.metadata;
    }
    for (const implied of op.implies ?? []) stripPin(implied);
  };
  for (const plan of copy) for (const op of plan.ops ?? []) stripPin(op);
  return planHash(copy, config);
}

export function memoryProgress(initial = null) {
  let state = initial;
  return { load: () => structuredClone(state), save: (next) => { state = structuredClone(next); } };
}

/**
 * @param authorization stored dry-run plan (createAuthorization)
 * @param runPlans      async (entries, options) => fresh plans (observation only)
 * @param execute       async (op, config) => verified result
 * @param progress      { load(), save(state) } persisted per authorization
 * @param guard         called right before every daemon/git call and progress write
 *                      (the caller passes the apply lock's inode check)
 */
export async function applyPlans({ authorization, config, confirm, runPlans, execute, lookupReceipt, progress = memoryProgress(), journal = () => {}, guard = () => {}, maxStepsPerRepo }) {
  if (!authorization) throw new ApplyRefused('No stored plan; run plan first and confirm its hash');
  if (!confirm || confirm !== authorization.hash) throw new ApplyRefused(`Apply needs --confirm ${authorization.hash} (hash of the stored dry-run)`);
  if (!Array.isArray(authorization.plans) || !Array.isArray(authorization.entries)) throw new ApplyRefused('Stored plan is damaged (not a plan file); run a new dry-run');
  // Old multi-entry authorizations predate K13 (single-workspace enrollment).
  if (authorization.entries.length !== 1 || authorization.plans.length !== 1) {
    throw new ApplyRefused(`Stored plan covers ${authorization.plans.length} entries; plans are single-workspace since K13 — run a new plan for one existing workspace`);
  }
  for (const op of authorization.plans.flatMap((p) => [...(p.ops ?? []), ...((p.ops ?? []).flatMap((o) => o.implies ?? []))])) {
    if (RETIRED_KINDS.has(op?.kind)) {
      throw new ApplyRefused(`Stored plan uses retired operation ${op.key} (${op.kind}); bulk provisioning was removed — run a new plan for one existing workspace`);
    }
  }
  const enrollment = authorization.plans[0]?.enrollment;
  if (enrollment !== 'live-v2' && enrollment !== WORKSPACE_REGISTRATION) {
    throw new ApplyRefused('Stored plan uses a retired or unsupported enrollment version; run a new dry-run for one existing workspace');
  }
  if (planHash(authorization.plans, config) !== authorization.hash) throw new ApplyRefused('Stored plan does not match the current config or was altered; run a new dry-run');
  const options = { adopt: authorization.adopt, adoptWorker: authorization.adoptWorker ?? {}, detach: authorization.detach ?? false, ...(authorization.slots !== undefined ? { slots: authorization.slots } : {}) };
  // Replan stored authorizations with the enrollment rules used to confirm them.
  if (authorization.creationId) options.creationId = authorization.creationId;
  if (authorization.accountId) options.accountId = authorization.accountId;
  if (authorization.profile) options.profile = authorization.profile;
  if (authorization.sourceCheckpoint) options.sourceCheckpoint = authorization.sourceCheckpoint;
  if (enrollment === WORKSPACE_REGISTRATION) options.enrollmentVersion = enrollment;
  const state = progress.load() ?? { hash: authorization.hash, started: false, results: {} };
  if (state.hash !== authorization.hash) throw new ApplyRefused('Progress belongs to a different plan');
  if (!state.started) {
    const fresh = await runPlans(authorization.entries, options);
    if (observationHash(fresh, config) !== observationHash(authorization.plans, config)) throw new ApplyRefused('State changed since the dry-run (fresh plan hash differs); run a new dry-run');
    state.started = true; // from here on, a rerun resumes this plan even if nothing was recorded yet
    guard();
    progress.save(state);
  }

  const report = [];
  for (const [index, plan] of authorization.plans.entries()) {
    const results = (state.results[plan.repo] ??= {});
    const outcome = { repo: plan.repo, executed: [], status: plan.status, error: null };
    report.push(outcome);
    if (plan.status !== 'pending') continue;
    const allowed = authorizedOps(plan);
    const stepLimit = maxStepsPerRepo ?? (enrollment === WORKSPACE_REGISTRATION ? allowed.size + 1 : 20);
    const creates = [...allowed.values()].filter((op) => CREATE_KINDS[op.kind] && op.params?.idempotencyKey);
    const retryAllowed = new Set();
    try {
      for (let step = 0; ; step += 1) {
        if (step >= stepLimit) throw new Error('Too many steps; aborting to avoid a loop');
        const [current] = await runPlans([authorization.entries[index]], options);
        if (current.repo !== plan.repo) throw new NotAuthorized(`Repository identity changed: ${current.repo} instead of ${plan.repo}`);
        if (current.conflicts.length) throw new Error(`Conflict appeared during apply: ${current.conflicts.map((c) => c.reason).join('; ')}`);
        const pendingKeys = new Set(current.ops.map((o) => o.key));

        // Before anything else, whatever the next observed operation is (or if none is
        // left): every attempted create without a stored result is reconciled first.
        for (const createOp of creates) {
          const tag = `${plan.repo}#${createOp.key}`;
          if (results[createOp.key] || !(state.attempted ?? []).includes(tag) || retryAllowed.has(tag)) continue;
          guard();
          const reconciled = await reconcileAttempt({
            op: resolveAuthorized(createOp, results), pending: pendingKeys.has(createOp.key), observed: current.observed ?? {},
            authorization, lookupReceipt, execute, config,
          });
          if (reconciled.retry) {
            retryAllowed.add(tag);
            journal({ event: 'retry-allowed', repo: plan.repo, key: createOp.key, reason: 'no receipt; request never reached the daemon' });
          } else {
            results[createOp.key] = reconciled.result;
            guard();
            progress.save(state);
            journal({ event: 'recovered', repo: plan.repo, key: createOp.key, output: reconciled.result });
          }
        }

        const observed = current.ops[0];
        if (!observed) {
          outcome.status = 'complete';
          break;
        }
        const authorizedOp = allowed.get(observed.key);
        if (!authorizedOp) throw new NotAuthorized(`Operation ${observed.key} is not part of the confirmed plan`);
        if (results[observed.key]) throw new Error(`Operation ${observed.key} is still pending after it ran; state did not converge`);
        const tag = `${plan.repo}#${observed.key}`;
        // Creates are only repeated after receipt reconciliation; other executors re-check
        // their preconditions (target absent, remote absent, metadata absent, unlabelled).
        if (CREATE_KINDS[authorizedOp.kind] && (state.attempted ?? []).includes(tag) && !retryAllowed.has(tag)) {
          throw new RecoveryRefused(`Operation ${observed.key} was attempted before without a stored result; refusing to repeat it unverified`);
        }
        const op = resolveAuthorized(authorizedOp, results);
        const mismatch = authorizationMismatch(observed, op);
        if (mismatch.length) throw new NotAuthorized(`Operation ${observed.key} no longer matches the confirmed plan (${mismatch.join(', ')}); run a new dry-run`);
        guard();
        journal({ event: 'start', repo: plan.repo, key: op.key, kind: op.kind, params: op.params });
        state.attempted = [...new Set([...(state.attempted ?? []), tag])];
        progress.save(state); // recorded before the call: recovery may only adopt what this plan requested
        retryAllowed.delete(tag);
        const output = await execute(op, config);
        results[op.key] = output ?? {};
        guard();
        progress.save(state);
        outcome.executed.push({ key: op.key, kind: op.kind, output });
        journal({ event: 'done', repo: plan.repo, key: op.key, output });
      }
    } catch (error) {
      outcome.status = 'failed';
      outcome.error = error.message;
      try {
        journal({ event: 'failed', repo: plan.repo, error: error.message }); // the journal checks the lock itself
      } catch (journalError) {
        outcome.error += ` (journal not written: ${journalError.message})`;
      }
    }
  }
  return { hash: authorization.hash, report };
}

/** Real executors. Every write is guarded by a fresh precondition and verified afterwards. */
export function createExecutors({ client, paseoCli, getZerosub = /** @type {(() => Promise<any>) | null} */ (null), lookupReceipt = /** @type {((kind: string, key: string) => Promise<any>) | null} */ (null), lock = withLock, beforeSteerCreate = null }) {
  function verifyWorktree(workspace, workspaceId, expectation) {
    if (!expectation) return;
    if (!isWorktreeWorkspace(workspace)) throw new Error(`Workspace ${workspaceId} is no longer a worktree workspace; run a new dry-run`);
    if (resolve(workspace.workspaceDirectory ?? '') !== resolve(expectation.directory ?? '')) {
      throw new Error(`Workspace ${workspaceId} moved from ${expectation.directory} to ${workspace.workspaceDirectory}; run a new dry-run`);
    }
  }
  async function readEnrollment(guard) {
    const [workspace, agents] = await Promise.all([client.workspaces.ref(guard.workspaceId).refresh(), readPaseoAgents(client)]);
    verifyWorktree(workspace, guard.workspaceId, guard.expectWorktree);
    const state = workspace?.metadata?.[METADATA_KEY];
    if (!workspace || workspace.archivedAt || (state && (state.main !== true)) || !isDeepStrictEqual(enrollmentState(state), guard.expectedState)) {
      throw new Error('Scope state changed since enrollment preview; run a new dry-run');
    }
    return { agents, tabs: enrollmentTabs(agents, guard.workspaceId, guard.scopeId, guard.aliases) };
  }
  function verifyEnrollmentAuthority(guard, tabs, config) {
    const active = enrollmentHolder(tabs, guard.activeSlot, config, guard.repoPublic);
    if (!active || active.id !== guard.activeHolderId) throw new Error('Active holder changed since enrollment preview; run a new dry-run');
  }
  async function checkEnrollmentCandidate(guard, agent, config) {
    const { agents, tabs } = await readEnrollment(guard);
    const current = agents.find((item) => item.id === agent.id);
    const problem = enrollmentAdoptionProblem({ ...guard, agent: current, agents, tabs, config });
    if (problem) throw new Error(`Cannot adopt ${agent.id}: ${problem}`);
    if (guard.sourceLabels && !isDeepStrictEqual(guard.sourceLabels, [current.labels?.[LABEL.scope] ?? null, current.labels?.[LABEL.repo] ?? null])) {
      throw new Error('Candidate source scope changed since enrollment preview; run a new dry-run');
    }
    if (guard.activeHolderId !== agent.id) verifyEnrollmentAuthority(guard, tabs, config);
    if (parentOf(current) !== parentOf(agent) || !isDeepStrictEqual(enrollmentRuntime(current), guard.runtime) ||
        enrollmentRole(config, current) !== guard.role) {
      throw new Error('Candidate runtime or role changed since enrollment preview; run a new dry-run');
    }
  }
  async function creationMetadata(workspaceId, agentConfig, metadata, idempotencyKey, config, { steerRole = null, recorded = false, targetAccountId = null, requireEmptyWorkspace = false, expectWorktree = null, registrationGuard = null } = {}) {
    // Legacy plans could carry an automatic account hint as a ZeroSub user pin.
    const { [ACCOUNT_METADATA_KEY]: _legacyPin, ...otherMetadata } = metadata ?? {};
    if (lookupReceipt && idempotencyKey) {
      const receipt = await lookupReceipt('agent', idempotencyKey);
      if (receipt) {
        if (receipt.phase !== 'completed' || receipt.outcomeUnknown || !receipt.agentId) {
          throw new Error('Creation receipt is incomplete or uncertain; refusing to repeat the request');
        }
        if (recorded) return metadata ?? null;
        // A completed request must replay its original bytes on old installs.
        const reservationKey = `${METADATA_KEY}.creation-pin.${createHash('sha256').update(idempotencyKey).digest('hex')}`;
        const reservation = (await client.workspaces.ref(workspaceId).refresh())?.metadata?.[reservationKey];
        if (reservation?.key === idempotencyKey) return reservation.metadata;
        const existing = receipt.agent ?? (await client.agents.ref(receipt.agentId).refresh())?.agent;
        if (!existing) throw new Error('Cannot read the existing agent to confirm its creation request');
        const originalRole = existing.metadata?.[LABEL.steerRole];
        if (originalRole != null) {
          if (steerRole && originalRole !== steerRole) throw new Error('Existing steer creation receipt has a different role');
          otherMetadata[LABEL.steerRole] = originalRole;
        }
        if (existing.metadata?.[ACCOUNT_METADATA_KEY]) otherMetadata[ACCOUNT_METADATA_KEY] = existing.metadata[ACCOUNT_METADATA_KEY];
        if (existing.metadata?.[WORKER_CREATOR_KEY]) otherMetadata[WORKER_CREATOR_KEY] = existing.metadata[WORKER_CREATOR_KEY];
        else delete otherMetadata[WORKER_CREATOR_KEY];
        return Object.keys(otherMetadata).length ? otherMetadata : null;
      }
    }
    const state = getZerosub ? await Promise.resolve().then(getZerosub).catch(() => null) : null;
    const spec = agentConfig?.provider ?? '';
    const slash = spec.indexOf('/');
    const provider = slash < 0 ? spec : spec.slice(0, slash);
    const model = slash < 0 ? null : spec.slice(slash + 1);
    const family = profileFamily({ provider });
    const accounts = familyAccounts(state, family);
    if (targetAccountId) {
      const account = accounts.find(({ id }) => id === targetAccountId);
      const tuple = routeTuple(provider, model, targetAccountId);
      if (!account || accountExhausted(account, { model, exhaustedPct: config?.quota?.exhaustedPct })) {
        throw new Error(`ZeroSub account ${targetAccountId} is unavailable or exhausted ${tuple}`);
      }
      if (!accountCatalogAllows(account, model)) throw new Error(`ZeroSub model unavailable ${tuple}`);
      otherMetadata[ACCOUNT_METADATA_KEY] = targetAccountId;
    } else if (accounts.length) {
      const eligible = accounts.filter((account) => accountCatalogAllows(account, model));
      if (!eligible.length) {
        throw new Error(`ZeroSub model unavailable ${routeTuple(provider, model, accounts.map(({ id }) => id).join(', '))}`);
      }
      if (eligible.every((account) => accountExhausted(account, { model, exhaustedPct: config?.quota?.exhaustedPct }))) {
        throw new Error(`All ${family} accounts are exhausted for ${model ?? 'this model'}; retry after quota becomes available`);
      }
    }
    if (registrationGuard) {
      const { scopeId, aliases, repoPublic, tabs: approvedTabs } = registrationGuard;
      if (providerIsSensitive(config, provider) && repoPublic !== true) throw new Error('The selected provider requires a public workspace');
      const { tabs } = await readEnrollment({ workspaceId, expectWorktree, scopeId, aliases, expectedState: null });
      if (!isDeepStrictEqual(enrollmentTabSnapshot(tabs, config), approvedTabs)) {
        throw new Error('Steer tabs changed since enrollment preview; run a new dry-run');
      }
    } else if (requireEmptyWorkspace) {
      const [workspace, agents] = await Promise.all([client.workspaces.ref(workspaceId).refresh(), readPaseoAgents(client)]);
      verifyWorktree(workspace, workspaceId, expectWorktree);
      if (!workspace || workspace.metadata?.[METADATA_KEY] || agents.some((agent) => agent.workspaceId === workspaceId && !agent.archivedAt)) {
        throw new Error('Initial workspace is no longer empty; run a new dry-run');
      }
    }
    if (steerRole) otherMetadata[LABEL.steerRole] = steerRole;
    return Object.keys(otherMetadata).length ? otherMetadata : null;
  }
  const handlers = {
    async 'paseo.workspace.metadata'(op, config) {
      const handle = client.workspaces.ref(op.params.workspaceId);
      const initial = op.params.metadata[METADATA_KEY];
      let activeHolder = null;
      const enroll = async (held) => {
        const before = await handle.refresh();
        if (before?.metadata?.[METADATA_KEY]) throw new Error(`Workspace ${op.params.workspaceId} already carries factory metadata`);
        verifyWorktree(before, op.params.workspaceId, op.params.expectWorktree);
        if (op.params.holderScopeId) {
          const agents = await readPaseoAgents(client);
          const holder = op.params.liveHolder
            ? enrollmentHolder(enrollmentTabs(agents, op.params.workspaceId, op.params.holderScopeId), initial.activeSteer, config, op.params.repoPublic)
            : scopeHolder({ agents, workspaceId: op.params.workspaceId, scopeId: op.params.holderScopeId, slot: initial.activeSteer });
          const rival = !op.params.liveHolder && agents.some((agent) => agent.id !== holder.id && !agent.archivedAt && !agent.labels?.[LABEL.role] &&
            agent.workspaceId === op.params.workspaceId && steerTitleSlot(agent.title) === initial.activeSteer);
          if (rival || !holder || holder.id !== initial.activeAgentId || holder.background === true ||
              (!op.params.liveHolder && isAdvisorSteer(config, holder.labels, holder.metadata)) || !holder.provider ||
              (op.params.holderRuntime && !isDeepStrictEqual(enrollmentRuntime(holder), op.params.holderRuntime)) ||
              (providerIsSensitive(config, holder.provider) && op.params.repoPublic !== true)) {
            throw new Error('Initial coordinating holder changed; run a new dry-run');
          }
          activeHolder = holder;
        }
        held?.verify();
        await handle.setMetadata(op.params.metadata);
        const after = (await handle.refresh())?.metadata?.[METADATA_KEY];
        if (after?.main !== true || (initial.activeAgentId && !isDeepStrictEqual(after, initial))) throw new Error('Workspace metadata not verifiable');
        return { workspaceId: op.params.workspaceId };
      };
      const result = await (op.params.holderScopeId ? lock(workspaceLockName(op.params.workspaceId), enroll) : enroll());
      const marker = activeMarker(config);
      if (paseoCli && marker && initial?.activeSteer && (activeHolder?.id || initial.activeAgentId)) {
        const id = activeHolder?.id ?? initial.activeAgentId;
        const currentTitle = activeHolder?.title ?? (await client.agents.ref(id).refresh().catch(() => null))?.agent?.title ?? `Steer ${initial.activeSteer}`;
        const want = markSteerTitle(currentTitle, marker);
        if (currentTitle.trim() !== want) {
          try {
            paseoCli(['agent', 'update', id, '--name', want]);
          } catch (error) {
            result.renameError = error.message;
          }
        }
      }
      return result;
    },

    async 'paseo.workspace.scope'(op) {
      const { workspaceId, scope } = op.params;
      if (!validScope(scope)) throw new Error('paseo.workspace.scope needs a valid scope { id, kind, locator? }');
      return withLock(workspaceLockName(workspaceId), async (held) => {
        const handle = client.workspaces.ref(workspaceId);
        const before = (await handle.refresh())?.metadata ?? {};
        const base = { ...(before[METADATA_KEY] ?? {}) };
        if (base.main !== true) throw new Error(`Workspace ${workspaceId} carries no factory main metadata`);
        if (validScope(base.scope)) throw new Error(`Workspace ${workspaceId} already carries scope ${JSON.stringify(base.scope.id)}`);
        held.verify();
        await handle.setMetadata({ [METADATA_KEY]: { ...base, scope: structuredClone(scope) } });
        const after = (await handle.refresh())?.metadata?.[METADATA_KEY] ?? {};
        if (!isDeepStrictEqual(after.scope, scope)) throw new Error(`Workspace ${workspaceId} scope not verifiable after write`);
        for (const [key, value] of Object.entries(base)) {
          if (key !== 'scope' && !isDeepStrictEqual(after[key], value)) throw new Error(`Workspace ${workspaceId} metadata field ${key} changed by the scope top-up`);
        }
        return { workspaceId, scope: scope.id };
      });
    },

    async 'paseo.workspace.checkpoint.adopt'(op) {
      const { workspaceId, scopeId, agentId, slot, sourceId, sourceHash, sourceScope } = op.params;
      return lock(workspaceLockName(workspaceId), async (held) => {
        const handle = client.workspaces.ref(workspaceId);
        const [destination, source, agentSnapshot] = await Promise.all([
          handle.refresh(), client.workspaces.ref(sourceId).refresh(), client.agents.ref(agentId).refresh(),
        ]);
        const state = destination?.metadata?.[METADATA_KEY];
        const agent = agentSnapshot?.agent;
        const checkpoint = source?.metadata?.[CHECKPOINT_KEY];
        if (!destination || destination.archivedAt || state?.main !== true ||
            (state.scope?.id && !sameScopeId(state.scope.id, scopeId)) ||
            destination?.metadata?.[CHECKPOINT_KEY] != null || !agent || agent.archivedAt ||
            agent.workspaceId !== workspaceId || parentOf(agent) || agent.labels?.[LABEL.role] !== 'steer' ||
            agent.labels?.[LABEL.slot] !== slot || !sameScopeId(agent.labels?.[LABEL.scope], scopeId)) {
          throw new Error('Destination scope or adopted steer changed since the preview');
        }
        if (!source || source.archivedAt || (source.metadata?.[METADATA_KEY]?.scope?.id &&
            !sameScopeId(source.metadata[METADATA_KEY].scope.id, sourceScope)) || adoptionCheckpointHash(checkpoint) !== sourceHash) {
          throw new Error('Source checkpoint changed since the preview');
        }
        const copied = { ...checkpoint, interrupted: null, adoptedFrom: { workspaceId: sourceId, scopeId: sourceScope, agentId } };
        held.verify();
        await handle.setMetadata({ [CHECKPOINT_KEY]: copied });
        if (!isDeepStrictEqual((await handle.refresh())?.metadata?.[CHECKPOINT_KEY], copied)) {
          throw new Error('Copied checkpoint not verifiable');
        }
        return { workspaceId, sourceId };
      });
    },

    async 'agent.detach'(op, config) {
      const { agentId, parent, enrollmentGuard } = op.params;
      const detach = async (held) => {
        const handle = client.agents.ref(agentId);
        const before = (await handle.refresh())?.agent;
        if (!before || before.archivedAt) throw new Error(`Agent ${agentId} is missing or archived`);
        const current = parentOf(before);
        if (!current) throw new Error(`Agent ${agentId} has no parent; nothing to detach`);
        if (parent !== undefined && current !== parent) throw new Error(`Agent ${agentId} parent is ${current}, expected ${parent}`);
        if (enrollmentGuard) await checkEnrollmentCandidate(enrollmentGuard, before, config);
        held?.verify();
        await handle.detach();
        const after = (await handle.refresh())?.agent;
        if (parentOf(after)) throw new Error(`Agent ${agentId} still has parent ${parentOf(after)} after detach`);
        return { agentId, detachedFrom: current };
      };
      return enrollmentGuard ? lock(workspaceLockName(enrollmentGuard.workspaceId), detach) : detach();
    },

    async 'paseo.agent.worker'(op, config) {
      const { agentId, workspaceId, labels, enrollmentGuard } = op.params;
      const adopt = async (held) => {
        const handle = client.agents.ref(agentId);
        const before = (await handle.refresh())?.agent;
        verifySteerPlacement(before, { workspaceId });
        if (before.labels?.[LABEL.role]) throw new Error(`Agent ${before.id} is already labelled ${before.labels[LABEL.role]}`);
        if (enrollmentGuard) {
          const { agents, tabs } = await readEnrollment(enrollmentGuard);
          verifyEnrollmentAuthority(enrollmentGuard, tabs, config);
          const holder = enrollmentHolder(tabs, labels[LABEL.owner], config, enrollmentGuard.repoPublic);
          if (!holder || holder.id !== enrollmentGuard.ownerHolderId) throw new Error('Worker owner changed since enrollment preview; run a new dry-run');
          const current = agents.find((agent) => agent.id === agentId);
          verifySteerPlacement(current, { workspaceId });
          if (resolveFactoryLabels(current, agents)?.[LABEL.role] || current.labels?.[LABEL.role] || current.labels?.[LABEL.scope] ||
              current.labels?.[LABEL.repo] || steerTitleSlot(current.title)) {
            throw new Error(`Agent ${before.id} has steer or scope membership`);
          }
        }
        held?.verify();
        const labelArg = Object.entries(labels).map(([k, v]) => `${k}=${v}`).join(',');
        paseoCli(['agent', 'update', before.id, '--label', labelArg]);
        const after = (await handle.refresh())?.agent;
        verifySteerPlacement(after, { workspaceId, labels });
        return { agentId: after.id };
      };
      return enrollmentGuard ? lock(workspaceLockName(enrollmentGuard.workspaceId), adopt) : adopt();
    },

    async 'scope.convert'(op) {
      const { workspaceId, scope } = op.params;
      if (!validScope(scope) || scope.kind !== 'hub') throw new Error('scope.convert needs a hub scope { id, kind: "hub", locator? }');
      const handle = client.workspaces.ref(workspaceId);
      const before = (await handle.refresh())?.metadata ?? {};
      const base = { ...(before[METADATA_KEY] ?? {}) };
      if (base.main !== true) throw new Error(`Workspace ${workspaceId} carries no factory main metadata`);
      if (validScope(base.scope) && base.scope.kind !== 'hub' && base.scope.kind !== 'dir') {
        throw new Error(`Workspace ${workspaceId} carries a ${base.scope.kind} scope; only dir scopes convert to hub`);
      }
      await handle.setMetadata({ [METADATA_KEY]: { ...base, scope: structuredClone(scope) } });
      const after = (await handle.refresh())?.metadata?.[METADATA_KEY] ?? {};
      if (!isDeepStrictEqual(after.scope, scope)) throw new Error(`Workspace ${workspaceId} scope not verifiable after write`);
      for (const [key, value] of Object.entries(base)) {
        if (key !== 'scope' && !isDeepStrictEqual(after[key], value)) throw new Error(`Workspace ${workspaceId} metadata field ${key} changed by the conversion`);
      }
      return { workspaceId, scope: scope.id, convertedFrom: base.scope?.id ?? null };
    },

    async 'scope.domain'(op) {
      const { workspaceId, domain, epoch } = op.params;
      if (!workspaceId || !Number.isInteger(epoch) || (domain !== null && (typeof domain !== 'string' || !domain))) {
        throw new Error('scope.domain needs workspaceId, domain (or null to clear) and the planned epoch');
      }
      return withLock(workspaceLockName(workspaceId), async (held) => {
        const handle = client.workspaces.ref(workspaceId);
        const workspace = await handle.refresh();
        const meta = workspace?.metadata?.[METADATA_KEY];
        if (!meta || workspace.archivedAt || typeof meta !== 'object') throw new Error(`Workspace ${workspaceId} has no factory state; refusing to set the domain`);
        if (meta.epoch !== epoch) throw new Error(`Scope state changed (expected epoch ${epoch}, found ${meta.epoch}); replan`);
        if (!validScope(meta.scope)) throw new Error(`Workspace ${workspaceId} has no scope; plan the scope supplement first`);
        const have = typeof meta.scope.domain === 'string' && meta.scope.domain ? meta.scope.domain : null;
        const norm = (v) => (v ? v.toLowerCase() : null);
        if (norm(domain) === norm(have)) return { workspaceId, domain: have, already: true };
        const next = domain ? { ...meta.scope, domain } : (({ domain: _drop, ...rest }) => rest)(meta.scope);
        held.verify();
        await handle.setMetadata({ [METADATA_KEY]: { ...meta, scope: next } });
        const written = (await handle.refresh())?.metadata?.[METADATA_KEY]?.scope;
        if (!isDeepStrictEqual(written, next)) throw new Error(`Workspace ${workspaceId} domain not verifiable after write`);
        return { workspaceId, domain };
      });
    },

    async 'paseo.agent.create'(op, config) {
      const { workspaceId, title, config: agentConfig, labels, idempotencyKey, metadata, clearInheritedParent: clearParent = false } = op.params;
      if (!workspaceId || typeof workspaceId !== 'string') throw new Error('Main workspace is not resolved yet');
      // Deliberately no `parent` and no `prompt`: a top-level steer without a first turn.
      // `clearInheritedParent` (fresh only) detaches a link inherited from the
      // calling agent; plan/apply keeps failing closed with PARENT VIOLATION.
      const slot = labels?.[LABEL.slot];
      const steerRole = op.params.steerRole ?? (config?.steers?.slots?.[slot]
        ? (isAdvisorSlot(config, slot) ? 'advisor' : 'coordinator') : null);
      const liveMetadata = await creationMetadata(workspaceId, agentConfig, metadata, idempotencyKey, config, {
        steerRole, recorded: op.params.recordedCreationMetadata, targetAccountId: op.params.targetAccountId,
        requireEmptyWorkspace: op.params.requireEmptyWorkspace, expectWorktree: op.params.expectWorktree,
        registrationGuard: op.params.registrationGuard,
      });
      await beforeSteerCreate?.(op);
      const handle = await client.workspaces.ref(workspaceId).agents.create({ config: agentConfig, title, labels, idempotencyKey, ...(liveMetadata ? { metadata: liveMetadata } : {}) });
      let agent = (await handle.refresh())?.agent;
      if (clearParent) agent = await detachInheritedParent(handle, agent);
      verifySteerPlacement(agent, { workspaceId, labels, parent: null, accountId: op.params.targetAccountId });
      return { agentId: agent.id, parent: null, accountId: liveMetadata?.[ACCOUNT_METADATA_KEY] ?? null };
    },

    async 'paseo.agent.createWorker'(op, config) {
      const { workspaceId, title, config: agentConfig, labels, parent = null, prompt, idempotencyKey, metadata, clearInheritedParent: clearParent = false } = op.params;
      if (!workspaceId || typeof workspaceId !== 'string') throw new Error('Worker workspace is not resolved yet');
      if (parent !== null && (typeof parent !== 'string' || !parent)) throw new Error('Worker parent must be an agent id or null');
      // A fresh worker starts without a first turn; the brief is delivered
      // afterwards like the steer handoff. The parent is the owning steer
      // taken from the refreshed worker — never the calling agent. A parent
      // expected to be absent is detached when the fresh flag allows it.
      const liveMetadata = await creationMetadata(workspaceId, agentConfig, metadata, idempotencyKey, config, {
        recorded: op.params.recordedCreationMetadata, targetAccountId: op.params.targetAccountId,
      });
      const request = prompt
        ? { title, ...(parent ? { parent } : {}), prompt, labels, config: agentConfig, ...(liveMetadata ? { metadata: liveMetadata } : {}), idempotencyKey }
        : { title, labels, config: agentConfig, idempotencyKey, ...(parent ? { parent } : {}) };
      const handle = await client.workspaces.ref(workspaceId).agents.create(request);
      let agent = (await handle.refresh())?.agent;
      if (!parent && clearParent) agent = await detachInheritedParent(handle, agent);
      verifySteerPlacement(agent, { workspaceId, labels, parent, accountId: op.params.targetAccountId });
      return { agentId: agent.id, parent, accountId: liveMetadata?.[ACCOUNT_METADATA_KEY] ?? null };
    },

    async 'paseo.agent.adopt'(op, config) {
      const guard = op.params.enrollmentGuard;
      const adopt = async (held) => {
        const handle = client.agents.ref(op.params.agentId);
        const before = (await handle.refresh())?.agent;
        if (!before || before.archivedAt) throw new Error(`Agent ${op.params.agentId} is missing or archived`);
        if (parentOf(before)) throw new Error(`Agent ${before.id} has parent ${parentOf(before)}`);
        if (before.labels?.[LABEL.role]) throw new Error(`Agent ${before.id} is already labelled`);
        if (guard) await checkEnrollmentCandidate(guard, before, config);
        if (!guard && providerIsSensitive(config, before.provider) && op.params.repoPublic !== true) {
          throw new Error(`Cannot adopt ${before.id}: ${before.provider} agents require a public repository`);
        }
        const labels = { ...op.params.labels };
        const slot = labels[LABEL.slot];
        if (!guard && labels[LABEL.role] === 'steer' && config?.steers?.slots?.[slot]) {
          labels[LABEL.steerRole] = before.labels?.[LABEL.steerRole] ?? before.metadata?.[LABEL.steerRole] ??
            (isAdvisorSlot(config, slot) ? 'advisor' : 'coordinator');
        }
        held?.verify();
        const labelArg = Object.entries(labels).map(([k, v]) => `${k}=${v}`).join(',');
        paseoCli(['agent', 'update', before.id, '--label', labelArg]);
        const after = (await handle.refresh())?.agent;
        verifySteerPlacement(after, { workspaceId: before.workspaceId, labels, parent: null, ...guard?.runtime });
        return { agentId: after.id };
      };
      return guard ? lock(workspaceLockName(guard.workspaceId), adopt) : adopt();
    },

  };
  return async function execute(op, config) {
    const handler = handlers[op.kind];
    if (!handler) {
      if (RETIRED_KINDS.has(op.kind)) {
        throw new Error(`Operation ${op.key} uses retired kind ${op.kind}; bulk provisioning was removed — run a new plan for one existing workspace`);
      }
      throw new Error(`No executor for ${op.kind}; run a new dry-run`);
    }
    return handler(op, config);
  };
}

/**
 * Clears a parent link the daemon inherited from the calling agent context:
 * steer creates never pass `parent`, so any parent on the fresh snapshot is
 * unintended. Detaches once through the public SDK handle (the same native
 * call the CLI uses) and re-reads. Without a parent the agent is returned
 * unchanged and the caller verifies (verifySteerPlacement refuses a remaining parent).
 */
async function detachInheritedParent(handle, agent) {
  if (!agent || !parentOf(agent)) return agent;
  await handle.detach();
  return (await handle.refresh())?.agent ?? agent;
}
