import { usePaseo, type PluginPaseoApi } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsCard, SettingsSection, SettingsSelect } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { profileCatalogLabels } from "../shared/model-label.js";
import { nativeProfileProblem, type NativeProfile } from "../shared/native-profiles.js";
import { profilePriority, type FactorySettingsValues } from "../shared/settings-validate.js";
import { providerFamily } from "../shared/quota-engine.mjs";
import { SettingsSaveError } from "./settings-autosave.js";
import { editPriority, type PriorityAction } from "./settings-routing.js";
import type { SettingsEdit } from "./settings-edit.js";

type Providers = Awaited<ReturnType<PluginPaseoApi["providers"]["snapshot"]>>["entries"];

const ROLES = [
  ["steerPriority", "Steer"],
  ["workerPriority", "Worker"],
  ["advisorPriority", "Advisor"],
] as const;

export function ProfileSettingsSections({ values, save, errors }: {
  values: FactorySettingsValues;
  save: (section: string, edit: SettingsEdit<FactorySettingsValues>) => void;
  errors: Record<string, string | null>;
}) {
  const paseo = usePaseo();
  const [refresh, setRefresh] = useState(0);
  const [providers, setProviders] = useState<Providers>([]);
  const [catalog, setCatalog] = useState<{ profiles: NativeProfile[] } | { error: string } | null>(null);
  useEffect(() => {
    let current = true;
    paseo.config.get().then(({ config }) => {
      if (current) setCatalog({ profiles: config.agentProfiles ?? [] });
    }, (error: unknown) => {
      if (current) setCatalog({ error: error instanceof Error ? error.message : String(error) });
    });
    paseo.providers.snapshot().then(({ entries }) => {
      if (current) setProviders(entries);
    }, () => {
      if (current) setProviders([]);
    });
    return () => { current = false; };
  }, [paseo, refresh]);

  const native = catalog && "profiles" in catalog ? catalog.profiles : [];
  const byId = new Map(native.map((profile) => [profile.id, profile]));
  const sensitiveIds = new Set(values.sensitiveProfileIds);

  return (
    <>
      <SettingsSection title="Agent profiles" testID="factory-agent-profiles">
        <SettingsCard>
          <SettingsAction label="Paseo profiles" actionLabel="Refresh" onPress={() => setRefresh(refresh + 1)}
            hint="Create and edit profiles in Paseo Settings → Agent Profiles. Refresh this list after a change."
            error={catalog && "error" in catalog ? catalog.error : undefined} />
        </SettingsCard>
      </SettingsSection>
      {ROLES.map(([key, role]) => {
        const priority = profilePriority(values, key);
        const listed = new Set(priority.flatMap((ref) => "id" in ref ? [ref.id] : []));
        const otherRoles = key === "advisorPriority" ? ["steerPriority", "workerPriority"] as const : ["advisorPriority"] as const;
        const excluded = new Set(otherRoles.flatMap((other) =>
          profilePriority(values, other).flatMap((ref) => "id" in ref ? [ref.id] : [])));
        const choices = native.filter((profile) => !listed.has(profile.id) && !excluded.has(profile.id) && !nativeProfileProblem(profile));
        const title = `${role} priority`;
        return (
          <SettingsSection key={key} title={title} testID={`factory-${key}`}>
            <SettingsCard>
              {priority.map((ref, index) => {
                const profile = "id" in ref ? byId.get(ref.id) : values.profiles[ref.legacy];
                const name = "id" in ref ? byId.get(ref.id)?.name || ref.id : ref.legacy;
                const problem = "id" in ref && catalog
                  ? ("profiles" in catalog ? nativeProfileProblem(byId.get(ref.id)) : "Paseo profiles are unavailable")
                  : null;
                const forced = "id" in ref && providerFamily(profile?.provider) === "muse";
                const sensitive = "id" in ref ? forced || sensitiveIds.has(ref.id) : values.profiles[ref.legacy]?.sensitive;
                const modeId = "id" in ref ? byId.get(ref.id)?.modeId : values.profiles[ref.legacy]?.mode;
                const thinkingOptionId = "id" in ref ? byId.get(ref.id)?.thinkingOptionId : values.profiles[ref.legacy]?.thinking;
                const hint = [
                  ...profileCatalogLabels({ provider: profile?.provider, model: profile?.model, modeId, thinkingOptionId }, providers),
                  "legacy" in ref ? "Legacy Factory profile" : null,
                  sensitive ? "Sensitive" : null,
                ].filter(Boolean).join(" · ");
                const options = [
                  { label: "Actions…", value: "" },
                  ...(index > 0 ? [{ label: "Move up", value: "up" }] : []),
                  ...(index < priority.length - 1 ? [{ label: "Move down", value: "down" }] : []),
                  ...("id" in ref && profile && !forced ? [{ label: sensitive ? "Clear sensitive marker" : "Mark sensitive", value: "sensitive" }] : []),
                  { label: "Remove from list", value: "remove" },
                ];
                return (
                  <SettingsSelect key={JSON.stringify(ref)} label={name} hint={hint || undefined}
                    error={problem} value="" options={options}
                    onValueChange={(action) => {
                      if (action === "sensitive" && "id" in ref) {
                        save(title, (current) => ({ ...current, sensitiveProfileIds: sensitive
                          ? (current.sensitiveProfileIds ?? []).filter((id) => id !== ref.id)
                          : [...new Set([...(current.sensitiveProfileIds ?? []), ref.id])] }));
                      } else if (action) {
                        save(title, editPriority(key, ref, action as PriorityAction));
                      }
                    }} />
                );
              })}
              <SettingsSelect label={`Add ${role.toLowerCase()} profile`}
                hint={catalog === null ? "Loading Paseo profiles…" : choices.length ? undefined : "No additional profiles available."}
                value="" disabled={!choices.length}
                options={[{ label: "Choose…", value: "" }, ...choices.map(({ id, name }) => ({
                  label: native.filter((profile) => profile.name === name).length > 1 ? `${name} (${id})` : name,
                  value: id,
                }))]}
                onValueChange={(id) => { if (id) save(title, editPriority(key, { id }, "add")); }} />
              <SettingsSaveError error={errors[title]} />
            </SettingsCard>
          </SettingsSection>
        );
      })}
    </>
  );
}
