import type { RpcInput } from "@getpaseo/plugin";
import type { PluginClientContext, PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useAgents, useHosts, useRpc, useWorkspace } from "@getpaseo/plugin/client";
import { Modal, ScrollView } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AccessibilityInfo, findNodeHandle, Pressable, Text, View, type ScrollView as NativeScrollView } from "react-native";
import type { TextStyle, ViewStyle } from "react-native";
import {
  factoryApply,
  factoryAssign,
  factoryCheckpoint,
  factoryFresh,
  factoryPlan,
  factoryResumeApply,
  factoryStatus,
  factorySteerAdd,
  factorySwitch,
} from "../shared/factory.js";
import type {
  AssignPreviewInputs,
  CheckpointPreviewInputs,
  FactoryPanelResult,
  FactoryResultStore,
  SteerAddPreviewInputs,
} from "./factory-store.js";
import { ProfileChoices, type ProfileChoice } from "./profile-choices.js";
import { record, registrationFailure, registrationNeedsSettings, registrationPreview, REGISTER_WORKSPACE, type FactorySteerFeed } from "./factory-workspace-state.js";
import { factorySupervisionSettings } from "../shared/settings.js";
import { isLimitPolicy, LIMIT_POLICY_KEY } from "../shared/limit-policy.js";
import { useAutosave } from "./settings-autosave.js";
import { FactoryConfigSections } from "./settings-factory.js";
import { Action, FactoryWorkspaceStatus } from "./factory-workspace-status.js";
import { describeFactoryResult } from "./factory-result-card.js";

function field(record: unknown, key: string): unknown {
  if (typeof record === "object" && record !== null && key in record) {
    return (record as Record<string, unknown>)[key];
  }
  return undefined;
}

