import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { providerFailures } from './provider-failures.mjs';
import {
  add, agent, available, busy, call, close, demo, done, enroll, eventually, handoff, logs, metadata,
  nativeProfiles, paseo, patchMetadata, reports, restart, root, scope, send, setting, start, toolProbe,
} from './acceptance-lib.mjs';

const repo = 'storefront';
const other = 'warehouse';
const supervision = 'factory-supervision';
let ws, extra, a, b, second;
const release = (marker) => writeFileSync(join(root, 'gate', marker), '');
const worker = (id, workspace = ws) => metadata(workspace).then((meta) => meta['wsf.workers']?.[id]);
const entry = (id, workspace = ws) => metadata(workspace).then((meta) => meta['wsf.agents']?.[id]);
const whenWorker = (id, state, workspace) => eventually(`Worker did not become ${state}`, async () => {
  const item = await worker(id, workspace);
  return item?.state === state && item;
});
const running = (id) => eventually('Agent did not start', async () => busy(await agent(id)));
const startWorker = (name, action, scopeName = repo, caller = a) =>
  start(scopeName, caller, `QA: ${action} ${name}`, 'scripted', name);

async function setup() {
  await available('demo-a', 'demo-b', 'demo-c');
  const first = await scope(repo);
  ws = first.workspace.id;
  a = first.state.activeAgentId;
  b = first.steers.find(({ slot }) => slot === 'B').id;
  await paseo('workspace', 'create', '--isolation', 'local', '--path', join(root, other), '--title', 'Main');
  const next = await enroll(other);
  extra = next.workspace.id;
  second = next.state.activeAgentId;
  await setting(supervision, (values) => ({ ...values, wakeDebounceSeconds: 0, staleMinutes: 1, watchdogMinutes: 1 }));
  await Promise.all([send(a, 'QA: done storefront-checkpoint'), send(second, 'QA: done warehouse-checkpoint')]);
  await eventually('Initial scripted checkpoints were not recorded', async () =>
    (await scope(repo)).checkpoint?.task === 'storefront-checkpoint' &&
    (await scope(other)).checkpoint?.task === 'warehouse-checkpoint');
}

async function parallelProjects() {
  const [first, next] = await Promise.all([
    startWorker('parallel-first', 'hold'), startWorker('parallel-second', 'hold', other, second),
  ]);
  await Promise.all([running(first), running(next)]);
  assert.equal(await worker(first, extra), undefined);
  assert.equal(await worker(next, ws), undefined);
  release('parallel-first');
  release('parallel-second');
  await Promise.all([
    eventually('Storefront report missing', async () => (await reports(a, 'parallel-first')).length === 1),
    eventually('Warehouse report missing', async () => (await reports(second, 'parallel-second')).length === 1),
  ]);
  assert.equal((await reports(a, 'parallel-second')).length, 0);
  assert.equal((await reports(second, 'parallel-first')).length, 0);
  return 'both workers ran concurrently and each steer got only its own report';
}

async function pause() {
  await done(a);
  await setting(supervision, (values) => ({ ...values, paused: true }));
  try {
    const id = await startWorker('paused-worker', 'hold');
    await running(id);
    release('paused-worker');
    const item = await whenWorker(id, 'done');
    assert.ok(item.pendingWake);
    await sleep(12_000);
    assert.equal((await reports(a, 'paused-worker')).length, 0);
  } finally {
    await setting(supervision, (values) => ({ ...values, paused: false }));
  }
  await eventually('Queued report did not arrive after resuming', async () => (await reports(a, 'paused-worker')).length === 1);
  return 'pause queued a completed worker report; unpause delivered it once';
}

async function restartDuringWork() {
  await done(a);
  const id = await startWorker('restart-work', 'hold');
  await running(id);
  await eventually('The live worker turn was not recorded before restart', async () => (await entry(id))?.openTurnId);
  const before = await scope(repo);
  await restart();
  const after = await scope(repo);
  assert.equal(after.state.activeAgentId, before.state.activeAgentId);
  assert.equal(after.state.epoch, before.state.epoch);
  try {
    await whenWorker(id, 'interrupted');
  } catch {
    const native = await agent(id);
    const register = await worker(id);
    throw new Error(`native status=${native?.status}, worker register=${register?.state}, open turn=${(await entry(id))?.openTurnId ?? 'none'}; holder and epoch preserved`);
  }
  return 'worker marked interrupted after native restart; active holder and epoch preserved';
}

