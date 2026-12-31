import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { View } from "react-native";
import { CleanupSettingsSection } from "./settings-cleanup.js";
import { SteerMenuSettingsSection } from "./settings-steer-menu.js";
import { factoryConfigSettings, factoryDisplaySettings, factorySupervisionSettings } from "../shared/settings.js";
import {
  GITHUB_OWNER_PATTERN,
  isAbsolutePath,
  missingHostSettings,
  validateFactorySettings,
  type FactorySettingsValues,
} from "../shared/settings-validate.js";
import { setCheckpointInChat } from "./checkpoint-display.js";
import { AutosaveInput, SettingsSaveError, useAutosave } from "./settings-autosave.js";
import { type SettingsEdit } from "./settings-edit.js";
import { ZeroSubSetting } from "./zerosub-setting.js";
import { ProfileSettingsSections } from "./settings-profiles.js";

export function FactorySettings(props: PluginSurfaceProps) {
  return (
    <View style={{ gap: props.layout.compact ? 12 : 16 }}>
      <PauseFactorySetting />
      <ZeroSubSetting hostId={props.host.id} />
      <FactoryConfigSections {...props} />
      <CleanupSettingsSection />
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
            <SettingsAction label="Factory settings" error={configState.error} actionLabel="Retry" onPress={() => void configState.reload()} />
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
      {onContinueSetup ? <ZeroSubSetting hostId={host.id} setup /> : profiles}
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
            hint="When no standby steer can take over."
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
      ) : null}
    </View>
  );
}

function PauseFactorySetting() {
  const { state, change, errors } = useAutosave(factorySupervisionSettings);
  return (
    <SettingsSection title="Automation">
      <SettingsCard>
        {state.status === "ready" ? (
          <SettingsSwitch label="Pause Factory" hint="Pause automatic handovers and brief delivery."
            value={state.values.paused}
            onValueChange={(paused) => void change("pause")((current) => ({ ...current, paused }))} />
        ) : state.status === "loading" ? (
          <SettingsRow label="Loading automation settings…" />
        ) : (
          <SettingsAction label="Automation settings" error={state.error} actionLabel="Retry" onPress={() => void state.reload()} />
        )}
        <SettingsSaveError error={errors.pause} />
      </SettingsCard>
    </SettingsSection>
  );
}

function DisplaySettingsSection() {
  const { state, change, errors } = useAutosave(factoryDisplaySettings);
  return (
    <SettingsSection title="Chat">
      <SettingsCard>
        {state.status === "ready" ? (
          <SettingsSwitch label="Show full checkpoints" hint="Turn off to show only a short title in chat."
            value={state.values.checkpointInChat}
            onValueChange={(checkpointInChat) => void change("Chat")((current) => ({ ...current, checkpointInChat })).then((result) => {
              if (result.status === "saved") setCheckpointInChat(result.values.checkpointInChat);
            })} />
        ) : state.status === "loading" ? (
          <SettingsRow label="Loading chat settings…" />
        ) : (
          <SettingsAction label="Chat settings" error={state.error} actionLabel="Retry" onPress={() => void state.reload()} />
        )}
        <SettingsSaveError error={errors.Chat} />
      </SettingsCard>
    </SettingsSection>
  );
}
