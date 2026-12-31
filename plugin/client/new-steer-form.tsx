import { useRpc, type PluginHostProps } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Text, View } from "react-native";
import { factoryHandover, factorySteerActivate, factorySteerAdd, factorySteerAddPreview } from "../shared/factory.js";
import { HandoverButton } from "./handover-form.js";
import { continueWithSteer, createSelectedSteer, selectedSteerProfile, type SteerCreationAttempt } from "./new-steer.js";
import { ProfileChoices } from "./profile-choices.js";

export function NewSteerForm({ workspaceId, callerId, host, theme, close, titled, epoch }: Pick<PluginHostProps, "theme" | "host"> & {
  workspaceId: string; callerId?: string; close(): void; titled?: boolean;
  /** Set when no steer is left: the new one takes over the saved work of this epoch. */
  epoch?: number;
}) {
  const preview = useRpc(factorySteerAddPreview);
  const create = useRpc(factorySteerAdd);
  const handover = useRpc(factoryHandover);
  const activate = useRpc(factorySteerActivate);
  const toast = useToast();
  const choices = useQuery({
    queryKey: ["workspace-factory", "new-steer", host.id, workspaceId, callerId],
    queryFn: () => preview({ workspaceId, pickProfile: true }),
    gcTime: 0, retry: false, refetchOnWindowFocus: false, refetchOnMount: "always",
  });
  const [selectedId, setSelectedId] = useState<string>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const attempt = useRef<SteerCreationAttempt>({ running: false });
  const profiles = choices.data?.profiles ?? [];
  const selected = selectedSteerProfile(profiles, selectedId);
  const muted = { color: theme.colors.foregroundMuted };
  const foreground = { color: theme.colors.foreground };

  async function confirm() {
    if (!choices.data || !selected || attempt.current.running) return;
    setBusy(true);
    setError(undefined);
    try {
      const result = await createSelectedSteer(choices.data, selected, callerId, attempt.current, create, handover,
        epoch === undefined ? undefined : (agentId) => continueWithSteer({ workspaceId, agentId, epoch }, activate));
      if (!result) return;
      if ("needsAttention" in result && result.needsAttention && result.detail) toast.show(result.detail, { variant: "warning" });
      close();
    } catch (thrown) {
      setError(thrown instanceof Error ? thrown.message : String(thrown));
    } finally {
      setBusy(false);
    }
  }

  return (
    <View style={{ padding: 8, gap: 8 }}>
      {titled ? null : <Text style={[foreground, { fontWeight: "600" }]}>{callerId ? "Hand over to new steer" : "Create steer"}</Text>}
      {(error ?? choices.error?.message) ? <Text accessibilityRole="alert" style={{ color: theme.colors.statusDanger }}>
        {error ?? choices.error?.message}
      </Text> : null}
      {choices.isFetching ? <Text style={muted}>Loading profiles…</Text> : null}
      {choices.data ? <ProfileChoices profiles={profiles} selectedId={selected?.id} theme={theme}
        disabled={busy || Boolean(attempt.current.created)} onSelect={setSelectedId}
        unavailable={({ id }) => !profiles.find((profile) => profile.id === id)?.fingerprint} /> : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: 4 }}>
        <HandoverButton theme={theme} label="Cancel" disabled={busy} onPress={close} />
        <HandoverButton theme={theme} primary disabled={busy || !selected || choices.isFetching}
          label={attempt.current.created && callerId ? "Retry handover" : attempt.current.created ? "Retry" : epoch !== undefined ? "Create and continue" : callerId ? "Create and hand over" : "Create"}
          onPress={() => void confirm()} />
      </View>
    </View>
  );
}