async function restartDuringHandoff() {
  await available('demo-a', 'demo-b');
  await eventually('Source steer did not become quiescent', async () => {
    const source = await agent(a);
    return source && !busy(source);
  });
  const before = await scope(repo);
  await send(a, 'QA: steer-hold restart-handoff');
  await running(a);
  const request = await handoff(repo, 'B', { callerId: a });
  assert.equal(request.queued, true, JSON.stringify(request));
  assert.equal((await metadata(ws)).wsf.queuedSwitch?.toId, b);
  await restart();
  await eventually('Queued handoff remained after the aborted source turn', async () =>
    !(await metadata(ws)).wsf.queuedSwitch, 80);
  const after = await scope(repo);
  assert.equal(after.state.epoch, before.state.epoch);
  assert.equal(after.state.activeAgentId, a);
  assert.equal((await logs(b)).items.filter((item) => item.type === 'user_message' && /handoff/i.test(item.text)).length, 0);
  const retry = await handoff(repo, 'B', { language: 'de' });
  assert.equal(retry.applied, true);
  assert.equal(retry.epoch, before.state.epoch + 1);
  assert.match(retry.packet, /Übergabe|Steuerung|aktiv/i);
  await done(b);
  await handoff(repo, 'A', { deliver: 'none' });
  return 'in-flight request did not advance epoch; retry advanced once and returned a German handoff';
}

async function handoffWithMixedCheckpoint() {
  const marker = 'mixed-handoff-checkpoint';
  await done(a);
  const before = await scope(repo);
  await send(a, `QA: steer-hold-mixed ${marker}`);
  await running(a);
  const request = await handoff(repo, 'B', { callerId: a });
  assert.equal(request.queued, true);
  release(marker);
  await eventually('The mixed checkpoint did not release the queued handoff', async () => {
    const current = await scope(repo);
    return current.state.activeAgentId === b && current.state.epoch === before.state.epoch + 1;
  });
  const packet = await eventually('The new steer did not receive the handoff', async () =>
    (await logs(b)).items.find(({ type, text }) => type === 'user_message' && text.includes(marker)));
  assert.match(packet.text, /^tests: smoke passed; E2E: import failed$/m);
  await done(b);
  await handoff(repo, 'A', { deliver: 'none' });
  return 'the final mixed checkpoint released the queued handoff and preserved the failed test';
}

async function workerFailures() {
  await available('demo-a', 'demo-c');
  const lead = (await scope(repo)).state.activeAgentId;
  const hanging = await startWorker('hung-worker', 'hold', repo, lead);
  await running(hanging);
  const warning = 'turn still running past the stale threshold';
  const warnings = async () => (await reports(lead, 'hung-worker')).filter(({ text }) => text.includes(warning));

  let failure;
  try {
    const aborting = await startWorker('aborted-worker', 'hold', repo, lead);
    await running(aborting);
    await paseo('stop', aborting);
    await whenWorker(aborting, 'interrupted');
    assert.equal((await worker(aborting)).autoResume, undefined);

    const missing = await startWorker('missing-checkpoint', 'no-checkpoint', repo, lead);
    await whenWorker(missing, 'partial');
    await eventually('No checkpoint reminder was recorded', async () => (await worker(missing))?.missingCheckpointReminded);
    assert.equal((await reports(lead, 'missing-checkpoint')).length, 1);
  } catch (error) {
    failure = error;
  }

  try {
    await eventually('The overdue turn warning did not arrive', async () => (await warnings()).length > 0, 145);
    assert.ok(busy(await agent(hanging)), 'The overdue worker was stopped');
    assert.equal((await worker(hanging)).state, 'running');
    await sleep(65_000);
    assert.equal((await warnings()).length, 1);
  } finally {
    if (busy(await agent(hanging))) {
      await paseo('stop', hanging);
      await whenWorker(hanging, 'interrupted');
    }
  }
  if (failure) throw failure;
  return 'abort → interrupted without retry; no CHECKPOINT → partial with one reminder; overdue active turn warned once';
}

