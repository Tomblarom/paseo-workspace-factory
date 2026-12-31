import type { RpcOutput } from "@getpaseo/plugin";
import type { PluginClientContext, PluginHostProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import {
  factorySteerAdd,
  factorySteerAddPreview,
  factorySteerBrief,
} from "../shared/factory.js";
import {
  transferStagedBrief,
  type BriefTarget,
  type ComposerTransferAttempt,
} from "./steer-menu.js";

type CreateFlow = { kind: "create"; preview: RpcOutput<typeof factorySteerAddPreview> };
type StagedFlow = { kind: "staged"; target: BriefTarget; recoveryId?: string };
type OperationFlow = CreateFlow | StagedFlow;

interface FactorySteerOperationProps {
  agentId: string;
  workspaceId: string;
  theme: PluginHostProps["theme"];
  compact: boolean;
  close: () => void;
  initialAction: "create" | "staged";
  composers: PluginClientContext["composers"];
}

function text(value: unknown): string {
  if (value === null || value === undefined) return "-";
  if (typeof value === "string") return value === "" ? "-" : value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

// Keep an unacknowledged transfer when its popover is closed and reopened.
const composerAttempts = new Map<string, ComposerTransferAttempt & { running: boolean }>();

export function FactorySteerOperation({
  agentId,
  workspaceId,
  theme,
  compact,
  close,
  initialAction,
  composers,
}: FactorySteerOperationProps) {
  const callSteerAddPreview = useRpc(factorySteerAddPreview);
  const callSteerAdd = useRpc(factorySteerAdd);
  const callBrief = useRpc(factorySteerBrief);

  const [flow, setFlow] = useState<OperationFlow | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const startedRef = useRef(false);

  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const styles = useMemo(
    () => ({
      box: { padding: compact ? 12 : 16, gap: 8, minWidth: 280 },
      section: { color: theme.colors.foreground, fontSize: 14 },
      body: { color: theme.colors.foreground, fontSize: 14 },
      label: { color: theme.colors.foregroundMuted, fontSize: 13 },
      error: { color: theme.colors.statusDanger, fontSize: 14 },
      ok: { color: theme.colors.statusSuccess, fontSize: 14 },
      warn: { color: theme.colors.statusWarning, fontSize: 14 },
      button: {
        paddingVertical: compact ? 8 : 10,
        paddingHorizontal: 14,
        borderRadius: 8,
        backgroundColor: theme.colors.accent,
      },
      buttonText: { color: theme.colors.accentForeground, fontSize: 14, textAlign: "center" as const },
      secondary: { paddingVertical: 8 },
    }),
    [theme, compact],
  );

  const run = async (operation: () => Promise<void>): Promise<void> => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await operation();
    } catch (thrown) {
      setError(thrown instanceof Error ? thrown.message : String(thrown));
    } finally {
      setBusy(false);
    }
  };

  const clearStage = (target: BriefTarget) => {
    composerAttempts.delete(target.stageId);
    setFlow((current) => current?.kind === "staged" ? null : current);
  };

  const onPlaceBrief = (target: BriefTarget): void => {
    const composer = () => mounted.current ? composers({ agentId: target.agentId })[0] : undefined;
    const attempt = composerAttempts.get(target.stageId) ?? {
      claimId: globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36)}`,
      placed: false,
      running: false,
    };
    if (attempt.running) return;
    attempt.running = true;
    composerAttempts.set(target.stageId, attempt);
    void run(async () => {
      try {
        await transferStagedBrief(callBrief, target, composer, attempt);
        clearStage(target);
        setNotice("Brief placed in the composer. It goes out with the next prompt.");
        composer()?.focus().catch(() => {});
      } finally {
        attempt.running = false;
      }
    });
  };

  const onInitializeNow = (target: BriefTarget): void => {
    void run(async () => {
      const sent = await callBrief({ ...target, action: "send" });
      if (sent.delivered) clearStage(target);
      setNotice(sent.detail);
    });
  };

  const onDismissBrief = (target: BriefTarget): void => {
    void run(async () => {
      const dismissed = await callBrief({ ...target, action: "dismiss" });
      if (dismissed.dismissed) clearStage(target);
      setNotice(dismissed.detail);
    });
  };

  const onResolveTransfer = (target: BriefTarget, recoveryId: string, resolution: "placed" | "retry"): void => {
    void run(async () => {
      if (composerAttempts.get(target.stageId)?.running) throw new Error("The composer transfer is still running.");
      const result = await callBrief({ ...target, action: "composer-resolve", recoveryId, resolution });
      if (!result.resolved) throw new Error(result.detail);
      if (resolution === "placed") clearStage(target);
      else {
        composerAttempts.delete(target.stageId);
        setFlow({ kind: "staged", target });
      }
      setNotice(result.detail);
    });
  };

  // --- Create steer ----------------------------------------------------------

  const startCreate = (): void => {
    void run(async () => {
      const preview = await callSteerAddPreview({ workspaceId });
      setFlow({ kind: "create", preview });
    });
  };

  const onConfirmCreate = (current: CreateFlow): void => {
    void run(async () => {
      const preview = current.preview;
      if (!preview.fingerprint) throw new Error("Choose an eligible steer before creating it.");
      const added = await callSteerAdd({ workspaceId: preview.workspaceId, slot: preview.slot, fingerprint: preview.fingerprint, revision: preview.revision, creationId: preview.creationId });
      setFlow(null);
      setNotice(
        `Steer ${added.slot} created (${added.provider}/${added.model}). ` +
          "The current coordinator stays active until a handover.",
      );
    });
  };

  // --- Staged brief (this tab) ------------------------------------------------------

  const startStaged = (): void => {
    void run(async () => {
      const brief = await callBrief({ workspaceId, agentId, action: "inspect" });
      if (!brief.stageId || brief.epoch === undefined) throw new Error(brief.detail);
      setFlow({ kind: "staged", target: { workspaceId, agentId, stageId: brief.stageId, epoch: brief.epoch }, recoveryId: brief.recoveryId });
    });
  };

  // --- Auto-start ---------------------------------------------------------------

  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;
    if (initialAction === "create") startCreate();
    else startStaged();
  }, [initialAction]);

  const cancelFlow = (): void => {
    setFlow(null);
    setError(null);
    setNotice(null);
  };

  const actionButton = (
    key: string,
    label: string,
    accessibilityLabel: string,
    onPress: () => void,
    opts?: { primary?: boolean },
  ): ReactNode => (
    <Pressable
      key={key}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      style={opts?.primary === false ? styles.secondary : styles.button}
      disabled={busy}
      onPress={onPress}
    >
      <Text style={opts?.primary === false ? styles.label : styles.buttonText}>
        {busy ? "Please wait…" : label}
      </Text>
    </Pressable>
  );

  const renderStagedBrief = (target: BriefTarget): ReactNode => (
    <View style={{ gap: 4 }}>
      <Text style={styles.body}>Continuation brief ready.</Text>
      {actionButton("place-composer", "Place in composer", "Place the staged brief in the composer", () => onPlaceBrief(target))}
      {actionButton("init-now", "Send now",
        "Send the staged brief now", () => onInitializeNow(target))}
      {actionButton("dismiss", "Dismiss brief", "Dismiss the staged brief",
        () => onDismissBrief(target), { primary: false })}
    </View>
  );

  const renderFlow = (): ReactNode => {
    if (!flow) return null;
    if (flow.kind === "create") {
      const preview = flow.preview;
      return (
        <View style={{ gap: 4 }}>
          <Text style={styles.section}>Create Steer {text(preview.slot)}</Text>
          <Text style={styles.body}>{text(preview.summary)}</Text>
          {preview.warnings.map((warning) => (
            <Text key={warning} style={styles.warn}>
              {warning}
            </Text>
          ))}
          {preview.notes.map((note) => (
            <Text key={note} style={styles.label}>
              {note}
            </Text>
          ))}
          {actionButton("confirm-create", "Confirm creation", "Confirm steer creation", () =>
            onConfirmCreate(flow),
          )}
          {actionButton("cancel-create", "Cancel", "Cancel steer creation", cancelFlow, {
            primary: false,
          })}
        </View>
      );
    }
    const { target, recoveryId } = flow;
    if (!recoveryId) return renderStagedBrief(target);
    return (
      <View style={{ gap: 4 }}>
        <Text style={styles.body}>A composer transfer is awaiting confirmation. Close this dialog and check the draft after the previous attempt has stopped.</Text>
        {actionButton("confirm-placed", "Brief is in the draft", "Confirm that the brief is in the composer draft",
          () => onResolveTransfer(target, recoveryId, "placed"))}
        {actionButton("release-transfer", "Brief is missing from the draft", "Release the transfer after checking the composer draft",
          () => onResolveTransfer(target, recoveryId, "retry"), { primary: false })}
      </View>
    );
  };

  return (
    <ScrollView>
      <View style={styles.box}>
        {renderFlow()}
        {error ? <Text style={styles.error}>{error}</Text> : null}
        {notice ? <Text style={styles.ok}>{notice}</Text> : null}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Close steer operation"
          style={styles.button}
          onPress={close}
        >
          <Text style={styles.buttonText}>Close</Text>
        </Pressable>
      </View>
    </ScrollView>
  );
}
