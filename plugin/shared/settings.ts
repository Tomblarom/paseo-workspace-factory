import { LIMIT_POLICIES } from "./limit-policy.js";
import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { QUOTA_DEFAULTS } from "./defaults.mjs";
import { prioritiesFromSlots } from "./settings-validate.js";

/**
 * Preserve the original document before converting v1/v2 via v3 to v4.
 * Existing installations keep new automatic effects inactive during migration.
 */
export function migrateFactoryConfig(values: unknown, fromVersion: number): unknown {
  if (fromVersion >= 6 || !values || typeof values !== "object" || Array.isArray(values)) return values;
  const old = values as Record<string, any>;
  // v6: "offer" never had an offer in the UI and behaved like waiting.
  if (fromVersion === 5) return old.noSuitableSteer === "offer" ? { ...old, noSuitableSteer: "wait" } : old;
  let next: Record<string, any> = { ...old };
  if (fromVersion < 3) {
    if (fromVersion < 2) {
      if (old.profiles && typeof old.profiles === "object" && !Array.isArray(old.profiles)) {
        const profiles: Record<string, any> = {};
        for (const [name, raw] of Object.entries(old.profiles)) {
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
            profiles[name] = raw;
            continue;
          }
          const profile = raw as Record<string, any>;
          profiles[name] = {
            ...profile,
            advisor: profile.advisor === undefined ? false : profile.advisor,
            sensitive: profile.sensitive === undefined ? profile.provider === "muse" : profile.sensitive,
          };
        }
        next.profiles = profiles;
      }
      if (next.workerPriority === undefined && old.workerDefault !== undefined) {
        next.workerPriority = typeof old.workerDefault === "string" ? [old.workerDefault] : old.workerDefault;
      }
      delete next.workerDefault;
    }
    const slots = next.slots === undefined ? { A: "factory-default" } : next.slots;
    const rawProfiles = next.profiles === undefined ? { "factory-default": defaultProfile } : next.profiles;
    const profiles = rawProfiles && typeof rawProfiles === "object" && !Array.isArray(rawProfiles)
      ? Object.fromEntries(Object.entries(rawProfiles).map(([name, value]) => {
        const parsed = profileSchema.safeParse(value);
        return [name, parsed.success ? parsed.data : value];
      }))
      : rawProfiles;
    const priorities = prioritiesFromSlots(slots && typeof slots === "object" && !Array.isArray(slots) ? slots : {}, profiles);
    if (next.steerPriority === undefined) next.steerPriority = priorities.steerPriority;
    if (next.advisorPriority === undefined) next.advisorPriority = priorities.advisorPriority;
    if (next.routingStrategy === undefined) next.routingStrategy = "efficiency";
    if (next.legacySnapshot == null) {
      next.legacySnapshot = { version: fromVersion, values: JSON.parse(JSON.stringify(values)) };
    }
  }
  if (fromVersion < 4 && next.noSuitableSteer === undefined) next.noSuitableSteer = "wait";
  if (next.noSuitableSteer === "offer") next.noSuitableSteer = "wait";
  next.profiles ??= { "factory-default": defaultProfile };
  next.slots ??= { A: "factory-default" };
  delete next.prepare;
  delete next.initialActive;
  next.workerPriority ??= ["factory-default"];
  return next;
}

const profileSchema = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
  thinking: z.string().nullable().default(null),
  mode: z.string().nullable().default(null),
  accountId: z.string().trim().min(1).nullable().optional(),
  // v2: advisor profiles are second-opinion steers, never coordinators or workers.
  advisor: z.boolean().default(false),
  // v2: sensitive profiles only get sanitized technical tasks.
  sensitive: z.boolean().default(false),
});

const defaultProfile = {
  provider: "codex",
  model: "gpt-6.2-sol",
  thinking: "high",
  mode: "full-access",
  advisor: false,
  sensitive: false,
};

const legacyProfileSchema = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
  thinking: z.string().nullable().optional(),
  mode: z.string().nullable().optional(),
  advisor: z.boolean().optional(),
  sensitive: z.boolean().optional(),
}).passthrough();

