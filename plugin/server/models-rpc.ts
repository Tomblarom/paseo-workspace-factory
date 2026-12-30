import { profileLabel } from "./core/profile-reference.mjs";
// Effective worker and steer lists with availability.
import type { RpcInput } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { factoryModelsList } from "../shared/factory.js";
import type { ConfigLoader, HostSettingsReader } from "./config.js";
import { isAdvisorProfile, isSensitiveProfile, slotOrder, validateProfilesAgainstCatalog, workerPriority } from "./core/config.mjs";
import {
  resolveProfile,
  resolveWorkerPick,
  steerFallbackList,
} from "./core/models.mjs";
import { getQuotaSampledAt, getQuotaSnapshot } from "./quota.js";
import { readZerosubStateSafe } from "./zerosub-runtime.js";

const CATALOG_TTL_MS = 60_000;

let cache: { at: number; entries: any[] } | null = null;

/** Test hook: forget the cached catalog. */
export function resetCatalogCache(): void {
  cache = null;
}

async function loadCatalog(paseo: any, now: () => number = Date.now): Promise<any[]> {
  if (cache && now() - cache.at < CATALOG_TTL_MS) return cache.entries;
  const result = await paseo.providers.snapshot();
  const entries = Array.isArray(result?.entries) ? result.entries : [];
  cache = { at: now(), entries };
  return entries;
}

function row(config: any, entries: any[], name: string, position: number) {
  const p: any = config.profiles?.[name] ?? {};
  const problems = (validateProfilesAgainstCatalog(config, entries, [name]) as any)[name] ?? [];
  return {
    position,
    profile: profileLabel(config, name),
    provider: String(p.provider ?? "?"),
    model: String(p.model ?? "?"),
    thinking: (p.thinking ?? null) as string | null,
    mode: (p.mode ?? null) as string | null,
    advisor: isAdvisorProfile(config, name),
    sensitive: isSensitiveProfile(config, name),
    available: problems.length === 0,
    reasons: problems as string[],
  };
}

export async function listModels(
  _input: RpcInput<typeof factoryModelsList>,
  { paseo }: PluginHandlerContext,
  loader: ConfigLoader,
  hostSettings: HostSettingsReader | null,
  now: () => number = Date.now,
  readZerosub: () => Promise<any> = readZerosubStateSafe,
) {
  const state = hostSettings ? structuredClone(await hostSettings.read()) : undefined;
  const config = await loader.loadEffectiveConfig(state);
  let entries: any[] = [];
  let catalogError: string | null = null;
  try {
    entries = await loadCatalog(paseo, now);
  } catch (error) {
    catalogError = error instanceof Error ? error.message : String(error);
  }
  const zerosub = catalogError ? null : await readZerosub().catch(() => null);
  const picked: any = catalogError
    ? { profile: null, skipped: [] }
    : resolveWorkerPick(config, entries, {
      repoPublic: null, zerosub, now: now(), quotaSnapshot: getQuotaSnapshot(), quotaSampledAt: getQuotaSampledAt(),
    });
  const selectedName: string | null = picked.profile?.name ?? null;
  const skipReasons = new Map<string, string>((picked.skipped ?? []).map((s: any) => [s?.name, s?.reason]));
  const workers = workerPriority(config).map((name: string, index: number) => ({
    ...row(config, entries, name, index + 1),
    selected: name === selectedName,
    skipReason: skipReasons.get(name) ?? null,
  }));
  const steers = slotOrder(config).map((slot: string, index: number) => {
    const name = config.steers.slots[slot] as string;
    const own = row(config, entries, name, index + 1);
    let fallback: string | null = null;
    if (!own.available && !catalogError) {
      const alt = resolveProfile(config, entries, steerFallbackList(config, slot), {
        role: "steer",
        advisorSlot: own.advisor,
        repoPublic: true,
      });
      fallback = alt.profile && alt.profile.name !== name ? profileLabel(config, alt.profile.name) : null;
    }
    return { ...own, slot, fallback };
  });
  const roleRows = (priority: string[] | undefined) => priority?.map((name, index) => row(config, entries, name, index + 1));
  return {
    revision: state && state?.status === "ready" ? (state.revision ?? null) : null,
    workers,
    steers,
    steerPreferences: roleRows(config.steers?.priority),
    advisorPreferences: roleRows(config.advisors?.priority),
    selectedWorker: selectedName === null ? null : profileLabel(config, selectedName),
    catalogError,
  };
}