async function workerRetry() {
  const lead = (await scope(repo)).state.activeAgentId;
  await done(lead);
  const faultWorker = (marker, action) =>
    start(repo, lead, `QA: ${action} ${marker}`, 'scripted', `Importer (${action})`);
  const network = await faultWorker('retry-network', 'network');
  const provider = await faultWorker('retry-provider', 'provider');
  const quota = await faultWorker('retry-quota', 'limit');
  const retries = await Promise.all([network, provider, quota].map(async (id) => {
    const item = await whenWorker(id, 'interrupted');
    assert.ok(item.autoResume && !item.autoResume.attempted, 'Transient failure did not queue a retry');
    return item.autoResume;
  }));
  release('retry-network');
  await restart();
  const resumeCount = async (id) => (await logs(id)).items.filter(({ type, text }) =>
    type === 'user_message' && text.includes('Resume brief for')).length;
  try {
    await eventually('The network retry did not finish', async () => (await worker(network))?.state === 'done', 85);
  } catch (error) {
    const [item, native, count] = await Promise.all([worker(network), agent(network), resumeCount(network)]);
    throw new Error(`${error.message}: worker=${item?.state}, native=${native?.status}, attempted=${Boolean(item?.autoResume?.attempted)}, resume messages=${count}`);
  }
  const retryMessage = (await logs(network)).items.find(({ type, text }) =>
    type === 'user_message' && text.includes('Resume brief for'));
  assert.match(retryMessage?.text ?? '', /^Task: QA: network retry-network$/m);
  await eventually('Provider retry did not settle', async () => {
    const item = await worker(provider);
    return item?.lastFinishedTurnId !== retries[1].turnId && item?.state === 'interrupted';
  }, 65);
  assert.equal(await resumeCount(quota), 0);
  assert.deepEqual((await worker(quota)).autoResume, retries[2]);

  await setting(supervision, (values) => ({ ...values, paused: true }));
  const register = (await metadata(ws))['wsf.workers'];
  const retry = register[quota].autoResume;
  assert.ok(retry.quotaLimit);
  const resetAt = new Date(Date.now() - 1).toISOString();
  await patchMetadata(ws, { 'wsf.workers': { ...register, [quota]: { ...register[quota], autoResume: {
    ...retry, quotaLimit: { ...retry.quotaLimit, resetAt },
  } } } });
  release('retry-quota');
  await restart();
  await setting(supervision, (values) => ({ ...values, paused: false }));
  await whenWorker(quota, 'done');
  await sleep(45_000);
  assert.deepEqual(await Promise.all([network, provider, quota].map(resumeCount)), [1, 1, 1]);
  return 'network retry survived restart; repeated provider fault attempted once; quota retry waited for the synthetic reset';
}

async function retryAfterHandoff() {
  const before = await scope(repo);
  assert.equal(before.state.activeAgentId, a);
  await done(a);
  await setting(supervision, (values) => ({ ...values, paused: true }));
  const marker = 'retry-after-handoff';
  const id = await start(repo, a, `QA: network ${marker}`, 'scripted', 'Import worker');
  const retry = (await whenWorker(id, 'interrupted')).autoResume;
  assert.ok(retry && !retry.attempted);
  assert.equal(retry.epoch, before.state.epoch);
  const switched = await handoff(repo, 'B', { deliver: 'none' });
  assert.equal(switched.applied, true);
  assert.equal(switched.epoch, before.state.epoch + 1);
  assert.equal((await agent(id)).labels['wsf.owner'], 'B');
  assert.deepEqual((await worker(id)).autoResume, retry);
  release(marker);
  await setting(supervision, (values) => ({ ...values, paused: false }));
  await eventually('The queued retry did not complete after handoff', async () => (await worker(id))?.state === 'done', 85);
  await eventually('The new steer did not receive the completed worker report', async () =>
    (await reports(b, marker)).filter(({ text }) => text.includes('result reported')).length === 1);
  assert.equal((await reports(a, marker)).length, 0);
  assert.equal((await logs(id)).items.filter(({ type, text }) =>
    type === 'user_message' && text.includes('Resume brief for')).length, 1);
  await done(b);
  await handoff(repo, 'A', { deliver: 'none' });
  return 'the original queued retry ran once after A → B and B received the result';
}

async function simulateReset(workspace, agentId, resetAt) {
  // ACP's error has no structured reset timestamp. The driver supplies one
  // on the synthetic metadata entry without scraping the provider's text.
  const entries = (await metadata(workspace))['wsf.agents'];
  assert.ok(entries[agentId]?.quotaLimit);
  const updated = { ...entries[agentId], quotaLimit: { ...entries[agentId].quotaLimit, resetAt } };
  await patchMetadata(workspace, { 'wsf.agents': { ...entries, [agentId]: updated } });
}

