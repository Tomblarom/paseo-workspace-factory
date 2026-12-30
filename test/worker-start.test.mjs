import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LABEL, METADATA_KEY, PARENT_LABEL, WORKER_CREATOR_KEY } from '../plugin/server/core/paseo.mjs';
import { WORKER_ROLE_PROMPT } from '../plugin/server/core/role-prompts.mjs';
import { startScopedWorker } from '../plugin/server/core/workers.mjs';
import { createExecutors } from '../plugin/server/core/apply.mjs';
import { WORKERS_KEY } from '../plugin/server/core/supervision.mjs';
import { BRIEF_BUDGET, buildResumeBrief } from '../plugin/server/core/steer.mjs';

function setup() {
  const workspaceId = 'wks_example';
  const scope = 'example/project';
  const parentId = 'example-steer';
  const state = { activeSteer: 'B', epoch: 3, scope: { id: scope } };
  const requests = [];
  const metadata = { [METADATA_KEY]: state };
  const workspace = {
    refresh: async () => ({ metadata }),
    setMetadata: async (patch) => Object.assign(metadata, structuredClone(patch)),
    agents: {
      create: async (request) => {
        requests.push(request);
        return { refresh: async () => ({ agent: {
          id: 'example-worker', workspaceId,
          labels: { ...request.labels, [PARENT_LABEL]: request.parent }, metadata: request.metadata,
        } }) };
      },
    },
  };
  return {
    requests, state, metadata,
    options: {
      client: { workspaces: { ref: () => workspace }, agents: { list: async () => ({ entries: [{ id: parentId, title: 'Steer B', workspaceId, labels: { [LABEL.scope]: scope, [LABEL.role]: 'steer', [LABEL.slot]: 'B' } }], pageInfo: { hasMore: false } }) } },
      status: { state: structuredClone(state), workspace: { id: workspaceId }, repo: scope,
        steers: [{ id: parentId, slot: 'B', workspaceId }] },
      callerId: parentId,
      profile: { name: 'worker', provider: 'codex', model: 'example', mode: 'full-access' },
      accountId: 'example-account', title: 'Check unit tests', prompt: 'Review the synthetic fixture.', promptOptions: { factoryRoot: '/srv/factory' },
    },
  };
}

test('worker start previews quota evidence and leaves native creation unpinned', async () => {
  const { options, requests } = setup();
  const preview = await startScopedWorker(options);
  assert.equal(preview.accountId, 'example-account');
  assert.deepEqual(requests, []);
  const actual = await startScopedWorker({ ...options, apply: true });
  assert.equal(actual.agentId, 'example-worker');
  const [request] = requests;
  assert.equal(request.parent, options.callerId);
  assert.deepEqual(request.labels, {
    [LABEL.scope]: 'example/project', [LABEL.role]: 'worker', [LABEL.owner]: 'B',
  });
  assert.deepEqual(request.metadata, { [WORKER_CREATOR_KEY]: 'example-steer' });
  assert.equal(request.config.modeId, 'full-access');
  assert.ok(request.prompt.startsWith(`${options.prompt}\n\n`));
  assert.match(request.prompt, /FINDINGS\.md/);
  await startScopedWorker({ ...options, accountId: null, apply: true });
  assert.deepEqual(requests[1].metadata, request.metadata);
  assert.equal(requests[1].idempotencyKey, request.idempotencyKey);
});

test('worker start uses live quota without sending a planned or live pin', async () => {
  const { options, requests } = setup();
  const execute = createExecutors({
    client: options.client,
    getZerosub: async () => ({ accounts: [{ id: 'live-account', family: 'codex', exhausted: false, windows: [], maxUsedPct: 10 }] }),
  });
  const result = await startScopedWorker({ ...options, apply: true, execute });
  assert.deepEqual(requests[0].metadata, { [WORKER_CREATOR_KEY]: 'example-steer' });
  assert.equal(result.accountId, null);
});

test('worker start uses the configured quota threshold at execution', async () => {
  const { options, requests } = setup();
  const execute = createExecutors({
    client: options.client,
    getZerosub: async () => ({ accounts: [{ id: 'near', family: 'codex', windows: [], maxUsedPct: 92 }] }),
  });
  await assert.rejects(startScopedWorker({ ...options, apply: true, execute, config: { quota: { exhaustedPct: 90 } } }), /All codex accounts are exhausted/);
  assert.deepEqual(requests, []);
});

test('worker start appends only the role block when findings are disabled', async () => {
  const { options, requests } = setup();
  await startScopedWorker({ ...options, apply: true, promptOptions: { findingsInPrompts: false } });
  assert.equal(requests[0].prompt, `${options.prompt}\n\n${WORKER_ROLE_PROMPT}`);
});

test('worker start requires the active steer and rejects a stale epoch', async () => {
  const { options, requests, state } = setup();
  await assert.rejects(startScopedWorker({ ...options, callerId: 'other-agent', apply: true }), /active steer/);
  state.epoch++;
  await assert.rejects(startScopedWorker({ ...options, apply: true }), /changed since discovery/);
  assert.deepEqual(requests, []);
});

test('worker start keeps the full assignment for a resume with no opening turn in the timeline', async () => {
  const { options, metadata } = setup();
  const task = [
    'Inspect synthetic import failures.',
    '```text', 'CHECKPOINT', 'task: Example input', '```',
    `${'Details for reproduction. '.repeat(30)}Expected output: one report.`,
  ].join('\n');
  const { agentId } = await startScopedWorker({ ...options, prompt: task, apply: true });
  const worker = metadata[WORKERS_KEY][agentId];
  assert.equal(worker.task, task);
  const brief = buildResumeBrief({
    ...options.status,
    workers: [{ id: agentId, title: options.title, owner: 'B' }],
    openWorkers: [{ id: agentId, ...worker }],
  }, { agentId });
  assert.match(brief, /^> task: Example input$/m);
  assert.match(brief, /Expected output: one report\./);
  assert.equal(brief.match(/^CHECKPOINT$/gm).length, 1);
});

test('a 100,000-character worker assignment is an excerpt in the bounded resume brief', async () => {
  const { options, metadata, requests } = setup();
  const intro = 'Inspect the imports.\n';
  const end = '\nFinal requirement: report it.';
  const task = intro + 'Verify the build.\n'.repeat(6000).slice(0, 100_000 - intro.length - end.length) + end;
  const { agentId } = await startScopedWorker({ ...options, prompt: task, apply: true });
  assert.ok(requests[0].prompt.startsWith(task));
  const worker = metadata[WORKERS_KEY][agentId];
  assert.equal(worker.task, task);
  const brief = buildResumeBrief({
    ...options.status,
    workers: [{ id: agentId, title: options.title, owner: 'B' }],
    openWorkers: [{ id: agentId, ...worker }],
  }, {
    agentId,
    workerLastAnswer: 'CHECKPOINT\ntask: Inspect imports\ntests: smoke passed\nnext: Rerun E2E',
  });
  assert.ok(brief.length <= BRIEF_BUDGET, `brief length: ${brief.length}`);
  assert.match(brief, /Task \(excerpt\): Inspect the imports\./);
  assert.match(brief, /^> Verify the build\.$/m);
  assert.doesNotMatch(brief, /Final requirement/);
  assert.match(brief, /factory_resume/);
  assert.match(brief, /^next: Rerun E2E$/m);
});
