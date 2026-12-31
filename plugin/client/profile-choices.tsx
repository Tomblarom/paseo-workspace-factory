import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Pressable, ScrollView, Text, View } from "react-native";
import { ProfileIcon } from "./settings-profiles.js";

export type ProfileChoice = {
  id: string; name: string; provider: string; icon?: string; color?: string;
  model?: string; thinking?: string; reason: string | null;
};

/** The Paseo profiles a new steer can start with. */
export function ProfileChoices({ profiles, selectedId, disabled, unavailable, onSelect, theme }: Pick<PluginHostProps, "theme"> & {
  profiles: readonly ProfileChoice[]; selectedId?: string | null; disabled: boolean;
  unavailable(profile: ProfileChoice): boolean; onSelect(id: string): void;
}) {
  const muted = { color: theme.colors.foregroundMuted };
  const foreground = { color: theme.colors.foreground };
  if (!profiles.length) return <Text style={muted}>There are no Paseo agent profiles on this host.</Text>;
  return (
    <ScrollView style={{ maxHeight: 260 }}>
      {profiles.map((profile) => {
        const checked = profile.id === selectedId;
        const blocked = disabled || unavailable(profile);
        return (
          <Pressable key={profile.id} accessibilityRole="radio" accessibilityLabel={profile.name}
            aria-checked={checked} accessibilityState={{ checked, disabled: blocked }} disabled={blocked}
            onPress={() => onSelect(profile.id)} style={{ flexDirection: "row", alignItems: "center",
              minHeight: 44, padding: 6, gap: 8, opacity: profile.reason ? 0.7 : 1 }}>
            <Icon name={checked ? "CircleCheck" : "Circle"} size={16} color={theme.colors.foregroundMuted} />
            <ProfileIcon profile={profile} provider={profile.provider} theme={theme} />
            <View style={{ flex: 1 }}>
              <Text style={foreground}>{profile.name}</Text>
              <Text style={muted}>{[profile.model, profile.thinking, profile.reason].filter(Boolean).join(" · ")}</Text>
            </View>
          </Pressable>
        );
      })}
    </ScrollView>
  );
}
