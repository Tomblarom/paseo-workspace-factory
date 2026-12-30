import { usePaseo, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { ExternalLink, Icon, Modal, ProviderIcon, SettingsCard, SettingsRow, SettingsSection, SettingsSelect } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { profileCatalogLabels, profileCatalogProblem } from "../shared/model-label.js";
import { nativeProfileProblem, type NativeProfile } from "../shared/native-profiles.js";
import { profilePriority, type FactorySettingsValues } from "../shared/settings-validate.js";
import { providerFamily } from "../shared/quota-engine.mjs";
import { SettingsSaveError } from "./settings-autosave.js";
import { editPriority } from "./settings-routing.js";
import type { SettingsEdit } from "./settings-edit.js";

type Theme = PluginSurfaceProps["theme"];
const ROLES = [
  ["steerPriority", "Steer"],
  ["workerPriority", "Worker"],
  ["advisorPriority", "Advisor"],
] as const;
type Role = (typeof ROLES)[number][0];

const row = { flexDirection: "row", alignItems: "center" } as const;

function ProfileButton({ theme, icon, label, title, disabled, onPress }: {
  theme: Theme; icon: string; label: string; title?: string; disabled?: boolean; onPress(): void;
}) {
  const color = theme.colors.foregroundMuted;
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled }}
      disabled={disabled} onPress={onPress}
      style={({ pressed }) => ({
        ...row, justifyContent: "center", gap: 5, minHeight: 44, minWidth: 44, borderRadius: 6,
        paddingHorizontal: title ? 8 : 0, opacity: disabled ? 0.42 : 1,
        backgroundColor: pressed && !disabled ? theme.colors.surface2 : "transparent",
      })}>
      <Icon name={icon} color={color} size={16} />
      {title ? <Text style={{ color, fontSize: theme.fontSize?.sm ?? 13, flexShrink: 1 }}>{title}</Text> : null}
    </Pressable>
  );
}

// Paseo profiles store editor icon keys and identity color names.
const PROFILE_ICONS = [
  "Code", "Terminal", "Bug", "Wrench", "Hammer", "FlaskConical", "TestTube", "Microscope", "Search", "Eye",
  "Palette", "Feather", "Pencil", "FileText", "BookOpen", "Rocket", "Package", "Boxes", "Server", "Database",
  "Cpu", "Cloud", "Globe", "GitBranch", "Layers", "Compass", "Brain", "Sparkles", "Shield",
];
const PROFILE_COLORS: Readonly<Record<string, readonly [string, string]>> = {
  violet: ["#6d49b5", "#a392d5"], sky: ["#3d6985", "#6aa6ce"], emerald: ["#3e6e5d", "#6cae96"],
  orange: ["#845838", "#cc8f64"], pink: ["#974168", "#d87da3"], indigo: ["#5251c2", "#9299d5"],
  teal: ["#3e6d6c", "#6cacab"], red: ["#9c4243", "#d88381"], amber: ["#716239", "#b29d64"],
  blue: ["#39649e", "#7ba1d5"],
};