const legacySnapshotSchema = z.object({
  version: z.number().int().min(0).max(2),
  values: z.object({
    profiles: z.record(z.string(), legacyProfileSchema).optional(),
    slots: z.record(z.string(), z.string()).optional(),
    prepare: z.array(z.string()).optional(),
    initialActive: z.string().optional(),
    workerDefault: z.string().optional(),
    workerPriority: z.array(z.string()).optional(),
    quota: z.object({
      exhaustedPct: z.number().optional(),
      warnPct: z.number().optional(),
    }).passthrough().optional(),
    githubOwner: z.string().nullable().optional(),
    checkoutRoot: z.string().nullable().optional(),
  }).passthrough(),
});

const profileRef = z.union([z.object({ id: z.string().min(1) }), z.object({ legacy: z.string().min(1) })]);

// Legacy presets and priorities remain read-only during the transition.
export const factoryConfigSettings = defineSettings({
  id: "factory-config",
  scope: "host",
  version: 6,
  migrate: (values, fromVersion) => migrateFactoryConfig(values, fromVersion),
  schema: z.object({
    agentProfilePriority: z.object({
      steerPriority: z.array(profileRef).optional(),
      workerPriority: z.array(profileRef).optional(),
      advisorPriority: z.array(profileRef).optional(),
    }).optional(),
    sensitiveProfileIds: z.array(z.string().min(1)).optional(),
    profiles: z.record(z.string(), profileSchema).default({}),
    slots: z.record(z.string(), z.string()).default({}),
    workerPriority: z.array(z.string()).default([]),
    steerPriority: z.array(z.string().min(1)).optional(),
    advisorPriority: z.array(z.string().min(1)).optional(),
    routingStrategy: z.enum(["efficiency", "balanced", "preference"]).default("efficiency"),
    noSuitableSteer: z.enum(LIMIT_POLICIES).default("create"),
    legacySnapshot: legacySnapshotSchema.nullable().default(null),
    quota: z.object({
      exhaustedPct: z.number().min(0).max(100).default(QUOTA_DEFAULTS.exhaustedPct),
      warnPct: z.number().min(0).max(100).default(QUOTA_DEFAULTS.warnPct),
    }).default({ exhaustedPct: QUOTA_DEFAULTS.exhaustedPct, warnPct: QUOTA_DEFAULTS.warnPct }),
    githubOwner: z.string().nullable().default(null),
    checkoutRoot: z.string().nullable().default(null),
  }).transform((values) => {
    const derived = prioritiesFromSlots(values.slots, values.profiles);
    return {
      ...values,
      steerPriority: values.steerPriority ?? derived.steerPriority,
      advisorPriority: values.advisorPriority ?? derived.advisorPriority,
    };
  }),
});

// Removed: factory-sidebar (device). The sidebar entry is registered
// unconditionally and shown/hidden in Paseo's own sidebar settings; any
// stored factory-sidebar value is ignored.

// Preferences for chat display and the findings passage in agent prompts.
// The client entry reads this host setting before any settings screen opens.
export const factoryDisplaySettings = defineSettings({
  id: "factory-display",
  scope: "host",
  version: 1,
  schema: z.object({
    checkpointInChat: z.boolean().default(true),
    findingsInPrompts: z.boolean().default(true),
  }),
});

export const factoryMetricsSettings = defineSettings({
  id: "factory-metrics",
  scope: "host",
  version: 1,
  schema: z.object({ enabled: z.boolean().default(false) }),
});

/**
 * factory-cleanup v1 -> v2: the cost profile replaces the global
 * compactAtMinutes (per-group thresholds now come from
 * shared/cache-profiles.ts); stored compactAtMinutes values are dropped and
 * the profile defaults to balanced.
 */
export function migrateFactoryCleanup(values: unknown, fromVersion: number): unknown {
  if (fromVersion >= 3 || !values || typeof values !== "object") return values;
  const next = { ...(values as Record<string, unknown>) };
  delete next.compactAtMinutes;
  // v3: choosing "clear" is the consent. An unconfirmed clear never ran, so it stays off.
  if (next.mode === undefined || (next.mode === "clear" && next.clearAcknowledged !== true)) next.mode = "off";
  for (const key of ["providers", "clearAcknowledged", "rewindFresh"]) delete next[key];
  return next;
}

