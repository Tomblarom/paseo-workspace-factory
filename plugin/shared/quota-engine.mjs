// Browser-safe quota evidence used by routing, cleanup and the UI.
import { isQuotaSampleStale, QUOTA_DEFAULTS } from './defaults.mjs';

export function quotaStamp(value) {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

export function quotaNumber(value) {
  if (value == null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

export function providerFamily(provider) {
  const name = String(provider ?? '').trim().toLowerCase();
  return name === 'auth2api' ? 'claude-api' : name;
}

export function modelMatches(left, right) {
  const a = String(left ?? '').trim().toLowerCase();
  const b = String(right ?? '').trim().toLowerCase();
  if (!a || !b) return a === b;
  if (a === b) return true;
  return (!a.includes('/') && b.endsWith('/' + a)) || (!b.includes('/') && a.endsWith('/' + b));
}

export function routeTuple(provider, model, account) {
  return `(provider=${provider ?? 'unknown'}, model=${model ?? 'unknown'}, account=${account ?? 'unbound'})`;
}

const MODEL_TOKENS = ['gemini', 'claude', 'gpt', 'opus', 'sonnet', 'haiku', 'codex', 'llama', 'mistral', 'grok', 'qwen', 'deepseek'];

export function windowAppliesToModel(window, model) {
  const wanted = typeof model === 'string' ? model.trim().toLowerCase() : '';
  if (Array.isArray(window?.models) && window.models.length) {
    if (!wanted) return model !== '';
    return window.models.some((name) => {
      const restriction = String(name).trim().toLowerCase();
      return modelMatches(restriction, wanted) || wanted.split('/').at(-1).startsWith(restriction + '-');
    });
  }
  if (!wanted) return true;
  const label = `${window?.id ?? ''} ${window?.label ?? ''} ${window?.shortLabel ?? ''}`.toLowerCase();
  const specific = ['opus', 'sonnet', 'haiku'].filter((token) => label.includes(token));
  const named = specific.length ? specific : MODEL_TOKENS.filter((token) => label.includes(token));
  return !named.length || named.some((token) => wanted.includes(token));
}

const LIMITED_STATUSES = new Set(['limited', 'exhausted', 'suspended', 'blocked']);

export function limitedByStatus(status) {
  return LIMITED_STATUSES.has(String(status ?? '').trim().toLowerCase());
}

export function quotaEntries(snapshot) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return {};
  if (snapshot.pools && typeof snapshot.pools === 'object' && !Array.isArray(snapshot.pools)) return snapshot.pools;
  return snapshot;
}

export function quotaEntry(snapshot, pool) {
  const entries = quotaEntries(snapshot);
  const entry = Object.hasOwn(entries, pool) ? entries[pool] : null;
  return entry && typeof entry === 'object' ? entry : null;
}

export function quotaPct(entry) {
  return quotaNumber(entry?.sessionPct ?? entry?.usedPct);
}

export function quotaSampleAt(source, fallback) {
  return source?.sampledAt === undefined ? fallback : quotaStamp(source.sampledAt);
}

export function quotaWindowState(pct, sampledAt, resetsAt, now, sampleMinutes) {
  if (!Number.isFinite(pct) || pct < 0) return 'unavailable';
  const reset = quotaStamp(resetsAt);
  if (reset !== null && reset <= now) return 'stale';
  if (!Number.isFinite(sampledAt) || sampledAt > now) return 'unavailable';
  return isQuotaSampleStale(sampledAt, now, sampleMinutes) ? 'stale' : 'available';
}

export function accountCatalogAllows(account, model) {
  if (!model || !account) return true;
  if (Array.isArray(account.models) && account.models.length) {
    return account.models.some((entry) => modelMatches(typeof entry === 'string' ? entry : entry?.id, model));
  }
  // Claude's subscription CLI does not use a gateway's qualified model ID.
  return !(providerFamily(account.family) === 'claude' && account.auth === 'subscription' &&
    /^anthropic\/claude-/i.test(model));
}

/** The account catalog is more specific than the provider's general menu. */
export function providerCatalogAllows(entries, provider, model, account) {
  if (!accountCatalogAllows(account, model)) return false;
  const entry = entries?.find((item) => item.provider === provider);
  return !model || !entry?.models?.length || entry.models.some((item) => modelMatches(item.id, model));
}

/**
 * Evaluate one quota source. An explicit null sample fallback requires source
 * timestamps. Omitted fallback accepts legacy callers' undated evidence but
 * still expires their windows as soon as the reported reset passes.
 * @param {any} source
 * @param {{kind?: 'account' | 'pool', now?: number, model?: string | null, sampledAt?: number | null, statusSampledAt?: number | null, sampleMinutes?: number, exhaustedPct?: number, warnPct?: number}} [options]
 */
export function evaluateQuota(source, {
  kind = 'account', now = Date.now(), model = null, sampledAt: fallback,
  statusSampledAt, sampleMinutes = undefined, exhaustedPct = QUOTA_DEFAULTS.exhaustedPct, warnPct = QUOTA_DEFAULTS.warnPct,
} = {}) {
  const isAccount = kind === 'account';
  const sampledAt = quotaSampleAt(source, fallback);
  const staleSample = sampledAt !== undefined && (sampledAt > now || isQuotaSampleStale(sampledAt, now, sampleMinutes));
  const status = String(source?.status ?? '').trim().toLowerCase().replace(/[\s_-]+/g, '');
  const unavailableReason = status === 'disabled' ? 'Account disabled'
    : status === 'signedout' ? 'Account signed out' : null;
  const limitUntil = source?.limitUntil ?? source?.limitedUntil ?? null;
  const hold = source?.cooldownUntil ?? null;
  const limitedUntil = [limitUntil, hold].filter((stamp) => quotaStamp(stamp) > now)
    .sort((a, b) => quotaStamp(b) - quotaStamp(a))[0] ?? null;
  const sessionReset = source?.resetsAt ?? source?.resetAt ?? null;
  const weeklyPct = quotaNumber(source?.weeklyPct ?? source?.weeklyUsedPct);
  const windows = !source ? [] : isAccount
    ? (Array.isArray(source.windows) ? source.windows : []).filter((window) => window && windowAppliesToModel(window, model))
    : [
      { id: 'session', usedPct: quotaPct(source), resetsAt: sessionReset },
      ...(weeklyPct === null ? [] : [{ id: 'weekly', usedPct: weeklyPct, resetsAt: source.weeklyResetAt ?? null }]),
    ];
  /** @type {{ id: string, scope: 'account' | 'model' | 'pool', minutes?: number, label?: string, usedPct: number | null, resetsAt: string | null, stale: boolean }[]} */
  const rows = windows.map(({ id = 'usage', usedPct, resetsAt, models, minutes, label }) => {
    const evidenceAt = sampledAt === undefined ? now : sampledAt;
    const state = quotaWindowState(usedPct, evidenceAt, resetsAt, now, sampleMinutes);
    return {
      id, scope: isAccount ? (models?.length ? 'model' : 'account') : 'pool',
      ...(minutes === undefined ? {} : { minutes }),
      ...(label === undefined ? {} : { label }),
      usedPct: state === 'available' ? usedPct : null, resetsAt: resetsAt ?? null,
      stale: state !== 'available',
    };
  });
  const values = rows.flatMap(({ usedPct }) => usedPct === null ? [] : [usedPct]);
  const aggregate = isAccount && !source?.windows?.length ? quotaNumber(source?.maxUsedPct) : null;
  if (!staleSample && aggregate !== null) values.push(aggregate);
  const usedPct = values.length ? Math.max(...values) : null;
  const reasons = [];
  const blockers = [];
  const add = (reason, label, resetsAt) => {
    reasons.push(reason);
    blockers.push({ label, resetsAt });
  };
  const statusAt = isAccount ? statusSampledAt : sampledAt;
  const staleStatus = statusAt !== undefined && (statusAt > now || isQuotaSampleStale(statusAt, now, sampleMinutes));
  // Older normalized data sometimes folded a timed hold into exhausted.
  if (!staleStatus && (limitedByStatus(source?.status) ||
      (source?.exhausted === true && quotaStamp(limitUntil) === null))) {
    add(`Explicit limit status (${source?.status ?? ''})`, 'Limit status', null);
  }
  if (limitedUntil) add(`Limited until ${limitedUntil}`, 'Limited until', limitedUntil);
  if (usedPct !== null && usedPct >= exhaustedPct) {
    reasons.push('Factory quota threshold');
    const blockingRows = rows.filter((row) => row.usedPct !== null && row.usedPct >= exhaustedPct);
    blockers.push(...(blockingRows.length ? blockingRows.map(({ id, resetsAt }) => ({ label: id, resetsAt }))
      : [{ label: 'Quota threshold', resetsAt: null }]));
  }
  const limited = blockers.length > 0;
  return {
    usedPct, sampledAt, rows, limited, limitedUntil, reasons, blockers, unavailableReason,
    known: usedPct !== null || source?.unlimited === true,
    awaitingUpdate: usedPct === null && !limitedUntil && (aggregate !== null || windows.some((window) => Number.isFinite(window.usedPct))),
    state: limited ? 'exhausted' : usedPct === null ? 'unknown' : usedPct >= warnPct ? 'warn' : 'ok',
  };
}
