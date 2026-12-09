import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import test from 'node:test';

register('./ts-resolve-hooks.mjs', import.meta.url);

const { describeFactoryResult } = await import('../client/factory-result-card.ts');
const { createFactoryResultStores } = await import('../client/factory-store.ts');
const {
  createFactorySteerFeed,
  handoverRouteLabel,
  pendingWorkspaceWork,
  registrationFailure,
  registrationPreview,
  steerActionEligibility,
  steerConditions,
  steerCreateAction,
  steerModelName,
  workspaceSteers,
} = await import('../client/factory-workspace-state.ts');
const { faceFor } = await import('../client/steer-pill.ts');

const steer = (agentId, overrides = {}) => ({
  agentId, workspaceId: 'wks_main', scopeId: 'local/example', slot: 'A', active: false, advisor: false,
  state: 'running', liveStatus: 'running', warmth: 'cold', tokens: 128_000,
  large: true, limited: true, awaitingUpdate: false, quotaRows: [], headerFacts: ['Estimated'],
  permissionNeeded: true, stagedBrief: true, ...overrides,
});

test('only one eligible steer may control the current workspace', () => {
  const active = steer('a', { active: true });
  const elsewhere = steer('b', { active: true, workspaceId: 'wks_other' });
  assert.equal(workspaceSteers([active, elsewhere], 'wks_main').controller, active);
  assert.deepEqual(workspaceSteers([active, elsewhere], 'wks_main').steers, [active]);
  const twoActive = workspaceSteers([active, steer('c', { active: true, slot: 'C' })], 'wks_main');
  assert.equal(twoActive.controller, undefined);
  assert.equal(twoActive.ambiguous, true);
  const advisor = workspaceSteers([steer('d', { active: true, advisor: true })], 'wks_main');
  assert.equal(advisor.controller, undefined);
  assert.equal(advisor.advisorAssigned, true);
  const collision = workspaceSteers([steer('f', { state: 'unknown', detail: 'Membership ambiguous' })], 'wks_main', 'A');
  assert.equal(collision.ambiguous, true);
});

test('running, large context, quota and pending actions remain visible together', () => {
  const active = steer('a', { active: true, warmth: 'warm' });
  const conditions = steerConditions(active);
  assert.equal(conditions.runtime, 'Running');
  assert.equal(conditions.context, `${active.tokens.toLocaleString()} tokens · large`);
  assert.equal(conditions.cache, 'Warm (estimated)');
  assert.equal(conditions.quota, 'Quota limited');
  assert.equal(conditions.attention, 'Permission requested · Brief staged');
  const unknown = steerConditions(steer('b', {
    state: 'unknown', liveStatus: null, tokens: null, warmth: 'unknown', headerFacts: [], large: false, limited: false,
  }));
  assert.equal(unknown.runtime, 'Unknown');
  assert.equal(unknown.context, 'Context unknown');
  assert.equal(unknown.cache, 'Cache unknown');
  assert.equal(unknown.quota, 'Quota unknown');
  const quotaRows = [{ usedPct: 35.2, stale: false }, { usedPct: 79.9, stale: false }];
  assert.equal(steerConditions(steer('a', { limited: false, quotaRows })).quota, '80% used');
  assert.equal(steerConditions(steer('a', { limited: false, quotaRows: [...quotaRows, { usedPct: 99, stale: true }] })).quota,
    'Awaiting quota update');
});

test('a namespaced steer model takes its display name from the provider catalog', () => {
  const catalog = [{ id: 'claude-opus-5-5', label: 'Opus 5.5' }];
  assert.equal(steerModelName('anthropic/claude-opus-5-5', catalog), 'Opus 5.5');
  assert.equal(steerModelName('anthropic/claude-opus-5-5', [...catalog,
    { id: 'anthropic/claude-opus-5-5', label: 'Hosted Opus' }]), 'Hosted Opus');
  assert.equal(steerModelName('arbitrary/model', catalog), 'arbitrary/model');
});

