// Native adapter shapes, with synthetic messages where the exact provider
// wording was not observed. Error codes are kept at the boundary that emits them.
export const providerFailures = {
  claude: {
    // Paseo 0.23.0 Claude: rejected rate_limit_event, then an error result.
    error: { code: "rate_limit", message: "Claude run failed" },
  },
  codex: {
    // App Server: error notification, then turn/completed with CodexErrorInfo.
    error: { code: "usageLimitExceeded", message: "The request failed." },
  },
  antigravity: {
    // Paseo 0.23.0 turn-error.ts projects a trailing status into a failed turn.
    // The sample status and text are synthetic.
    partial: "I started reviewing quota admission.",
    error: { message: "RESOURCE_EXHAUSTED (code 429): Quota exhausted." },
  },
  copilot: {
    // Paseo's generic ACP path exposes JSON-RPC code/message. The example
    // describes an HTTP 429; a Copilot limit was not captured.
    error: { code: -32000, message: "HTTP 429 Too Many Requests" },
  },
};

// The initial native Antigravity report had no quota windows. Reset times in
// the later sample are shifted to keep the fixture independent of wall time.
export const antigravityUsage = {
  timeout: {
    sourceId: "antigravity", fetchedAt: "2030-01-01T10:00:00Z",
    report: { status: "error", error: "command failed or timed out" },
  },
  available: {
    sourceId: "antigravity", fetchedAt: "2030-01-01T10:05:00Z",
    report: { status: "available", windows: [
      { id: "gemini-5h", usedPct: 2.147055, resetsAt: "2030-01-01T15:00:00Z" },
      { id: "gemini-weekly", usedPct: 1.03676, resetsAt: "2030-01-08T10:00:00Z" },
    ] },
  },
};
