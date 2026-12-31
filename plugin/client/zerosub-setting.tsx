import { useRpc } from "@getpaseo/plugin/client";
import { copyText, SettingsAction, SettingsCard, SettingsRow, SettingsSection } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { factoryZeroSubStatus } from "../shared/factory.js";

const source = "npm:@kapybara/zerosub";

export function ZeroSubSetting({ hostId, setup = false }: { hostId: string; setup?: boolean }) {
  const read = useRpc(factoryZeroSubStatus);
  const status = useQuery({ queryKey: ["workspace-factory", "zerosub", hostId], queryFn: () => read({}), retry: false });
  const [copied, setCopied] = useState<boolean | null>(null);
  if (status.data === "connected") {
    return setup ? null : <SettingsSection title="Accounts"><SettingsCard><SettingsRow label="ZeroSub · Connected" /></SettingsCard></SettingsSection>;
  }
  if (status.data !== "missing") return null;
  return (
    <SettingsSection title="Accounts"><SettingsCard>
      <SettingsAction label="ZeroSub"
        hint={copied === null ? "Use several accounts per provider. Factory then continues on the account with room."
          : copied ? "Copied. Paste the source in Settings → Plugins." : `Paste ${source} in Settings → Plugins.`}
        actionLabel="Copy source"
        onPress={() => { void copyText(source).then(() => setCopied(true), () => setCopied(false)); }} />
    </SettingsCard></SettingsSection>
  );
}
