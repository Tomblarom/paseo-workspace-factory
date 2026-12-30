import assert from 'node:assert/strict';
import { cpSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  agent, busy, call, close, demo, done, enroll, eventually, metadata, paseo, patchMetadata, reports, root, scope, send, setting, start,
} from './acceptance-lib.mjs';

const repo = 'storefront';
const settings = 'factory-supervision';
const marker = 'upgrade-fixture';
const runningMarker = 'upgrade-running';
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

try {
  const before = await scope(repo);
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
  const checkpoint = await eventually('Synthetic checkpoint missing', async () => {
    const status = await scope(repo);
    return status.checkpoint?.task === 'synthetic-upgrade-checkpoint' && status.checkpoint;
  });
  await setting(settings, (values) => ({ ...values, paused: true, wakeDebounceSeconds: 0 }));
  const running = await start(repo, a, `QA: hold ${runningMarker}`, 'scripted', runningMarker);
  const worker = await start(repo, a, `QA: hold ${marker}`, 'scripted', marker);
  writeFileSync(join(root, 'gate', marker), '');
  await eventually('Synthetic pending wake missing', async () => (await metadata(id))['wsf.workers']?.[worker]?.pendingWake);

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
  assert.equal(after.workspace.id, id);
  assert.equal(after.state.activeAgentId, a);
  assert.equal(after.state.epoch, before.state.epoch);
  assert.equal(after.checkpoint.task, checkpoint.task);
  assert.equal((await setting(settings)).paused, true);
  assert.ok(busy(await agent(running)), 'The running baseline worker was lost during reload');
  assert.ok((await metadata(id))['wsf.workers']?.[worker]?.pendingWake);
  await setting(settings, (values) => ({ ...values, paused: false }));
  await eventually('Pending baseline report was not delivered by updated code', async () =>
    (await reports(a, marker)).length === 1);
  writeFileSync(join(root, 'gate', runningMarker), '');
  await eventually('The original running worker did not report after the update', async () =>
    (await reports(a, runningMarker)).length === 1);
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
  renameSync(join(root, 'plugin'), staging);
  renameSync(join(root, 'plugin-baseline'), join(root, 'plugin'));
  await demo('paseo', 'plugin', 'reload', 'workspace-factory');
  const restored = await scope(repo);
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
  assert.equal((await reports(a, runningMarker)).length, 1);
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
