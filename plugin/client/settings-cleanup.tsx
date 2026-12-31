import {
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { factoryCleanupSettings } from "../shared/settings.js";
import { AutosaveInput, SettingsSaveError, useAutosave } from "./settings-autosave.js";
import { wholeNumber } from "./settings-edit.js";

const SECTION_TITLE = "Idle agents";

export function CleanupSettingsSection() {
  const { state, change, errors } = useAutosave(factoryCleanupSettings);
  if (state.status !== "ready") {
    return (
      <SettingsSection title={SECTION_TITLE}>
        <SettingsCard>
          {state.status === "loading" ? (
            <SettingsRow label="Loading idle-agent settings…" />
          ) : (
            <SettingsAction label="Idle-agent settings" error={state.error} actionLabel="Retry" onPress={() => void state.reload()} />
          )}
        </SettingsCard>
      </SettingsSection>
    );
  }

  const values = state.values;
  const save = change(SECTION_TITLE);
  const needsAcknowledgement = values.mode === "clear" && !values.clearAcknowledged;

  return (
    <SettingsSection title={SECTION_TITLE}>
      <SettingsCard>
        <SettingsSelect
          label="What to do with idle agents"
          hint="Shorten idle chats to save quota, or keep them as they are."
          value={values.mode}
          options={[
            { label: "Keep chat", value: "off" },
            { label: "Compact chat", value: "compact-warm" },
            { label: "Start a fresh chat", value: "clear" },
          ]}
          onValueChange={(mode) => void save((current) => ({ ...current, mode }))}
        />
        <SettingsSelect
          label="Cost profile"
          hint="Choose when to compact a chat."
          value={values.profile}
          options={[
            { label: "Efficiency", value: "efficiency" },
            { label: "Balanced", value: "balanced" },
            { label: "Comfort", value: "comfort" },
          ]}
          onValueChange={(profile) => void save((current) => ({ ...current, profile }))}
        />
        <AutosaveInput
          label="Clear after (minutes idle)"
          hint="Also controls when the idle hint appears. Default 60."
          stored={String(values.idleMinutes)}
          save={save}
          edit={(text) => {
            const idleMinutes = wholeNumber(text);
            if (!Number.isSafeInteger(idleMinutes) || idleMinutes < 5) return "Enter a whole number of minutes, at least 5.";
            return (current) => ({ ...current, idleMinutes });
          }}
        />
        <SettingsSwitch
          label="I understand what Clear does"
          hint="Factory starts a new chat in the same tab and keeps the previous chat in history."
          error={needsAcknowledgement ? "Clear starts after you turn on this acknowledgement." : null}
          value={values.clearAcknowledged}
          onValueChange={(clearAcknowledged) => void save((current) => ({ ...current, clearAcknowledged }))}
        />
        <SettingsSaveError error={errors[SECTION_TITLE]} />
      </SettingsCard>
    </SettingsSection>
  );
}
