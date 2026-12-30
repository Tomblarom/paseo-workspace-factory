import { profileLabel } from "./profile-reference.mjs";
// Model catalog listing, worker priorities, and profile edits.
// Validation reuses validateProfilesAgainstCatalog() from config.mjs, the same
// check the planner runs (live catalog shape plus known limits). Plans return
// a new config object; the caller persists it in the plugin settings.
import { isAdvisorProfile, isAdvisorSlot, isSensitiveProfile, providerIsSensitive, slotOrder, validateProfilesAgainstCatalog, workerPriority } from './config.mjs';
import { QUOTA_DEFAULTS, profileIsUnhealthy, quotaExhausted, profilePool, profileFamily, familyAccounts, bestFamilyAccount, earliestFamilyReset, readProfileHealth } from './quota.mjs';
import { accountCatalogAllows, modelMatches, routeTuple } from '../../shared/quota-engine.mjs';
import { discoveredRepoPublic } from './discovery.mjs';

/** Split "<provider>/<model>" (model may itself contain "/"). */
export function parseProviderModel(spec) {
  if (typeof spec !== 'string' || !spec) throw new Error(`Expected <provider>/<model>, got ${JSON.stringify(spec)}`);
  const slash = spec.indexOf('/');
  if (slash <= 0 || slash === spec.length - 1) throw new Error(`Expected <provider>/<model>, got "${spec}"`);
  const provider = spec.slice(0, slash).trim();
  const model = spec.slice(slash + 1).trim();
  if (!provider || !model) throw new Error(`Expected <provider>/<model>, got "${spec}"`);
  return { provider, model };
}

/** CLI flag value: undefined keeps the stored value, "null"/"" means explicit null. */
export function flagValue(value) {
  if (value === undefined) return undefined;
  if (value === 'null' || value === '') return null;
  return value;
}

/** Inherit the active steer’s actual mode only for the same provider. */
export function projectPermissionMode(holder, provider) {
  return holder?.provider === provider && typeof holder?.currentModeId === 'string' && holder.currentModeId
    ? holder.currentModeId : undefined;
}

/** Human-readable catalog listing, or JSON with { json: true }. */
export function formatCatalog(providerEntries, { json = false } = {}) {
  const entries = providerEntries ?? [];
  if (json) return JSON.stringify(entries, null, 2);
  const lines = [];
  for (const entry of entries) {
    lines.push(`${entry.provider} ${entry.status ?? 'unknown'} (${entry.enabled ? 'enabled' : 'disabled'})`);
    const modes = (entry.modes ?? []).map((m) => m.id).filter(Boolean);
    lines.push(`  modes: ${modes.join(', ') || 'none'}`);
    const models = entry.models ?? [];
    if (!models.length) lines.push('  (no models)');
    for (const model of models) {
      const thinking = (model.thinkingOptions ?? []).map((t) => t.id).filter(Boolean);
      lines.push(`  ${model.id} thinking: ${thinking.join(', ') || 'none'}`);
    }
  }
  return lines.join('\n');
}

/**
 * Legacy fallback order for callers awaiting the live-role cutover: own
 * profile, following slots, preceding slots (deduplicated). New creation uses
 * role priorities in resolveSteerAdd instead.
 */
export function steerFallbackList(config, slot) {
  const order = slotOrder(config);
  const index = order.indexOf(slot);
  if (index === -1) return [];
  const names = [];
  for (const s of [...order.slice(index), ...order.slice(0, index)]) {
    const name = config.steers.slots[s];
    if (typeof name === 'string' && name && !names.includes(name)) names.push(name);
  }
  return names;
}

