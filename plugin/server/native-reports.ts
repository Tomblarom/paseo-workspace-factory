import type { WakeEvent } from "./worker-wakes.js";

/** Paseo batches notifications for up to 10 seconds before it delivers them. */
export const NATIVE_REPORT_GRACE_MS = 15_000;
export interface NativeReport {
  at: string;
  steerTurnId?: string | null;
}

const PAGE_ENTRIES = 100;
const MAX_PAGES = 10;
const CLOCK_MARGIN_MS = 60_000;

/**
 * Turn reports the steer received through a native Paseo subscription, by
 * worker id, with the steer turn that read them. Paseo records each one in the steer's timeline
 * as a tool call whose id ends in the reported turn id. An unreadable
 * timeline yields no match, so the factory report is sent.
 */
export async function findNativeReports(paseo: any, steerId: string, events: readonly WakeEvent[]): Promise<Map<string, NativeReport>> {
  const found = new Map<string, NativeReport>();
  const wanted = events.filter((event) => event.turnId);
  if (!wanted.length) return found;
  const oldest = Math.min(...wanted.map(({ queuedAt }) => Date.parse(queuedAt ?? "") || 0)) - CLOCK_MARGIN_MS;
  try {
    const timeline = paseo.agents.ref(steerId).timeline;
    let page: any = await timeline.refetch({ direction: "tail", limit: PAGE_ENTRIES, wholeTurns: true });
    for (let pages = 1; ; pages += 1) {
      const entries: any[] = page?.entries ?? [];
      for (const { item, timestamp, turnId: steerTurnId } of entries) {
        if (item?.type !== "tool_call" || (item.name !== "agent_finished" && item.name !== "agent_errored") ||
            typeof item.callId !== "string" || !item.callId.startsWith("paseo-agent-message:")) continue;
        const event = wanted.find(({ workerId, turnId }) => item.callId.endsWith(`:${turnId}`) &&
          item.detail?.text?.startsWith(`Agent ${workerId} `));
        if (event && Number.isFinite(Date.parse(timestamp))) found.set(event.workerId, { at: timestamp, steerTurnId });
      }
      const cursor = page?.startCursor;
      if (found.size === wanted.length || pages >= MAX_PAGES || !page?.hasOlder || !cursor || page.staleCursor ||
          Date.parse(entries[0]?.timestamp ?? "") < oldest) return found;
      page = await timeline.refetch({ direction: "before", cursor, limit: PAGE_ENTRIES, wholeTurns: true });
      if (!(page?.startCursor?.seq < cursor.seq)) return found;
    }
  } catch {
    return found;
  }
}
