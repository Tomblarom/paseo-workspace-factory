import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  add, agent, available, busy, close, eventually, handoff, logs, metadata, reports, root, scope, send, start,
} from './acceptance-lib.mjs';

const repo = process.argv[2] ?? 'qa-primer-ui';
const gate = join(root, 'gate', 'real-worker');
const liveIds = [];
const limitMessage = /usage limit|rate limit|\b429\b|5[- ]hour limit|limit reached|too many requests/i;

class SubscriptionLimit extends Error {}

async function checkFailure(workspaceId) {
  const entries = (await metadata(workspaceId))['wsf.agents'] ?? {};
  for (const id of liveIds) {
    const current = await agent(id);
    const entry = entries[id];
    if (entry?.quotaLimit || (current?.status === 'error' && limitMessage.test(JSON.stringify(await logs(id))))) {
      throw new SubscriptionLimit(`Subscription limit reached on ${current.provider}. Stopped live testing.`);
    }
    if (current?.status === 'error') {
      const timeline = await logs(id);
      const error = timeline.items.find((item) => item.type === 'error' || item.level === 'error');
      throw new Error(`Real Codex turn failed on ${current.provider}: ${error?.message ?? current.lastError ?? 'see scratch daemon timeline'}`);
    }
  }
}

function assertCodexSettings(snapshot) {
  assert.equal(snapshot.model, 'gpt-6.2-sol');
  assert.equal(snapshot.thinkingOptionId, 'low');
  assert.equal(snapshot.currentModeId, 'full-access');
}

async function realCase() {
  await available('demo-sub7', 'demo-sub5');
  const initial = await scope(repo);
  const workspaceId = initial.workspace.id;
  const checkout = initial.workspace.directory;
  assert.ok([join(root, 'warehouse'), join(root, 'storefront')].includes(checkout));
  const from = initial.steers.find(({ slot }) => slot === 'A').id;
  const target = initial.steers.find(({ slot }) => slot === 'B') ?? await add(repo, 'B', 'backup');
  const to = target.agentId ?? target.id;
  liveIds.push(from, to);
  for (const [id, provider] of [[from, 'demo-sub7'], [to, 'demo-sub5']]) {
    const current = await agent(id);
    assert.equal(current?.provider, provider);
    assert.equal(current.model, 'gpt-6.2-sol');
  }

  if (initial.checkpoint?.task !== 'baseline handover') {
    await send(from, 'This is a scratch acceptance check. Use no tools. Reply with exactly one fenced CHECKPOINT block with these lines: task: baseline handover, tests: setup, blockers: none, next: acknowledge the worker report. Each field on its own line.');
  }
  await eventually('The first account did not record its checkpoint', async () => {
    await checkFailure(workspaceId);
    return (await scope(repo)).checkpoint?.task === 'baseline handover';
  });
  const a = await agent(from);
  assertCodexSettings(a);

  const task = `In the scratch checkout, run this single command now: for i in $(seq 1 50); do test -f ${gate} && break; sleep 1; done; printf 'factory-baseline-real-worker\\n' > qa-result.txt. Do not run any other command. Then report with one final CHECKPOINT containing task: factory-baseline-real-worker, tests: wrote qa-result.txt, blockers: none, next: none, status: done, each field on its own line.`;
  const worker = await start(repo, from, task, 'helper', 'Baseline Codex worker');
  liveIds.push(worker);
  await eventually('Worker did not start before the handoff', async () => {
    await checkFailure(workspaceId);
    return busy(await agent(worker));
  });
  assert.equal((await agent(worker)).provider, 'demo-sub5');
  const switched = await handoff(repo, 'B');
  assert.equal(switched.applied, true, JSON.stringify(switched));
  assert.equal(switched.epoch, initial.state.epoch + 1);
  assert.ok(busy(await agent(worker)), 'Worker finished before the handoff was observed');

  await eventually('The second account did not finish the handoff turn', async () => {
    await checkFailure(workspaceId);
    const entry = (await metadata(workspaceId))['wsf.agents']?.[to];
    return entry?.lastTurnId && entry.outcome === 'completed' && !busy(await agent(to));
  }, 50);
  const b = await agent(to);
  assertCodexSettings(b);
  console.log(`c PASS real Codex ${a.provider} -> ${b.provider}, epoch ${initial.state.epoch} -> ${switched.epoch}, original worker running across switch`);
  writeFileSync(gate, '');

  const workerEntry = await eventually('Worker did not finish or report', async () => {
    await checkFailure(workspaceId);
    const entry = (await metadata(workspaceId))['wsf.workers']?.[worker];
    return entry?.state === 'done' && entry.lastReportedTurnId && entry;
  }, 65);
  assertCodexSettings(await agent(worker));
  await eventually('The receiving steer did not finish its report turn', async () => {
    await checkFailure(workspaceId);
    return (await agent(to))?.status === 'idle';
  });
  // One factory debounce interval plus a full background supervision tick.
  await sleep(65_000);
  assert.equal((await reports(to)).length, 1);
  assert.equal((await reports(from)).length, 0);
  assert.equal(readFileSync(join(checkout, 'qa-result.txt'), 'utf8').trim(), 'factory-baseline-real-worker');
  console.log(`b PASS real Codex worker ${workerEntry.state}, 1 report after another supervision tick`);
}

try {
  await realCase();
} catch (error) {
  if (!(error instanceof SubscriptionLimit)) throw error;
  console.error(error.message);
  process.exitCode = 75;
} finally {
  await close();
}