// Idle cleanup (C5): how the plugin server shrinks cold factory agents.
// Defaults mirror CLEANUP_DEFAULTS in shared/idle-cleanup.ts; {} parses into
// a complete document. `fresh` is deliberately not a mode: creating agents
// stays behind plan → confirm and manual C6 only. The mode also decides whether
// automatic briefs may reset a cold chat (only clear does).
export const factoryCleanupSettings = defineSettings({
  id: "factory-cleanup",
  scope: "host",
  version: 3,
  migrate: (values, fromVersion) => migrateFactoryCleanup(values, fromVersion),
  schema: z.object({
    mode: z.enum(["off", "clear", "compact-warm"]).default("off"),
    profile: z.enum(["efficiency", "balanced", "comfort"]).default("balanced"),
    idleMinutes: z.number().int().min(5).default(60),
    minContextTokens: z.number().int().min(1000).default(100000),
    roles: z.array(z.enum(["steer", "worker"])).min(1).default(["steer", "worker"]),
    dailyCap: z.number().int().min(1).default(20),
  }),
});

// Manual resume (R-A): which providers accept /clear during /factory resume.
// Defaults mirror RESUME_CLEAR_DEFAULTS in shared/idle-cleanup.ts; {} parses
// into a complete document. Providers outside the list get the brief only.
export const factoryResumeSettings = defineSettings({
  id: "factory-resume",
  scope: "host",
  version: 1,
  schema: z.object({
    providers: z.array(z.string().min(1)).min(1).default(["claude"]),
    recentHours: z.number().int().min(1).default(24),
  }),
});

const steerMenuSchema = z.object({
  afterReset: z.enum(["continue", "composer", "wait"]).default("continue"),
  keepChatHistory: z.boolean().default(true),
});

/**
 * Migrate factory-steer-menu v1/v2 -> v3 without enabling new automatic sends:
 * legacy initializeNewSteer maps send -> continue, composer -> composer,
 * later -> wait, and missing -> composer. v1 hosts keep keepChatHistory off
 * unless explicitly stored.
 */
function migrateFactorySteerMenu(values: unknown, fromVersion: number): unknown {
  if (fromVersion >= 3 || !values || typeof values !== "object" || Array.isArray(values)) return values;
  const old = values as Record<string, unknown>;
  const afterReset = old.afterReset === "continue" || old.afterReset === "composer" || old.afterReset === "wait"
    ? old.afterReset
    : old.initializeNewSteer === "send"
      ? "continue"
      : old.initializeNewSteer === "later"
        ? "wait"
        : "composer";
  const keepChatHistory = typeof old.keepChatHistory === "boolean"
    ? old.keepChatHistory
    : fromVersion < 2
      ? false
      : true;
  return steerMenuSchema.parse({ afterReset, keepChatHistory });
}

// Post-reset continuation behavior and steer chat history preservation.
export const factorySteerMenuSettings = defineSettings({
  id: "factory-steer-menu",
  scope: "host",
  version: 3,
  schema: steerMenuSchema,
  migrate: (values, fromVersion) => migrateFactorySteerMenu(values, fromVersion),
});

// Worker supervision (S-B): wake cadence, watchdog, and failover.
// Defaults mirror SUPERVISION_SETTINGS_DEFAULTS in shared/supervise.ts; {}
// parses into a complete document. `enabled` off silences the whole
// supervision side (registration, wakes, watchdog); the register keeps
// whatever the CLI wrote.
export const factorySupervisionSettings = defineSettings({
  id: "factory-supervision",
  scope: "host",
  // Keep v1 readable in both directions. The schema strips the obsolete quota
  // thresholds on read/write, and older versions supply defaults on read.
  version: 1,
  schema: z.object({
    enabled: z.boolean().default(true),
    paused: z.boolean().default(false),
    // Kept for config compatibility; immediate wakes use wakeDebounceSeconds.
    batchMinutes: z.number().int().min(0).default(0),
    wakeDebounceSeconds: z.number().int().min(0).default(20),
    watchdogMinutes: z.number().int().min(1).default(15),
    staleMinutes: z.number().int().min(1).default(60),
    answerMinutes: z.number().int().min(1).default(10),
    maxAutoResumes: z.number().int().min(0).default(2),
    quotaSampleMinutes: z.number().int().min(10).default(10),
  }),
});
