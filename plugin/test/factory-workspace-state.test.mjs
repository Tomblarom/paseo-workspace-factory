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
  steerAttention,
  registrationFailure,
  registrationNeedsSettings,
  registrationPreview,
  steerActionEligibility,
  steerConditions,
  steerPresentation,
  steerCreateAction,
  steerModelName,
  workspaceSteers,
  workspaceWorkers,
} = await import('../client/factory-workspace-state.ts');
const { faceFor } = await import('../client/steer-pill.ts');

const steer = (agentId, overrides = {}) => ({
  agentId, workspaceId: 'wks_main', scopeId: 'local/example', slot: 'A', active: false, advisor: false,
  state: 'running', liveStatus: 'running', warmth: 'cold', tokens: 128_000,
  large: true, limited: true, awaitingUpdate: false, quotaRows: [], headerFacts: ['Estimated'],
  permissionNeeded: true, stagedBrief: true, ...overrides,
});

test('setup documents name the registered Command Center action', () => {
  const entry = readFileSync(new URL('../index.client.tsx', import.meta.url), 'utf8');
  const label = entry.match(/id: "factory-open-panel",\s+title: "([^"]+)"/)?.[1];
  assert.ok(label);
  for (const file of ['../../README.md', '../OVERVIEW.md', '../../docs/getting-started.md', '../../docs/workflow-provider-limit.md']) {
    const doc = readFileSync(new URL(file, import.meta.url), 'utf8');
    assert.ok(doc.includes(`**${label}**`), `${file} must name the Command Center action`);
  }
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

test('steer state chooses one action and distinguishes a stalled move from in-progress work', () => {
  const cases = [
    [{ state: 'running', liveStatus: 'running', limited: true }, false, 'Working', 'open'],
    [{ state: 'warm' }, false, 'Idle', 'open'],
    [{ state: 'warm' }, true, 'Paused', 'open'],
    [{ liveStatus: 'error', limited: true, state: 'running' }, false, 'Limit reached', 'handover'],
    [{ liveStatus: 'error', state: 'unknown' }, false, 'Error', 'open'],
    [{ state: 'limited', limited: true }, false, 'Limit reached', 'handover'],
    [{ state: 'needs-resume' }, false, 'Needs resume', 'resume'],
    [{ state: 'waiting', detail: 'Account move needs a session restart' }, false, 'Stalled', 'handover'],
    [{ state: 'waiting', detail: 'Factory operation in progress' }, false, 'Waiting', 'open'],
  ];
  for (const [row, paused, state, primary] of cases) {
    const display = steerPresentation(steer('a', { liveStatus: 'idle', limited: false, ...row }), paused);
    assert.equal(display.state, state);
    assert.equal(display.primary, primary);
    assert.ok(display.icon && display.tone);
  }
  assert.equal(steerPresentation(steer('a'), false, true).state, 'Status unavailable');
});

test('context, cache, and quota only show observed or estimated values', () => {
  assert.deepEqual(steerConditions(steer('a', { warmth: 'warm' })), {
    context: '128,000 tokens', cache: 'Warm (estimated)', quota: null,
  });
  assert.deepEqual(steerConditions(steer('b', {
    state: 'unknown', liveStatus: null, tokens: null, warmth: 'unknown', headerFacts: [], large: false, limited: false,
  })), { context: null, cache: null, quota: null });
  const quotaRows = [{ usedPct: 0, stale: false }, { usedPct: 99, stale: true }];
  assert.equal(steerConditions(steer('a', { quotaRows, awaitingUpdate: true })).quota, '0% used');
  assert.equal(steerConditions(steer('a', { quotaRows: quotaRows.slice(1) })).quota, null);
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
    'GPT-6.2 Sol · High · ZeroSub Subscription 2');
  assert.equal(handoverRouteLabel({ model: 'gpt-6.2-sol', thinking: null }, catalog),
    'GPT-6.2 Sol · High');
  assert.equal(handoverRouteLabel({ model: null, thinking: null }), 'Default thinking');
});

