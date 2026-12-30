import { usePaseo, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon, Modal, ProviderIcon, SettingsAction, SettingsCard, SettingsRow, SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { profileCatalogLabels, profileCatalogProblem } from "../shared/model-label.js";
import { nativeProfileProblem, type NativeProfile } from "../shared/native-profiles.js";
import { profilePriority, type FactorySettingsValues, type ProfileRef } from "../shared/settings-validate.js";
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

function RouteIcon({ profile, provider, theme }: { profile?: NativeProfile; provider?: string; theme: Theme }) {
  const color = profile?.color || theme.colors.foregroundMuted;
  if (profile?.icon) return <Icon name={profile.icon} size={18} color={color} />;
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
  const [dialog, setDialog] = useState<{ key: Role; ref?: ProfileRef; replace?: boolean } | null>(null);
  const native = catalog.data ?? [];
  const byId = new Map(native.map((profile) => [profile.id, profile]));
  const sensitiveIds = new Set(values.sensitiveProfileIds);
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
        <Text style={[muted, { paddingHorizontal: 4 }]}>Edit profiles in Paseo Settings → Agent Profiles.</Text>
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
        const activeDialog = dialog?.key === key ? dialog : null;
        const target = activeDialog?.ref;
        const targetProfile = target && "id" in target ? byId.get(target.id) : undefined;
        const targetName = target ? ("id" in target ? targetProfile?.name || target.id : target.legacy) : null;
        const choose = activeDialog && (!target || activeDialog.replace);
        return (
          <SettingsSection key={key} title={title} testID={`factory-${key}`} trailing={
            <ProfileButton theme={theme} icon="Plus" title="Add" label={`Add ${role.toLowerCase()} profile`}
              disabled={!choices.length} onPress={() => setDialog({ key })} />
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
                  <View key={JSON.stringify(ref)} style={{ ...row, gap: 9, paddingLeft: 12, paddingRight: 4, paddingVertical: 5 }}>
                    <RouteIcon profile={profile} provider={identity?.provider} theme={theme} />
                    <View style={{ flex: 1, minWidth: 0, gap: 2, paddingVertical: 3 }}>
                      <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.base ?? 14, fontWeight: "500" }}>{name}</Text>
                      {hint ? <Text style={muted}>{hint}</Text> : null}
                      {warning ? <Text style={[muted, { color: theme.colors.statusWarning }]}>{warning}</Text> : null}
                      {warning && choices.length && catalog.data && !catalog.isError ? (
                        <Pressable accessibilityRole="button" accessibilityLabel={`Replace ${name}`}
                          onPress={() => setDialog({ key, ref, replace: true })} style={{ alignSelf: "flex-start", minHeight: 36, justifyContent: "center" }}>
                          <Text style={[muted, { color: theme.colors.foreground, textDecorationLine: "underline" }]}>Replace profile</Text>
                        </Pressable>
                      ) : null}
                    </View>
                    <View style={row}>
                      <ProfileButton theme={theme} icon="ChevronUp" label={`Move ${name} up`} disabled={index === 0}
                        onPress={() => save(title, editPriority(key, ref, "up"))} />
                      <ProfileButton theme={theme} icon="ChevronDown" label={`Move ${name} down`} disabled={index === priority.length - 1}
                        onPress={() => save(title, editPriority(key, ref, "down"))} />
                      <ProfileButton theme={theme} icon="Ellipsis" label={`Options for ${name}`} onPress={() => setDialog({ key, ref })} />
                    </View>
                  </View>
                );
              }) : <SettingsRow label={catalog.isPending ? "Loading profiles…" : "No profiles in this list"} />}
              <SettingsSaveError error={errors[title]} />
            </SettingsCard>
            {activeDialog ? (
              <Modal open title={targetName ? (choose ? `Replace ${targetName}` : targetName) : `Add ${role.toLowerCase()} profile`}
                onOpenChange={(open) => { if (!open) setDialog(null); }}>
                <Modal.Content>
                  <SettingsCard>
                    {choose ? (choices.length ? choices.map((profile) => (
                      <Pressable key={profile.id} accessibilityRole="button" accessibilityLabel={`Use ${profileName(profile)}`}
                        onPress={() => {
                          save(title, target ? editPriority(key, target, { replaceWith: profile.id }) : editPriority(key, { id: profile.id }, "add"));
                          setDialog(null);
                        }}
                        style={({ pressed }) => ({ ...row, minHeight: 48, padding: 12, gap: 10,
                          backgroundColor: pressed ? theme.colors.surface2 : "transparent" })}>
                        <RouteIcon profile={profile} provider={profile.provider} theme={theme} />
                        <View style={{ flex: 1, minWidth: 0 }}>
                          <Text style={{ color: theme.colors.foreground }}>{profileName(profile)}</Text>
                          <Text style={muted}>{caption(profile).filter(Boolean).join(" · ")}</Text>
                        </View>
                      </Pressable>
                    )) : <SettingsRow label="No available profiles" hint="Add or edit a profile in Paseo Settings → Agent Profiles." />) : target ? (
                      <>
                        {targetProfile && providerFamily(targetProfile.provider) !== "muse" ? (
                          <SettingsSwitch label="Sensitive" hint="Only route public technical work to this profile’s provider."
                            value={sensitiveIds.has(targetProfile.id)}
                            onValueChange={(marked) => save(title, (current) => ({ ...current, sensitiveProfileIds: marked
                              ? [...new Set([...(current.sensitiveProfileIds ?? []), targetProfile.id])]
                              : (current.sensitiveProfileIds ?? []).filter((id) => id !== targetProfile.id) }))} />
                        ) : null}
                        {choices.length ? <SettingsAction label="Keep this priority position" actionLabel="Replace"
                          onPress={() => setDialog({ key, ref: target, replace: true })} /> : null}
                        <SettingsAction label="Remove from this list" actionLabel="Remove" onPress={() => {
                          save(title, editPriority(key, target, "remove"));
                          setDialog(null);
                        }} />
                      </>
                    ) : null}
                  </SettingsCard>
                </Modal.Content>
              </Modal>
            ) : null}
          </SettingsSection>
        );
      })}
    </>
  );
}
