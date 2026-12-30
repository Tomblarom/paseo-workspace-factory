import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  agent, busy, call, close, demo, done, enroll, eventually, metadata, paseo, patchMetadata, reports, root, scope, send, setting, start, toolProbe,
} from './acceptance-lib.mjs';

const repo = 'storefront';
const settings = 'factory-supervision';
const config = 'factory-config';
const configPath = join(root, 'daemon/plugin-settings/workspace-factory/factory-config.json');
const marker = 'upgrade-fixture';
const runningMarker = 'upgrade-running';
const steerMarker = 'upgrade-steer';
const rollbackMarker = 'rollback-fixture';
const rollbackTask = 'synthetic-rollback-checkpoint';
const baselineRepo = 'warehouse';
const preparedTask = 'synthetic-prepared-rollback';
const rollbackTests = ['E2E: import passed', 'Smoke: eight checks passed'];
const rollbackBlockers = ['Dependency: awaiting new fixtures'];
const knownBaseline = new Set([
  '3dd12f9cbe8fbbde5e457f3eb1dbb310066bbf50',
  'b41c3c71e8e84cb86796bda1fb9caa00913927c7',
]).has(process.env.DEMO_PLUGIN_REF);
const lists = ({ tests, blockers }) => ({ tests, blockers });
const preservedLists = { tests: rollbackTests, blockers: rollbackBlockers };
const baselineLists = { tests: [], blockers: [] };
const candidateArg = process.argv[2];
assert.ok(candidateArg, 'Supply a candidate plugin directory');
const candidate = resolve(candidateArg);
assert.equal(JSON.parse(readFileSync(join(candidate, 'paseo-plugin.json'), 'utf8')).id, 'workspace-factory');

