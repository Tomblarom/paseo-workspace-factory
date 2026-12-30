import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { View } from "react-native";
import { CleanupSettingsSection } from "./settings-cleanup.js";
import { ResumeSettingsSection } from "./settings-resume.js";
import { SteerMenuSettingsSection } from "./settings-steer-menu.js";
import { factoryPromptSettings } from "../shared/prompt-settings.js";
import { factoryConfigSettings, factoryDisplaySettings } from "../shared/settings.js";
import {
  GITHUB_OWNER_PATTERN,
  isAbsolutePath,
  missingHostSettings,
  validateFactorySettings,
  type FactorySettingsValues,
} from "../shared/settings-validate.js";
import { setCheckpointInChat } from "./checkpoint-display.js";
import { AutosaveInput, SettingsSaveError, useAutosave } from "./settings-autosave.js";
import { percentage, type SettingsEdit } from "./settings-edit.js";
import { ProfileSettingsSections } from "./settings-profiles.js";

export function FactorySettings(props: PluginSurfaceProps) {
  return (
    <View style={{ gap: props.layout.compact ? 12 : 16 }}>
      <FactoryConfigSections {...props} />
      <CleanupSettingsSection />
      <ResumeSettingsSection />
      <SteerMenuSettingsSection />
      <DisplaySettingsSection />
    </View>
  );
}

export function FactoryConfigSections({ layout, theme, host, onContinueSetup }: Pick<PluginSurfaceProps, "theme" | "layout" | "host"> & {
  onContinueSetup?: () => void;
}) {
  const { state: configState, change, errors: saveErrors } = useAutosave(factoryConfigSettings);
  const [profileError, setProfileError] = useState<{ section: string; error: string } | null>(null);

  if (configState.status !== "ready") {
    return (
      <SettingsSection title="Factory">
        <SettingsCard>
          {configState.status === "loading" ? (
            <SettingsRow label="Loading factory settings…" />
          ) : (
            <SettingsAction label="Factory settings" error={configState.error} actionLabel="Reload" onPress={() => void configState.reload()} />
          )}
        </SettingsCard>
      </SettingsSection>
    );
  }

  const draft = configState.values;

  function saveProfile(section: string, edit: SettingsEdit<FactorySettingsValues>) {
    setProfileError(null);
    void change(section)((current) => {
      const next = edit(current);
      if (typeof next === "string") return next;
      return validateFactorySettings(next)[0] ?? next;
    }).then((result) => {
      if (result.status === "invalid") setProfileError({ section, error: result.error });
    });
  }

  const profiles = <ProfileSettingsSections values={draft} save={saveProfile} theme={theme} host={host}
    errors={{ ...saveErrors, ...(profileError ? { [profileError.section]: profileError.error } : {}) }} />;

  return (
    <View style={{ gap: layout.compact ? 8 : 12 }}>
      {onContinueSetup ? null : profiles}
      <SettingsSection title="Host">
        <SettingsCard>
          <AutosaveInput
            label="GitHub owner"
            hint="Owner of the forks."
            placeholder="octocat"
            stored={draft.githubOwner ?? ""}
            save={change("Host")}
            edit={(text) => {
              const githubOwner = text.trim() || null;
              if (githubOwner && !GITHUB_OWNER_PATTERN.test(githubOwner)) return "Enter a GitHub account name.";
              return (current) => ({ ...current, githubOwner });
            }}
          />
          <AutosaveInput
            label="Checkout root"
            hint="Absolute path for repository checkouts."
            placeholder="/home/you/projects"
            stored={draft.checkoutRoot ?? ""}
            save={change("Host")}
            edit={(text) => {
              const checkoutRoot = text.trim() || null;
              if (checkoutRoot && !isAbsolutePath(checkoutRoot)) return "Enter an absolute path.";
              return (current) => ({ ...current, checkoutRoot });
            }}
          />
          <SettingsSaveError error={saveErrors.Host} />
        </SettingsCard>
      </SettingsSection>

      {onContinueSetup ? profiles : null}

      <SettingsSection title="Routing">
        <SettingsCard>
          <SettingsSelect label="Routing strategy" value={draft.routingStrategy}
            options={[
              { label: "Efficiency", value: "efficiency" },
              { label: "Balanced", value: "balanced" },
              { label: "Preference", value: "preference" },
            ]}
            onValueChange={(routingStrategy) => void change("Routing")((current) => ({ ...current, routingStrategy }))} />
          <SettingsSelect label="No suitable steer" value={draft.noSuitableSteer}
            hint="What Factory should do for due work when no existing steer is eligible."
            options={[
              { label: "Create", value: "create" },
              { label: "Offer creation", value: "offer" },
              { label: "Wait", value: "wait" },
            ]}
            onValueChange={(noSuitableSteer) => void change("Routing")((current) => ({ ...current, noSuitableSteer }))} />
          <SettingsSaveError error={saveErrors.Routing} />
        </SettingsCard>
      </SettingsSection>

      {onContinueSetup ? (
        <SettingsCard>
          <SettingsAction label="Workspace registration" actionLabel="Continue registration" onPress={onContinueSetup}
            disabled={missingHostSettings(draft).length > 0 || validateFactorySettings(draft).length > 0} />
        </SettingsCard>
      ) : (
          <SettingsSection title="Quota">
            <SettingsCard>
              {([
                { key: "warnPct", label: "Warn at (percent)", hint: "Default 93." },
                { key: "exhaustedPct", label: "Exhausted at (percent)", hint: "Default 95." },
              ] as const).map(({ key, label, hint }) => (
                <AutosaveInput
                  key={key}
                  label={label}
                  hint={hint}
                  stored={String(draft.quota[key])}
                  save={change("Quota")}
                  edit={(text) => {
                    const value = percentage(text);
                    if (!Number.isFinite(value) || value > 100) return "Enter a percentage from 0 to 100.";
                    return (current) => ({ ...current, quota: { ...current.quota, [key]: value } });
                  }}
                />
              ))}
              <SettingsSaveError error={saveErrors.Quota} />
            </SettingsCard>
          </SettingsSection>
      )}
    </View>
  );
}