export function FactoryPanel(props: PluginWorkspacePanelProps & {
  steerFeed: FactorySteerFeed;
  results: FactoryResultStore;
  composers: PluginClientContext["composers"];
  openSettings: () => void;
}) {
  const { theme, layout, workspaceId, host, steerFeed, results } = props;
  const { state: supervision, change: changeSupervision, errors: supervisionErrors } = useAutosave(factorySupervisionSettings);
  const paused = supervision.status === "ready" ? supervision.values.paused : undefined;
  const pauseAction = useMutation({ mutationFn: (next: boolean) => changeSupervision("pause")((current) => ({ ...current, paused: next })) });
  const connection = useHosts().find(({ serverId }) => serverId === host.id)?.status;
  const offline = connection !== undefined && connection !== "online";
  const callStatus = useRpc(factoryStatus);
  const callPlan = useRpc(factoryPlan);
  const callApply = useRpc(factoryApply);
  const callCheckpoint = useRpc(factoryCheckpoint);
  const callSwitch = useRpc(factorySwitch);
  const callResumeApply = useRpc(factoryResumeApply);
  const callFresh = useRpc(factoryFresh);
  const callAssign = useRpc(factoryAssign);
  const callSteerAdd = useRpc(factorySteerAdd);
  const result = useSyncExternalStore(results.subscribe, results.getShownResult, results.getShownResult);
  const setFactoryResult = (next: FactoryPanelResult) => results.setResult(next, true);
  const scroll = useRef<NativeScrollView>(null);
  const dashboard = useRef<View>(null);
  const [setupSettingsOpen, setSetupSettingsOpen] = useState(false);
  const agents = useAgents({
    hosts: [host.id],
    where: (agent) => agent.workspaceId === workspaceId && !agent.background,
    groupBy: (agent) => agent.pendingPermissions.length ? "permission" : agent.status,
  });
  const workerPermissions = new Set(agents.find(({ key }) => key === "permission")?.items.map(({ id }) => id));
  const workspaceRevision = useWorkspace(workspaceId, ({ hostId, metadata }) => hostId === host.id ? JSON.stringify([
    metadata.wsf, metadata["wsf.checkpoint"], metadata["wsf.workers"],
  ]) : null);
  const limitOverride = useWorkspace(workspaceId, ({ hostId, metadata }) =>
    hostId === host.id && isLimitPolicy(metadata[LIMIT_POLICY_KEY]) ? metadata[LIMIT_POLICY_KEY] : null) ?? null;
  const liveStates = agents.map(({ key, items }) => `${key}:${items.map(({ id }) => id).sort().join(",")}`).sort();
  const liveSignature = JSON.stringify([workspaceRevision, liveStates]);
  const focusContent = useCallback((element: View) => {
    requestAnimationFrame(() => {
      if (!dashboard.current) return;
      element.measureLayout(dashboard.current, (_x, y) => {
        scroll.current?.scrollTo({ y: Math.max(0, y - 8), animated: false });
        if (layout.platform === "web") element.focus();
        else {
          const node = findNodeHandle(element);
          if (node !== null) AccessibilityInfo.setAccessibilityFocus(node);
        }
      });
    });
  }, [layout.platform]);
  const workspaceStatus = useQuery({
    queryKey: ["workspace-factory", "status", host.id, workspaceId],
    queryFn: async () => {
      const status = await callStatus({ workspaceId, workspaceView: true });
      if (record(status.workspace)?.id !== workspaceId) throw new Error("Factory returned status for a different workspace.");
      return status;
    },
    enabled: !offline,
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
    refetchInterval: (query) => query.state.data && !query.state.data.unregistered ? 60_000 : false,
    retry: false,
  });

  const { refetch: refetchStatus } = workspaceStatus;
  const registered = Boolean(workspaceStatus.data && !workspaceStatus.data.unregistered);
  const previousLiveSignature = useRef(liveSignature);
  useEffect(() => {
    if (!registered || offline || liveSignature === previousLiveSignature.current) return;
    previousLiveSignature.current = liveSignature;
    // Coalesce the agent and workspace updates for the same turn.
    const timer = setTimeout(() => { void refetchStatus(); }, 750);
    return () => clearTimeout(timer);
  }, [liveSignature, offline, refetchStatus, registered]);

  const styles = useMemo(
    () => ({
      screen: {
        flex: 1,
        backgroundColor: theme.colors.surface0,
      },
      dashboard: {
        alignSelf: "center" as const,
        width: "100%" as const,
        maxWidth: 820,
        padding: layout.compact ? 10 : 18,
        gap: layout.compact ? 12 : 18,
      },
      label: { color: theme.colors.foregroundMuted, fontSize: 13 },
      body: { color: theme.colors.foreground, fontSize: 14 },
      error: { color: theme.colors.statusDanger, fontSize: 14 },
      conflict: { color: theme.colors.statusWarning, fontSize: 14 },
      ok: { color: theme.colors.statusSuccess, fontSize: 14 },
      row: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 8 },
      button: {
        paddingVertical: 10,
        paddingHorizontal: 14,
        borderRadius: 8,
        backgroundColor: theme.colors.accent,
      },
      buttonText: { color: theme.colors.accentForeground, fontSize: 14 },
      card: {
        backgroundColor: theme.colors.surface1,
        borderColor: theme.colors.border,
        borderWidth: 1,
        borderRadius: 8,
        padding: 12,
        gap: 4,
      },
    }),
    [theme, layout.compact],
  );

  const fail = (error: unknown) =>
    setFactoryResult({
      kind: "error",
      at: new Date().toISOString(),
      message: error instanceof Error ? error.message : String(error),
    });
  const [registrationReview, setRegistrationReview] = useState<RegistrationReview | null>(null);
  const registration = useMutation({
    mutationFn: async (profileId?: string) => {
      const plan = await callPlan({ workspaceId, registerWorkspace: true, profileId });
      return { ...registrationPreview(plan, workspaceId), profiles: plan.profiles,
        profileId: profileId ?? plan.plans[0]?.creation?.profileId };
    },
    onSuccess: (preview) => {
      setRegistrationReview(preview.status === "ready" || preview.profiles?.length ? preview : null);
      if (preview.status === "registered") void workspaceStatus.refetch();
    },
    onError: (error) => {
      if (registrationNeedsSettings(error)) setSetupSettingsOpen(true);
    },
  });
  const confirmRegistration = useMutation({
    mutationFn: async (hash: string) => {
      const { report } = await callApply({ hash });
      const outcome = Array.isArray(report) && report.length === 1 ? record(report[0]) : undefined;
      return outcome?.status === "complete" ? null : registrationFailure(outcome?.error, "apply");
    },
    onSuccess: () => {
      setRegistrationReview(null);
      registration.reset();
      void workspaceStatus.refetch();
    },
    onError: () => {
      setRegistrationReview(null);
      registration.reset();
      void workspaceStatus.refetch();
    },
  });
  const applyMutation = useMutation({
    mutationFn: async (hash: string) => callApply({ hash }),
    onSuccess: (applied) => {
      setFactoryResult({ kind: "applied", at: new Date().toISOString(), applied });
      void workspaceStatus.refetch();
    },
    onError: fail,
  });
  const checkpointMutation = useMutation({
    mutationFn: async (vars: {
      repo?: string;
      workspaceId: string;
      fingerprint: string;
      inputs: CheckpointPreviewInputs;
    }) =>
      callCheckpoint({
        ...(vars.repo ? { repo: vars.repo } : { workspaceId: vars.workspaceId }),
        fingerprint: vars.fingerprint,
        ...vars.inputs,
      }),
    onSuccess: (written, vars) => {
      setFactoryResult({
        kind: "checkpointWritten",
        repo: vars.repo ?? "(current workspace)",
        at: new Date().toISOString(),
        written,
      });
      if (!vars.repo) void workspaceStatus.refetch();
    },
    onError: fail,
  });
  const switchMutation = useMutation({
    mutationFn: async (vars: { repo?: string; workspaceId: string; to: string; fingerprint: string }) =>
      vars.repo
        ? callSwitch({ repo: vars.repo, to: vars.to, fingerprint: vars.fingerprint })
        : callSwitch({ workspaceId: vars.workspaceId, to: vars.to, fingerprint: vars.fingerprint }),
    onSuccess: (switched, vars) =>
      setFactoryResult({
        kind: "switched",
        repo: vars.repo ?? "(current workspace)",
        at: new Date().toISOString(),
        result: switched,
      }),
    onError: fail,
  });
  const resumeApplyMutation = useMutation({
    mutationFn: async (vars: { workspaceId: string; agentId: string }) =>
      callResumeApply({ workspaceId: vars.workspaceId, agentId: vars.agentId, takeover: true }),
    onSuccess: (applied, vars) =>
      setFactoryResult({
        kind: "resumeApplied",
        workspaceId: vars.workspaceId,
        agentId: vars.agentId,
        at: new Date().toISOString(),
        applied,
      }),
    onError: fail,
  });
  const freshMutation = useMutation({
    mutationFn: (input: RpcInput<typeof factoryFresh>) => callFresh(input),
    onSuccess: (fresh) =>
      setFactoryResult({
        kind: "info",
        at: new Date().toISOString(),
        text: fresh.refreshMode === "noop" ? "This standby steer is already empty." : fresh.idempotent ? "This chat was already reset."
          : fresh.deliveryError ? String(fresh.deliveryError)
          : fresh.refreshMode === "rewind" ? "Steer reset. The continuation brief was sent."
          : "Replacement created. The previous chat is in the archive.",
      }),
    onError: fail,
  });
  const assignMutation = useMutation({
    mutationFn: async (vars: {
      repo?: string;
      workspaceId: string;
      fingerprint: string;
      inputs: AssignPreviewInputs;
    }) =>
      callAssign({
        ...(vars.repo ? { repo: vars.repo } : { workspaceId: vars.workspaceId }),
        fingerprint: vars.fingerprint,
        ...vars.inputs,
      }),
    onSuccess: (assigned) =>
      setFactoryResult({
        kind: "info",
        at: new Date().toISOString(),
        text: [
          field(assigned, "slot") ? `Work assigned to Steer ${field(assigned, "slot")}.` : "Work assigned.",
          field(assigned, "delivered") ? "Brief sent." : "",
          field(assigned, "deliveryError"),
        ]
          .filter(Boolean)
          .join(" "),
      }),
    onError: fail,
  });
  const steerAddMutation = useMutation({
    mutationFn: async (vars: {
      repo?: string;
      workspaceId: string;
      fingerprint: string;
      inputs: SteerAddPreviewInputs;
      revision: string; creationId: string;
    }) => {
      return callSteerAdd({ ...vars.inputs, workspaceId: vars.workspaceId, fingerprint: vars.fingerprint, revision: vars.revision, creationId: vars.creationId });
    },
    onSuccess: (added, vars) =>
      setFactoryResult({
        kind: "steerAdded",
        repo: vars.repo ?? "(current workspace)",
        at: new Date().toISOString(),
        added,
      }),
    onError: fail,
  });
  const busy =
    registration.isPending ||
    confirmRegistration.isPending ||
    applyMutation.isPending ||
    checkpointMutation.isPending ||
    switchMutation.isPending ||
    resumeApplyMutation.isPending ||
    freshMutation.isPending ||
    assignMutation.isPending ||
    steerAddMutation.isPending;

  const confirmCheckpoint = () => {
    if (result?.kind !== "checkpointPreview") return;
    checkpointMutation.mutate({
      repo: result.repo,
      workspaceId: result.workspaceId,
      fingerprint: result.preview.fingerprint,
      inputs: result.inputs,
    });
  };
  const confirmSwitch = () => {
    if (result?.kind !== "switchPreview") return;
    switchMutation.mutate({
      repo: result.repo,
      workspaceId: result.workspaceId,
      to: result.to,
      fingerprint: result.preview.fingerprint,
    });
  };
  const confirmResume = () => {
    if (result?.kind !== "resumePreview") return;
    resumeApplyMutation.mutate({ workspaceId: result.workspaceId, agentId: result.agentId });
  };
  const confirmFresh = () => {
    if (result?.kind !== "freshPreview") return;
    freshMutation.mutate({ ...result.input, fingerprint: result.preview.fingerprint,
      archivePrevious: result.preview.refreshMode === "new-agent" });
  };
  const confirmAssign = () => {
    if (result?.kind !== "assignPreview") return;
    assignMutation.mutate({
      repo: result.repo,
      workspaceId: result.workspaceId,
      fingerprint: result.preview.fingerprint,
      inputs: result.inputs,
    });
  };
  const confirmSteerAdd = () => {
    if (result?.kind !== "steerAddPreview") return;
    if (!result.preview.fingerprint) return;
    steerAddMutation.mutate({
      repo: result.repo,
      workspaceId: result.workspaceId,
      fingerprint: result.preview.fingerprint,
      revision: result.preview.revision,
      creationId: result.preview.creationId,
      inputs: { ...result.inputs, slot: result.preview.slot },
    });
  };

  const resultActions = {
    busy,
    apply: (hash: string) => applyMutation.mutate(hash),
    confirmCheckpoint,
    confirmSwitch,
    confirmResume,
    confirmFresh,
    confirmAssign,
    confirmSteerAdd,
  };
  const resultCard = result ? describeFactoryResult(result, resultActions) : null;
  const pauseDisabled = offline || paused === undefined || pauseAction.isPending;
  const setupError = registrationReview ? null : registration.data?.status === "blocked" ? registration.data.message
    : registration.error ? registrationFailure(registration.error, "preview")
      : confirmRegistration.error ? registrationFailure(confirmRegistration.error, "apply")
        : confirmRegistration.data ?? null;
  return (
    <ScrollView ref={scroll} style={styles.screen}>
      <View ref={dashboard} collapsable={false} testID="factory-dashboard" style={styles.dashboard}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
          <Text accessibilityRole="header" style={{ ...styles.body, fontSize: 20, fontWeight: "700" }}>Factory</Text>
          <Action theme={theme} icon="Settings" title="Settings" name="Open settings" onPress={props.openSettings} />
        </View>
        <FactoryWorkspaceStatus
          workspaceId={workspaceId}
          layout={layout}
          host={host}
          theme={theme}
          navigation={props.navigation}
          feed={steerFeed}
          composers={props.composers}
          styles={styles}
          status={workspaceStatus.data}
          statusError={workspaceStatus.error}
          statusFetching={workspaceStatus.isFetching}
          offline={offline}
          refresh={() => { void refetchStatus(); }}
          setup={() => { confirmRegistration.reset(); registration.mutate(undefined); }}
          setupBusy={registration.isPending || confirmRegistration.isPending}
          setupError={setupError}
          paused={!offline && paused === true}
          resumeFactory={() => pauseAction.mutate(false)}
          resumeFactoryDisabled={pauseDisabled}
          workerPermissions={workerPermissions}
          limitOverride={limitOverride}
          focusContent={focusContent}
        />
        {supervisionErrors.pause ? <Text accessibilityRole="alert" style={styles.error}>{supervisionErrors.pause}</Text> : null}
        {result && resultCard ? (
          <Modal open title={resultCard.title} onOpenChange={(open) => { if (!open && !busy) results.closeResult(); }}>
            <Modal.Content>
              <ResultView card={resultCard} styles={styles} busy={busy} />
            </Modal.Content>
          </Modal>
        ) : null}
        {setupSettingsOpen ? (
          <Modal open title="Configure Workspace Factory" onOpenChange={setSetupSettingsOpen}>
            <Modal.Content>
              <Text style={styles.body}>Set up this host and choose a model for your steer. Your settings save as you go.</Text>
              <FactoryConfigSections theme={theme} layout={layout} host={host} onContinueSetup={() => {
                setSetupSettingsOpen(false);
                registration.mutate(undefined);
              }} />
            </Modal.Content>
          </Modal>
        ) : null}
        {registrationReview ? (
          <Modal open title={REGISTER_WORKSPACE} onOpenChange={(open) => {
            if (!open && !confirmRegistration.isPending) setRegistrationReview(null);
          }}>
            <Modal.Content contentContainerStyle={{ gap: 10, paddingHorizontal: 12, paddingBottom: 12 }}>
              {registrationReview.profiles ? <>
                <Text style={styles.label}>Choose who coordinates the work here. You can add more steers later.</Text>
                <ProfileChoices profiles={registrationReview.profiles} selectedId={registration.variables ?? registrationReview.profileId}
                  disabled={offline || registration.isPending || confirmRegistration.isPending} unavailable={({ reason }) => Boolean(reason)}
                  onSelect={(profileId) => registration.mutate(profileId)} theme={theme} />
              </> : null}
              {registrationReview.status === "ready" ? registrationReview.changes
                .filter((change) => !registrationReview.profiles || change.startsWith("Adopt"))
                .map((change) => <Text key={change} style={styles.body}>{change}</Text>) : null}
              {registration.error || registrationReview.status === "blocked" ? <Text accessibilityRole="alert" style={styles.error}>
                {registration.error ? registrationFailure(registration.error, "preview")
                  : registrationReview.status === "blocked" ? registrationReview.message : null}
              </Text> : null}
              <View style={styles.row}>
                <Pressable accessibilityRole="button" style={styles.button}
                  disabled={offline || busy || Boolean(registration.error) || registrationReview.status !== "ready"}
                  onPress={() => {
                    if (registrationReview.status === "ready") confirmRegistration.mutate(registrationReview.hash);
                  }}>
                  <Text style={styles.buttonText}>{confirmRegistration.isPending ? "Registering…" : "Register"}</Text>
                </Pressable>
                <Pressable accessibilityRole="button" style={{ padding: 10 }} disabled={confirmRegistration.isPending}
                  onPress={() => setRegistrationReview(null)}><Text style={styles.body}>Cancel</Text></Pressable>
              </View>
            </Modal.Content>
          </Modal>
        ) : null}
      </View>
    </ScrollView>
  );
}

type RegistrationReview = ReturnType<typeof registrationPreview> &
  { profiles?: readonly ProfileChoice[]; profileId?: string | null };

export type FactoryResultStyles = {
  label: TextStyle;
  body: TextStyle;
  error: TextStyle;
  conflict: TextStyle;
  ok: TextStyle;
  card: ViewStyle;
  button: ViewStyle;
  buttonText: TextStyle;
};

function ResultView({ card, styles, busy }: {
  card: ReturnType<typeof describeFactoryResult>;
  styles: FactoryResultStyles;
  busy: boolean;
}) {
  const { summary, output, warnings, tone, confirmation } = card;
  return (
    <View style={{ gap: 8 }}>
      {summary ? <Text style={styles.body}>{summary}</Text> : null}
      {output ? <Text selectable style={tone ? styles[tone] : styles.body}>{output}</Text> : null}
      {warnings?.map((warning, index) => <Text key={index} style={styles.conflict}>{warning}</Text>)}
      {confirmation ? (
        <Pressable accessibilityRole="button" style={styles.button} disabled={busy} onPress={confirmation.press}>
          <Text style={styles.buttonText}>{busy ? "Working…" : confirmation.label}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}
