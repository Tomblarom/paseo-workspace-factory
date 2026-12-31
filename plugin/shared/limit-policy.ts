/** Workspace metadata key for an override of the host's limit behavior. */
export const LIMIT_POLICY_KEY = "wsf.onLimit";

export const LIMIT_POLICIES = ["create", "wait", "stay"] as const;
export type LimitPolicy = typeof LIMIT_POLICIES[number];

export const LIMIT_POLICY_LABELS: Record<LimitPolicy, string> = {
  create: "Switch steer, create one if needed",
  wait: "Switch steer, otherwise wait",
  stay: "Wait for the reset",
};

export function isLimitPolicy(value: unknown): value is LimitPolicy {
  return LIMIT_POLICIES.includes(value as LimitPolicy);
}
