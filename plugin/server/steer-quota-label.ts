import { quotaSampleAt, quotaWindowState } from "../shared/quota-engine.mjs";
import { isQuotaSampleStale, QUOTA_SAMPLE_MINUTES } from "../shared/defaults.mjs";
import {
  familyAccounts, liveAgentPool, profileFamily, quotaEntry, quotaPct, windowAppliesToModel,
} from "./core/quota.mjs";
import { type ZerosubState } from "./zerosub-runtime.js";

type ReportedWindow = { alias: string; usedPct: unknown; resetsAt?: unknown };

// ZeroSub's normalized windows keep the ID, which can also be provider-supplied.
const windowAliases = new Map([
  ["5h", "5-hour"], ["5-hour", "5-hour"], ["five-hour", "5-hour"], ["five_hour", "5-hour"],
  ["weekly", "Weekly"], ["seven_day", "Weekly"],
  ["seven_day_opus", "Opus weekly"], ["seven_day_sonnet", "Sonnet weekly"],
  ["weekly_fable", "Fable weekly"],
  ["primary", "Primary"], ["secondary", "Secondary"],
]);

function accountWindowAlias(window: { id: string; minutes?: number }): string | undefined {
  const named = windowAliases.get(window.id);
  if (named && named !== "Primary" && named !== "Secondary") return named;
  const minutes = window.minutes;
  if (!minutes) return named;
  if (minutes === 10080) return "Weekly";
  if (minutes % 1440 === 0) return `${minutes / 1440}-day`;
  if (minutes % 60 === 0) return `${minutes / 60}-hour`;
  return `${minutes}-minute`;
}

function stampMs(value: unknown): number | null {
  const ms = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

function quotaWindow(pct: unknown, sampledAt: number | null, reset: unknown,
  now: number, sampleMinutes = QUOTA_SAMPLE_MINUTES) {
  const usedPct = typeof pct === "number" && Number.isFinite(pct) && pct >= 0 ? pct : null;
  return quotaWindowState(usedPct, sampledAt, reset, now, sampleMinutes) === "available" ? usedPct : null;
}

function poolWindows(entry: any): ReportedWindow[] {
  if (!entry) return [];
  return [
    ...(entry.sessionWindow === "weekly" ? [] : [{
      alias: entry.sessionWindow === "5-hour" ? "5-hour" : entry.sessionWindow === "session" ? "Session" : "Reported usage",
      usedPct: quotaPct(entry), resetsAt: entry.resetsAt ?? entry.resetAt,
    }]),
    { alias: "Weekly", usedPct: entry.weeklyPct ?? entry.weeklyUsedPct, resetsAt: entry.weeklyResetAt },
  ].filter(({ usedPct, resetsAt }) => Number.isFinite(usedPct) || stampMs(resetsAt) !== null);
}

export function formatSteerQuota(agent: { id: string; provider?: string; model?: string | null }, {
  config, zerosub, accountAliases, snapshot, quotaSampledAt, now, quotaSampleMinutes,
}: {
  config: any;
  zerosub: ZerosubState;
  accountAliases: ReadonlyMap<string, string>;
  snapshot: Record<string, any> | null;
  quotaSampledAt: number | null;
  now: number;
  quotaSampleMinutes?: number;
}): string {
  const pending = zerosub?.pending?.[agent.id];
  const accountId = pending ?? zerosub?.agentAccount?.[agent.id];
  const account = familyAccounts(zerosub, profileFamily(agent)).find(({ id }: { id: string }) => id === accountId);
  const pool = accountId ? null : quotaEntry(snapshot, liveAgentPool(agent, config));
  const sampledAt = quotaSampleAt(accountId ? account : pool, !accountId && pool ? quotaSampledAt : null);
  const name = accountId ? accountAliases.get(accountId) ?? "Linked account" : "Provider pool";
  const label = pending ? `${name} (move pending)` : name;
  if (sampledAt === null || sampledAt > now) return label;
  if (isQuotaSampleStale(sampledAt, now, quotaSampleMinutes)) return `${label} · usage sample stale`;
  const windows: ReportedWindow[] = accountId
    ? account?.windows?.length
      ? account.windows.filter((window: any) => windowAppliesToModel(window, agent.model))
        .map((window: any, index: number) => ({ ...window, alias: accountWindowAlias(window) ?? `Window ${index + 1}` }))
      : [{ alias: "Reported usage", usedPct: account?.maxUsedPct }]
    : poolWindows(pool);
  const used = windows
    .flatMap(({ alias, usedPct, resetsAt }) => {
      const current = quotaWindow(usedPct, sampledAt, resetsAt, now, quotaSampleMinutes);
      return current === null ? [] : [`${alias} ${Number(current.toFixed(1))}% used`];
    });
  return used.length ? `${label} · ${used.join(", ")}` : label;
}