/** Profile names whose provider/model match a live steer (fallback duplicate avoidance). */
export function usedProfilesByLiveSteers(config, steers) {
  const byPair = new Map();
  for (const [name, p] of Object.entries(config?.profiles ?? {})) {
    if (p && typeof p.provider === 'string' && typeof p.model === 'string') {
      const key = `${p.provider}\n${p.model}`;
      if (!byPair.has(key)) byPair.set(key, []);
      byPair.get(key).push(name);
    }
  }
  const used = new Set();
  for (const s of steers ?? []) {
    if (!s || s.archivedAt) continue;
    for (const name of byPair.get(`${s.provider}\n${s.model}`) ?? []) used.add(name);
  }
  return [...used];
}

/**
 * First startable profile of `list` for `role`: passes the catalog check and
 * matches the role. Workers always skip advisor profiles. Workers and steers
 * skip sensitive profiles when the scope is not provably public.
 * Steers take only advisor profiles in advisor slots and only non-advisor
 * ones elsewhere. Fallback
 * entries (past the first) already used by a live steer are skipped, so no
 * two steers share a model by accident. Returns
 * `{ profile: { name, ...settings } | null, skipped: [{ name, reason }],
 * zerosubAccount: <id|null> }`. With `zerosub`
 * (normalized ZeroSub state), a profile whose family has accounts is judged
 * by those accounts instead of the usage snapshot: all accounts exhausted
 * skips it (reason names the earliest reset when known), otherwise the
 * roomiest account id is reported as quota evidence. ZeroSub chooses
 * the actual account when opening the agent.
 * Accounts and pools use the same `quotaExhaustedPct`.
 */
export function resolveProfile(config, providerEntries, list, { role = 'worker', advisorSlot = false, usedProfiles = [], repoPublic = /** @type {boolean | null} */ (null), quotaSnapshot = null, quotaSampledAt = undefined, quotaSampleMinutes = undefined, quotaExhaustedPct = config?.quota?.exhaustedPct ?? QUOTA_DEFAULTS.exhaustedPct, profileHealth = null, now = Date.now(), zerosub = null, liveProviderPrivacy = false, targetAccountId = undefined, onSkip = /** @type {((index: number, code: string) => void) | null} */ (null) } = {}) {
  const skipped = [];
  const used = new Set(usedProfiles ?? []);
  const names = Array.isArray(list) ? list : [];
  for (const [index, name] of names.entries()) {
    // The Resources RPC consumes bounded decision codes. Keep diagnostic
    // text for CLI callers, where catalog and profile details are useful.
    const skip = (code, reason) => {
      onSkip?.(index, code);
      skipped.push({ name, reason });
    };
    if (typeof name !== 'string' || !config?.profiles?.[name]) {
      skip('unknown-profile', config?.nativeProfileProblems?.[name] ?? `unknown profile ${JSON.stringify(name)}`);
      continue;
    }
    const advisor = isAdvisorProfile(config, name);
    if (profileIsUnhealthy(profileHealth, name, now)) {
      skip('recent-failure', `recently failed: ${profileHealth[name].class ?? 'other'}`);
      continue;
    }
    const candidate = config.profiles[name];
    const family = profileFamily(candidate);
    const pin = targetAccountId === undefined ? null : (targetAccountId ?? candidate.accountId);
    const accounts = familyAccounts(zerosub, family);
    const pinned = pin ? accounts.find(({ id }) => id === pin) : null;
    const quotaOptions = { exhaustedPct: quotaExhaustedPct, now, model: candidate.model, sampleMinutes: quotaSampleMinutes,
      sampledAt: quotaSampledAt === undefined ? undefined : null };
    if (pin && !pinned) {
      skip('catalog-rejected', `ZeroSub account unavailable ${routeTuple(candidate.provider, candidate.model, pin)}`);
      continue;
    }
    const considered = pin ? [pinned] : accounts;
    const eligible = considered.filter((account) => accountCatalogAllows(account, candidate.model));
    if (considered.length && !eligible.length) {
      skip('catalog-rejected', `model unavailable ${routeTuple(candidate.provider, candidate.model, considered.map(({ id }) => id).join(', '))}`);
      continue;
    }
    const account = bestFamilyAccount({ accounts: eligible }, family, quotaOptions);
    if (eligible.length && !account) {
      const reset = earliestFamilyReset({ accounts: eligible }, family, { now, model: candidate.model });
      skip('accounts-exhausted', reset ? `accounts exhausted, earliest reset ${reset}` : 'accounts exhausted');
      continue;
    }
    if (!accounts.length && quotaExhausted(quotaSnapshot, profilePool(candidate), quotaExhaustedPct, now,
      { sampledAt: quotaSampledAt, sampleMinutes: quotaSampleMinutes })) {
      skip('pool-exhausted', 'pool exhausted');
      continue;
    }
    if (role === 'worker' && advisor) {
      skip('role-mismatch', `profile "${name}" is tagged as advisor`);
      continue;
    }
    if ((role === 'worker' || role === 'steer') && repoPublic !== true &&
        (isSensitiveProfile(config, name) || ((role === 'worker' || liveProviderPrivacy || candidate.nativeId) && providerIsSensitive(config, candidate.provider)))) {
      const reason = role === 'worker' ? 'private repo' : (repoPublic === false ? 'scope is private; public scope required' : 'scope publicity is unknown; public scope required');
      skip('scope-requires-public', `sensitive profile "${profileLabel(config, name)}": ${reason}`);
      continue;
    }
    if (role === 'steer') {
      if (advisorSlot && !advisor) {
        skip('role-mismatch', `profile "${name}" is not tagged as advisor`);
        continue;
      }
      if (!advisorSlot && advisor) {
        skip('role-mismatch', `profile "${name}" is tagged as advisor`);
        continue;
      }
      if (index > 0 && used.has(name)) {
        skip('profile-in-use', `profile "${name}" is already used by a live steer`);
        continue;
      }
    }
    const problems = validateProfilesAgainstCatalog(config, providerEntries, [name]);
    if (problems[name]) {
      skip('catalog-rejected', `${problems[name].join('; ')} ${routeTuple(candidate.provider, candidate.model, account?.id ?? pin)}`);
      continue;
    }
    return { profile: { name, ...candidate, ...(pin ? { accountId: pin } : {}) }, skipped, zerosubAccount: pin ?? account?.id ?? null };
  }
  return { profile: null, skipped, zerosubAccount: null };
}

