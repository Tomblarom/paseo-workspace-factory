// Normalize live steer settings and turn-end baselines.
interface SettingsTuple {
  provider: string | null;
  model: string | null;
  thinking: string | null;
  speed: string | null;
}

function cleanString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function cleanLower(value: unknown): string | null {
  const cleaned = cleanString(value);
  return cleaned === null ? null : cleaned.toLowerCase();
}

/** Provider id, lowercased ("Claude" and "claude" are the same route). */
export function normalizeProvider(value: unknown): string | null {
  return cleanLower(value);
}

/** Model id, case-sensitive (provider ids are exact). */
export function normalizeModel(value: unknown): string | null {
  return cleanString(value);
}

/**
 * Thinking option id. Null/empty and an explicit "default" all mean the
 * provider default (explicit default is equivalent to omission).
 */
export function normalizeThinking(value: unknown): string | null {
  const cleaned = cleanString(value);
  if (cleaned === null) return null;
  return cleaned.toLowerCase() === "default" ? null : cleaned;
}

function isClaudeProvider(provider: string | null, model: string | null): boolean {
  if (provider === "claude") return true;
  if (typeof model === "string" && /(^|[/_-])claude(-|$)/i.test(model)) return true;
  return false;
}

/**
 * Normalized speed id for the tuple. Claude reports `fast_mode` (boolean):
 * "fast" or "standard". Codex/OpenAI reports `service_tier` (string):
 * the lowercased tier id ("default" stays "default"). Other providers keep
 * their lowercased speed string. Null means unknown / provider default.
 */
function normalizeSpeed(
  provider: unknown,
  model: unknown,
  speed: unknown,
): string | null {
  const normProvider = normalizeProvider(provider);
  const normModel = normalizeModel(model);
  if (typeof speed === "boolean") {
    return speed ? "fast" : "standard";
  }
  const cleaned = cleanLower(speed);
  if (cleaned === null) return null;
  if (isClaudeProvider(normProvider, normModel)) {
    if (cleaned === "fast" || cleaned === "true" || cleaned === "1") return "fast";
    if (cleaned === "standard" || cleaned === "false" || cleaned === "0") return "standard";
    return cleaned;
  }
  return cleaned;
}

/**
 * Speed id from live provider options (Claude `fast_mode`, Codex
 * `service_tier`); null when the route reports none.
 */
export function speedOfLiveOptions(
  provider: unknown,
  model: unknown,
  options: unknown,
): string | null {
  if (!options || typeof options !== "object" || Array.isArray(options)) return null;
  const record = options as Record<string, unknown>;
  if (typeof record.fast_mode === "boolean") {
    return normalizeSpeed(provider, model, record.fast_mode);
  }
  if (typeof record.service_tier === "string" && record.service_tier.trim() !== "") {
    return normalizeSpeed(provider, model, record.service_tier);
  }
  return null;
}

/** Normalized tuple from live agent/composer values. */
export function tupleFromLive(args: {
  provider: unknown;
  model: unknown;
  thinking?: unknown;
  effectiveThinking?: unknown;
  options?: unknown;
  speed?: unknown;
}): SettingsTuple {
  const provider = normalizeProvider(args.provider);
  const model = normalizeModel(args.model);
  const thinkingRaw = args.effectiveThinking ?? args.thinking ?? null;
  const thinking = normalizeThinking(thinkingRaw);
  const speed = args.speed !== undefined
    ? normalizeSpeed(provider, model, args.speed)
    : speedOfLiveOptions(provider, model, args.options ?? null);
  return { provider, model, thinking, speed };
}

/** True when both tuples name the same effective settings (normalized). */
export function tuplesEqual(a: SettingsTuple | null, b: SettingsTuple | null): boolean {
  if (!a || !b) return false;
  const normA = tupleFromLive({ provider: a.provider, model: a.model, thinking: a.thinking, speed: a.speed });
  const normB = tupleFromLive({ provider: b.provider, model: b.model, thinking: b.thinking, speed: b.speed });
  return (
    normA.provider === normB.provider &&
    normA.model === normB.model &&
    normA.thinking === normB.thinking &&
    normA.speed === normB.speed
  );
}
