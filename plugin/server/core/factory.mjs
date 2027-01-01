// Wiring: one fresh discovery pass over GitHub, the filesystem and Paseo.
// K13: single-workspace enrollment only — runPlans takes exactly one entry.
import { realpathSync } from 'node:fs';
import { dirname } from 'node:path';
import { discoverRepository, normalizeEntry } from './discovery.mjs';
import { scanCheckouts } from './local.mjs';
import { CHECKPOINT_KEY, readPaseoState } from './paseo.mjs';
import { planRepository, WORKSPACE_REGISTRATION } from './planner.mjs';
import { listScopes, resolveScope, scopeToEntry } from './scope.mjs';

/**
 * Plans existing scopes by id: before discovery, an address that hits a live
 * scope is rewritten to that scope's discovery entry with its live workspace
 * id and per-entry options. A workspace id without a scope passes through for
 * direct discovery. Legacy local/<folder> aliases keep
 * their own lookup (ambiguity checks unchanged). Ambiguous addresses throw
 * ScopeConflict like status/resolveTargetEntry.
 */
function resolvePlanEntry(entry, paseoState) {
  if (entry?.workspaceId && (entry.local || (entry.repo && !/^workspace:/i.test(entry.repo)))) return entry;
  const scope = resolveScope(entry, paseoState);
  if (!scope || scope.deprecatedAlias === true) return entry;
  const base = scopeToEntry(scope);
  if (typeof entry === 'string' || !entry || typeof entry !== 'object' || Array.isArray(entry)) return base;
  const keep = {};
  // Retired keys (checkout, subject) pass through so normalizeEntry reports
  // them as retired instead of silently dropping them.
  for (const key of ['name', 'subject', 'hub', 'domain', 'main', 'checkout', 'parentDir']) {
    if (entry[key] !== undefined) keep[key] = entry[key];
  }
  if (!Object.keys(keep).length) return base;
  return typeof base === 'string' ? { repo: base, ...keep } : { ...base, ...keep };
}

export function createRunner({ config, client, gh, git, readState = readPaseoState, scan = scanCheckouts, realpath = realpathSync, existsDir, getZerosub = null } = {}) {
  async function discoverAll(entries, { state = null, exactWorkspace = false, scanRoots = true, knownDirs = null } = {}) {
    const paseo = state ?? await readState(client);
    const liveScopes = listScopes(paseo);
    const resolved = exactWorkspace ? entries : entries.map((e) => resolvePlanEntry(e, paseo));
    const normalized = resolved.map((e) => normalizeEntry(e, config));
    const roots = [...new Set([
      config.checkoutRoot,
      ...normalized.map((n) => n.parentDir),
      ...normalized.filter((n) => n.local).map((n) => dirname(n.local)),
    ])];
    const dirs = knownDirs ?? [
      ...paseo.projects.map((p) => p.projectRootPath),
      ...paseo.workspaces.map((w) => w.workspaceDirectory),
    ];
    const checkouts = scan({ roots: scanRoots ? roots : [], knownDirs: dirs, git });
    return resolved.map((entry) => discoverRepository(entry, { config, gh, git, checkouts, paseo, realpath, liveScopes, ...(existsDir ? { existsDir } : {}) }));
  }
  return {
    discoverAll,
    async runPlans(entries, { adopt = {}, slots, adoptWorker = {}, detach = false, sourceCheckpoint = null, state = null, enrollmentVersion, creationId, accountId = null, profile = null } = {}) {
      if (!Array.isArray(entries) || entries.length !== 1) {
        throw new Error(`plan needs exactly one workspace entry, got ${Array.isArray(entries) ? entries.length : '?'}; enroll one existing workspace at a time`);
      }
      if (sourceCheckpoint && !state) state = await readState(client);
      const discoveries = await discoverAll(entries, { state, exactWorkspace: enrollmentVersion === WORKSPACE_REGISTRATION });
      const d = discoveries[0];
      // Single-entry adoption: the legacy '*' fallback plus exact scope/repo
      // keys (scoped per-entry keys are retired with multi-repo plans).
      const adoptFor = adopt['*'] ?? adopt[d.scope?.id?.toLowerCase()] ?? adopt[d.forkName?.toLowerCase()] ?? adopt[String(d.input ?? '').toLowerCase()]
        ?? (enrollmentVersion === WORKSPACE_REGISTRATION ? undefined : {});
      const zerosub = getZerosub ? await getZerosub() : null;
      const source = sourceCheckpoint ? resolveScope(sourceCheckpoint, state) : null;
      const sourceRecord = sourceCheckpoint ? { workspaceId: source?.workspaceId, scopeId: source?.id ?? sourceCheckpoint,
        checkpoint: source?.workspace?.metadata?.[CHECKPOINT_KEY] } : null;
      return [planRepository(d, config, { adopt: adoptFor, slots, adoptWorker, detach, sourceCheckpoint: sourceRecord, zerosub, enrollmentVersion, creationId, accountId, profile })];
    },
  };
}