test('handover names the live model, thinking and ZeroSub account', () => {
  const catalog = [{ id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', defaultThinkingOptionId: 'high',
    thinkingOptions: [{ id: 'high', label: 'High' }] }];
  assert.equal(handoverRouteLabel({ model: 'openai/gpt-6.2-sol', thinking: 'high', accountAlias: 'Subscription 2' }, catalog),
    'GPT-6.2 Sol, High, ZeroSub Subscription 2');
  assert.equal(handoverRouteLabel({ model: 'gpt-6.2-sol', thinking: null }, catalog),
    'GPT-6.2 Sol, High, ZeroSub account unknown');
  assert.equal(handoverRouteLabel({ model: null, thinking: null }), 'Model unknown, Default thinking, ZeroSub account unknown');
});

test('attention preserves the affected steer and metrics only count observed work', () => {
  const active = steer('a', { active: true });
  const recovering = steer('b', { slot: 'B', state: 'needs-resume', permissionNeeded: false, stagedBrief: false,
    detail: 'Last reply failed · recovery pending' });
  const pending = pendingWorkspaceWork({
    openWorkers: [{ id: 'registered', state: 'blocked' }],
    pendingWorkerWakeCount: 2,
    workers: [{ id: 'registered', status: 'running' }, { id: 'unregistered', status: 'running' }],
  }, [active, recovering]);
  assert.equal(pending.workerCount, 2);
  assert.equal(pending.workerRunning, 1);
  assert.deepEqual(pending.workerItems, ['Blocked workers (1)', 'Worker updates queued (2)']);
  assert.equal(pending.operationCount, 5);
  assert.deepEqual(pending.steerItems.map(({ kind, steer: row }) => [kind, row.agentId]),
    [['permission', 'a'], ['brief', 'a'], ['recovery', 'b']]);
  assert.equal(pending.steerItems[2].detail, recovering.detail);
  assert.equal(pendingWorkspaceWork(undefined, [active]).operationCount, null);
  assert.equal(pendingWorkspaceWork(undefined, []).workerCount, null);
});

test('reset and recovery can both be available while preserving the menu guards', () => {
  const idle = { liveStatus: 'idle', state: 'warm', permissionNeeded: false, limited: false };
  assert.deepEqual(steerActionEligibility(steer('a', idle)), { reset: null, resume: 'No recovery pending' });
  const recovery = { ...idle, state: 'needs-resume' };
  assert.deepEqual(steerActionEligibility(steer('b', recovery)), { reset: null, resume: null });
  const permission = steerActionEligibility(steer('b', { ...recovery, permissionNeeded: true }));
  assert.match(permission.reset, /permission/);
  assert.equal(permission.resume, permission.reset);
  assert.deepEqual(steerActionEligibility(steer('b', { ...recovery, limited: true })), {
    reset: null, resume: 'Quota depleted',
  });
});

test('the shared feed updates steer rows and worker attention together', () => {
  const feed = createFactorySteerFeed();
  let updates = 0;
  const unsubscribe = feed.subscribe(() => { updates += 1; });
  assert.equal(feed.getSnapshot().rows, null);
  const rows = [steer('a')];
  const attention = [{
    agentId: 'worker', workspaceId: 'wks_main', slot: null, reason: 'cold',
    idleMinutes: 120, warmth: 'cold', hasHistory: true, freshHint: null,
  }];
  feed.update(rows, attention);
  assert.equal(feed.getSnapshot().attention, attention);
  feed.disconnect();
  assert.equal(feed.getSnapshot().rows, rows);
  assert.equal(feed.getSnapshot().disconnected, true);
  unsubscribe();
  feed.update([]);
  assert.equal(feed.getSnapshot().disconnected, false);
  assert.deepEqual(feed.getSnapshot().rows, []);
  assert.deepEqual(feed.getSnapshot().attention, []);
  assert.equal(updates, 2);
});

