import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { providerFamily } from "../shared/quota-engine.mjs";
import { nativeProfileProblem, type NativeProfile } from "../shared/native-profiles.js";
import { validateConfig } from "./core/config.mjs";
import { configureRuntime } from "./core/runtime.mjs";
import type { PromptOptionsReader } from "./prompt-settings.js";
import {
  configFromSettings,
  missingHostSettings,
  profilePriority,
  validateFactorySettings,
  type FactorySettingsValues,
} from "../shared/settings-validate.js";

export interface HostSettingsReader {
  read(): Promise<{ status: string; revision?: string; values?: unknown; error?: string }>;
}

export type HostSettingsState = Awaited<ReturnType<HostSettingsReader["read"]>>;

function hostFieldLabel(field: string): string {
  return field === "githubOwner" ? "GitHub owner" : "checkout root";
}

/**
 * Combine Factory host settings with the live Paseo profile catalog.
 * Missing host fields are reported by name so they can be filled in.
 */
export function createConfigLoader(
  hostSettings: HostSettingsReader | null,
  loadPromptOptions: PromptOptionsReader = async () => ({ findingsInPrompts: true, factoryRoot: null, pluginDir: null }),
  paseo?: Pick<PluginHandlerContext["paseo"], "config">,
) {
  async function loadEffectiveConfig(observed?: HostSettingsState): Promise<any> {
    if (!hostSettings) {
      throw new Error("Factory settings are not available; open Factory settings and save them again");
    }
    // Revisioned plans pass the exact state they read. A second read could
    // bind a newer config to an older revision (or the other way around).
    const state = structuredClone(observed ?? await hostSettings.read());
    if (state.status !== "ready") {
      throw new Error(
        `Factory settings are ${state.status}: ${state.error ?? "unreadable"}; open the Factory settings and save them again`,
      );
    }
    const values = state.values as FactorySettingsValues;
    const errors = validateFactorySettings(values);
    if (errors.length) {
      throw new Error(`Factory settings are invalid:\n- ${errors.join("\n- ")}`);
    }
    const missing = missingHostSettings(values);
    if (missing.length) {
      const labels = missing.map(hostFieldLabel).join(" and ");
      throw new Error(`Set the ${labels} in Factory settings to run the factory`);
    }
    const config = configFromSettings(values);
    const configErrors = validateConfig(config);
    if (configErrors.length) {
      throw new Error(`Factory settings do not provide a complete config:\n- ${configErrors.join("\n- ")}`);
    }
    if (paseo) {
      let profiles: NativeProfile[] | null;
      try {
        profiles = (await paseo.config.get()).config.agentProfiles ?? [];
      } catch {
        profiles = null;
      }
      applyNativeProfiles(config, values, profiles);
    }
    configureRuntime(config);
    return config;
  }

  return { loadEffectiveConfig, loadPromptOptions };
}

export type ConfigLoader = ReturnType<typeof createConfigLoader>;

/** Layer current Paseo launch settings over the saved references. Legacy keys remain stable. */
export function applyNativeProfiles(config: any, values: FactorySettingsValues, native: NativeProfile[] | null) {
  const roleKeys = ["steerPriority", "workerPriority", "advisorPriority"] as const;
  const refs = {
    steerPriority: profilePriority({ ...values, steerPriority: config.steers.priority }, "steerPriority"),
    workerPriority: profilePriority(values, "workerPriority"),
    advisorPriority: profilePriority({ ...values, advisorPriority: config.advisors.priority }, "advisorPriority"),
  };
  const byId = new Map((native ?? []).map((profile) => [profile.id, profile]));
  const advisorIds = new Set(refs.advisorPriority.flatMap((ref) => "id" in ref ? [ref.id] : []));
  const sensitiveIds = new Set(values.sensitiveProfileIds);
  const legacyProfileKeys = new Set([
    ...roleKeys.flatMap((role) => refs[role].flatMap((ref) => "legacy" in ref ? [ref.legacy] : [])),
    ...Object.values(values.slots ?? {}),
  ]);
  const ids = new Set([
    ...byId.keys(),
    ...roleKeys.flatMap((role) => refs[role].flatMap((ref) => "id" in ref ? [ref.id] : [])),
  ]);
  config.nativeProfileIds = Object.create(null);
  config.profileNames = Object.create(null);
  config.nativeProfileProblems = Object.create(null);
  config.nativeProfileReadFailed = native === null;
  config.nativeSensitivityUnknown = native === null && sensitiveIds.size > 0;
  config.nativeSensitiveProfiles = new Map<string, string>();
  config.legacyProfileKeys = legacyProfileKeys;
  for (const id of ids) {
    // All native keys have a namespace, even when a legacy profile has the same ID or name.
    let key = `paseo:${encodeURIComponent(id)}`;
    while (Object.hasOwn(config.profiles, key)) key = `paseo:${key}`;
    const profile = byId.get(id);
    config.nativeProfileIds[id] = key;
    config.profileNames[key] = profile?.name?.trim() ? profile.name : id;
    const family = providerFamily(profile?.provider);
    const sensitive = sensitiveIds.has(id) || family === "muse";
    if (sensitive && family) config.nativeSensitiveProfiles.set(key, family);
    const problem = native === null ? "Paseo profiles are unavailable" : nativeProfileProblem(profile);
    if (!profile || problem) {
      config.nativeProfileProblems[key] = `${problem} (ID ${id})`;
      continue;
    }
    config.profiles[key] = {
      provider: profile.provider,
      model: profile.model,
      mode: profile.modeId ?? null,
      thinking: profile.thinkingOptionId ?? null,
      ...(typeof profile.accountId === "string" && profile.accountId.trim() ? { accountId: profile.accountId } : {}),
      ...(profile.systemPrompt ? { systemPrompt: profile.systemPrompt } : {}),
      ...(profile.options || profile.featureValues ? { options: { ...profile.featureValues, ...profile.options } } : {}),
      nativeId: id,
      advisor: advisorIds.has(id),
      sensitive,
    };
  }
  const priority = (role: typeof roleKeys[number]) => refs[role]
    .map((ref) => "id" in ref ? config.nativeProfileIds[ref.id] : ref.legacy);
  config.steers.priority = priority("steerPriority");
  config.advisors.priority = priority("advisorPriority");
  config.workers.priority = priority("workerPriority");
  config.workers.defaultProfile = config.workers.priority[0];
  return config;
}