async function quota(provider) {
  await available('demo-a', 'demo-b');
  let current = await scope(repo);
  if (current.state.activeSteer !== 'A') await handoff(repo, 'A', { deliver: 'none' });
  current = await scope(repo);
  const oldBackupTurn = (await entry(b))?.lastTurnId;
  const checkpoint = provider ? `quota-checkpoint-${provider}` : 'quota-checkpoint';
  await send(a, `QA: done ${checkpoint}`);
  await eventually('Quota test checkpoint missing', async () => (await scope(repo)).checkpoint?.task === checkpoint);
  const oldSourcePrompts = (await logs(a)).items.filter(({ type }) => type === 'user_message').length;
  const oldTargetPrompts = (await logs(b)).items.filter(({ type }) => type === 'user_message').length;
  await send(a, provider ? `QA: provider-limit ${provider}` : 'QA: limit scripted-limit');
  const limit = await eventually('Simulated ACP limit was not recorded', async () => (await entry(a))?.quotaLimit);
  const transferred = await eventually('Automatic quota handoff did not activate B', async () => {
    const status = await scope(repo);
    return status.state.activeAgentId === b && status;
  });
  assert.equal(transferred.state.epoch, current.state.epoch + 1);
  console.log(`d evidence: automatic limit handoff A → B, epoch ${transferred.state.epoch}`);
  await eventually('The quota handoff turn did not settle', async () => {
    const backup = await entry(b);
    return backup?.outcome === 'completed' && backup.lastTurnId !== oldBackupTurn && !busy(await agent(b));
  });
  const sourceTurns = (await logs(a)).items.filter(({ type }) => type === 'user_message');
  const targetTurns = (await logs(b)).items.filter(({ type }) => type === 'user_message');
  assert.equal(sourceTurns.length, oldSourcePrompts + 1, 'No follow-up to the limited steer');
  assert.equal(targetTurns.length, oldTargetPrompts + 1, 'Exactly one continuation to the successor');
  assert.match(targetTurns.at(-1).text, new RegExp(checkpoint), 'The continuation carries the checkpoint');
  await simulateReset(ws, a, new Date(Date.parse(limit.at) + 1).toISOString());
  await eventually('Return to A stayed blocked after the elapsed reset', async () => {
    const active = await scope(repo);
    if (active.state.activeAgentId === a) return true;
    try {
      return (await handoff(repo, 'A')).applied;
    } catch (error) {
      if (!/Workspace lock .* is held by another process/.test(error.message)) throw error;
      return false;
    }
  });
  assert.equal((await scope(repo)).state.epoch, transferred.state.epoch + 1);
  await eventually('No successful continuation after the elapsed reset', async () => {
    const state = await entry(a);
    return state?.outcome === 'completed' && !state.quotaLimit && !state.needsResume;
  });
  return 'ACP limit triggered automatic A → B handoff; injected elapsed reset admitted a confirmed return to A, which completed';
}

async function replayProviderLimits() {
  const cases = Object.keys(providerFailures);
  for (const provider of cases) await quota(provider);
  return `${cases.join(', ')} adapter-shaped failures each transferred once and returned after an injected reset`;
}

async function replayAntigravityAdapter() {
  await available('demo-agy');
  const created = await add(repo, 'C', 'replayGemini');
  const gemini = created.agentId;
  assert.ok(gemini, created.text);
  await handoff(repo, 'C', { deliver: 'none' });
  assert.equal((await scope(repo)).state.activeAgentId, gemini);
  await send(gemini, 'QA: done native-acp-checkpoint');
  await eventually('The derived Antigravity adapter did not complete its primer', async () =>
    (await scope(repo)).checkpoint?.task === 'native-acp-checkpoint');
  const before = await scope(repo);
  const marker = 'native-acp-worker-report';
  const id = await startWorker(marker, 'hold', repo, gemini);
  await running(id);
  await setting(supervision, (values) => ({ ...values, paused: true }));
  try {
    await send(gemini, 'QA: provider-limit antigravity');
    await eventually('Antigravity warning + end_turn was not interpreted as a quota failure', async () => {
      const saved = await entry(gemini);
      return saved?.routeFailure?.kind === 'limit' && saved?.outcome === 'failed';
    });
    release(marker);
    await eventually('The attached result was not queued behind the hard limit', async () =>
      (await worker(id))?.pendingWake);
    assert.equal((await scope(repo)).state.epoch, before.state.epoch);
  } finally {
    await setting(supervision, (values) => ({ ...values, paused: false }));
  }
  const result = await eventually('Antigravity replay did not hand off', async () => {
    const current = await scope(repo);
    return current.state.activeAgentId !== gemini && current;
  });
  assert.equal(result.state.epoch, before.state.epoch + 1);
  const items = (await logs(gemini)).items;
  assert.equal(items.filter(({ type }) => type === 'user_message').length, 2);
  assert.ok(items.some(({ type, text }) => type === 'assistant_message' && text.includes('RESOURCE_EXHAUSTED')));
  const successor = result.state.activeAgentId;
  await done(successor);
  const delivered = async () => (await logs(successor)).items.filter(({ type, text }) =>
    type === 'user_message' && text.includes(marker));
  await eventually('The successor did not receive the attached worker result', async () => (await delivered()).length > 0);
  assert.equal((await delivered()).length, 1);
  assert.equal((await worker(id))?.pendingWake ?? null, null);
  return 'native Antigravity warning with end_turn transferred control once and delivered one queued worker result only to the successor';
}

