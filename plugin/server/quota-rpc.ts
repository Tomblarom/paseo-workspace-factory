// factory.quota: read-only quota visibility. Shapes the sampled `paseo usage`
// snapshot per pool (state from the effective quota thresholds) and maps worker
// priorities to quota pools. Current steer quota is shown from live status.
import type { RpcInput } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { factoryQuota } from "../shared/factory.js";
import type { ConfigLoader } from "./config.js";
import { QUOTA_DEFAULTS, earliestResetOf, profilePool } from "./core/quota.mjs";
import { evaluateQuota, quotaEntries, quotaNumber, quotaStamp } from "../shared/quota-engine.mjs";
import { getQuotaSampledAt, getQuotaSnapshot } from "./quota.js";
import { resolveZerosub, type ZerosubSource } from "./zerosub-runtime.js";

export type QuotaState = "ok" | "warn" | "exhausted";

export type QuotaPoolView = {
  pool: string;
  sessionPct: number | null;
  weeklyPct?: number | null;
  resetAt?: string | null;
  state: QuotaState | "unknown";
  sampledAt: string | null;
};

export type ZeroSubAccountView = {
  account: string;
  label?: string;
  family: string;
  usedPct: number | null;
  resetsAt: string | null;
  state: QuotaState | "unknown";
  windows?: { id: string; label?: string; minutes?: number; usedPct: number | null; resetsAt: string | null; stale: boolean }[];
};

export type QuotaView = {
  sampledAt: string | null;
  warnPct: number;
  exhaustedPct: number;
  pools: QuotaPoolView[];
  steers: { slot: string; profile: string; pool: string; advisor: boolean }[];
  workers: { position: number; profile: string; pool: string }[];
  /** ZeroSub accounts with the same warn/exhausted states; empty without ZeroSub. */
  accounts: ZeroSubAccountView[];
};

/**
 * Pure shaping of the RPC payload, so tests can pass a fake snapshot and
 * config. Unknown pools (no snapshot entry) are not listed. The slot field
 * serves legacy configurations that lack role priorities.
 */
export function shapeQuotaView(args: {
  snapshot: Record<string, any> | null;
  sampledAt: string | null;
  config: any;
  nowMs?: number;
  quotaSampleMinutes?: number;
  zerosub?: { accounts?: any[] } | null;
}): QuotaView {
  const nowMs = typeof args.nowMs === "number" ? args.nowMs : Date.now();
  const warnPct = quotaNumber(args.config?.quota?.warnPct) ?? QUOTA_DEFAULTS.warnPct;
  const exhaustedPct = quotaNumber(args.config?.quota?.exhaustedPct) ?? QUOTA_DEFAULTS.exhaustedPct;
  const accounts: ZeroSubAccountView[] = (Array.isArray(args.zerosub?.accounts) ? args.zerosub.accounts : [])
    .filter((account): account is Record<string, any> => !!account && typeof account.id === "string" && !!account.id)
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((account) => {
      const quota = evaluateQuota(account, { now: nowMs, exhaustedPct, warnPct, sampleMinutes: args.quotaSampleMinutes });
      return {
        account: account.id,
        ...(account.label ? { label: account.label } : {}),
        family: typeof account.family === "string" ? account.family : "",
        usedPct: quota.usedPct,
        resetsAt: quota.limitedUntil ?? earliestResetOf([account], { now: nowMs }),
        state: quota.unavailableReason ? "unknown" : quota.state as QuotaState | "unknown",
        ...(quota.rows.length ? { windows: quota.rows.map(({ scope: _scope, ...row }) => row) } : {}),
      };
    });
  const pools: QuotaPoolView[] = Object.entries(quotaEntries(args.snapshot))
    .filter((entry): entry is [string, any] => typeof entry[0] === "string" && !!entry[0])
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([pool, entry]) => {
      const quota = evaluateQuota(entry, { kind: "pool", now: nowMs, exhaustedPct, warnPct,
        sampledAt: quotaStamp(args.sampledAt), sampleMinutes: args.quotaSampleMinutes });
      return {
        pool,
        sessionPct: quota.rows.find((row) => row.id === "session")?.usedPct ?? null,
        weeklyPct: quota.rows.find((row) => row.id === "weekly")?.usedPct ?? null,
        resetAt: quota.limitedUntil ?? entry?.resetsAt ?? entry?.resetAt ?? null,
        state: quota.state as QuotaState | "unknown",
        sampledAt: quota.sampledAt == null ? null : new Date(quota.sampledAt).toISOString(),
      };
    });
  const profiles = args.config?.profiles ?? {};
  const slots = Array.isArray(args.config?.steers?.priority) ? {} : args.config?.steers?.slots ?? {};
  const steers = Object.entries(slots)
    .filter((entry): entry is [string, string] => typeof entry[0] === "string" && typeof entry[1] === "string")
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([slot, profile]) => ({
      slot,
      profile,
      pool: profilePool(profiles[profile]) ?? "",
      advisor: profiles[profile]?.advisor === true,
    }));
  const priority: string[] = Array.isArray(args.config?.workers?.priority)
    ? args.config.workers.priority
    : typeof args.config?.workers?.defaultProfile === "string" && args.config.workers.defaultProfile
      ? [args.config.workers.defaultProfile]
      : [];
  const workers = priority
    .filter((name): name is string => typeof name === "string" && !!name)
    .map((profile, index) => ({
      position: index + 1,
      profile,
      pool: profilePool(profiles[profile]) ?? "",
    }));
  return { sampledAt: args.sampledAt, warnPct, exhaustedPct, pools, steers, workers, accounts };
}

export async function getQuota(
  _input: RpcInput<typeof factoryQuota>,
  _ctx: PluginHandlerContext,
  loader: ConfigLoader,
  opts: ZerosubSource & { getQuotaSampleMinutes?: () => Promise<number | undefined> } = {},
): Promise<QuotaView> {
  const config = await loader.loadEffectiveConfig();
  const at = getQuotaSampledAt();
  return shapeQuotaView({
    snapshot: getQuotaSnapshot(),
    sampledAt: at === null ? null : new Date(at).toISOString(),
    config,
    zerosub: await resolveZerosub(opts),
    quotaSampleMinutes: await opts.getQuotaSampleMinutes?.(),
  });
}