test('Create Steer works with zero assigned steers and shares the unregistered setup action', () => {
  const status = { workspace: { id: 'wks_main' }, steers: [], workers: [] };
  assert.equal(steerCreateAction(status, false), 'create');
  assert.equal(steerCreateAction({ ...status, unregistered: true }, false), 'register');
  assert.equal(steerCreateAction({ ...status, unregistered: true }, true), null);
  assert.equal(steerCreateAction(undefined, false), null);
  const source = readFileSync(new URL('../client/factory-workspace-status.tsx', import.meta.url), 'utf8');
  assert.match(source, /title=\{REGISTER_WORKSPACE\}[\s\S]*?onPress=\{setup\}/);
  assert.match(source, /title="Create Steer"[\s\S]*?disabled=\{!createAction\}[\s\S]*?createAction === "register"\) setup\(\)/);
});

test('registration review describes the confirmed steps and confines failures to actionable copy', () => {
  const entry = { status: 'pending', observed: { mainWorkspace: { id: 'wks_main' } }, ops: [
    { kind: 'paseo.agent.create', params: { labels: { 'wsf.slot': 'A' }, config: { provider: 'codex/gpt-6.2-sol', thinkingOptionId: 'high' } } },
    { kind: 'paseo.agent.adopt', params: { agentId: 'internal-id', labels: { 'wsf.slot': 'B', 'wsf.steer-role': 'advisor' } } },
    { kind: 'paseo.workspace.metadata', params: { metadata: { wsf: { activeSteer: 'A' } } } },
  ] };
  const review = (overrides) => registrationPreview({ hash: 'abc', plans: [{ ...entry, ...overrides }] }, 'wks_main');
  assert.deepEqual(review(), { status: 'ready', hash: 'abc', changes: [
    'Create Steer A (gpt-6.2-sol, high).', 'Adopt the existing Steer B tab as an advisor.', 'Make Steer A the active coordinator.',
  ] });
  assert.equal(review({ status: 'complete', ops: [] }).status, 'registered');
  assert.equal(review({ observed: { mainWorkspace: { id: 'wks_other' } } }).status, 'blocked');
  const message = 'Several tabs are named Steer B. Rename or archive the extra tabs in Paseo, then select Register workspace again.';
  assert.deepEqual(review({ status: 'conflict', conflicts: [{ reason: 'confirm with --adopt B=internal-id', message }] }), { status: 'blocked', message });
  assert.match(registrationFailure(new Error('All codex accounts are exhausted'), 'apply'), /Select Quota in Diagnostics/);
  assert.match(registrationFailure(new Error('State changed since the dry-run (fresh plan hash differs); run a new dry-run'), 'apply'), /Select Register workspace in Overview/);
  assert.doesNotMatch(registrationFailure(new Error('Cannot adopt internal-id --adopt'), 'apply'), /--adopt|internal-id/);
  const source = readFileSync(new URL('../client/factory-panel.tsx', import.meta.url), 'utf8');
  assert.match(source, /<Modal open title=\{REGISTER_WORKSPACE\}[\s\S]*?onPress=\{\(\) => confirmRegistration\.mutate\(registrationReview\.hash\)\}/);
});

test('the Factory panel and the pill explain a steer title conflict and how to resolve it', () => {
  const row = steer('internal-id', { state: 'unknown', slot: 'B', detail: 'Membership ambiguous' });
  const detail = pendingWorkspaceWork(undefined, [row]).steerItems.find(({ kind }) => kind === 'membership').detail;
  assert.equal(faceFor(row).title, detail);
  assert.match(detail, /More than one tab may hold Steer B\. Rename or archive/);
  assert.match(detail, /select Refresh in Factory/);
  assert.doesNotMatch(detail, /--|internal-id/);
});

test('a result goes to its originating workspace and host registration', () => {
  const firstHost = createFactoryResultStores();
  const secondHost = createFactoryResultStores();
  let notifications = 0;
  firstHost('one').subscribe(() => { notifications += 1; });
  const preview = { kind: 'resumePreview', at: 'now', workspaceId: 'target', agentId: 'steer' };
  firstHost('one').setResult(preview);
  assert.equal(firstHost('one').getResult(), preview);
  assert.equal(firstHost('two').getResult(), null);
  assert.equal(secondHost('one').getResult(), null);
  assert.equal(notifications, 1);
});