async function resumeAfterQuotaReset() {
  await available('demo-a', 'demo-c');
  // A workspace can stay on its current steer during a limit even when the host defaults to creation.
  const beforeSettings = await setting('factory-config');
  await setting('factory-config', (values) => ({ ...values, noSuitableSteer: 'create' }));
  await call('factory.limit.policy', { workspaceId: extra, policy: 'stay' });
  try {
    const before = await scope(other);
    assert.equal(before.limitPolicy, 'stay');
    assert.equal(before.steers.filter(({ archivedAt }) => !archivedAt).length, 1);
    const marker = 'quota-after-reset';
    const id = await startWorker(marker, 'hold', other, second);
    await running(id);
    await send(second, 'QA: limit scripted-reset-limit');
    await eventually('The only steer was not marked quota-limited', async () => (await entry(second, extra))?.quotaLimit);
    release(marker);
    await eventually('Report did not queue behind the hard limit', async () => (await worker(id, extra))?.pendingWake);
    assert.equal((await reports(second, marker)).length, 0);
    assert.equal((await scope(other)).state.epoch, before.state.epoch);
    await simulateReset(extra, second, new Date(Date.now() + 5_000).toISOString());
    await eventually('Queued report did not continue after the simulated reset', async () => (await reports(second, marker)).length === 1);
    const after = await scope(other);
    assert.equal(after.state.activeAgentId, second);
    assert.equal(after.state.epoch, before.state.epoch);
    assert.equal(after.steers.filter(({ archivedAt }) => !archivedAt).length, 1);
    return 'workspace stay override kept the current steer and delivered one queued report after reset at the same epoch';
  } finally {
    await call('factory.limit.policy', { workspaceId: extra, policy: null });
    await setting('factory-config', () => beforeSettings);
  }
}

async function uninstall() {
  await demo('paseo', 'plugin', 'remove', 'workspace-factory');
  assert.ok(!(await paseo('plugin', 'ls')).some(({ id }) => id === 'workspace-factory'));
  assert.ok(!existsSync(join(root, 'daemon/plugin-settings/workspace-factory')));
  assert.equal((await metadata(ws)).wsf.scope.id, repo);
  await assert.rejects(call('factory.status', { repo }), /plugin|handler/i);
  await send(a, 'QA: done uninstall-native-chat');
  await eventually('Native chat failed after plugin removal', async () =>
    (await logs(a)).items.some((item) => item.type === 'assistant_message' && item.text.includes('uninstall-native-chat')));
  return 'plugin entry, Factory RPC and settings removed; scratch workspace metadata and native chat survived';
}

async function profileRouting() {
  const pick = await call('factory.worker.pick', { repo: other, profile: 'Scripted' });
  assert.equal(pick.profileId, 'scripted');
  assert.equal(pick.thinking, 'focused');
  const workerId = await start(other, second, 'QA: done native-profile-worker', 'scripted');
  await done(workerId);
  assert.equal((await agent(workerId)).model, 'fast');
  const standby = await add(other, 'C', 'Checks');
  assert.equal((await agent(standby.agentId)).model, 'max');
  await done(second);
  const switched = await handoff(other, 'C', { deliver: 'none' });
  assert.equal(switched.applied, true);
  assert.match(switched.packet, /thinking focused\) \(Helper\).*factory_worker/);
  assert.equal((await scope(other)).state.activeAgentId, standby.agentId);
  await handoff(other, 'A', { deliver: 'none' });
  await paseo('archive', standby.agentId);

  const saved = await nativeProfiles();
  const config = await setting('factory-config');
  try {
    await nativeProfiles((profiles) => [...profiles, { id: 'Scripted', name: 'Other route', provider: 'demo-a', model: 'large' }]);
    await assert.rejects(call('factory.worker.pick', { repo: other, profile: 'Scripted' }), /ambiguous.*id:/i);
    assert.equal((await call('factory.worker.pick', { repo: other, profile: pick.selector })).profileId, 'scripted');
    await assert.rejects(call('factory.steer.add.preview', { repo: other, slot: 'D', spec: 'demo-a/large', profile: 'id:checks' }),
      /either.*profile/i);
    await nativeProfiles(() => saved.map((profile) => profile.id === 'scripted' ? { ...profile, model: undefined } : profile));
    await setting('factory-config', (values) => ({ ...values, sensitiveProfileIds: [...values.sensitiveProfileIds, 'scripted'] }));
    await assert.rejects(call('factory.worker.pick', { repo: other }), /sensitive profile "Helper"/i);
    await setting('factory-config', () => config);
    await nativeProfiles(() => saved);
    await nativeProfiles((profiles) => profiles.map((profile) => profile.id === 'helper' ? { ...profile, name: 'Renamed helper' } : profile));
    assert.equal((await call('factory.worker.pick', { repo: other })).profile, 'Renamed helper');
    await nativeProfiles((profiles) => profiles.filter((profile) => profile.id !== 'helper'));
    const fallback = await call('factory.worker.pick', { repo: other });
    assert.equal(fallback.profileId, 'scripted');
    assert.match(fallback.skipped[0].reason, /Deleted or missing/);
  } finally {
    await nativeProfiles(() => saved);
    await setting('factory-config', () => config);
  }
  return 'native profile names and IDs resolved through Factory RPCs, worker and steer created, handover carried the current worker profile';
}

