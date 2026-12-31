import type { RpcOutput } from "@getpaseo/plugin";
import { useRpc, type PluginHostProps } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { factoryHandover } from "../shared/factory.js";

type HandoverResult = RpcOutput<typeof factoryHandover>;
interface Props extends Pick<PluginHostProps, "theme" | "host"> {
  workspaceId: string;
  callerId: string;
  targetId: string;
  close(): void;
  onResult?: (result: HandoverResult) => void;
}

export function HandoverForm({ workspaceId, callerId, targetId, theme, host, close, onResult }: Props) {
  const call = useRpc(factoryHandover);
  const toast = useToast();
  const address = { workspaceId, callerId, targetId };
  const preview = useQuery({
    queryKey: ["workspace-factory", "handover", host.id, workspaceId, callerId, targetId],
    queryFn: () => call(address), gcTime: 0, retry: false, refetchOnWindowFocus: false, refetchOnMount: "always",
  });
  const [revised, setRevised] = useState<HandoverResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const plan = revised ?? preview.data;
  const foreground = { color: theme.colors.foreground };

  async function confirm(reset: boolean) {
    if (!plan || running.current) return;
    running.current = true;
    setBusy(true);
    setError(null);
    try {
      const result = await call({ ...address, confirmation: { rule: plan.rule, reset } });
      if (!result.detail) {
        setRevised(result);
        return;
      }
      onResult?.(result);
      if (result.needsAttention) toast.show(result.detail, { variant: "warning" });
      close();
    } catch (thrown) {
      setError(thrown instanceof Error ? thrown.message : String(thrown));
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  return (
    <View style={{ padding: 8, gap: 8 }}>
      <Text style={[foreground, { fontWeight: "600" }]}>{plan ? `Hand over to Steer ${plan.slot}` : "Hand over"}</Text>
      {preview.isFetching && !plan ? <Text style={foreground}>Checking the destination…</Text> : null}
      {(error ?? preview.error?.message) ? <Text accessibilityRole="alert" style={{ color: theme.colors.statusDanger }}>
        {error ?? preview.error?.message}
      </Text> : null}
      {plan?.rule === "reset" ? <Text style={foreground}>Steer {plan.slot} will be reset before it takes over.</Text> : null}
      {plan?.rule === "choose" ? <Text style={foreground}>Keep the current chat or reset Steer {plan.slot} before it takes over.</Text> : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: 4 }}>
        <HandoverButton theme={theme} label="Cancel" disabled={busy} onPress={close} />
        {plan && !preview.isFetching && !preview.error ? (
          <>
            {plan.rule !== "reset" ? <HandoverButton theme={theme} label="Hand over" primary disabled={busy}
              onPress={() => void confirm(false)} /> : null}
            {plan.rule !== "keep" ? <HandoverButton theme={theme} label="Reset and hand over" primary={plan.rule === "reset"}
              disabled={busy} onPress={() => void confirm(true)} /> : null}
          </>
        ) : null}
      </View>
    </View>
  );
}

export function HandoverButton({ theme, label, onPress, disabled, primary }: {
  theme: Props["theme"]; label: string; onPress(): void; disabled?: boolean; primary?: boolean;
}) {
  return (
    <Pressable accessibilityRole="button" disabled={disabled} onPress={onPress}
      style={{ minHeight: 40, justifyContent: "center", paddingHorizontal: 10, borderRadius: 8,
        opacity: disabled ? 0.6 : 1, backgroundColor: primary ? theme.colors.accent : undefined }}>
      <Text style={{ color: primary ? theme.colors.accentForeground : theme.colors.foreground }}>{label}</Text>
    </Pressable>
  );
}