/**
 * Worker pick selection: `resolveProfile` over `workerPriority(config)` with
 * role `worker`. The single selection function for `worker list`, `worker
 * pick` and `worker start`: every caller passes the same snapshot
 * (`quotaSnapshot`, `zerosub`) plus its scope context (`repoPublic`,
 * `profileHealth`), so the list marks the profile pick would return.
 */
export function resolveWorkerPick(config, providerEntries, opts = {}) {
  return resolveProfile(config, providerEntries, workerPriority(config), { role: 'worker', ...opts });
}

/**
 * Worker list rows derived from a `resolveWorkerPick` selection, so list and
 * pick agree. Each row carries `{ position, profile, provider, model,
 * advisor, sensitive, startable, issues, chosen }`: `chosen` is the picked
 * profile, skipped rows are not startable and show the pick skip reason
 * (e.g. `accounts exhausted, earliest reset …`) as their first issue,
 * profiles past the pick keep their catalog availability as fallback info.
 */
export function workerListRows(config, providerEntries, selection, options = null) {
  const priority = workerPriority(config);
  const skipByName = new Map((selection?.skipped ?? []).map((s) => [s?.name, s?.reason]));
  const chosen = selection?.profile?.name ?? null;
  const problems = validateProfilesAgainstCatalog(config, providerEntries, priority);
  return priority.map((name, index) => {
    const entry = config?.profiles?.[name];
    const fallback = options && chosen !== name && !skipByName.has(name)
      ? resolveProfile(config, providerEntries, [name], options).skipped[0]?.reason : null;
    const skipReason = skipByName.get(name) ?? fallback ?? null;
    const catalogIssues = problems[name] ?? [];
    return {
      position: index + 1, profile: profileLabel(config, name),
      provider: entry?.provider ?? '?', model: entry?.model ?? '?',
      advisor: isAdvisorProfile(config, name), sensitive: providerIsSensitive(config, entry?.provider),
      startable: !skipReason && catalogIssues.length === 0,
      issues: skipReason ? [skipReason] : [...catalogIssues],
      chosen: chosen === name,
    };
  });
}

