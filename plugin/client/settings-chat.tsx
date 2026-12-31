import { SettingsAction, SettingsCard, SettingsRow, SettingsSection, SettingsSelect, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { factoryCleanupSettings, factoryDisplaySettings, factorySteerMenuSettings } from "../shared/settings.js";
import { setCheckpointInChat } from "./checkpoint-display.js";
import { AutosaveInput, SettingsSaveError, useAutosave } from "./settings-autosave.js";
import { wholeNumber } from "./settings-edit.js";

const IDLE_HINTS = {
  off: "Chats stay as they are.",
  "compact-warm": "Factory summarizes a long idle chat to save quota.",
  clear: "Factory resets a long idle chat. Work continues from the saved checkpoint.",
};

export function ChatSettingsSection() {
  const idle = useAutosave(factoryCleanupSettings);
  const reset = useAutosave(factorySteerMenuSettings);
  const display = useAutosave(factoryDisplaySettings);
  const pending = [idle.state, reset.state, display.state].find(({ status }) => status !== "ready");
  if (idle.state.status !== "ready" || reset.state.status !== "ready" || display.state.status !== "ready") {
    return (
      <SettingsSection title="Chats">
        <SettingsCard>
          {!pending || pending.status === "loading" || pending.status === "ready" ? <SettingsRow label="Loading chat settings…" />
            : <SettingsAction label="Chat settings" error={pending.error} actionLabel="Retry" onPress={() => void pending.reload()} />}
        </SettingsCard>
      </SettingsSection>
    );
  }
  const { mode, profile, idleMinutes } = idle.state.values;
  const { afterReset, keepChatHistory } = reset.state.values;
  const saveIdle = idle.change("Chats");
  return (
    <SettingsSection title="Chats">
      <SettingsCard>
        <SettingsSelect label="Long idle chats" hint={IDLE_HINTS[mode]} value={mode}
          options={[
            { label: "Keep", value: "off" },
            { label: "Compact", value: "compact-warm" },
            { label: "Start fresh", value: "clear" },
          ]}
          onValueChange={(next) => void saveIdle((current) => ({ ...current, mode: next }))} />
        {mode === "compact-warm" ? (
          <SettingsSelect label="When to compact" value={profile}
            options={[
              { label: "Early, saves most", value: "efficiency" },
              { label: "Balanced", value: "balanced" },
              { label: "Late", value: "comfort" },
            ]}
            onValueChange={(next) => void saveIdle((current) => ({ ...current, profile: next }))} />
        ) : null}
        {mode === "clear" ? (
          <AutosaveInput label="Start fresh after (minutes idle)" stored={String(idleMinutes)} save={saveIdle}
            edit={(text) => {
              const minutes = wholeNumber(text);
              if (!Number.isSafeInteger(minutes) || minutes < 5) return "Enter a whole number of minutes, at least 5.";
              return (current) => ({ ...current, idleMinutes: minutes });
            }} />
        ) : null}
        <SettingsSwitch label="Keep chat history" hint={keepChatHistory
          ? "After a reset, your messages stay in the tab or move to the archive. Automatic resets compact the chat when neither works."
          : "A reset may remove the messages from the tab."}
          value={keepChatHistory}
          onValueChange={(next) => void reset.change("Chats")((current) => ({ ...current, keepChatHistory: next }))} />
        <SettingsSelect label="After Reset Steer" hint="What happens to the open work."
          value={afterReset}
          options={[
            { label: "Continue it", value: "continue" },
            { label: "Put the brief in the composer", value: "composer" },
            { label: "Wait", value: "wait" },
          ]}
          onValueChange={(next) => void reset.change("Chats")((current) => ({ ...current, afterReset: next }))} />
        <SettingsSwitch label="Show full checkpoints" hint="Turn off to show only a short title in chat."
          value={display.state.values.checkpointInChat}
          onValueChange={(checkpointInChat) => void display.change("Chats")((current) => ({ ...current, checkpointInChat })).then((result) => {
            if (result.status === "saved") setCheckpointInChat(result.values.checkpointInChat);
          })} />
        <SettingsSaveError error={idle.errors.Chats ?? reset.errors.Chats ?? display.errors.Chats} />
      </SettingsCard>
    </SettingsSection>
  );
}
