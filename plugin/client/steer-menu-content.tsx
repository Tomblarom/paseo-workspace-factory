import { useToast, type ToastApi } from "@getpaseo/plugin/client/ui";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { useRpc, useSettings } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useRef, useState, useSyncExternalStore } from "react";
import { Pressable, Text, View } from "react-native";
import { factoryFresh, factoryFreshPreview } from "../shared/factory.js";
import { factorySteerMenuSettings } from "../shared/settings.js";
import type { FactorySteerFeed } from "./factory-workspace-state.js";
import { isExpiredPreviewError, normalizeAfterReset, resetQuotaConfirmationText, resetSteer, resetSteerBlock, steerQuotaConfirmation } from "./steer-menu.js";

interface ResetSteerFormProps extends Pick<PluginHostProps, "host" | "theme"> {
  agentId: string;
  workspaceId: string;
  close(): void;
  feed: FactorySteerFeed;
  onReset: (source: { workspaceId: string; agentId: string }, outcome: Awaited<ReturnType<typeof resetSteer>>, toast: ToastApi) => Promise<void>;
}

export function ResetSteerForm({ agentId, workspaceId, host, theme, close, feed, onReset }: ResetSteerFormProps) {
  const toast = useToast();
  const settings = useSettings(factorySteerMenuSettings);
  const callPreview = useRpc(factoryFreshPreview);
  const apply = useRpc(factoryFresh);
  const { rows, disconnected } = useSyncExternalStore(feed.subscribe, feed.getSnapshot, feed.getSnapshot);
  const row = disconnected ? undefined : rows?.find((entry) => entry.agentId === agentId && entry.workspaceId === workspaceId);
  const keepHistory = settings.status === "ready" && settings.values.keepChatHistory;
  const blocked = row ? resetSteerBlock(row) : "This steer is no longer available.";
  const quota = row ? steerQuotaConfirmation(row) : null;
  const resetQuota = quota ?? "available";
  const slot = row?.slot;
  const preview = useQuery({
    queryKey: ["workspace-factory", "reset-steer", host.id, workspaceId, agentId, slot, resetQuota, keepHistory],
    queryFn: async () => {
      const plan = await callPreview({ workspaceId, slot: slot ?? undefined, resetQuota });
      if (plan.from !== agentId || plan.workspaceId !== workspaceId || plan.slot !== slot) {
        throw new Error("The steer changed. Open Reset Steer again for the current holder.");
      }
      if (plan.refreshMode !== "rewind" && plan.refreshMode !== "new-agent" && plan.refreshMode !== "noop") {
        throw new Error("Factory could not verify how the reset would change this tab.");
      }
      return plan;
    },
    enabled: settings.status === "ready" && !blocked && Boolean(slot),
    retry: false,
    gcTime: 0,
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [renewedPreview, setRenewedPreview] = useState(false);
  const running = useRef(false);
  const plan = preview.data;
  const canReset = Boolean(plan) && settings.status === "ready" && !preview.isFetching && !preview.error && !blocked && !busy;
  const settingsError = settings.status === "error" || settings.status === "invalid" ? settings.error : null;
  const failure = blocked ?? preview.error?.message ?? settingsError;
  const foreground = { color: theme.colors.foreground };
  const button = { minHeight: 36, paddingHorizontal: 12, borderRadius: 8, justifyContent: "center" } as const;

  async function confirmReset() {
    if (!canReset || !plan || !slot || running.current) return;
    running.current = true;
    setBusy(true);
    setError(null);
    try {
      const source = { agentId, workspaceId, slot };
      const afterReset = normalizeAfterReset(settings.status === "ready" ? settings.values.afterReset : undefined);
      const outcome = await resetSteer(source, plan, afterReset, apply, resetQuota);
      if (!outcome.result.applied && !outcome.result.idempotent) {
        throw new Error(String(outcome.result.deliveryError ?? "Factory could not confirm the reset."));
      }
      await onReset(source, outcome, toast);
      close();
    } catch (thrown) {
      if (isExpiredPreviewError(thrown)) {
        setRenewedPreview(true);
        void preview.refetch();
      } else {
        const message = thrown instanceof Error ? thrown.message : String(thrown);
        setError(message);
        toast.error(message);
      }
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  return (
    <View style={{ gap: 4 }}>
      {error && !failure ? <Text accessibilityRole="alert" style={{ color: theme.colors.statusDanger }}>{error}</Text> : null}
      {failure ? (
        <Text accessibilityRole="alert" style={{ color: theme.colors.statusDanger }}>{failure}</Text>
      ) : preview.isFetching ? (
        <Text style={foreground}>Preparing reset preview…</Text>
      ) : plan && settings.status === "ready" ? (
        <>
          {renewedPreview ? <Text style={foreground}>The preview changed. Review the new preview.</Text> : null}
          {quota && plan.refreshMode !== "noop" ? <Text style={{ color: theme.colors.statusWarning }}>{resetQuotaConfirmationText(quota, row)}</Text> : null}
          <Text style={{ color: theme.colors.foregroundMuted }}>
            {plan.refreshMode === "noop" ? "This standby steer is already empty." : plan.refreshMode === "rewind"
              ? "This rewinds the conversation and removes later messages from this tab."
              : "This starts a new steer tab and preserves this conversation in the archive."}
          </Text>
          {(plan.workerCount ?? 0) > 0 ? (
            <Text style={foreground}>{plan.workerCount === 1 ? "1 worker moves" : `${plan.workerCount} workers move`} to the new steer.</Text>
          ) : null}
          {plan.refreshMode === "new-agent" && typeof plan.provider === "string" && typeof plan.model === "string" ? (
            <Text style={foreground}>{plan.provider}/{plan.model}. Paseo may use a different account.</Text>
          ) : null}
        </>
      ) : null}
      <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
        <Pressable accessibilityRole="button" disabled={busy} onPress={close} style={button}>
          <Text style={foreground}>Cancel</Text>
        </Pressable>
        <Pressable accessibilityRole="button" accessibilityState={{ busy }} disabled={!canReset}
          onPress={() => void confirmReset()}
          style={[button, { backgroundColor: theme.colors.accent, opacity: canReset ? 1 : 0.55 }]}>
          <Text style={{ color: theme.colors.accentForeground }}>{plan?.refreshMode === "new-agent" ? "Replace steer" : "Reset"}</Text>
        </Pressable>
      </View>
    </View>
  );
}
