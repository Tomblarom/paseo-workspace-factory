// Provider usage normalization and allowlisted efficiency ledger export.

const USAGE_KEYS = {
  I: ["input", "inputTokens", "input_tokens"],
  R: ["cacheRead", "cache_read", "cacheReadInputTokens", "cache_read_input_tokens",
    "cachedInputTokens", "cached_input_tokens"],
  W: ["cacheWrite", "cache_write", "cacheCreationInputTokens", "cache_creation_input_tokens"],
  O: ["output", "outputTokens", "output_tokens"],
  W5: ["ephemeral_5m_input_tokens", "ephemeral5mInputTokens", "W5"],
  W60: ["ephemeral_1h_input_tokens", "ephemeral1hInputTokens", "W60"],
};
const BUCKETS = ["U", "R", "W5", "W60", "O"];
const USAGE_FIELDS = [...BUCKETS, "W"];
const PROVIDERS = new Set(["codex", "openai", "claude"]);

const tokenCount = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;

function tokenAt(source, keys) {
  for (const key of keys) {
    const count = tokenCount(source?.[key]);
    if (count !== null) return count;
  }
  return null;
}

function writeBuckets(W5, W60, W) {
  if (W5 !== null && W60 !== null) {
    const sum = tokenCount(W5 + W60);
    if (sum === null || (W !== null && sum !== W)) return null;
    return { W5, W60, W: sum };
  }
  if (W !== null) {
    if ((W5 ?? 0) + (W60 ?? 0) > W) return null;
    if (W5 !== null) W60 = W - W5;
    else if (W60 !== null) W5 = W - W60;
    else if (W === 0) W5 = W60 = 0;
  }
  return { W5, W60, W };
}

/**
 * Normalize a raw provider usage payload. Codex/OpenAI input is inclusive.
 * Set separatelyBilledWrites for a verified inclusive API tariff that also
 * bills cache writes separately. Claude input is already exclusive.
 */
export function normalizeProviderUsage(provider, usage, { separatelyBilledWrites = false } = {}) {
  provider = typeof provider === "string" ? provider.toLowerCase() : null;
  const I = tokenAt(usage, USAGE_KEYS.I);
  const R = tokenAt(usage, USAGE_KEYS.R);
  const O = tokenAt(usage, USAGE_KEYS.O);
  const creation = usage?.cache_creation ?? usage?.cacheCreation;
  const writes = provider === "claude" || separatelyBilledWrites
    ? writeBuckets(tokenAt(creation, USAGE_KEYS.W5), tokenAt(creation, USAGE_KEYS.W60),
      tokenAt(usage, USAGE_KEYS.W))
    : { W5: 0, W60: 0, W: 0 }; // Structural zeros for inclusive, single-rate fills.
  const inclusive = provider === "openai" || provider === "codex";
  const W = writes?.W ?? null;
  const invalid = !PROVIDERS.has(provider) || writes === null
    || (inclusive && I !== null && (
      (R !== null && R > I) || (W !== null && W > I - (R ?? 0))
    ));
  const U = invalid ? null : provider === "claude" ? I
    : I !== null && R !== null && W !== null ? I - R - W : null;
  return {
    U, R, W5: writes?.W5 ?? null, W60: writes?.W60 ?? null, O, W,
    writeTtlUnknown: W !== null && writes.W5 === null && writes.W60 === null,
    invalid,
  };
}

const ALIAS_FIELDS = ["runId", "packageId", "attemptId", "agentAlias", "sessionAlias", "accountAlias",
  "deliveryId", "parentDeliveryId", "receiptId", "providerTurnId", "providerRequestId"];
const NUMBER_FIELDS = ["briefChars", "enqueuedAt", "startedAt", "endedAt",
  "preTurnContextTokens", "previousRequestEndedAt"];
const ENUM_FIELDS = {
  provider: PROVIDERS,
  kind: new Set(["request", "delivery", "turn", "summary"]),
  route: new Set(["normal", "wake", "handoff", "resume", "fresh", "cleanup"]),
  trigger: new Set(["task", "task-release", "continuation", "worker-wake", "manual", "switch",
    "wake", "handoff", "resume", "fresh", "cleanup", "rewind", "clear", "compact", "brief",
    "previous-agent-notice", "abort", "limit"]),
  outcome: new Set(["completed", "success", "failed", "error", "aborted", "cancelled", "canceled",
    "interrupted", "rate-limited", "timeout", "accepted", "rejected"]),
};
const alias = (value) => typeof value === "string" && value.length <= 128
  && /^[a-zA-Z0-9]/.test(value) && !/[^a-zA-Z0-9_.:-]/.test(value);

function projectLedgerEvent(source) {
  const event = {};
  for (const field of ALIAS_FIELDS) if (alias(source[field])) event[field] = source[field];
  for (const field of NUMBER_FIELDS) {
    const value = tokenCount(source[field]);
    if (value !== null) event[field] = value;
  }
  for (const [field, allowed] of Object.entries(ENUM_FIELDS)) {
    if (allowed.has(source[field])) event[field] = source[field];
  }
  if (typeof source.ambiguous === "boolean") event.ambiguous = source.ambiguous;
  if (source.usage && typeof source.usage === "object") {
    event.usage = {};
    for (const field of USAGE_FIELDS) event.usage[field] = tokenCount(source.usage[field]);
    event.usage.writeTtlUnknown = source.usage.writeTtlUnknown === true;
    event.usage.invalid = source.usage.invalid === true;
  }
  if (source.counterDelta && typeof source.counterDelta === "object") {
    const { epoch, start, end, verified } = source.counterDelta;
    event.counterDelta = { start: tokenCount(start), end: tokenCount(end), verified: verified === true };
    if (alias(epoch)) event.counterDelta.epoch = epoch;
  }
  return event;
}

/**
 * Project numeric fields, registered enums and benchmark-local aliases only.
 * Supply aliases for every ID, including receipts and provider IDs, before
 * collecting events. The same alias must be used for repeated observations.
 */
export function exportAllowlistedLedger(events) {
  return events.map(projectLedgerEvent);
}