test('workers merge live titles and runtime with registered tasks and requests', () => {
  const workers = workspaceWorkers({
    openWorkers: [
      { id: 'named', task: 'Write CSV tests', state: 'running' },
      { id: 'waiting', task: 'Choose a format', state: 'waiting-user' },
    ],
    workers: [
      { id: 'named', title: 'CSV tests', status: 'running' },
      { id: 'permission', title: 'Download endpoint', status: 'running' },
      { id: 'done', title: 'Permissions', status: 'idle', supervisedState: 'done' },
    ],
  }, new Set(['permission']));
  assert.deepEqual(workers.map(({ id, title, task, signal, permissionNeeded }) => [id, title, task, signal?.label, permissionNeeded]), [
    ['named', 'CSV tests', 'Write CSV tests', 'Working', false],
    ['permission', 'Download endpoint', undefined, 'Waiting for you', true],
    ['done', 'Permissions', undefined, 'Done', false],
    ['waiting', 'Choose a format', undefined, 'Waiting for you', false],
  ]);
});

test('steer attention includes requests and recovery while work in progress stays out', () => {
  assert.deepEqual(steerAttention(steer('a')).map(({ kind }) => kind), ['permission', 'brief']);
  const waiting = steer('b', { state: 'waiting', permissionNeeded: false, stagedBrief: false });
  assert.deepEqual(steerAttention({ ...waiting, detail: 'Factory operation in progress' }), []);
  assert.deepEqual(steerAttention({ ...waiting, state: 'needs-resume', detail: 'Last reply failed' }), [
    { kind: 'recovery', detail: 'Last reply failed' },
  ]);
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
  assert.match(source, /name=\{REGISTER_WORKSPACE\}[\s\S]*?onPress=\{setup\}/);
  assert.match(source, /title="Create Steer"[\s\S]*?disabled=\{createAction !== "create"\}/);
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
  assert.equal(registrationNeedsSettings(new Error('Set the GitHub owner in Factory settings to run the factory')), true);
  assert.equal(registrationNeedsSettings(new Error('All codex accounts are exhausted')), false);
  assert.match(registrationFailure(new Error('All codex accounts are exhausted'), 'apply'), /choose an available model/);
  assert.match(registrationFailure(new Error('State changed since the dry-run (fresh plan hash differs); run a new dry-run'), 'apply'), /Select Register workspace in Factory/);
  assert.doesNotMatch(registrationFailure(new Error('Cannot adopt internal-id --adopt'), 'apply'), /--adopt|internal-id/);
  const source = readFileSync(new URL('../client/factory-panel.tsx', import.meta.url), 'utf8');
  assert.match(source, /<Modal open title=\{REGISTER_WORKSPACE\}[\s\S]*?onPress=\{\(\) => confirmRegistration\.mutate\(registrationReview\.hash\)\}/);
});

test('the Factory panel and the pill explain a steer title conflict and how to resolve it', () => {
  const row = steer('internal-id', { state: 'unknown', slot: 'B', detail: 'Membership ambiguous' });
  const detail = steerAttention(row).find(({ kind }) => kind === 'membership').detail;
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


test('Factory shows checkpoint work and requests before the worker and standby lists', () => {
  const status = readFileSync(new URL('../client/factory-workspace-status.tsx', import.meta.url), 'utf8');
  assert.match(status, />Current work<[\s\S]*?tests\.map[\s\S]*?>Needs you<[\s\S]*?blockers\.map[\s\S]*?>Workers<[\s\S]*?>Other steers</);
  const panel = readFileSync(new URL('../client/factory-panel.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(panel, /tablist/);
  assert.match(panel, /<FactoryWorkspaceStatus[\s\S]*?<PanelRow[^>]*title="Usage"[\s\S]*?<PanelRow[^>]*title="Activity"[\s\S]*?<PanelRow[^>]*title="Diagnostics"[\s\S]*?<PanelRow[^>]*title="Open settings"/);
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

test('the quota command omits unavailable states and retains measured states', () => {
  const pools = [{ pool: 'one', state: 'unknown' }, { pool: 'two', state: 'warn' }];
  const accounts = [{ account: 'one', state: 'unknown' }, { account: 'two', state: 'ok' }];
  const card = describeFactoryResult({ kind: 'quota', quota: { pools, accounts } }, {});
  assert.deepEqual(card.details.pools, [{ pool: 'one' }, pools[1]]);
  assert.deepEqual(card.details.accounts, [{ account: 'one' }, accounts[1]]);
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
