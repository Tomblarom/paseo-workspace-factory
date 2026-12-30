import test from 'node:test';
import assert from 'node:assert/strict';
import { reconcileSteerAccountMove } from '../plugin/server/core/steer-account-move.mjs';
import { actionEntry, newSteerAction, reconcileSteerSend } from '../plugin/server/core/steer-action.mjs';
import { AGENTS_KEY } from '../plugin/server/core/agent-state.mjs';
import { LABEL, METADATA_KEY } from '../plugin/server/core/paseo.mjs';

const AT = '2026-11-26T17:00:00.000Z';
function fixture(reply = { outcome: 'moved', reason: null, accountId: 'target', retryable: false }) {
  const agent = { id: 'a', title: 'Steer A', workspaceId: 'w', provider: 'claude', model: 'm', status: 'idle',
    persistence: { sessionId: 'conversation' }, labels: { [LABEL.scope]: 'example/repo', [LABEL.role]: 'steer', [LABEL.slot]: 'A' } };
  const action = { ...newSteerAction({ id: 'delivery', epoch: 3, text: 'work' }),
    accountMove: { phase: 'uncertain', attemptedAt: AT, fromAccountId: 'source', accountId: 'target',
      provider: 'claude', model: 'm', sessionId: 'conversation', ...(reply ? { reply } : {}) },
    authority: { scopeId: 'example/repo', agentId: 'a' } };
  const metadata = { [METADATA_KEY]: { epoch: 3, activeSteer: 'A', scope: { id: 'example/repo' } },
    [AGENTS_KEY]: { a: { action, needsResume: { reason: 'limit', at: AT } } } };
  const observation = { agent, zerosub: { accounts: [{ id: 'source', label: 'Source' }, { id: 'target', label: 'Target' }],
    agentAccount: { a: 'source' }, pending: {} }, row: null };
  let sends = 0;
  const workspace = { refresh: async () => ({ metadata: structuredClone(metadata) }),
    setMetadata: async (patch) => Object.assign(metadata, structuredClone(patch)) };
  const client = { workspaces: { ref: () => workspace }, agents: {
    list: async () => ({ entries: [agent], pageInfo: { hasMore: false } }),
    ref: () => ({ send: async () => { sends++; } }),
  } };
  // Serial interprocess-lock equivalent, so concurrent claims see persisted state.
  let tail = Promise.resolve();
  const lock = (_name, fn) => {
    const current = tail.then(() => fn({ verify() {} }));
    tail = current.catch(() => {});
    return current;
  };
  const args = { client, workspaceId: 'w', agentId: 'a', actionId: 'delivery', lock,
    now: () => AT, readObservation: async () => structuredClone(observation),
    validate: async () => true };
  return { args, metadata, agent, observation,
    get sends() { return sends; }, action: () => metadata[AGENTS_KEY].a.action,
    land() { observation.zerosub.agentAccount.a = 'target'; },
    row() { observation.row = { family: 'claude', from: 'Source', to: 'Target', at: AT,
      reason: 'near_limit', outcome: 'switched', continued: false, continuedIn: null, toFamily: null }; } };
}

test('a stored move blocks delivery until fresh admission and sends only once', async () => {
  const f = fixture();
  assert.equal((await reconcileSteerSend(f.args)).status, 'pending');
  assert.equal(f.sends, 0);
  f.land();
  assert.equal((await reconcileSteerAccountMove({ ...f.args })).status, 'ready');
  assert.equal((await reconcileSteerSend(f.args)).status, 'sent');
  assert.equal((await reconcileSteerSend(f.args)).status, 'sent');
  assert.equal(f.sends, 1);
  assert.equal(f.metadata[AGENTS_KEY].a.needsResume.reason, 'limit');
});

test('lost reply and pending through restart require both live state and a matching switch row', async () => {
  for (const reply of [null, { outcome: 'pending', accountId: 'source', reason: 'in_progress', retryable: false }]) {
    const f = fixture(reply);
    f.land();
    assert.equal((await reconcileSteerAccountMove({ ...f.args })).status, 'pending');
    f.row();
    f.observation.zerosub.pending.a = 'source';
    assert.equal((await reconcileSteerAccountMove(f.args)).status, 'pending');
    delete f.observation.zerosub.pending.a;
    assert.equal((await reconcileSteerAccountMove(f.args)).status, 'ready');
    assert.equal(f.sends, 0);
  }
});

