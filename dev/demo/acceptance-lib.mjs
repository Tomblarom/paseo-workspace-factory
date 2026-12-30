import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

export const root = process.env.DEMO_ROOT;
export const endpoint = new URL(process.env.PASEO_WS_URL);
assert.match(root, /^\/tmp\/factory-[a-zA-Z0-9_-]+$/);
assert.equal(process.env.HOME, join(root, 'home'));
assert.equal(process.env.PASEO_HOME, join(root, 'daemon'));
assert.equal(endpoint.hostname, '127.0.0.1');
assert.ok(Number(endpoint.port) >= 10240);

const here = fileURLToPath(new URL('.', import.meta.url));
const exec = promisify(execFile);
const require = createRequire(process.env.DEMO_PASEO_CLI);
const load = (name) => import(pathToFileURL(require.resolve(name)).href);
const [{ createPaseoClient }, { DaemonClient }, { readLocalCredentialForTarget }] = await Promise.all([
  load('@getpaseo/client'),
  load('@getpaseo/client/internal/daemon-client'),
  load('@getpaseo/server/daemon-control'),
]);
const connection = {
  url: endpoint.href,
  reconnect: { enabled: false },
  logger: { debug() {}, info() {}, warn() {}, error() {} },
};
let rpc;
let sdk;

async function connect() {
  const client = createPaseoClient(connection);
  await client.connect();
  return client;
}

async function connectPluginRpc() {
  const client = new DaemonClient({
    ...connection,
    clientId: 'wsf-demo-baseline',
    localCredential: () => readLocalCredentialForTarget(process.env.PASEO_HOME, endpoint.host) ?? undefined,
  });
  await client.connect();
  return client;
}

export async function demo(...args) {
  const { stdout } = await exec(join(here, 'demo'), args, {
    env: { ...process.env, DEMO_PORT: endpoint.port },
    timeout: 60_000,
  });
  return stdout;
}
export async function paseo(...args) {
  return JSON.parse(await demo('paseo', ...args, '--json'));
}
export async function call(method, input = {}) {
  rpc ??= await connectPluginRpc();
  return rpc.invokePluginRpc('workspace-factory', method, input);
}
export async function close() {
  await Promise.all([rpc?.close(), sdk?.close()]);
  rpc = sdk = null;
}
export async function toolProbe(id, marker, calls = [], gate) {
  await send(id, `QA: tools ${marker} ${JSON.stringify({ calls, gate })}`);
  const file = (suffix) => {
    const path = join(root, 'gate', `${marker}-${suffix}`);
    return eventually(`Scripted agent did not record ${marker}-${suffix}`, () =>
      existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null);
  };
  return gate ? { ready: await file('ready'), result: () => file('tools') } : file('tools');
}
export async function nativeProfiles(edit) {
  sdk ??= await connect();
  const { config } = await sdk.config.get();
  const agentProfiles = config.agentProfiles ?? [];
  if (edit) await sdk.config.patch({ agentProfiles: edit(agentProfiles) });
  return agentProfiles;
}
export async function agent(id) {
  sdk ??= await connect();
  return (await sdk.agents.ref(id).refresh())?.agent;
}
export async function metadata(id) {
  sdk ??= await connect();
  return (await sdk.workspaces.ref(id).refresh())?.metadata ?? {};
}
export async function patchMetadata(id, patch) {
  rpc ??= await connectPluginRpc();
  return rpc.setWorkspaceMetadata(id, patch);
}
export async function scope(repo) {
  const status = await call('factory.status', { repo });
  assert.ok(status.workspace?.id, `No enrolled workspace for ${repo}`);
  return status;
}
export async function enroll(repo) {
  const plan = await call('factory.plan', { local: [join(root, repo)] });
  assert.equal(plan.plans?.[0]?.status, 'pending', JSON.stringify(plan.plans));
  const applied = await call('factory.apply', { hash: plan.hash });
  assert.equal(applied.report?.[0]?.status, 'complete', JSON.stringify(applied.report));
  return scope(repo);
}
export async function add(repo, slot, profile) {
  const input = { repo, slot, profile };
  const { fingerprint, revision, creationId } = await call('factory.steer.add.preview', input);
  return call('factory.steer.add', { ...input, fingerprint, revision, creationId });
}
export async function start(repo, callerId, task, profile, title) {
  const worker = await call('factory.worker.start', { repo, callerId, task, profile, title, apply: true });
  assert.ok(worker.agentId, worker.text);
  return worker.agentId;
}
export async function handoff(repo, to, { callerId, deliver = 'send', language = 'en' } = {}) {
  const input = { repo, to, callerId, language };
  const preview = await call('factory.switch.preview', input);
  return call('factory.switch', { ...input, deliver, fingerprint: preview.fingerprint });
}
export async function eventually(description, read, seconds = 40) {
  const deadline = Date.now() + seconds * 1_000;
  do {
    const value = await read();
    if (value) return value;
    await sleep(350);
  } while (Date.now() < deadline);
  throw new Error(description);
}
export const send = (id, prompt) => paseo('send', id, '--no-wait', prompt);
export const busy = (value) => Boolean(value?.activeTurn) || ['running', 'initializing'].includes(value?.status);
export const done = (id) => eventually('Agent did not become idle', async () => {
  const snapshot = await agent(id);
  return snapshot?.status === 'idle' && !busy(snapshot) && snapshot;
});
export const available = (...ids) => eventually(`Providers not ready: ${ids.join(', ')}`, async () => {
  const entries = await paseo('provider', 'ls');
  return ids.every((id) => entries.some((entry) => entry.provider === id && entry.status === 'available'));
});
export const logs = (id) => paseo('logs', id, '--tail', '200');
export async function reports(id, marker = '') {
  return (await logs(id)).items.filter((item) =>
    item.type === 'user_message' && item.text.startsWith('[factory]') && item.text.includes(marker));
}
export async function setting(name, edit) {
  const { status, revision, values } = await call(`settings.${name}.read`);
  assert.equal(status, 'ready');
  if (!edit) return values;
  const result = await call(`settings.${name}.write`, { revision, values: edit(values) });
  assert.equal(result.status, 'saved', JSON.stringify(result));
  return result.values;
}
export async function restart() {
  await close();
  await demo('restart');
  await eventually('The plugin did not start after restart', async () =>
    (await paseo('plugin', 'ls')).some(({ id, status }) => id === 'workspace-factory' && status === 'running'));
}
