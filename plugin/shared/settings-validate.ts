// Validation and config layering for the factory settings documents.

import { isLimitPolicy, type LimitPolicy } from "./limit-policy.js";

export interface FactoryProfileValue {
  provider: string;
  model: string;
  thinking: string | null;
  mode: string | null;
  accountId?: string | null;
  advisor: boolean;
  sensitive: boolean;
}

interface LegacyFactoryConfig {
  version: number;
  values: {
    profiles?: Record<string, {
      provider: string;
      model: string;
      thinking?: string | null;
      mode?: string | null;
      advisor?: boolean;
      sensitive?: boolean;
      [key: string]: unknown;
    }>;
    slots?: Record<string, string>;
    prepare?: string[];
    initialActive?: string;
    workerDefault?: string;
    workerPriority?: string[];
    quota?: { exhaustedPct?: number; warnPct?: number; [key: string]: unknown };
    githubOwner?: string | null;
    checkoutRoot?: string | null;
    [key: string]: unknown;
  };
}

export type ProfilePriority = "steerPriority" | "workerPriority" | "advisorPriority";
export type ProfileRef = { id: string } | { legacy: string };

export function profilePriority(values: FactorySettingsValues, key: ProfilePriority): ProfileRef[] {
  const legacy = values[key];
  return values.agentProfilePriority?.[key] ?? (Array.isArray(legacy) ? legacy.map((name) => ({ legacy: name })) : []);
}

export interface FactorySettingsValues {
  agentProfilePriority?: Partial<Record<ProfilePriority, ProfileRef[]>>;
  sensitiveProfileIds?: string[];
  profiles: Record<string, FactoryProfileValue>;
  slots: Record<string, string>;
  workerPriority: string[];
  steerPriority: string[];
  advisorPriority: string[];
  routingStrategy: "efficiency" | "balanced" | "preference";
  noSuitableSteer: LimitPolicy;
  legacySnapshot: LegacyFactoryConfig | null;
  quota: { exhaustedPct: number; warnPct: number };
  /** Null/empty means unset; both host fields are required to run. */
  githubOwner: string | null;
  /** Null/empty means unset; both host fields are required to run. */
  checkoutRoot: string | null;
}

/** Legacy slot order is the existing priority order; classifications are part of route identity. */
export function prioritiesFromSlots(
  slots: Record<string, string>,
  profiles: Record<string, FactoryProfileValue>,
): { steerPriority: string[]; advisorPriority: string[] } {
  const result: { steerPriority: string[]; advisorPriority: string[] } = { steerPriority: [], advisorPriority: [] };
  const seen = new Set<string>();
  for (const slot of Object.keys(slots ?? {}).sort()) {
    const name = slots[slot];
    const p = profiles?.[name];
    if (!p || typeof p.provider !== "string" || !p.provider || typeof p.model !== "string" || !p.model
      || (p.advisor !== undefined && typeof p.advisor !== "boolean")
      || (p.sensitive !== undefined && typeof p.sensitive !== "boolean")
      || (p.thinking != null && typeof p.thinking !== "string")
      || (p.mode != null && typeof p.mode !== "string")) continue;
    const key = JSON.stringify([p.provider, p.model, p.thinking ?? null, p.mode ?? null, p.accountId ?? null,
      p.advisor === true, p.sensitive ?? p.provider === "muse"]);
    if (seen.has(key)) continue;
    seen.add(key);
    result[p.advisor === true ? "advisorPriority" : "steerPriority"].push(name);
  }
  return result;
}

interface QuotaSettingsValues {
  quota: { exhaustedPct: number; warnPct: number };
}

export function validateQuotaSettings(values: QuotaSettingsValues): string[] {
  if (!values || typeof values !== "object") return ["settings must be an object"];
  const errors: string[] = [];
  for (const key of ["exhaustedPct", "warnPct"] as const) {
    const value = values.quota?.[key];
    if (value === undefined) continue;
    if (!Number.isFinite(value) || value < 0 || value > 100) {
      errors.push(`quota.${key} must be a number from 0 to 100`);
    }
  }
  return errors;
}

/** Same account rule the CLI config validator uses (plugin/server/core/config.mjs). */
export const GITHUB_OWNER_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