function readProbe(marker) {
  try {
    return JSON.parse(readFileSync(join(root, 'gate', marker), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

try {
  const before = await scope(repo);
  assert.ok(existsSync(join(root, 'plugin/cli.mjs')), 'The upgrade baseline must ship the terminal entry point');
  const baselineHasTools = existsSync(join(root, 'plugin/server/agent-tools.ts'));
  const a = before.state.activeAgentId;
  assert.equal((await call('factory.status', { workspaceId: before.workspace.id })).state.activeSteer, 'A');
  const id = before.workspace.id;
  const writeChecklist = async (task, target = a, targetRepo = repo) => {
    await send(target, `QA: checklist ${task}`);
    await done(target);
    return eventually('Synthetic checklist checkpoint missing', async () => {
      const current = (await scope(targetRepo)).checkpoint;
      return current?.task === task && current;
    });
  };
  let baseline = null;
  if (knownBaseline) {
    await paseo('workspace', 'create', '--isolation', 'local', '--path', join(root, baselineRepo), '--title', 'Main');
    baseline = await enroll(baselineRepo);
    const baselineId = baseline.workspace.id;
    const baselineAgent = baseline.state.activeAgentId;
    const baselineCheckpoint = await writeChecklist(rollbackTask, baselineAgent, baselineRepo);
    assert.deepEqual(lists(baselineCheckpoint), baselineLists);
    // Seed valid metadata via Paseo while only the baseline is installed. This
    // separates the old resume parser's rewrite from any candidate migration.
    await patchMetadata(baselineId, { 'wsf.checkpoint': { ...baselineCheckpoint, ...preservedLists } });
    assert.deepEqual(lists((await scope(baselineRepo)).checkpoint), preservedLists);
    await setting(settings, (values) => ({ ...values, paused: true }));
    const baselineResume = await call('factory.resume.apply', { workspaceId: baselineId, agentId: baselineAgent });
    assert.equal(baselineResume.status, 'sent', baselineResume.detail);
    assert.deepEqual(lists((await scope(baselineRepo)).checkpoint), baselineLists);
    await done(baselineAgent);
    console.log('i/baseline KNOWN LIMITATION baseline-only manual resume dropped colon-prefixed bullets from stored lists');
  }
  await send(a, 'QA: done synthetic-upgrade-checkpoint');
  const count = Number(process.env.DEMO_SCOPE_COUNT ?? 1);
  assert.ok(Number.isInteger(count) && count >= 1 && count <= 30, "DEMO_SCOPE_COUNT must be 1–30");
  const extraScopes = [];
  for (let i = 1; i < count; i++) {
    const name = `sample-${i}`;
    const path = join(root, name);
    mkdirSync(path);
    await paseo('workspace', 'create', '--isolation', 'local', '--path', path, '--title', 'Main');
    const status = await enroll(name);
    extraScopes.push([status.workspace.id, status.state.activeAgentId]);
  }
  const checkExtraScopes = async () => {
    for (const [workspaceId, agentId] of extraScopes) {
      const current = await call('factory.status', { workspaceId });
      assert.equal(current.state.activeAgentId, agentId);
      assert.equal(current.state.epoch, 1);
    }
  };
  const checkpoint = await eventually('Synthetic checkpoint missing', async () => {
    const status = await scope(repo);
    return status.checkpoint?.task === 'synthetic-upgrade-checkpoint' && status.checkpoint;
  });
  await setting(settings, (values) => ({ ...values, paused: true, wakeDebounceSeconds: 0 }));
  const running = await start(repo, a,
    `QA: tools ${runningMarker} ${JSON.stringify({ calls: [], gate: runningMarker })}`, 'scripted', runningMarker);
  const workerReady = await eventually('The baseline worker did not enumerate tools', () =>
    readProbe(`${runningMarker}-ready`));
  assert.deepEqual(workerReady.before.map(({ name }) => name), baselineHasTools ? ['factory_resume'] : []);
  const worker = await start(repo, a, `QA: hold ${marker}`, 'scripted', marker);
  writeFileSync(join(root, 'gate', marker), '');
  await eventually('Synthetic pending wake missing', async () => (await metadata(id))['wsf.workers']?.[worker]?.pendingWake);

  const steerProbe = await toolProbe(a, steerMarker, [], steerMarker);
  assert.equal(steerProbe.ready.before.length, baselineHasTools ? 7 : 0);
  assert.ok(busy(await agent(a)));
  const configBackup = readFileSync(configPath);
  // Replace only the isolated installed code. Native settings, metadata and
  // sessions remain the ones produced above by the baseline code.
  const staging = join(root, 'plugin-candidate');
  cpSync(candidate, staging, {
    recursive: true,
    filter: (source) => !/\/(node_modules|test|\.git)$/.test(source),
  });
  await close();
  renameSync(join(root, 'plugin'), join(root, 'plugin-baseline'));
  renameSync(staging, join(root, 'plugin'));
  await demo('paseo', 'plugin', 'reload', 'workspace-factory');

  const after = await scope(repo);
  assert.equal(existsSync(join(root, 'plugin/cli.mjs')), existsSync(join(candidate, 'cli.mjs')));
  assert.equal(after.workspace.id, id);
  assert.equal(after.state.activeAgentId, a);
  assert.equal(after.state.epoch, before.state.epoch);
  assert.equal(after.checkpoint.task, checkpoint.task);
  assert.equal((await setting(settings)).paused, true);
  assert.ok(busy(await agent(running)), 'The running baseline worker was lost during reload');
  assert.ok(busy(await agent(a)), 'The running baseline steer was lost during reload');
  await checkExtraScopes();
  assert.ok((await metadata(id))['wsf.workers']?.[worker]?.pendingWake);
  assert.equal((await call('factory.worker.pick', { repo })).profile, 'helper');
  await setting(config, (values) => ({
    ...values, agentProfilePriority: { workerPriority: [{ id: 'scripted' }] },
  }));
  assert.equal((await call('factory.worker.pick', { repo })).profileId, 'scripted');
  writeFileSync(join(root, 'gate', steerMarker), '');
  const activeTools = await steerProbe.result();
  assert.equal(activeTools.pid, steerProbe.ready.pid);
  assert.ok(activeTools.tools.some(({ name }) => name === 'factory_status'));
  await done(a);
  const nextSteerTurn = await toolProbe(a, 'upgrade-steer-next-turn', [['factory_status', {}]]);
  assert.notEqual(nextSteerTurn.pid, steerProbe.ready.pid, 'The next steer prompt must reopen the ACP provider');
  assert.equal(nextSteerTurn.results[0].isError, false, nextSteerTurn.results[0].text);
  await done(a);
  await setting(settings, (values) => ({ ...values, paused: false }));
  await eventually('Pending baseline report was not delivered by updated code', async () =>
    (await reports(a, marker)).length === 1);
  writeFileSync(join(root, 'gate', runningMarker), '');
  const workerTools = await eventually('The original worker did not enumerate updated tools', () =>
    readProbe(`${runningMarker}-tools`));
  assert.equal(workerTools.pid, workerReady.pid);
  assert.deepEqual(workerTools.tools.map(({ name }) => name), ['factory_resume']);
  await done(running);
  await eventually('The original worker turn did not report after the update', async () =>
    (await reports(a, runningMarker)).length === 1);
  const nextTurn = await toolProbe(running, 'upgrade-worker-next-turn', [['factory_resume', {}]]);
  assert.notEqual(nextTurn.pid, workerReady.pid, 'Paseo must reopen the ACP provider to update its launch contract');
  assert.equal(nextTurn.results[0].isError, false, nextTurn.results[0].text);
  await done(running);
  console.log('i/tools PASS both running sessions saw the live MCP tool swap and reopened on their next prompt');
  // The probe runs a second worker turn, so each turn produces its own report.
  await eventually('The two worker turns did not report after the update', async () =>
    (await reports(a, runningMarker)).length === 2);
  console.log('i PASS candidate reload retained the synthetic settings, epoch, checkpoint, running worker and pending report');

  // Manual resume while paused exercises checkpoint parsing and keeps the ACP session.
  await setting(settings, (values) => ({ ...values, paused: true, wakeDebounceSeconds: 0 }));
  assert.deepEqual(lists(await writeChecklist('synthetic-candidate-resume')), preservedLists);
  const candidateResume = await call('factory.resume.apply', { workspaceId: id, agentId: a });
  assert.equal(candidateResume.status, 'sent', candidateResume.detail);
  const candidateResumedCheckpoint = (await scope(repo)).checkpoint;
  assert.equal(candidateResumedCheckpoint.source, 'resume');
  assert.deepEqual(lists(candidateResumedCheckpoint), preservedLists);
  await done(a);
  console.log('i/resume PASS candidate manual resume preserved the checkpoint lists');
  let preparedCheckpoint = null;
  if (baseline) {
    await writeChecklist(preparedTask, baseline.state.activeAgentId, baselineRepo);
    // Re-save the last reply through the normal checkpoint command before
    // rollback. Its newer timestamp keeps the baseline from reparsing it.
    const input = { workspaceId: baseline.workspace.id, fromSteer: baseline.state.activeSteer };
    const preview = await call('factory.checkpoint.preview', input);
    await call('factory.checkpoint', { ...input, fingerprint: preview.fingerprint });
    preparedCheckpoint = (await scope(baselineRepo)).checkpoint;
    assert.equal(preparedCheckpoint.task, preparedTask);
    assert.deepEqual(lists(preparedCheckpoint), preservedLists);
  }
  assert.deepEqual(lists(await writeChecklist(rollbackTask)), preservedLists);
  const rollbackWorker = await start(repo, a, `QA: hold ${rollbackMarker}`, 'scripted', rollbackMarker);
  writeFileSync(join(root, 'gate', rollbackMarker), '');
  await eventually('Synthetic candidate wake missing', async () =>
    (await metadata(id))['wsf.workers']?.[rollbackWorker]?.pendingWake);

  await close();
  await demo('paseo', 'plugin', 'disable', 'workspace-factory');
  writeFileSync(configPath, configBackup);
  renameSync(join(root, 'plugin'), staging);
  renameSync(join(root, 'plugin-baseline'), join(root, 'plugin'));
  await demo('paseo', 'plugin', 'enable', 'workspace-factory');
  assert.ok(existsSync(join(root, 'plugin/cli.mjs')));
  const restored = await scope(repo);
  assert.equal((await call('factory.worker.pick', { repo })).profile, 'helper');
  await checkExtraScopes();
  assert.equal(restored.workspace.id, id);
  assert.equal(restored.state.activeAgentId, a);
  assert.equal(restored.state.epoch, before.state.epoch);
  assert.equal(restored.checkpoint.task, rollbackTask);
  assert.deepEqual(restored.checkpoint.tests, rollbackTests);
  assert.deepEqual(restored.checkpoint.blockers, rollbackBlockers);
  assert.equal((await setting(settings)).paused, true);
  assert.equal((await setting(settings)).wakeDebounceSeconds, 0);
  assert.ok((await metadata(id))['wsf.workers']?.[rollbackWorker]?.pendingWake);

  const rollbackResume = await call('factory.resume.apply', { workspaceId: id, agentId: a });
  assert.equal(rollbackResume.status, 'sent', rollbackResume.detail);
  const resumedCheckpoint = (await scope(repo)).checkpoint;
  if (preparedCheckpoint) {
    const preparedResume = await call('factory.resume.apply', {
      workspaceId: baseline.workspace.id, agentId: baseline.state.activeAgentId,
    });
    assert.equal(preparedResume.status, 'sent', preparedResume.detail);
    assert.deepEqual((await scope(baselineRepo)).checkpoint, preparedCheckpoint);
    console.log('i/prepared PASS re-saving the checkpoint before rollback preserved the lists on resume');
  }
  await done(a);
  await setting(settings, (values) => ({ ...values, paused: false }));
  await eventually('Candidate report was not delivered by the restored baseline', async () =>
    (await reports(a, rollbackMarker)).length === 1, 70);
  assert.equal((await reports(a, marker)).length, 1);
  assert.equal((await reports(a, runningMarker)).length, 2);
  console.log('i PASS rollback retained candidate settings, checkpoint and pending report without repeating earlier reports');
  assert.equal(resumedCheckpoint.task, rollbackTask);
  assert.equal(resumedCheckpoint.next, restored.checkpoint.next);
  assert.deepEqual(lists(resumedCheckpoint), knownBaseline ? baselineLists : preservedLists);
  console.log(knownBaseline
    ? 'i/resume KNOWN LIMITATION manual resume after rollback reproduced the baseline-only list loss'
    : 'i/resume PASS manual resume after rollback preserved the checkpoint contents');
} finally {
  await close();
}