/** Resolve a creation route from host priorities or one explicit profile. */
export function resolveSteerAdd(config, providerEntries, {
  profile = null, slot = null, accountId = null, advisorSlot = false, usedProfiles = [], repoPublic = null,
  quotaSnapshot = null, quotaExhaustedPct = config?.quota?.exhaustedPct ?? QUOTA_DEFAULTS.exhaustedPct,
  profileHealth = null, now = Date.now(), zerosub = null, liveProviderPrivacy = false,
} = {}) {
  let names;
  let advisor = advisorSlot;
  if (profile !== null) {
    const name = String(profile).trim();
    if (!name) throw new Error('steer add needs a non-empty profile name');
    if (!config?.profiles?.[name] && !config?.nativeProfileProblems?.[name]) throw new Error(`Unknown profile "${name}"`);
    names = [name];
    advisor = isAdvisorProfile(config, name);
  } else {
    const priority = advisor ? config?.advisors?.priority : config?.steers?.priority;
    const slotProfile = slot ? config?.steers?.slots?.[slot] : null;
    names = priority ?? [...new Set([slotProfile, ...Object.keys(config?.profiles ?? {})].filter(Boolean))];
    if (priority == null && slotProfile) advisor = isAdvisorProfile(config, slotProfile);
  }
  const { profile: picked, skipped, zerosubAccount } = resolveProfile(config, providerEntries, names, {
    role: 'steer', advisorSlot: advisor, usedProfiles, repoPublic, quotaSnapshot, quotaExhaustedPct, profileHealth, now, zerosub, liveProviderPrivacy, targetAccountId: accountId,
  });
  let earliestReset = null;
  if (!picked && zerosub) {
    let bestMs = Infinity;
    for (const entry of skipped) {
      if (typeof entry?.reason !== 'string' || !entry.reason.startsWith('accounts exhausted')) continue;
      const candidate = config?.profiles?.[entry.name];
      const family = profileFamily(candidate);
      if (!family) continue;
      const reset = earliestFamilyReset(zerosub, family, { now, model: candidate.model });
      const ms = reset ? Date.parse(reset) : NaN;
      if (Number.isFinite(ms) && ms > now && ms < bestMs) {
        bestMs = ms;
        earliestReset = reset;
      }
    }
  }
  return { advisorSlot: advisor, profile: picked, skipped, zerosubAccount, earliestReset };
}

/** `paseo run` flags for a resolved profile. */
export function paseoRunFlags(profile, { scope = null, slot = null } = {}) {
  const quote = (v) => /^[\w./:@+-]+$/.test(v) ? v : "'" + v.replaceAll("'", "'\\''") + "'";
  const flags = ['--provider', quote(profile.provider), '--model', quote(profile.model)];
  if (profile.thinking) flags.push('--thinking', quote(profile.thinking));
  if (profile.mode) flags.push('--mode', quote(profile.mode));
  if (scope && slot) {
    for (const label of ['wsf.role=worker', `wsf.scope=${scope}`, `wsf.owner=${slot}`]) {
      flags.push('--label', `'${label.replaceAll("'", "'\\''")}'`);
    }
  }
  return flags.join(' ');
}

/**
 * Brief/handoff line for the worker model, e.g.
 * `Worker model: muse/m-1 (mode allowAll) - start workers with
 * `paseo-factory worker pick`` plus a sensitive suffix when the profile is
 * sensitive. Pass the string into brief/handoff builders (they stay pure).
 */