async function agentToolRouting() {
  const foreign = await toolProbe(a, 'scope-foreign-assignment', [
    ['factory_assign', { scope: other, task: 'Review the sample export' }],
  ]);
  assert.equal(foreign.results[0].isError, true);
  assert.equal((await metadata(extra))['wsf.assignment'], undefined);
  await done(a);
  const local = await toolProbe(a, 'scope-local-assignment', [
    ['factory_assign', { scope: repo, task: 'Review the sample export', next: 'Report the review' }],
    ['factory_assign', { confirm: '$confirm' }],
  ]);
  assert.equal(local.results[1].isError, false, local.results[1].text);
  await eventually('Assignment did not carry its next step', async () => (await logs(a)).items.some(
    ({ type, text }) => type === 'user_message' && text.startsWith('Assignment for storefront') && text.includes('next: Report the review')));
  await done(a);
  const steerCalls = [
    ['factory_status', {}],
    ['factory_resume', {}],
    ['factory_checkpoint', { task: 'Tool checkpoint', next: 'start worker' }],
    ['factory_worker', {}],
    ['factory_worker', { task: 'QA: tools worker-first-turn {"calls":[["factory_resume",{}]]}', title: 'First-turn worker' }],
    ['factory_worker', { task: 'QA: hold tool-worker', title: 'Tool worker', profile: 'id:scripted' }],
    ['factory_steer_add', { slot: 'C', profile: 'id:checks' }],
    ['factory_handover', { to: 'C' }],
    ['factory_handover', { to: 'C', confirm: '$confirm' }],
  ];
  const checked = await toolProbe(a, 'steer-tool-roundtrip', steerCalls);
  assert.deepEqual(checked.results.map(({ name }) => name), steerCalls.map(([name]) => name));
  for (const result of checked.results) assert.equal(result.isError, false, `${result.name}: ${result.text}`);
  const firstTurn = await eventually('The first-turn worker did not call its resume tool', () => {
    const path = join(root, 'gate', 'worker-first-turn-tools');
    return existsSync(path) && JSON.parse(readFileSync(path, 'utf8'));
  });
  assert.equal(firstTurn.results[0].isError, false, firstTurn.results[0].text);
  await eventually('The scripted tool handover did not settle', async () => (await scope(repo)).state.activeSteer === 'C');
  const register = (await metadata(ws))['wsf.workers'];
  const workerId = Object.keys(register).find((id) => register[id].task.includes('tool-worker'));
  assert.ok(workerId);
  const target = (await scope(repo)).state.activeAgentId;
  await eventually('The standby did not finish its handover reply', async () =>
    (await logs(target)).items.some(({ type, text }) => type === 'assistant_message' && text.includes('Ready to continue from the handover.')));
  await done(target);
  const takeover = await toolProbe(a, 'standby-tool-takeover', [
    ['factory_handover', { to: 'A' }], ['factory_handover', { to: 'A', confirm: '$confirm' }],
  ]);
  assert.equal(takeover.results[1].isError, false, takeover.results[1].text);
  assert.match(takeover.results[1].text, /Resume brief for storefront/);
  assert.equal((await scope(repo)).state.activeAgentId, a);
  release('tool-worker');
  await done(workerId);
  const workerCheck = await toolProbe(workerId, 'worker-tool-roundtrip', [['factory_resume', {}]]);
  assert.deepEqual(workerCheck.tools.map(({ name }) => name), ['factory_resume']);
  assert.equal(workerCheck.results[0].isError, false, workerCheck.results[0].text);
  assert.equal((await agent(workerId)).labels['paseo.parent-agent-id'], a);
  await paseo('archive', target);
  await available('no-tools');
  const disabled = await start(other, second, 'QA: done disabled-tools-worker', 'id:restricted', 'Disabled tools worker');
  await done(disabled);
  const disabledCheck = await toolProbe(disabled, 'disabled-provider');
  assert.deepEqual(disabledCheck.tools, []);
  const panel = await call('factory.status', { workspaceId: extra, workspaceView: true });
  assert.ok(panel.toolsUnavailable?.includes('Disabled tools worker'), JSON.stringify(panel.toolsUnavailable));
  if (process.env.DEMO_TOOLS_UI === '1') {
    await demo('node', new URL('./acceptance-ui.mjs', import.meta.url).pathname, 'restricted', extra);
  }
  const outsideAssignment = { repo: other, task: 'Review the sample fixture' };
  await assert.rejects(call('factory.assign.preview', { ...outsideAssignment, callerId: disabled }), /not the active Factory steer/);
  const { fingerprint } = await call('factory.assign.preview', outsideAssignment);
  const assigned = await call('factory.assign', { ...outsideAssignment, fingerprint });
  assert.equal(assigned.delivered, true, assigned.deliveryError);
  await done(second);
  const bytes = (tools) => Buffer.byteLength(JSON.stringify(tools));
  return `MCP steer and worker round trips complete. Serialized schemas: steer ${bytes(checked.tools)} B, worker ${bytes(workerCheck.tools)} B`;
}

