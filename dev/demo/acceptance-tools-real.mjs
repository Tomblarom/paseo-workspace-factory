import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  add, agent, available, call, close, demo, done, enroll, eventually, logs, metadata, paseo,
  reports, root, scope, send,
} from './acceptance-lib.mjs';

const awaiting = (label, read) => eventually(label, read, 150);
const checkpoint = (task) => `\`\`\`text\nCHECKPOINT\ntask: ${task}\ntests: Factory calls\nblockers: none\nnext: none\n\`\`\``;

async function expectTools(id, route, expected) {
  let observed = '';
  try {
    await awaiting(`${route} did not complete ${Object.keys(expected).join(', ')}`, async () => {
      const { items } = await logs(id);
      const calls = items.filter(({ type, mcp }) => type === 'tool_call' && mcp?.server === 'paseo');
      const missing = Object.entries(expected).filter(([name, count]) =>
        calls.filter(({ mcp, status, result }) => mcp.tool === name && status === 'completed' && !result?.isError).length < count);
      if (!missing.length) return true;
      const current = await agent(id);
      observed = [current?.status, ...calls.map(({ mcp, status }) => `${mcp.tool}=${status}`)].join(', ');
      if (['error', 'idle'].includes(current?.status) && !current?.activeTurn) {
        // The daemon can briefly report idle before the prompt starts.
        if (current.status === 'error' || calls.some(({ status }) => status === 'failed')) {
          throw new Error(`${route} failed: ${missing.map(([name]) => name).join(', ')}`);
        }
      }
      return false;
    });
  } catch (error) {
    throw new Error(`${error.message} (${observed || 'no call observed'})`, { cause: error });
  }
}

async function exercise(repo, lead, route, coordination) {
  const marker = `wake-${repo}`;
  assert.equal((await agent(lead)).provider, route);
  const local = await scope(repo);
  await add(repo, 'B', 'id:checks');
  await send(lead, [
    'Use only the named Factory tools. Do not execute shell commands or perform any other actions.',
    'Call factory_status, then factory_resume.',
    ...(coordination ? [
      'Call factory_scopes, then factory_workers with scope warehouse.',
      'Call factory_assign with scope warehouse and task "Acknowledge this synthetic hub assignment", then call again with only the confirm token.',
    ] : []),
    `Call factory_worker with profile id:scripted, title "${marker}" and task "QA: hold ${marker}".`,
    'End this turn immediately after the worker starts. The test driver releases the worker.',
    checkpoint(marker),
  ].join('\n'));
  await expectTools(lead, route, { factory_status: 1, factory_resume: 1, factory_worker: 1,
    ...(coordination ? { factory_scopes: 1, factory_workers: 1, factory_assign: 2 } : {}) });
  const workerId = await awaiting(`${route} did not register a worker`, async () =>
    Object.entries((await metadata(local.workspace.id))['wsf.workers'] ?? {}).find(([, worker]) => worker.task?.includes(marker))?.[0]);
  assert.equal((await agent(workerId)).provider, 'demo-c');
  await done(lead);
  assert.equal((await reports(lead, marker)).length, 0, 'Worker reported before release');
  writeFileSync(join(root, 'gate', marker), '');
  await awaiting(`${route} was not woken by the worker report`, async () =>
    (await reports(lead, marker)).some(({ text }) => text.includes(marker)) &&
    (await metadata(local.workspace.id))['wsf.workers']?.[workerId]?.state === 'done');
  await done(lead);
  await send(lead, [
    'Use only factory_handover. Preview to slot B, then call again with the same slot and the exact confirm token.',
    'End the turn with this checkpoint.',
    checkpoint(marker),
  ].join('\n'));
  await expectTools(lead, route, { factory_handover: 2 });
  await awaiting(`${route} handover did not activate B`, async () => (await scope(repo)).state.activeSteer === 'B');
  console.log(`PASS ${route} status, resume, worker start, report wake and confirmed handover`);
}

const runs = [
  ['Codex', async () => {
    await available('demo-sub7');
    await paseo('workspace', 'create', '--isolation', 'local', '--path', join(root, 'storefront'), '--title', 'Main');
    const local = await enroll('storefront');
    assert.equal((await agent(local.state.activeAgentId)).model, 'gpt-6.2-sol');
    await exercise('storefront', local.state.activeAgentId, 'demo-sub7', false);
  }],
  ['Claude', async () => {
    await available('demo-sonnet');
    const target = await paseo('workspace', 'create', '--isolation', 'local', '--path', join(root, 'warehouse'), '--title', 'Main');
    const warehouse = target.id ?? target.workspaceId;
    const receiver = await paseo('run', '--workspace', warehouse, '--provider', 'demo-a/large',
      '--title', 'Steer A', '--no-wait', 'QA: primer warehouse');
    await done(receiver.id ?? receiver.agentId);
    const targetPlan = await call('factory.plan', { local: [join(root, 'warehouse')], adopt: { A: receiver.id ?? receiver.agentId } });
    assert.equal((await call('factory.apply', { hash: targetPlan.hash })).report[0].status, 'complete');
    const workspace = await paseo('workspace', 'create', '--isolation', 'local', '--path', join(root, 'gate'), '--title', 'Main');
    const workspaceId = workspace.id ?? workspace.workspaceId;
    const tab = await paseo('run', '--workspace', workspaceId, '--provider', 'demo-sonnet/sonnet', '--mode', 'bypassPermissions',
      '--title', 'Steer A', '--no-wait', 'Reply with just READY.');
    const lead = tab.id ?? tab.agentId;
    assert.ok(lead);
    await done(lead);
    const plan = await call('factory.plan', { hub: [`workspace:${workspaceId}`], adopt: { A: lead } });
    assert.equal((await call('factory.apply', { hash: plan.hash })).report[0].status, 'complete');
    assert.equal((await scope('hub')).state.activeAgentId, lead);
    // Adoption changes identity. Reload only this demo plugin to refresh the already open tab.
    await close();
    await demo('paseo', 'plugin', 'reload', 'workspace-factory');
    await exercise('hub', lead, 'demo-sonnet', true);
    const assignment = (await metadata(warehouse))['wsf.assignment'];
    assert.equal(assignment?.by, lead, 'Claude did not confirm the remote assignment');
    console.log('PASS Claude hub scopes, workers and confirmed cross-project assignment');
  }],
];

try {
  for (const [label, run] of runs) {
    try {
      await run();
    } catch (error) {
      process.exitCode = 1;
      console.error(`FAIL ${label}: ${error.message}`);
    }
  }
} finally {
  await close();
}