test('old rows, duplicated account labels, native continuation and changed conversation cannot settle a lost reply', async () => {
  for (const change of [
    (f) => { f.observation.row.at = '2026-11-26T16:59:59.000Z'; },
    (f) => { f.observation.zerosub.accounts.push({ id: 'other', label: 'Target' }); },
    (f) => { f.observation.row.continued = true; },
    (f) => { f.observation.row.continuedIn = 'other-agent'; },
    (f) => { f.agent.persistence.sessionId = 'different-conversation'; },
    (f) => { f.observation.row.reason = 'manual'; },
    (f) => { f.observation.row.to = 'Elsewhere'; },
    (f) => { f.agent.status = 'closed'; },
    (f) => { f.agent.status = 'running'; },
    (f) => { f.agent.pendingPermissions = [{ id: 'permission' }]; },
  ]) {
    const f = fixture(null);
    f.land(); f.row(); change(f);
    assert.equal((await reconcileSteerAccountMove(f.args)).status, 'pending');
    assert.equal((await reconcileSteerSend(f.args)).status, 'pending');
    assert.equal(f.sends, 0);
  }
});

test('policy, runtime and holder changes defer recovery and preserve stored attempts', async () => {
  const f = fixture();
  f.land();
  assert.equal((await reconcileSteerAccountMove({ ...f.args, validate: async () => false })).status, 'pending');
  assert.equal(f.action().accountMove.phase, 'uncertain');
  f.agent.model = 'other';
  assert.equal((await reconcileSteerAccountMove(f.args)).status, 'pending');
  f.agent.model = 'm';
  f.metadata[METADATA_KEY].epoch++;
  assert.equal((await reconcileSteerAccountMove(f.args)).status, 'blocked');
  assert.equal((await reconcileSteerSend(f.args)).status, 'pending');
  assert.equal(f.sends, 0);
});

test('scope authority is checked again after asynchronous recovery validation', async () => {
  const f = fixture();
  f.land();
  assert.equal((await reconcileSteerAccountMove({ ...f.args, validate: async () => {
    f.metadata[METADATA_KEY].epoch++;
    return true;
  } })).status, 'blocked');
  assert.equal(f.action().accountMove.phase, 'uncertain');
  assert.equal(f.sends, 0);
});

test('native waiting, pin refusal, unavailable and unsupported settle only for replanning', async () => {
  for (const outcome of ['waiting', 'refused', 'unavailable', 'unsupported']) {
    const f = fixture({ outcome, accountId: 'source', reason: 'user_pinned', retryable: true });
    assert.equal((await reconcileSteerSend(f.args)).status, 'pending');
    assert.equal((await reconcileSteerAccountMove(f.args)).status, 'replan');
    assert.equal((await reconcileSteerSend(f.args)).status, 'pending');
    assert.equal(f.sends, 0);
  }
});

test('unresolved move cannot be discarded or rebound when assignment/report state changes', () => {
  const f = fixture(null);
  const entry = f.metadata[AGENTS_KEY].a;
  assert.throws(() => actionEntry(entry, null), /move needs reconciliation/);
  assert.throws(() => actionEntry(entry, newSteerAction({ id: 'other' })), /move needs reconciliation/);
  const { accountMove, ...withoutMove } = f.action();
  assert.throws(() => actionEntry(entry, withoutMove), /move needs reconciliation/);
  assert.equal(actionEntry(entry, { ...f.action(), phase: 'blocked' }).action.accountMove.accountId, 'target');
});

test('a settled native receipt is immutable for the same delivery', async () => {
  const f = fixture();
  f.land();
  await reconcileSteerAccountMove(f.args);
  const entry = f.metadata[AGENTS_KEY].a;
  assert.throws(() => actionEntry(entry, { ...f.action(), accountMove: undefined }), /receipt cannot change/);
  assert.throws(() => actionEntry(entry, { ...f.action(), accountMove: { ...f.action().accountMove, resolution: 'replan' } }), /receipt cannot change/);
  assert.equal(actionEntry(entry, { ...f.action(), phase: 'done' }).action.accountMove.reply.outcome, 'moved');
});

test('verified destination without quota headroom releases reconciliation only for a new route', async () => {
  const f = fixture();
  f.land();
  assert.equal((await reconcileSteerAccountMove({ ...f.args,
    validate: async ({ stage, accountId }) => {
      assert.equal(stage, 'reconcile'); assert.equal(accountId, 'target'); return 'replan';
    } })).status, 'replan');
  assert.equal((await reconcileSteerSend(f.args)).status, 'pending');
  assert.equal(f.sends, 0);
  assert.equal(f.action().accountMove.phase, 'settled');
});

test('lost response that landed elsewhere replans only after a matching observation of that runtime', async () => {
  const f = fixture(null);
  f.observation.zerosub.accounts.push({ id: 'other', label: 'Other' });
  f.observation.zerosub.agentAccount.a = 'other';
  f.row();
  assert.equal((await reconcileSteerAccountMove(f.args)).status, 'pending');
  f.observation.row.to = 'Other';
  assert.equal((await reconcileSteerAccountMove(f.args)).status, 'replan');
  assert.equal((await reconcileSteerSend(f.args)).status, 'pending');
  assert.equal(f.sends, 0);
});
