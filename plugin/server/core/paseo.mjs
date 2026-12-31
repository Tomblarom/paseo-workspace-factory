// Paseo access: the public @getpaseo/client SDK for reads and creation, the
// official CLI (JSON output) for operations the public SDK does not expose.
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { daemonHome, daemonHost, runtime } from './runtime.mjs';
import { pathToFileURL } from 'node:url';

export const LABEL = {
  repo: 'wsf.repo',
  role: 'wsf.role',
  steerRole: 'wsf.steer-role',
  slot: 'wsf.slot',
  scope: 'wsf.scope',
  owner: 'wsf.owner',
};
export const PARENT_LABEL = 'paseo.parent-agent-id';
export const METADATA_KEY = 'wsf';
export const CHECKPOINT_KEY = `${METADATA_KEY}.checkpoint`;
export const WORKER_CREATOR_KEY = `${METADATA_KEY}.workerCreator`;

const SILENT = { debug() {}, info() {}, warn() {}, error() {} };

/** Absolute path of the configured `paseo` binary (PATH lookup for bare names). */
export function paseoBinary(bin = runtime().paseo.bin) {
  if (bin.includes('/')) return bin;
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    const candidate = join(dir, bin);
    if (dir && existsSync(candidate)) return candidate;
  }
  throw new Error(`Paseo CLI "${bin}" not found on PATH; set runtime.paseo.bin or PASEO_FACTORY_PASEO_BIN`);
}

/** Daemon password: PASEO_PASSWORD, else runtime.paseo.passwordFile, else none. */
export function daemonPassword() {
  if (process.env.PASEO_PASSWORD) return process.env.PASEO_PASSWORD;
  const file = runtime().paseo.passwordFile;
  return file ? readFileSync(file, 'utf8').trim() : undefined;
}

/** Resolve SDK modules beside the CLI, including npm installs behind Desktop launchers. */
function sdkRequire(cliPath) {
  const primary = createRequire(realpathSync(cliPath));
  try {
    primary.resolve('@getpaseo/client/internal/daemon-client');
    return primary;
  } catch (error) {
    if (!['MODULE_NOT_FOUND', 'ERR_PACKAGE_PATH_NOT_EXPORTED'].includes(error.code) ||
        runtime().paseo.bin !== 'paseo' || cliPath !== paseoBinary()) throw error;
    for (const dir of (process.env.PATH ?? '').split(delimiter)) {
      const candidate = join(dir, 'paseo');
      if (!dir || !existsSync(candidate)) continue;
      const require = createRequire(realpathSync(candidate));
      try {
        require.resolve('@getpaseo/client/internal/daemon-client');
        return require;
      } catch (candidateError) {
        if (!['MODULE_NOT_FOUND', 'ERR_PACKAGE_PATH_NOT_EXPORTED'].includes(candidateError.code)) throw candidateError;
      }
    }
    throw error;
  }
}

/** Loads the SDK that ships with the installed CLI, so both always match the daemon release. */
async function loadSdk(cliPath = paseoBinary()) {
  const require = sdkRequire(cliPath);
  return import(pathToFileURL(require.resolve('@getpaseo/client')).href);
}