/**
 * Absolute-path check without node:path (this module stays import-free so the
 * client bundle and plain node:test use it): POSIX roots plus Windows drive
 * and UNC roots. The CLI re-checks with path.isAbsolute on its own platform.
 */
export function isAbsolutePath(value: string): boolean {
  return value.startsWith("/") || value.startsWith("\\\\") || /^[A-Za-z]:[\\/]/.test(value);
}

/** Trimmed value, or null when unset, blank, or not a string. */
function normalizeGithubOwner(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

/** Trimmed value, or null when unset, blank, or not a string. */
function normalizeCheckoutRoot(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

/**
 * Structural check of the host setup. Null/blank is allowed here and reported
 * separately as missing by the loader; an explicit value must be well-formed.
 * Empty means valid.
 */
export function validateHostSettings(values: Pick<FactorySettingsValues, "githubOwner" | "checkoutRoot">): string[] {
  const errors: string[] = [];
  if (!values || typeof values !== "object") return errors;
  const owner = normalizeGithubOwner(values.githubOwner);
  if (owner !== null && !GITHUB_OWNER_PATTERN.test(owner)) {
    errors.push("githubOwner must be a GitHub account name");
  }
  const root = normalizeCheckoutRoot(values.checkoutRoot);
  if (root !== null && !isAbsolutePath(root)) {
    errors.push("checkoutRoot must be an absolute path");
  }
  return errors;
}

/** Host fields still unset (null/blank): "githubOwner" and/or "checkoutRoot". */
export function missingHostSettings(values: Pick<FactorySettingsValues, "githubOwner" | "checkoutRoot">): string[] {
  const missing: string[] = [];
  if (normalizeGithubOwner(values?.githubOwner) === null) missing.push("githubOwner");
  if (normalizeCheckoutRoot(values?.checkoutRoot) === null) missing.push("checkoutRoot");
  return missing;
}

/**
 * Effective config built from the plugin settings only (no config file).
 * Uses the native defaults (https/upstream, workspace title "Main").
 * Assumes validateFactorySettings passed and both host fields are explicit;
 * blank values stay blank so validation fails clearly.
 */
export function configFromSettings(settings: FactorySettingsValues): any {
  const derived = prioritiesFromSlots(settings.slots, settings.profiles);
  const legacy = settings.legacySnapshot?.values;
  return {
    version: 1,
    github: {
      owner: normalizeGithubOwner(settings.githubOwner) ?? "",
      cloneProtocol: "https",
      upstreamRemote: "upstream",
    },
    checkoutRoot: normalizeCheckoutRoot(settings.checkoutRoot) ?? "",
    workspaceTitle: "Main",
    profiles: JSON.parse(JSON.stringify(settings.profiles ?? {})),
    steers: {
      slots: { ...(settings.slots ?? {}) },
      priority: [...(settings.steerPriority === undefined ? derived.steerPriority : settings.steerPriority)],
    },
    ...(legacy?.slots && legacy.profiles ? {
      legacyAdvisorSlots: Object.entries(legacy.slots)
        .filter(([, name]) => legacy.profiles?.[name]?.advisor === true)
        .map(([slot]) => slot),
    } : {}),
    advisors: { priority: [...(settings.advisorPriority === undefined ? derived.advisorPriority : settings.advisorPriority)] },
    workers: {
      priority: [...(settings.workerPriority ?? [])],
      defaultProfile: settings.workerPriority?.[0],
    },
    quota: { ...(settings.quota ?? {}) },
    routing: {
      strategy: settings.routingStrategy === undefined ? "efficiency" : settings.routingStrategy,
      noSuitableSteer: settings.noSuitableSteer === undefined ? "create" : settings.noSuitableSteer,
    },
  };
}

/** Structural check of the host-scope settings document. Empty means valid. */
export function validateFactorySettings(values: FactorySettingsValues): string[] {
  const errors: string[] = [];
  if (!values || typeof values !== "object") return ["settings must be an object"];
  errors.push(...validateQuotaSettings(values));
  errors.push(...validateHostSettings(values));
  const profiles = values.profiles ?? {};

  for (const [name, raw] of Object.entries(profiles)) {
    const profile = (raw ?? {}) as Partial<FactoryProfileValue>;
    if (typeof profile.provider !== "string" || !profile.provider) {
      errors.push(`profiles.${name}.provider is required`);
    }
    if (typeof profile.model !== "string" || !profile.model) {
      errors.push(`profiles.${name}.model is required`);
    }
    for (const key of ["thinking", "mode"] as const) {
      const value: unknown = profile[key];
      if (value !== null && value !== undefined && typeof value !== "string") {
        errors.push(`profiles.${name}.${key} must be a string or null`);
      }
    }
    if (profile.accountId != null && (typeof profile.accountId !== "string" || !profile.accountId.trim())) {
      errors.push(`profiles.${name}.accountId must be a non-empty string or null`);
    }
  }
  const hasRolePriorities = values.steerPriority !== undefined;
  const slots = values.slots ?? {};
  if (!hasRolePriorities && !Object.keys(slots).length) errors.push("slots must define at least one slot");
  for (const [slot, profile] of Object.entries(slots)) {
    if (!/^[A-Z]$/.test(slot)) errors.push(`slot ${JSON.stringify(slot)} must be a single capital letter`);
    if (!profiles[profile]) errors.push(`slot ${slot} references unknown profile ${JSON.stringify(profile)}`);
  }
  const priority = values.workerPriority ?? [];
  if (!Array.isArray(priority)) {
    errors.push("workerPriority must be a list of profiles");
  } else {
    for (const name of priority) {
      if (!profiles[name]) errors.push(`workerPriority references unknown profile ${JSON.stringify(name)}`);
      else if (profiles[name].advisor === true) errors.push(`workerPriority profile ${JSON.stringify(name)} is tagged as advisor`);
    }
    if (new Set(priority).size !== priority.length) errors.push("workerPriority contains duplicates");
  }
  for (const [name, p] of Object.entries(profiles)) {
    for (const key of ["advisor", "sensitive"] as const) {
      const flag: unknown = (p as Partial<FactoryProfileValue>)?.[key];
      if (flag !== undefined && typeof flag !== "boolean") errors.push(`profiles.${name}.${key} must be a boolean`);
    }
  }
  for (const key of ["steerPriority", "advisorPriority"] as const) {
    const list = values[key];
    if (list === undefined) continue;
    if (!Array.isArray(list)) {
      errors.push(`${key} must be a list of profiles`);
      continue;
    }
    for (const name of list) {
      if (typeof name !== "string" || !name || !profiles[name]) {
        errors.push(`${key} references unknown profile ${JSON.stringify(name)}`);
      } else if (typeof profiles[name].advisor === "boolean"
        && profiles[name].advisor !== (key === "advisorPriority")) {
        errors.push(`${key} profile ${JSON.stringify(name)} has an incompatible advisor classification`);
      }
    }
    if (new Set(list).size !== list.length) errors.push(`${key} contains duplicates`);
  }
  if (values.routingStrategy !== undefined && !["efficiency", "balanced", "preference"].includes(values.routingStrategy)) {
    errors.push("routingStrategy must be efficiency, balanced, or preference");
  }
  if (values.noSuitableSteer !== undefined && !isLimitPolicy(values.noSuitableSteer)) {
    errors.push("noSuitableSteer must be create, wait, or stay");
  }
  const advisorIds = new Set(profilePriority(values, "advisorPriority").flatMap((ref) => "id" in ref ? [ref.id] : []));
  for (const key of ["steerPriority", "workerPriority", "advisorPriority"] as const) {
    const refs = profilePriority(values, key);
    if (new Set(refs.map((ref) => JSON.stringify(ref))).size !== refs.length) errors.push(`${key} contains duplicates`);
    if (key !== "advisorPriority" && refs.some((ref) => "id" in ref && advisorIds.has(ref.id))) {
      errors.push("Advisor profiles cannot also be used for steers or workers");
    }
  }
  if (values.steerPriority === undefined) {
    const isAdvisorSlot = (slot: string) => profiles[slots[slot]]?.advisor === true;
    if (Object.keys(slots).length && Object.keys(slots).every(isAdvisorSlot)) {
      errors.push("at least one steer slot needs a non-advisor profile");
    }
  }
  return errors;
}