test('the overview shows checkpoint tests and blockers without expanding a control', () => {
  const source = readFileSync(new URL('../client/factory-workspace-status.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /Checkpoint details|showCheckpoint/);
  assert.match(source, /\{checkpoint \? \([\s\S]*?checkpointConfidence[\s\S]*?tests\.map[\s\S]*?blockers\.map/);
});

test('the command card presents formatted output, structured details and errors', () => {
  assert.deepEqual(describeFactoryResult({ kind: 'info', text: 'first\nsecond' }, {}), {
    title: 'Command output', output: 'first\nsecond',
  });
  assert.deepEqual(describeFactoryResult({ kind: 'error', message: 'Cannot continue' }, {}), {
    title: 'Command failed', output: 'Cannot continue', tone: 'error',
  });
  const reply = { kind: 'resume', resume: { scope: 'o/r', brief: 'Resume packet' } };
  assert.equal(describeFactoryResult(reply, {}).output, 'Resume packet');

  const rows = [{ id: 'o/r', kind: 'github', workspaceId: 'wks_main' }];
  assert.equal(describeFactoryResult({ kind: 'scopes', scopes: { rows } }, {}).details, rows);
});

test('plan and command previews keep their confirmation behavior in the command card', () => {
  const called = [];
  const hash = 'fedcba9876543210';
  const actions = { apply: (hash) => called.push(hash) };
  const entry = { repo: 'o/r', status: 'pending', ops: [{ summary: 'Create a steer' }], conflicts: [], notes: [] };
  const plan = { kind: 'plan', plan: { hash, plans: [entry] } };
  const card = describeFactoryResult(plan, actions);
  assert.match(card.summary, /1 write operation\(s\) · dry run/);
  assert.deepEqual(card.details[0].operations, ['Create a steer']);
  card.confirmation.press();
  assert.deepEqual(called, [hash]);
  entry.ops = [];
  assert.equal(describeFactoryResult(plan, actions).confirmation, undefined);
  entry.ops = [{ summary: 'Create a steer' }];
  entry.status = 'conflict';
  entry.conflicts = [{ message: 'Review the slot' }];
  assert.equal(describeFactoryResult(plan, actions).confirmation, undefined);
  assert.deepEqual(describeFactoryResult(plan, actions).warnings, ['Review the slot']);

  const fields = { task: 'Review progress', tests: [], blockers: [], next: null };
  for (const [kind, preview, action] of [
    ['checkpointPreview', { fields }, 'confirmCheckpoint'],
    ['switchPreview', { packet: 'Switch packet', checkpoint: true }, 'confirmSwitch'],
    ['assignPreview', { packet: 'Assign packet' }, 'confirmAssign'],
    ['freshPreview', { refreshMode: 'new-agent', packet: 'Refresh packet' }, 'confirmFresh'],
    ['steerAddPreview', { fingerprint: 'fp', text: 'Add packet' }, 'confirmSteerAdd'],
    ['resumePreview', undefined, 'confirmResume'],
  ]) {
    const press = () => {};
    const card = describeFactoryResult({ kind, preview }, { [action]: press });
    assert.equal(card.confirmation.press, press);
    if (preview?.packet) assert.equal(card.output, preview.packet);
    if (preview?.fields) assert.deepEqual(card.details, fields);
    if (kind === 'freshPreview') assert.match(card.confirmation.label, /archive previous agent/);
  }
  assert.equal(describeFactoryResult({ kind: 'steerAddPreview', preview: { fingerprint: null } }, {}).confirmation, undefined);
});

test('the client uses one subscription for steer controls and attention popovers', () => {
  const entry = readFileSync(new URL('../index.client.tsx', import.meta.url), 'utf8');
  assert.equal(entry.match(/client\.subscribe\(/g)?.length, 1);
  assert.match(entry, /client\.subscribe\(\s*factorySteers,/);
  assert.doesNotMatch(entry, /factoryCold|addAgentPanel/);
  for (const file of ['cold-panel.tsx', 'factory-steer-operation.tsx']) {
    const source = readFileSync(new URL(`../client/${file}`, import.meta.url), 'utf8');
    assert.match(source, /useSyncExternalStore\(feed\.subscribe, feed\.getSnapshot/);
    assert.doesNotMatch(source, /useSubscription/);
  }
});
