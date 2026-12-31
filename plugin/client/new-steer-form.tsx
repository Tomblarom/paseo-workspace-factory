import { useRpc, type PluginHostProps } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { factoryHandover, factorySteerAdd, factorySteerAddPreview } from "../shared/factory.js";
import { HandoverButton } from "./handover-form.js";
import { createSelectedSteer, selectedSteerProfile, type SteerCreationAttempt } from "./new-steer.js";
import { ProfileIcon } from "./settings-profiles.js";

export function NewSteerForm({ workspaceId, callerId, host, theme, close }: Pick<PluginHostProps, "theme" | "host"> & {
  workspaceId: string; callerId?: string; close(): void;
}) {
  const preview = useRpc(factorySteerAddPreview);
  const create = useRpc(factorySteerAdd);
  const handover = useRpc(factoryHandover);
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
      const result = await createSelectedSteer(choices.data, selected, callerId, attempt.current, create, handover);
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
      <Text style={[foreground, { fontWeight: "600" }]}>{callerId ? "Hand over to new steer" : "Create steer"}</Text>
      {(error ?? choices.error?.message) ? <Text accessibilityRole="alert" style={{ color: theme.colors.statusDanger }}>
        {error ?? choices.error?.message}
      </Text> : null}
      {choices.isFetching ? <Text style={muted}>Loading profiles…</Text> : null}
      {choices.data && !profiles.length ? <Text style={muted}>There are no Paseo agent profiles on this host.</Text> : null}
      {profiles.length ? <ScrollView style={{ maxHeight: 260 }}>
        {profiles.map((profile) => (
          <Pressable key={profile.id} accessibilityRole="radio" accessibilityLabel={profile.name}
            aria-checked={profile.id === selected?.id}
            accessibilityState={{ checked: profile.id === selected?.id, disabled: busy || !profile.fingerprint }}
            disabled={busy || Boolean(attempt.current.created) || !profile.fingerprint}
            onPress={() => setSelectedId(profile.id)} style={{ flexDirection: "row", alignItems: "center",
              minHeight: 44, padding: 6, gap: 8, opacity: profile.reason ? 0.7 : 1 }}>
            <Icon name={profile.id === selected?.id ? "CircleCheck" : "Circle"} size={16} color={theme.colors.foregroundMuted} />
            <ProfileIcon profile={profile} provider={profile.provider} theme={theme} />
            <View style={{ flex: 1 }}>
              <Text style={foreground}>{profile.name}</Text>
              <Text style={muted}>{[profile.model, profile.thinking, profile.reason].filter(Boolean).join(" · ")}</Text>
            </View>
          </Pressable>
        ))}
      </ScrollView> : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: 4 }}>
        <HandoverButton theme={theme} label="Cancel" disabled={busy} onPress={close} />
        <HandoverButton theme={theme} primary disabled={busy || !selected || choices.isFetching}
          label={attempt.current.created && callerId ? "Retry handover" : callerId ? "Create and hand over" : "Create steer"}
          onPress={() => void confirm()} />
      </View>
    </View>
  );
}