async function createDaemonClient({ url, cliPath, clientId }) {
  const require = sdkRequire(cliPath);
  const { DaemonClient } = await import(pathToFileURL(require.resolve('@getpaseo/client/internal/daemon-client')).href);
  if (typeof DaemonClient !== 'function') throw new Error('The installed @getpaseo/client exports no DaemonClient constructor');
  const password = daemonPassword();
  const endpoint = new URL(url);
  let localCredential;
  if (!password && ['ws:', 'wss:'].includes(endpoint.protocol) && endpoint.pathname === '/ws') {
    // Reuse Paseo's endpoint check and home selection before offering its local credential.
    let controlPath;
    try {
      controlPath = require.resolve('@getpaseo/server/daemon-control');
    } catch (error) {
      if (error.code !== 'MODULE_NOT_FOUND' && error.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw error;
    }
    if (controlPath) {
      const { readLocalCredentialForTarget } = await import(pathToFileURL(controlPath).href);
      if (readLocalCredentialForTarget) {
        const home = daemonHome();
        localCredential = () => readLocalCredentialForTarget(home, endpoint.host) ?? undefined;
      }
    }
  }
  return new DaemonClient({ url, password, localCredential, clientId, logger: SILENT, reconnect: { enabled: false } });
}

/** Connect for operations outside the public SDK, including plugin RPCs. */
export async function connectPluginRpc({ url = runtime().paseo.url, cliPath = paseoBinary(), clientId = 'paseo-workspace-factory-rpc' } = {}) {
  const daemon = await createDaemonClient({ url, cliPath, clientId });
  try {
    await daemon.connect();
  } catch (error) {
    await daemon.close().catch(() => {});
    throw error;
  }
  return daemon;
}

export async function connect({ url = runtime().paseo.url, clientId = 'paseo-workspace-factory' } = {}) {
  const { createPaseoClient } = await loadSdk();
  const client = createPaseoClient({ url, password: daemonPassword(), clientId, logger: SILENT, reconnect: { enabled: false } });
  await client.connect();
  return client;
}

async function collectPages(fetchPage) {
  const entries = [];
  let cursor;
  for (let guard = 0; guard < 1000; guard += 1) {
    const page = await fetchPage(cursor);
    entries.push(...(page.entries ?? []));
    if (!page.pageInfo?.hasMore || !page.pageInfo.nextCursor) return entries;
    cursor = page.pageInfo.nextCursor;
  }
  throw new Error('Pagination did not terminate');
}

/** Fresh agent membership without loading unrelated projects or provider state. */
export async function readPaseoAgents(client, { includeArchived = false } = {}) {
  const agents = await collectPages((cursor) => client.agents.list({ includeBackground: true,
    filter: { includeBackground: true, ...(includeArchived ? { includeArchived: true } : {}) },
    page: { limit: 200, ...(cursor ? { cursor } : {}) } }));
  return agents.map((entry) => entry.agent ?? entry).filter((agent) => includeArchived || !agent.archivedAt);
}

export async function readPaseoWorkspaces(client) {
  const workspaces = await collectPages((cursor) => client.workspaces.list({ includeBackground: true, filter: { includeBackground: true }, page: { limit: 200, ...(cursor ? { cursor } : {}) } }));
  return workspaces.filter((workspace) => !workspace.archivedAt);
}

/** Complete, read-only picture of the daemon state the planner needs. */
export async function readPaseoState(client) {
  const [projects, workspaces, agents, providers] = await Promise.all([
    client.projects.list().then((result) => result.projects ?? []),
    readPaseoWorkspaces(client),
    readPaseoAgents(client),
    client.providers.snapshot().then((result) => result.entries ?? []),
  ]);
  return {
    projects,
    workspaces,
    agents,
    providers,
  };
}

/** Runs the official CLI with JSON output. PASEO_AGENT_ID is removed so no parent can be inherited. */
export function createPaseoCli(exec = execFileSync, binary = paseoBinary()) {
  return function paseoCli(args) {
    const env = { ...process.env };
    delete env.PASEO_AGENT_ID;
    env.PASEO_HOME = daemonHome();
    const password = daemonPassword();
    if (password) env.PASEO_PASSWORD = password;
    let output;
    try {
      output = exec(binary, ['--host', daemonHost(), ...args, '--json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env, timeout: 6 * 60_000 });
    } catch (error) {
      throw new Error(`paseo ${args[0]} failed: ${String(error?.stderr ?? error.message).trim()}`);
    }
    return output.trim() ? JSON.parse(output) : null;
  };
}

export function parentOf(agent) {
  const value = agent?.labels?.[PARENT_LABEL];
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/**
 * "parent <id>" for an agent with a parent, else null. Single wording source
 * for the parent display in plan hints, `scopes --candidates` and the panel.
 */
export function describeParent(agent) {
  const parent = parentOf(agent);
  return parent === null ? null : `parent ${parent}`;
}

/**
 * Context-window usage from an agent snapshot (`lastUsage`), or null when Paseo
 * reports none. Only context numbers are used; nothing is estimated. The account
 * quotas of `paseo usage` are deliberately not shown per agent: they belong to a
 * provider account, not to an agent.
 */
export function agentUsage(agent) {
  const snapshot = agent?.lastUsage ?? agent?.LastUsage ?? null;
  const used = snapshot?.contextWindowUsedTokens ?? snapshot?.ContextWindowUsedTokens;
  const max = snapshot?.contextWindowMaxTokens ?? snapshot?.ContextWindowMaxTokens;
  if (!Number.isFinite(used) || !Number.isFinite(max)) return null;
  return { usedTokens: used, maxTokens: max };
}

/** Restart reasons written by the boot check (P1) and drain (P3). */
const RESTART_REASONS = ['daemon-restart', 'planned-restart'];

/** True for an interrupted reason that means "killed by a restart". */
export function isRestartReason(reason) {
  return typeof reason === 'string' && RESTART_REASONS.includes(reason);
}

/** Single wording source for the restart-interruption line in status/scopes/resume. */
export function restartMessage(agentId) {
  return `Agent ${agentId} durch Neustart unterbrochen`;
}

/**
 * Daemon start time from `paseo daemon status --json` (field `startedAt`,
 * verified on Paseo 0.16.2). Returns null when unreadable (fail closed: no
 * heuristic marks). Takes the CLI wrapper so tests can inject a fake.
 */
export function daemonStartedAt(paseoCli) {
  try {
    const status = paseoCli(['daemon', 'status']);
    const startedAt = status?.startedAt;
    return typeof startedAt === 'string' && startedAt ? startedAt : null;
  } catch {
    return null;
  }
}

/**
 * Known `creation.subscribe` snapshot phases (CreationSnapshotSchema in
 * `@getpaseo/protocol`). The receipt lookup validates the phase against this
 * list and fails closed on anything else, so a protocol change can never be
 * mistaken for "no receipt" or for a completed creation. Extend only after
 * the live crash test in docs/configuration.md passes against the new shape.
 */
export const CREATION_SNAPSHOT_PHASES = ['accepted', 'workspace_ready', 'agent_ready', 'prompt_started', 'completed', 'failed'];

/**
 * Validates one `creation.subscribe.response` payload. Returns the receipt
 * snapshot, or null when the daemon explicitly reports no receipt
 * (`snapshot: null`). Anything else — a missing snapshot key, a non-object
 * snapshot, a kind/key mismatch, an unknown phase or a bad revision — throws,
 * so a protocol change can never read as "no receipt". Callers interpret the
 * returned snapshot (completed vs. in-flight vs. failed vs. outcomeUnknown).
 */
function checkedReceiptSnapshot(response, kind, idempotencyKey) {
  const fail = (detail) => {
    throw new Error(`receipt lookup failed: the daemon answered with an unrecognized receipt shape (${detail}); refusing to create without a receipt`);
  };
  if (!response || typeof response !== 'object' || !('snapshot' in response)) fail('missing snapshot');
  const snapshot = response.snapshot;
  if (snapshot === null || snapshot === undefined) return null;
  if (!snapshot || typeof snapshot !== 'object') fail('snapshot is not an object');
  if (snapshot.kind !== kind || snapshot.idempotencyKey !== idempotencyKey) fail('kind/key mismatch');
  if (!CREATION_SNAPSHOT_PHASES.includes(snapshot.phase)) fail(`unknown phase ${JSON.stringify(snapshot.phase)}`);
  if (!Number.isInteger(snapshot.revision) || snapshot.revision < 0) fail('bad revision');
  return snapshot;
}

/**
 * Read-only lookup of a daemon creation receipt by idempotency key. Paseo
 * exposes this only through the internal `creation.subscribe.request` (used by
 * the SDK itself to reattach to running creations), so it is isolated here
 * and fails closed through a capability check instead of a version pin: the
 * internal DaemonClient module and the methods the exchange needs must exist,
 * the daemon must advertise the `creationLifecycle` feature, and the response
 * shape is validated. Any unverifiable case throws — it never reports "no
 * receipt" on failure, so callers never re-create without a receipt. Returns
 * the receipt snapshot or null when the daemon has no receipt. Side effect
 * owned by the daemon: a receipt left in-flight by a dead daemon run is
 * marked outcomeUnknown when looked up. Verified against the installed
 * `@getpaseo/client` 0.17.4 internals (internal DaemonClient, the
 * `creation.subscribe` request/response schemas and the daemon creation
 * service); see "Version binding" in docs/configuration.md.
 */
export async function lookupCreationReceipt(kind, idempotencyKey, { url = runtime().paseo.url, cliPath = paseoBinary() } = {}) {
  let daemon;
  try {
    daemon = await createDaemonClient({ url, cliPath, clientId: 'paseo-workspace-factory-receipt' });
  } catch (error) {
    throw new Error(`receipt lookup failed: cannot load the internal DaemonClient (${error.message}); refusing to create without a receipt`);
  }
  for (const method of ['connect', 'sendCorrelatedSessionRequest', 'getLastServerInfoMessage', 'close']) {
    if (typeof daemon[method] !== 'function') {
      throw new Error(`receipt lookup failed: the installed DaemonClient lacks ${method}(), which the receipt lookup needs; refusing to create without a receipt`);
    }
  }
  try {
    try {
      await daemon.connect();
    } catch (error) {
      throw new Error(`receipt lookup failed: cannot reach the daemon at ${url} (${error.message}); refusing to create without a receipt`);
    }
    const info = daemon.getLastServerInfoMessage();
    if (info?.features?.creationLifecycle !== true) {
      const version = info?.version ?? info?.daemonVersion ?? 'unknown';
      throw new Error(`receipt lookup refused: daemon ${version} does not advertise creationLifecycle; refusing to create without a receipt`);
    }
    const requestId = `wsf-receipt-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    let response;
    try {
      response = await daemon.sendCorrelatedSessionRequest({
        requestId,
        message: { type: 'creation.subscribe.request', requestId, kind, idempotencyKey, subscribe: false },
        responseType: 'creation.subscribe.response',
        timeout: 15_000,
      });
    } catch (error) {
      throw new Error(`receipt lookup failed: the creation.subscribe exchange failed (${error.message}); refusing to create without a receipt`);
    }
    if (response?.error) throw new Error(`receipt lookup failed: the daemon answered with an error (${response.error}); refusing to create without a receipt`);
    return checkedReceiptSnapshot(response, kind, idempotencyKey);
  } finally {
    await daemon.close().catch(() => {});
  }
}
