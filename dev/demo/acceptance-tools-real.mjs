import assert from 'node:assert/strict';
import { join } from 'node:path';
import { agent, available, close, enroll, eventually, logs, metadata, paseo, root, scope, send } from './acceptance-lib.mjs';

const steerCalls = { factory_status: 1, factory_resume: 1, factory_checkpoint: 1, factory_worker: 2,
  factory_steer_add: 1, factory_assign: 2, factory_handover: 2 };
const awaiting = async (label, read) => eventually(label, read, 150);

async function expectTools(id, expected) {
  return awaiting('Codex did not complete the expected Factory calls', async () => {
    const { items } = await logs(id);
    const calls = items.filter(({ type, mcp }) => type === 'tool_call' && mcp?.server === 'paseo');
    const missing = Object.entries(expected).filter(([name, count]) =>
      calls.filter(({ mcp, status }) => mcp.tool === name && status === 'completed').length < count);
    if (!missing.length) return true;
    const current = await agent(id);
    if (current?.status === 'error') throw new Error('The scratch Codex agent entered an error state.');
    if (current?.status === 'idle' && calls.some(({ status }) => status === 'failed')) {
      throw new Error(`The scratch Codex agent ended without a successful ${missing.map(([name]) => name).join(', ')} call.`);
    }
    return false;
  });
}

try {
  await available('demo-sub5', 'demo-sub7');
  for (const repo of ['storefront', 'warehouse']) {
    await paseo('workspace', 'create', '--isolation', 'local', '--path', join(root, repo), '--title', 'Main');
    await enroll(repo);
  }
  const main = await scope('storefront');
  const lead = main.state.activeAgentId;
  await send(lead, [
    'This is an isolated test. Use only the Factory agent tools. No terminal commands, file edits or other actions.',
    'Call factory_status, then factory_resume. Save task "Tool smoke" and next "hand over" with factory_checkpoint.',
    'Call factory_worker with {} to pick a worker. Then call it with title "Tool smoke worker" and task:',
    '"Call factory_resume once. Then answer with a final fenced CHECKPOINT with task: Tool smoke worker, tests: resumed, blockers: none, next: none, status: done on separate lines."',
    'Call factory_steer_add with slot B and profile id:backup.',
    'Preview factory_assign in storefront with task "Acknowledge this sandbox assignment without calling tools or editing files." Call again with only the confirm token.',
    'Preview factory_handover to B and call again with the same slot and confirm token. End with a fenced CHECKPOINT with task: Tool smoke, tests: Factory tool calls, blockers: none, next: acknowledge the handover and worker report on separate lines.',
  ].join('\n'));
  await expectTools(lead, steerCalls);
  await awaiting('Codex tool handover did not activate B', async () => (await scope('storefront')).state.activeSteer === 'B');
  await awaiting('Codex assignment did not reach the scope', async () => (await logs(lead)).items.some(
    ({ type, text }) => type === 'user_message' && text.startsWith('Assignment for storefront')));
  const workerId = await awaiting('Codex did not start a registered worker', async () => {
    const workers = (await metadata(main.workspace.id))['wsf.workers'] ?? {};
    return Object.entries(workers).find(([, worker]) => worker.task?.includes('Tool smoke worker'))?.[0];
  });
  assert.equal((await agent(workerId)).provider, 'demo-sub5');
  await expectTools(workerId, { factory_resume: 1 });
  await awaiting('The Codex worker did not report', async () =>
    (await metadata(main.workspace.id))['wsf.workers']?.[workerId]?.state === 'done');
  console.log('PASS real Codex steer and worker exercised the Factory tools, assignment and handover');
} finally {
  await close();
}