export function formatWorkerModel(config, profile, { factoryCmd = 'paseo-factory' } = {}) {
  const thinking = profile.thinking ? `, thinking ${profile.thinking}` : "";
  const name = profile.nativeId ? ` (${profileLabel(config, profile.name)})` : "";
  const command = profile.nativeId ? "worker start --apply" : "worker pick";
  let line = `Worker model: ${profile.provider}/${profile.model} (mode ${profile.mode ?? 'default'}${thinking})${name} - start workers with \`${factoryCmd} ${command}\``;
  if (providerIsSensitive(config, profile.provider)) line += ' [sensitive: give only sanitized technical tasks]';
  return line;
}

/**
 * `Worker model:` line for briefs and handoffs: the resolved worker profile
 * for this scope (priority, catalog availability, advisor and sensitive rules;
 * sensitive profiles only run on provably public repos) or a none-startable
 * note with the reasons. Pure over the discovery, no extra catalog call.
 */
export function workerModelLine(config, discovery, options = {}) {
  const repoPublic = discovery?.scope && discovery.scope.kind !== 'github' ? null : discoveredRepoPublic(discovery);
  const profileHealth = readProfileHealth(discovery?.mainWorkspace?.metadata);
  const { profile, skipped } = resolveWorkerPick(config, discovery?.providers ?? [], { repoPublic, profileHealth, ...options });
  if (!profile) {
    const tried = skipped.length ? skipped.map((s) => `"${profileLabel(config, s.name)}" (${s.reason})`).join('; ') : 'no worker profiles configured';
    return `Worker model: none startable (${tried})`;
  }
  return formatWorkerModel(config, profile);
}

/**
 * Profile candidate for a provider/model spec. thinking and mode are
 * provider-specific (thinking even model-specific): values not given
 * explicitly are carried over from the existing profile only while they stay
 * valid for the requested provider/model (same provider, offered by the
 * catalog when known); otherwise the provider default applies and a note
 * explains the drop.
 */
export function buildCandidate(existing, provider, model, thinking, mode, { providerEntries = null, notes = null, profileName = null } = {}) {
  const candidate = { provider, model };
  if (existing?.pool !== undefined) candidate.pool = existing.pool;
  const entry = (providerEntries ?? []).find((e) => e.provider === provider) ?? null;
  const sameProvider = existing?.provider === provider;
  const label = profileName ? `profile "${profileName}"` : 'the existing profile';
  if (thinking !== undefined) candidate.thinking = thinking;
  else if (existing && 'thinking' in existing) {
    const catalogModel = entry?.models?.find((m) => modelMatches(m.id, model)) ?? null;
    const valid = existing.thinking === null || existing.thinking === undefined || (sameProvider && (!catalogModel
      || (catalogModel.thinkingOptions ?? []).some((t) => t.id === existing.thinking)));
    candidate.thinking = valid ? existing.thinking : null;
    if (!valid) notes?.push(`Thinking "${existing.thinking}" of ${label} not carried over to ${provider}/${model}; using the provider default (set one with --thinking)`);
  } else if (!existing) candidate.thinking = null;
  if (mode !== undefined) candidate.mode = mode;
  else if (existing && 'mode' in existing) {
    const valid = existing.mode === null || existing.mode === undefined || (sameProvider && (!entry?.modes
      || entry.modes.some((m) => m.id === existing.mode)));
    if (valid) candidate.mode = existing.mode;
    else notes?.push(`Mode "${existing.mode}" of ${label} not carried over to ${provider}; using the provider default (set one with --mode)`);
  }
  if (sameProvider && existing.accountId !== undefined) candidate.accountId = existing.accountId;
  if (existing && existing.advisor !== undefined) candidate.advisor = existing.advisor;
  if (existing && existing.sensitive !== undefined) candidate.sensitive = existing.sensitive;
  return candidate;
}
