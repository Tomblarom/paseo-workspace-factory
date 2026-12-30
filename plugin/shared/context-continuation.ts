type AttentionReason = "daemon-restart" | "limit" | "auth" | "failed" | "cold";


export function attentionStatus({
  reason,
  freshHint,
  idleMinutes,
}: {
  reason?: AttentionReason;
  freshHint: string | null;
  idleMinutes: number;
}): string {
  if (reason === "daemon-restart") return "Paseo restarted";
  if (reason === "limit") return "Usage limit reached";
  if (reason === "auth") return "Authentication failed";
  if (reason === "failed") return "Last reply failed";
  if (freshHint) return "Chat refresh recommended";
  const idle = idleMinutes < 60 ? `${idleMinutes} min` : `${Math.floor(idleMinutes / 60)} h`;
  return `Idle chat · ${idle}`;
}