function RouteIcon({ profile, provider, theme }: { profile?: NativeProfile; provider?: string; theme: Theme }) {
  const icon = profile?.icon?.trim() ?? "";
  const name = icon === "book" ? "BookOpen" : icon === "flask" ? "FlaskConical" : icon.charAt(0).toUpperCase() + icon.slice(1);
  const tint = profile?.color ?? "";
  const palette = Object.hasOwn(PROFILE_COLORS, tint) ? PROFILE_COLORS[tint] : undefined;
  const color = palette?.[theme.appearance === "dark" ? 1 : 0] ??
    (/^#(?:[\da-f]{3}|[\da-f]{6})$/i.test(tint) ? tint : theme.colors.foregroundMuted);
  if (PROFILE_ICONS.includes(name)) return <Icon name={name} size={18} color={color} />;
  return provider ? <ProviderIcon provider={provider} size={18} color={color} />
    : <Icon name="CircleAlert" size={18} color={theme.colors.statusWarning} />;
}

export function ProfileSettingsSections({ values, save, errors, theme, host }: Pick<PluginSurfaceProps, "theme" | "host"> & {
  values: FactorySettingsValues;
  save: (section: string, edit: SettingsEdit<FactorySettingsValues>) => void;
  errors: Record<string, string | null>;
}) {
  const paseo = usePaseo();
  const catalog = useQuery({ queryKey: ["workspace-factory", "agent-profiles", host.id],
    queryFn: async () => (await paseo.config.get()).config.agentProfiles ?? [], retry: false });
  const providers = useQuery({ queryKey: ["workspace-factory", "provider-labels", host.id],
    queryFn: () => paseo.providers.snapshot(), retry: false });
  const [addRole, setAddRole] = useState<Role | null>(null);
  const native = catalog.data ?? [];
  const byId = new Map(native.map((profile) => [profile.id, profile]));
  const sensitiveIds = new Set(values.sensitiveProfileIds);
  const listed = new Set(ROLES.flatMap(([role]) =>
    profilePriority(values, role).flatMap((ref) => "id" in ref ? [ref.id] : [])));
  const sensitivityChoices = native.filter(({ id, provider }) =>
    (listed.has(id) || sensitiveIds.has(id)) && providerFamily(provider) !== "muse");
  const entries = providers.data?.entries;
  const muted = { color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 13 };
  const problem = (profile: NativeProfile | undefined) => catalog.isError
    ? "Paseo profiles could not be loaded."
    : !catalog.data ? null : nativeProfileProblem(profile) || (profile && entries && !providers.isError ? profileCatalogProblem(profile, entries) : null);
  const caption = (profile: Parameters<typeof profileCatalogLabels>[0]) => profileCatalogLabels(profile, entries ?? []);
  const profileName = (profile: NativeProfile) => native.some(({ id, name }) => id !== profile.id && name === profile.name)
    ? `${profile.name} (${profile.id})` : profile.name;

  return (
    <>
      <SettingsSection title="Agent profiles" testID="factory-agent-profiles" trailing={
        <ProfileButton theme={theme} icon="RefreshCw" label="Refresh Paseo profiles" title="Refresh"
          disabled={catalog.isFetching || providers.isFetching}
          onPress={() => { void catalog.refetch(); void providers.refetch(); }} />
      }>
        <View style={{ ...row, flexWrap: "wrap", gap: 5, paddingHorizontal: 4 }}>
          <ExternalLink href="paseo://settings/hosts">Open Paseo host settings</ExternalLink>
          <Text style={muted}>Choose your host → Agent Profiles.</Text>
        </View>
        {catalog.isError || providers.isError ? (
          <SettingsCard>
            <SettingsRow label={catalog.isError ? "Profiles could not be loaded" : "Provider catalog could not be loaded"}
              hint="Refresh to check profile availability." />
          </SettingsCard>
        ) : null}
      </SettingsSection>
      {ROLES.map(([key, role]) => {
        const title = `${role} priority`;
        const priority = profilePriority(values, key);
        const otherRoles = key === "advisorPriority" ? ["steerPriority", "workerPriority"] as const : ["advisorPriority"] as const;
        const excluded = new Set([key, ...otherRoles].flatMap((other) =>
          profilePriority(values, other).flatMap((ref) => "id" in ref ? [ref.id] : [])));
        const choices = !entries || catalog.isError || providers.isError ? [] : native.filter((profile) => !excluded.has(profile.id) && !problem(profile));
        return (
          <SettingsSection key={key} title={title} testID={`factory-${key}`} trailing={
            <ProfileButton theme={theme} icon="Plus" title="Add" label={`Add ${role.toLowerCase()} profile`}
              disabled={!choices.length} onPress={() => setAddRole(key)} />
          }>
            <SettingsCard>
              {priority.length ? priority.map((ref, index) => {
                const profile = "id" in ref ? byId.get(ref.id) : undefined;
                const legacy = "legacy" in ref ? values.profiles[ref.legacy] : undefined;
                const name = "id" in ref ? profile?.name || ref.id : ref.legacy;
                const identity = profile ?? legacy;
                const warning = "id" in ref ? problem(profile) : !legacy ? "Legacy profile is missing." : null;
                const sensitive = "id" in ref ? providerFamily(profile?.provider) === "muse" || sensitiveIds.has(ref.id) : legacy?.sensitive;
                const hint = [
                  ...caption({ provider: identity?.provider, model: identity?.model, modeId: profile?.modeId ?? legacy?.mode,
                    thinkingOptionId: profile?.thinkingOptionId ?? legacy?.thinking }),
                  "legacy" in ref ? "Legacy" : null, sensitive ? "Sensitive" : null,
                ].filter(Boolean).join(" · ");
                return (
                  <View key={JSON.stringify(ref)} style={{ ...row, gap: 7, paddingLeft: 9, paddingRight: 4, paddingVertical: 5 }}>
                    <Text style={[muted, { minWidth: 17, fontVariant: ["tabular-nums"] }]}>{index + 1}.</Text>
                    <RouteIcon profile={profile} provider={identity?.provider} theme={theme} />
                    <View style={{ flex: 1, minWidth: 0, gap: 2, paddingVertical: 3 }}>
                      <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.base ?? 14, fontWeight: "500" }}>{name}</Text>
                      {hint ? <Text style={muted}>{hint}</Text> : null}
                      {warning ? <Text style={[muted, { color: theme.colors.statusWarning }]}>{warning}</Text> : null}
                    </View>
                    <View style={row}>
                      <ProfileButton theme={theme} icon="ChevronUp" label={`Move ${name} up`} disabled={index === 0}
                        onPress={() => save(title, editPriority(key, ref, "up"))} />
                      <ProfileButton theme={theme} icon="ChevronDown" label={`Move ${name} down`} disabled={index === priority.length - 1}
                        onPress={() => save(title, editPriority(key, ref, "down"))} />
                      <ProfileButton theme={theme} icon="X" label={`Remove ${name} from ${role.toLowerCase()} priority`}
                        onPress={() => save(title, editPriority(key, ref, "remove"))} />
                    </View>
                  </View>
                );
              }) : <SettingsRow label={catalog.isPending ? "Loading profiles…" : "No profiles in this list"} />}
              <SettingsSaveError error={errors[title]} />
            </SettingsCard>
            {addRole === key ? (
              <Modal open title={`Add ${role.toLowerCase()} profile`}
                onOpenChange={(open) => { if (!open) setAddRole(null); }}>
                <Modal.Content>
                  <SettingsCard>
                    {choices.length ? choices.map((profile) => (
                      <Pressable key={profile.id} accessibilityRole="button" accessibilityLabel={`Add ${profileName(profile)}`}
                        onPress={() => {
                          save(title, editPriority(key, { id: profile.id }, "add"));
                          setAddRole(null);
                        }}
                        style={({ pressed }) => ({ ...row, minHeight: 48, padding: 12, gap: 10,
                          backgroundColor: pressed ? theme.colors.surface2 : "transparent" })}>
                        <RouteIcon profile={profile} provider={profile.provider} theme={theme} />
                        <View style={{ flex: 1, minWidth: 0 }}>
                          <Text style={{ color: theme.colors.foreground }}>{profileName(profile)}</Text>
                          <Text style={muted}>{caption(profile).filter(Boolean).join(" · ")}</Text>
                        </View>
                      </Pressable>
                    )) : <SettingsRow label="No available profiles" />}
                  </SettingsCard>
                </Modal.Content>
              </Modal>
            ) : null}
          </SettingsSection>
        );
      })}
      {sensitivityChoices.length ? (
        <SettingsSection title="Profile safety">
          <SettingsCard>
            <SettingsSelect label="Sensitive profiles" hint="Marked providers handle public technical work only."
              value="" options={[
                { label: "Choose…", value: "" },
                ...sensitivityChoices.map((profile) => ({
                  label: `${sensitiveIds.has(profile.id) ? "Clear" : "Mark"} ${profileName(profile)}`,
                  value: profile.id,
                })),
              ]}
              onValueChange={(id) => {
                if (!id) return;
                save("Profile safety", (current) => ({
                  ...current, sensitiveProfileIds: sensitiveIds.has(id)
                    ? (current.sensitiveProfileIds ?? []).filter((entry) => entry !== id)
                    : [...new Set([...(current.sensitiveProfileIds ?? []), id])],
                }));
              }} />
            <SettingsSaveError error={errors["Profile safety"]} />
          </SettingsCard>
        </SettingsSection>
      ) : null}
    </>
  );
}
