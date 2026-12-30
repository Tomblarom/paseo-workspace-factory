import assert from 'node:assert/strict';
import { join } from 'node:path';
import { agent, available, close, enroll, eventually, logs, metadata, paseo, root, scope, send } from './acceptance-lib.mjs';

const names = ['factory_status', 'factory_resume', 'factory_checkpoint', 'factory_worker', 'factory_steer_add', 'factory_assign', 'factory_handover'];
const awaiting = async (label, read) => eventually(label, read, 150);

async function expectTools(id, expected) {
  return awaiting('Codex did not call the expected Factory tools', async () => {
    const { items } = await logs(id);
    const calls = items.filter(({ type }) => type === 'tool_call');
    const trace = JSON.stringify(calls);
    if ((await agent(id))?.status === 'error') throw new Error('The scratch Codex agent entered an error state.');
    return expected.every((name) => trace.includes(name));
  });
}

try {
  await available('demo-sub5', 'demo-sub7');
  for (const repo of ['storefront', 'warehouse']) {
    await paseo('workspace', 'create', '--isolation', 'local', '--path', join(root, repo), '--title', 'Main');
    await enroll(repo);
  }
  const main = await scope('storefront');
  const other = await scope('warehouse');
  const lead = main.state.activeAgentId;
  await send(lead, [
    'This is an isolated test. Use only the Factory agent tools. No terminal commands, file edits or other actions.',
    'Call factory_status, then factory_resume. Save task "Tool smoke" and next "hand over" with factory_checkpoint.',
    'Call factory_worker with {} to pick a worker. Then call it with title "Tool smoke worker" and task:',
    '"Call factory_resume once. Then answer with a final fenced CHECKPOINT with task: Tool smoke worker, tests: resumed, blockers: none, next: none, status: done on separate lines."',
    'Call factory_steer_add with slot B and profile id:backup.',
    'Call factory_assign with scope warehouse and task "Acknowledge this sandbox assignment without calling tools or editing files."',
    'Call factory_handover to B. End your turn with a final fenced CHECKPOINT with task: Tool smoke, tests: Factory tool calls, blockers: none, next: acknowledge the handover and worker report on separate lines.',
  ].join('\n'));
  await expectTools(lead, names);
  await awaiting('Codex tool handover did not activate B', async () => (await scope('storefront')).state.activeSteer === 'B');
  await awaiting('Codex assignment did not reach the other scope', async () =>
    (await metadata(other.workspace.id))['wsf.assignment']?.by === lead);
  const workerId = await awaiting('Codex did not start a registered worker', async () => {
    const workers = (await metadata(main.workspace.id))['wsf.workers'] ?? {};
    return Object.entries(workers).find(([, worker]) => worker.task?.includes('Tool smoke worker'))?.[0];
  });
  assert.equal((await agent(workerId)).provider, 'demo-sub5');
  await expectTools(workerId, ['factory_resume']);
  await awaiting('The Codex worker did not report', async () =>
    (await metadata(main.workspace.id))['wsf.workers']?.[workerId]?.state === 'done');
  console.log('PASS real Codex steer and worker exercised the Factory tools, assignment and handover');
} finally {
  await close();
}
