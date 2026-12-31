import { useRpc, useSettings } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsSelect, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation } from "@tanstack/react-query";
import { factoryLimitPolicy } from "../shared/factory.js";
import { LIMIT_POLICIES, LIMIT_POLICY_LABELS, type LimitPolicy } from "../shared/limit-policy.js";
import { factoryConfigSettings } from "../shared/settings.js";

/** Overrides the default from Settings for this workspace only. */
export function WorkspaceLimitPolicy({ workspaceId, override, disabled }: {
  workspaceId: string; override: LimitPolicy | null; disabled: boolean;
}) {
  const settings = useSettings(factoryConfigSettings);
  const save = useRpc(factoryLimitPolicy);
  const toast = useToast();
  const change = useMutation({
    mutationFn: (policy: LimitPolicy | null) => save({ workspaceId, policy }),
    onError: (error) => toast.error(error.message),
  });
  const standard = settings.status === "ready" ? `Default: ${LIMIT_POLICY_LABELS[settings.values.noSuitableSteer]}` : "Default";
  const value = change.isPending ? change.variables : override;
  return (
    <SettingsCard>
      <SettingsSelect label="When a steer hits its limit" hint="For this workspace. Change the default in Settings."
        value={value ?? "default"} disabled={disabled || change.isPending}
        options={[{ label: standard, value: "default" },
          ...LIMIT_POLICIES.map((policy) => ({ label: LIMIT_POLICY_LABELS[policy], value: policy }))]}
        onValueChange={(next) => change.mutate(next === "default" ? null : next as LimitPolicy)} />
    </SettingsCard>
  );
}
