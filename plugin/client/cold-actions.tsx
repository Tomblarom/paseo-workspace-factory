import type { PluginHostProps } from "@getpaseo/plugin/client";
import { useComposers, useRpc } from "@getpaseo/plugin/client";
import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { factoryHistoryOpen } from "../shared/factory.js";

interface ColdActionsProps {
  agentId: string;
  hasHistory?: boolean;
  running?: boolean;
  theme: PluginHostProps["theme"];
  close?: () => void;
}

export function ColdActions({
  agentId,
  hasHistory,
  running,
  theme,
  close,
}: ColdActionsProps) {
  const [composer] = useComposers({ agentId });
  const callHistory = useRpc(factoryHistoryOpen);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const styles = useMemo(
    () => ({
      actions: { gap: 8, alignItems: "flex-start" as const },
      button: {
        paddingVertical: 8,
        paddingHorizontal: 12,
        borderRadius: 8,
        backgroundColor: theme.colors.accent,
      },
      buttonText: { color: theme.colors.accentForeground, fontSize: 14 },
      secondary: { paddingVertical: 8 },
      muted: { color: theme.colors.foregroundMuted, fontSize: 13 },
      error: { color: theme.colors.statusDanger, fontSize: 14 },
      ok: { color: theme.colors.statusSuccess, fontSize: 14 },
    }),
    [theme],
  );

  const run = async (operation: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await operation();
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const onContinue = () => run(async () => {
    if (!composer) return;
    await composer.focus();
    close?.();
  });

  const onOpenHistory = () => run(async () => {
    await callHistory({ agentId });
    setNotice("Saved chat opened in a new tab.");
  });

  return (
    <View style={styles.actions}>
      <Pressable
        accessibilityRole="button"
        style={styles.button}
        disabled={busy || running || !composer}
        onPress={() => void onContinue()}
      >
        <Text style={styles.buttonText}>{busy ? "Please wait…" : "Continue writing"}</Text>
      </Pressable>
      {hasHistory ? (
        <Pressable
          accessibilityRole="button"
          style={styles.secondary}
          disabled={busy}
          onPress={() => void onOpenHistory()}
        >
          <Text style={styles.muted}>Open saved chat in new tab</Text>
        </Pressable>
      ) : null}
      {error ? <Text style={styles.error}>{error}</Text> : null}
      {notice ? <Text style={styles.ok}>{notice}</Text> : null}
    </View>
  );
}