const DISPLAY_SECTION = "Chat and prompts";

function DisplaySettingsSection() {
  const { state, change, errors } = useAutosave(factoryDisplaySettings);
  const readPromptSettings = useRpc(factoryPromptSettings);
  const [installation, setInstallation] = useState<{
    read: typeof readPromptSettings;
    factoryRoot: string | null;
    error?: string;
  } | null>(null);
  const save = change(DISPLAY_SECTION);

  useEffect(() => {
    let cancelled = false;
    readPromptSettings({}).then(
      ({ factoryRoot }) => {
        if (!cancelled) setInstallation({ read: readPromptSettings, factoryRoot });
      },
      (error: unknown) => {
        if (!cancelled) {
          setInstallation({
            read: readPromptSettings,
            factoryRoot: null,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [readPromptSettings]);

  const currentInstallation = installation?.read === readPromptSettings ? installation : null;
  const factoryRoot = currentInstallation?.factoryRoot ?? null;
  const findingsHint = factoryRoot !== null
    ? `Adds a short passage to prompts of new steers and workers: record observations about using the factory in ${factoryRoot}/FINDINGS.md; entries move to TODO.md only with your consent. Off leaves the passage out.`
    : currentInstallation
      ? "Only available when the plugin is installed from the git checkout (build from source)."
      : "Checking the plugin installation…";

  return (
    <SettingsSection title={DISPLAY_SECTION}>
      <SettingsCard>
        {state.status === "ready" ? (
          <>
            <SettingsSwitch
              label="Show CHECKPOINT blocks in chat"
              hint="Turn off to show a checkmark and short title in chat."
              value={state.values.checkpointInChat}
              onValueChange={(checkpointInChat) => void save((current) => ({ ...current, checkpointInChat })).then((result) => {
                if (result.status === "saved") setCheckpointInChat(result.values.checkpointInChat);
              })}
            />
            <SettingsSwitch
              label="Ask agents to record factory findings"
              hint={currentInstallation?.error ? undefined : findingsHint}
              error={currentInstallation?.error}
              disabled={factoryRoot === null}
              value={factoryRoot !== null && state.values.findingsInPrompts}
              onValueChange={(findingsInPrompts) => void save((current) => ({ ...current, findingsInPrompts }))}
            />
          </>
        ) : state.status === "loading" ? (
          <SettingsRow label="Loading chat and prompt settings…" />
        ) : (
          <SettingsAction label="Chat and prompt settings" error={state.error} actionLabel="Reload" onPress={() => void state.reload()} />
        )}
        <SettingsSaveError error={errors[DISPLAY_SECTION]} />
      </SettingsCard>
    </SettingsSection>
  );
}