async function coordinatorRouting() {
  await available('demo-local');
  const directory = join(root, 'coordination');
  mkdirSync(directory);
  const workspace = await paseo('workspace', 'create', '--isolation', 'local', '--path', directory, '--title', 'Main');
  const workspaceId = workspace.id ?? workspace.workspaceId;
  const created = await paseo('run', '--workspace', workspaceId, '--provider', 'demo-a/large', '--title', 'Steer A', '--no-wait', 'QA: primer hub');
  const coordinator = created.id ?? created.agentId;
  assert.ok(coordinator, JSON.stringify(created));
  await done(coordinator);
  assert.deepEqual((await toolProbe(coordinator, 'before-coordinator-adoption')).tools, []);
  await done(coordinator);
  const plan = await call('factory.plan', { hub: [`workspace:${workspaceId}`], adopt: { A: coordinator } });
  assert.equal(plan.plans[0].status, 'pending', JSON.stringify(plan.plans[0].conflicts));
  assert.equal((await call('factory.apply', { hash: plan.hash })).report[0].status, 'complete');
  assert.equal((await scope('hub')).state.activeAgentId, coordinator);
  await close();
  await demo('paseo', 'plugin', 'reload', 'workspace-factory');

  async function probe(marker, calls, expectedErrors = []) {
    const result = await toolProbe(coordinator, `coord-${marker}`, calls);
    for (const [index, call] of result.results.entries()) {
      assert.equal(call.isError, expectedErrors.includes(index), `${call.name}: ${call.text}`);
    }
    await done(coordinator);
    return result;
  }
  const target = { scope: other };
  const model = 'demo-local/some-model';
  const spec = `demo-local/${model}`;
  await setting('factory-config', (values) => ({ ...values, agentProfilePriority: {
    ...values.agentProfilePriority, workerPriority: [{ id: 'nested' }, ...values.agentProfilePriority.workerPriority],
  } }));
  await send(second, 'QA: done coordinator-checkpoint');
  await done(second);
  const initial = await probe('reads', [
    ['factory_scopes', {}], ['factory_status', target], ['factory_status', { ...target, json: true }],
    ['factory_workers', target], ['factory_resume', target], ['factory_worker', { ...target, list: true }],
    ['factory_worker', { ...target, profile: 'id:nested' }], ['factory_checkpoint', { ...target, fromAgent: second }],
  ]);
  assert.equal(initial.tools.length, 9);
  assert.match(initial.results[0].text, /warehouse \(dir\)/);
  assert.match(initial.results[1].text, /warehouse/);
  const readStatus = JSON.parse(initial.results[2].text);
  assert.equal(readStatus.workspace.id, extra);
  assert.match(initial.results[4].text, /Resume brief for warehouse/);
  assert.match(initial.results[5].text, /Worker priority/);
  assert.ok(initial.results[6].text.includes(spec));
  assert.equal((await scope(other)).checkpoint.task, 'coordinator-checkpoint');

  const assignment = { ...target, to: readStatus.state.activeSteer, expectEpoch: readStatus.state.epoch, task: 'coordinator-assignment' };
  const preview = await probe('assign-preview', [
    ['factory_assign', { ...assignment, to: 'Z' }], ['factory_assign', { ...assignment, expectEpoch: assignment.expectEpoch + 1 }],
    ['factory_assign', assignment],
  ], [0, 1]);
  assert.match(preview.results[0].text, /not active/i);
  assert.match(preview.results[1].text, /epoch/i);
  assert.equal((await scope(other)).checkpoint.task, 'coordinator-checkpoint');
  const confirm = preview.results[2].text.match(/Confirm with ([\da-f]{16})/)?.[1];
  assert.ok(confirm);
  const confirmed = await probe('assign-confirm', [['factory_assign', { confirm }], ['factory_assign', { confirm }]], [1]);
  assert.match(confirmed.results[1].text, /already used/i);
  await eventually('Assignment report did not reach the hub', async () =>
    (await metadata(extra))['wsf.assignment']?.reportedAt && (await logs(coordinator)).items.some(
      ({ type, text }) => type === 'user_message' && text.includes('coordinator-assignment') && !text.startsWith('QA:')));
  await done(second);

  await probe('create', [
    ['factory_worker', { ...target, profile: 'id:nested', title: 'Sample profile worker', task: 'QA: done coord-profile-worker' }],
    ['factory_worker', { ...target, model: spec, title: 'Sample explicit worker', task: 'QA: hold coord-explicit-worker' }],
    ['factory_worker', { ...target, profile: 'id:recoverable', title: 'Sample recovery worker', task: 'QA: hold coord-resume-worker' }],
    ['factory_steer_add', { ...target, slot: 'D', profile: 'id:nested' }],
    ['factory_steer_add', { ...target, slot: 'E', model: spec }],
  ]);
  const register = (await metadata(extra))['wsf.workers'];
  const explicitWorker = Object.keys(register).find((id) => register[id].task?.includes('coord-explicit-worker'));
  const profileWorker = Object.keys(register).find((id) => register[id].task?.includes('coord-profile-worker'));
  const recoveryWorker = Object.keys(register).find((id) => register[id].task?.includes('coord-resume-worker'));
  assert.ok(explicitWorker && profileWorker && recoveryWorker);
  for (const id of [explicitWorker, profileWorker]) {
    const value = await agent(id);
    assert.equal(value.model, model);
    assert.equal(value.labels['wsf.owner'], readStatus.state.activeSteer);
  }
  const beforeHandoff = await scope(other);
  for (const slot of ['D', 'E']) assert.equal(beforeHandoff.steers.find((steer) => steer.slot === slot).model, model);
  const workerBrief = await probe('worker-brief', [
    ['factory_workers', target], ['factory_resume', { ...target, agent: explicitWorker }],
  ]);
  assert.match(workerBrief.results[0].text, /coord-explicit-worker/);
  assert.match(workerBrief.results[1].text, /coord-explicit-worker/);

  await done(second);
  const backup = beforeHandoff.steers.find(({ slot }) => slot === 'D');
  await probe('switch', [
    ['factory_handover', { ...target, agent: backup.id }],
    ['factory_handover', { ...target, agent: backup.id, confirm: '$confirm' }],
  ]);
  const switched = await scope(other);
  assert.equal(switched.state.activeAgentId, backup.id);
  assert.equal(switched.state.epoch, beforeHandoff.state.epoch + 1);
  assert.equal((await agent(explicitWorker)).labels['wsf.owner'], 'D');
  await eventually('The handover lost the slash-qualified model', async () => (await logs(backup.id)).items.some(
    ({ type, text }) => type === 'user_message' && text.startsWith('Steer handoff for warehouse') && text.includes(spec)));
  await paseo('stop', recoveryWorker);
  await whenWorker(recoveryWorker, 'interrupted', extra);
  release('coord-resume-worker');
  await probe('worker-resume', [['factory_resume', { ...target, agent: recoveryWorker, resume: true }]]);
  await whenWorker(recoveryWorker, 'done', extra);
  release('coord-explicit-worker');
  await whenWorker(explicitWorker, 'done', extra);
  return `Adopted coordinator exercised every cross-scope command, including confirmation, remote worker recovery and handover. Schema: ${Buffer.byteLength(JSON.stringify(initial.tools))} B`;
}

const cases = {
  t: agentToolRouting,
  p: profileRouting,
  g: parallelProjects,
  h: pause,
  'e/work': restartDuringWork,
  'e/handoff': restartDuringHandoff,
  'c/mixed-checkpoint': handoffWithMixedCheckpoint,
  f: workerFailures,
  'f/retry-handoff': retryAfterHandoff,
  'f/retry': workerRetry,
  d: quota,
  'd/reset': resumeAfterQuotaReset,
  x: coordinatorRouting,
  'd/provider-limits': replayProviderLimits,
  'd/agy-adapter': replayAntigravityAdapter,
  j: uninstall,
};
const selected = process.argv.slice(2);
assert.ok(selected.every((label) => Object.hasOwn(cases, label)), `Choose ${Object.keys(cases).join(', ')}`);
let failed = false;
try {
  await setup();
  for (const [label, action] of Object.entries(cases)) {
    if (selected.length && !selected.includes(label)) continue;
    try {
      console.log(`${label} PASS ${await action()}`);
    } catch (error) {
      failed = true;
      console.error(`${label} FAIL ${error.message}`);
    }
  }
  process.exitCode = Number(failed);
} finally {
  await close();
}
