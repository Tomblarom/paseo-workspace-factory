import type { RpcInput } from "@getpaseo/plugin";
import type { PluginClientContext, PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useAgents, useHosts, useRpc, useWorkspace } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { AccessibilityInfo, findNodeHandle, Pressable, Text, View, type ScrollView as NativeScrollView } from "react-native";
import type { TextStyle, ViewStyle } from "react-native";
import {
  factoryApply,
  factoryAssign,
  factoryCheckpoint,
  factoryCleanup,
  factoryFresh,
  factoryPlan,
  factoryQuota,
  factoryResume,
  factoryResumeApply,
  factoryScopes,
  factoryScopesCandidates,
  factoryStatus,
  factorySteerAdd,
  factorySwitch,
} from "../shared/factory.js";
import { factoryHelp } from "../shared/factory-args.js";
import type {
  AssignPreviewInputs,
  CheckpointPreviewInputs,
  FactoryPanelResult,
  FactoryResultStore,
  SteerAddPreviewInputs,
} from "./factory-store.js";
import { record, registrationFailure, registrationNeedsSettings, registrationPreview, REGISTER_WORKSPACE, type FactorySteerFeed } from "./factory-workspace-state.js";
import { FactoryWorkspaceActivity } from "./factory-workspace-activity.js";
import { FactoryWorkspaceResources } from "./factory-workspace-resources.js";
import { factorySupervisionSettings } from "../shared/settings.js";
import { useAutosave } from "./settings-autosave.js";
import { FactoryConfigSections } from "./settings-factory.js";
import { FactoryWorkspaceStatus } from "./factory-workspace-status.js";
import { describeFactoryResult, type FactoryResultActions } from "./factory-result-card.js";

function text(value: unknown): string {
  if (value === null || value === undefined) return "-";
  if (typeof value === "string") return value === "" ? "-" : value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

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
  const callScopes = useRpc(factoryScopes);
  const callScopeCandidates = useRpc(factoryScopesCandidates);
  const callCleanup = useRpc(factoryCleanup);
  const callResume = useRpc(factoryResume);
  const callResumeApply = useRpc(factoryResumeApply);
  const callFresh = useRpc(factoryFresh);
  const callAssign = useRpc(factoryAssign);
  const callQuota = useRpc(factoryQuota);
  const callSteerAdd = useRpc(factorySteerAdd);
  const [repo, setRepo] = useState("");
  const result = useSyncExternalStore(results.subscribe, results.getResult, results.getResult);
  const setFactoryResult = results.setResult;
  const scroll = useRef<NativeScrollView>(null);
  const dashboard = useRef<View>(null);
  const diagnosticsContent = useRef<View>(null);
  const [usageOpen, setUsageOpen] = useState(false);
  const [activityOpen, setActivityOpen] = useState(false);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [commandModal, setCommandModal] = useState(false);
  const [setupSettingsOpen, setSetupSettingsOpen] = useState(false);
  const lastResult = useRef<FactoryPanelResult | null>(null);
  const agents = useAgents({
    hosts: [host.id],
    where: (agent) => agent.workspaceId === workspaceId && !agent.background,
    groupBy: (agent) => agent.pendingPermissions.length ? "permission" : agent.status,
  });
  const workerPermissions = new Set(agents.find(({ key }) => key === "permission")?.items.map(({ id }) => id));
  const workspaceRevision = useWorkspace(workspaceId, ({ hostId, metadata }) => hostId === host.id ? JSON.stringify([
    metadata.wsf, metadata["wsf.checkpoint"], metadata["wsf.workers"],
  ]) : null);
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

  useEffect(() => {
    if (!result || (!workspaceStatus.data && !workspaceStatus.error) || result === lastResult.current) return;
    lastResult.current = result;
    if (registered) {
      setDiagnosticsOpen(true);
      requestAnimationFrame(() => {
        if (diagnosticsContent.current) focusContent(diagnosticsContent.current);
      });
    } else {
      setCommandModal(true);
    }
  }, [focusContent, registered, result, workspaceStatus.data, workspaceStatus.error]);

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
        gap: layout.compact ? 8 : 12,
      },
      label: { color: theme.colors.foregroundMuted, fontSize: 13 },
      body: { color: theme.colors.foreground, fontSize: 14 },
      hash: { color: theme.colors.foreground, fontSize: 14 },
      error: { color: theme.colors.statusDanger, fontSize: 14 },
      conflict: { color: theme.colors.statusWarning, fontSize: 14 },
      ok: { color: theme.colors.statusSuccess, fontSize: 14 },
      input: {
        color: theme.colors.foreground,
        backgroundColor: theme.colors.surface1,
        borderColor: theme.colors.border,
        borderWidth: 1,
        borderRadius: 8,
        padding: 10,
        fontSize: 14,
      },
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
  const statusMutation = useMutation({
    mutationFn: async (target: string) =>
      target ? callStatus({ repo: target }) : callStatus({ workspaceId, workspaceView: true }),
    onSuccess: (status, target) =>
      setFactoryResult({
        kind: "status",
        repo: target || "(current workspace)",
        at: new Date().toISOString(),
        status,
      }),
    onError: fail,
  });
  const planMutation = useMutation({
    mutationFn: (input: RpcInput<typeof factoryPlan>) => callPlan(input),
    onSuccess: (plan, input) =>
      setFactoryResult({
        kind: "plan",
        repos: [...(input.repos ?? []), ...(input.local ?? [])],
        at: new Date().toISOString(),
        plan,
      }),
    onError: fail,
  });
  const registration = useMutation({
    mutationFn: async () => registrationPreview(await callPlan({ workspaceId, registerWorkspace: true }), workspaceId),
    onSuccess: (preview) => {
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
      registration.reset();
      void workspaceStatus.refetch();
    },
    onError: () => {
      registration.reset();
      void workspaceStatus.refetch();
    },
  });
  const registrationReview = registration.data?.status === "ready" ? registration.data : null;
  const scopesMutation = useMutation({
    mutationFn: async () => callScopes({}),
    onSuccess: (scopes) => setFactoryResult({ kind: "scopes", at: new Date().toISOString(), scopes }),
    onError: fail,
  });
  const scopeCandidatesMutation = useMutation({
    mutationFn: async () => callScopeCandidates({}),
    onSuccess: (candidates) =>
      setFactoryResult({ kind: "scopeCandidates", at: new Date().toISOString(), candidates }),
    onError: fail,
  });
  const cleanupMutation = useMutation({
    mutationFn: async () => callCleanup({}),
    onSuccess: (cleanup) =>
      setFactoryResult({ kind: "cleanup", at: new Date().toISOString(), cleanup }),
    onError: fail,
  });
  const resumeMutation = useMutation({
    mutationFn: async (target: string) =>
      target ? callResume({ repo: target }) : callResume({ workspaceId }),
    onSuccess: (resume, target) =>
      setFactoryResult({
        kind: "resume",
        repo: target || "(current workspace)",
        at: new Date().toISOString(),
        resume,
      }),
    onError: fail,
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
        text: fresh.refreshMode === "noop" ? "This standby steer is already empty." : fresh.idempotent ? "This chat was already refreshed."
          : fresh.deliveryError ? String(fresh.deliveryError)
          : fresh.refreshMode === "rewind" ? "Conversation rewound and continuation brief sent."
          : `Replacement agent ${text(field(fresh, "to"))} created. The previous agent was archived.`,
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
          `Assigned ${text(field(assigned, "scope"))} epoch ${text(field(assigned, "epoch"))} · Steer ${text(field(assigned, "slot"))} ${text(field(assigned, "steerId"))}.`,
          field(assigned, "delivered") ? "Delivered." : "Not delivered.",
          field(assigned, "deliveryError") ? text(field(assigned, "deliveryError")) : "",
        ]
          .filter(Boolean)
          .join(" "),
      }),
    onError: fail,
  });
  const quotaMutation = useMutation({
    mutationFn: async () => callQuota({}),
    onSuccess: (quota) =>
      setFactoryResult({ kind: "quota", at: new Date().toISOString(), quota }),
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
    statusMutation.isPending ||
    quotaMutation.isPending ||
    planMutation.isPending ||
    registration.isPending ||
    confirmRegistration.isPending ||
    applyMutation.isPending ||
    checkpointMutation.isPending ||
    switchMutation.isPending ||
    scopesMutation.isPending ||
    scopeCandidatesMutation.isPending ||
    cleanupMutation.isPending ||
    resumeMutation.isPending ||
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
  const setupError = registration.data?.status === "blocked" ? registration.data.message
    : registration.error ? registrationFailure(registration.error, "preview")
      : confirmRegistration.error ? registrationFailure(confirmRegistration.error, "apply")
        : confirmRegistration.data ?? null;
  const sectionProps = { theme, styles };
  const resourcesProps = { workspaceId, layout, host, offline, styles };

  const commands = (
    <>
      <Text accessibilityRole="header" style={styles.body}>Commands</Text>
      <Text style={styles.label}>
        Project (optional): owner/repo, scope id, workspace id (wks_…) or folder path. Leave empty for
        this workspace.
      </Text>
      <TextInput
        style={styles.input}
        value={repo}
        onChangeText={setRepo}
        placeholder="empty = this workspace"
        placeholderTextColor={theme.colors.foregroundMuted}
        autoCapitalize="none"
        autoCorrect={false}
      />
      <View style={styles.row}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Show factory status"
          style={styles.button}
          disabled={busy}
          onPress={() => statusMutation.mutate(repo.trim())}
        >
          <Text style={styles.buttonText}>Status</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Plan factory changes"
          style={styles.button}
          disabled={busy}
          onPress={() => planMutation.mutate(repo.trim() ? { repos: [repo.trim()] } : { workspaceId })}
        >
          <Text style={styles.buttonText}>Plan</Text>
        </Pressable>
      </View>
      <View style={styles.row}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="List managed projects"
          style={styles.button}
          disabled={busy}
          onPress={() => scopesMutation.mutate()}
        >
          <Text style={styles.buttonText}>Scopes</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="List workspaces the factory could take over"
          style={styles.button}
          disabled={busy}
          onPress={() => scopeCandidatesMutation.mutate()}
        >
          <Text style={styles.buttonText}>Candidates</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Show leftovers to tidy up (read only)"
          style={styles.button}
          disabled={busy}
          onPress={() => cleanupMutation.mutate()}
        >
          <Text style={styles.buttonText}>Cleanup</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Show a short report to continue after a break"
          style={styles.button}
          disabled={busy}
          onPress={() => resumeMutation.mutate(repo.trim())}
        >
          <Text style={styles.buttonText}>Resume</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Show provider quota pools"
          style={styles.button}
          disabled={busy}
          onPress={() => quotaMutation.mutate()}
        >
          <Text style={styles.buttonText}>Quota</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Show the /factory commands with examples"
          style={styles.button}
          disabled={busy}
          onPress={() =>
            setFactoryResult({ kind: "info", at: new Date().toISOString(), text: factoryHelp() })
          }
        >
          <Text style={styles.buttonText}>Help</Text>
        </Pressable>
      </View>
    </>
  );

  return (
    <ScrollView ref={scroll} style={styles.screen}>
      <View ref={dashboard} collapsable={false} testID="factory-dashboard" style={styles.dashboard}>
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
          setup={() => { confirmRegistration.reset(); registration.mutate(); }}
          setupBusy={registration.isPending || confirmRegistration.isPending}
          setupError={setupError}
          paused={!offline && paused === true}
          resumeFactory={() => pauseAction.mutate(false)}
          resumeFactoryDisabled={pauseDisabled}
          confirmation={resultCard?.confirmation ? resultCard.title : undefined}
          reviewConfirmation={() => {
            setDiagnosticsOpen(true);
            requestAnimationFrame(() => {
              if (diagnosticsContent.current) focusContent(diagnosticsContent.current);
            });
          }}
          workerPermissions={workerPermissions}
          focusContent={focusContent}
        />
        {supervisionErrors.pause ? <Text accessibilityRole="alert" style={styles.error}>{supervisionErrors.pause}</Text> : null}
        {registered ? (
          <View>
            <PanelRow {...sectionProps} title="Usage" icon="Gauge" open={usageOpen} onPress={() => setUsageOpen(!usageOpen)}>
              <FactoryWorkspaceResources {...resourcesProps} view="usage" />
            </PanelRow>
            <PanelRow {...sectionProps} title="Activity" icon="Activity" open={activityOpen} onPress={() => setActivityOpen(!activityOpen)}>
              <FactoryWorkspaceActivity {...resourcesProps} navigation={props.navigation} />
            </PanelRow>
            <PanelRow {...sectionProps} title="Diagnostics" icon="Terminal" open={diagnosticsOpen} onPress={() => setDiagnosticsOpen(!diagnosticsOpen)}>
              <View ref={diagnosticsContent} collapsable={false} {...(layout.platform === "web" ? { tabIndex: -1 as const } : {})}
                style={{ gap: 10 }}>
                {busy ? <Text style={styles.label}>Working…</Text> : null}
                {result ? <ResultView result={result} styles={styles} actions={resultActions} /> : null}
                <View style={styles.row}>
                  <Pressable accessibilityRole="button" accessibilityLabel="Refresh workspace status"
                    disabled={offline || workspaceStatus.isFetching} onPress={() => { void refetchStatus(); }} style={styles.button}>
                    <Text style={styles.buttonText}>{workspaceStatus.isFetching ? "Checking…" : "Refresh workspace status"}</Text>
                  </Pressable>
                  <Pressable accessibilityRole="button" disabled={pauseDisabled} accessibilityState={{ busy: pauseAction.isPending }}
                    onPress={() => pauseAction.mutate(!paused)} style={styles.button}>
                    <Text style={styles.buttonText}>{paused ? "Resume Factory" : "Pause Factory"}</Text>
                  </Pressable>
                </View>
                <FactoryWorkspaceResources {...resourcesProps} view="diagnostics" />
                {commands}
              </View>
            </PanelRow>
          </View>
        ) : null}
        <PanelRow {...sectionProps} title="Open settings" icon="Settings" onPress={props.openSettings} last />
        {commandModal && !registered && result ? (
          <Modal open title="Diagnostics" onOpenChange={setCommandModal}>
            <Modal.Content>
              <ResultView result={result} styles={styles} actions={resultActions} />
            </Modal.Content>
          </Modal>
        ) : null}
        {setupSettingsOpen ? (
          <Modal open title="Configure Workspace Factory" onOpenChange={setSetupSettingsOpen}>
            <Modal.Content>
              <Text style={styles.body}>Set up this host and choose a model for your steer. Your settings save as you go.</Text>
              <FactoryConfigSections theme={theme} layout={layout} host={host} onContinueSetup={() => {
                setSetupSettingsOpen(false);
                registration.mutate();
              }} />
            </Modal.Content>
          </Modal>
        ) : null}
        {registrationReview ? (
          <Modal open title={REGISTER_WORKSPACE} onOpenChange={(open) => {
            if (!open && !confirmRegistration.isPending) registration.reset();
          }}>
            <Modal.Content contentContainerStyle={{ gap: 10, paddingHorizontal: 12, paddingBottom: 12 }}>
              {registrationReview.changes.map((change) => <Text key={change} style={styles.body}>{change}</Text>)}
              <View style={styles.row}>
                <Pressable accessibilityRole="button" style={styles.button}
                  disabled={offline || confirmRegistration.isPending}
                  onPress={() => confirmRegistration.mutate(registrationReview.hash)}>
                  <Text style={styles.buttonText}>{confirmRegistration.isPending ? "Registering…" : "Confirm registration"}</Text>
                </Pressable>
                <Pressable accessibilityRole="button" style={{ padding: 10 }} disabled={confirmRegistration.isPending}
                  onPress={() => registration.reset()}><Text style={styles.body}>Cancel</Text></Pressable>
              </View>
            </Modal.Content>
          </Modal>
        ) : null}
      </View>
    </ScrollView>
  );
}

function PanelRow({ theme, styles, title, icon, open, onPress, last, children }: {
  theme: PluginWorkspacePanelProps["theme"];
  styles: FactoryResultStyles;
  title: string;
  icon: string;
  open?: boolean;
  onPress: () => void;
  last?: boolean;
  children?: ReactNode;
}) {
  return (
    <View style={!last && { borderBottomWidth: 1, borderBottomColor: theme.colors.border }}>
      <Pressable accessibilityRole="button" accessibilityState={open === undefined ? undefined : { expanded: open }} aria-expanded={open} onPress={onPress}
        style={({ pressed }) => ({
          minHeight: 44, flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 14, borderRadius: 10,
          backgroundColor: pressed ? theme.colors.surface2 : "transparent",
        })}>
        <Icon name={icon} size={16} color={theme.colors.foregroundMuted} />
        <Text style={[styles.body, { flex: 1, fontWeight: "600" }]}>{title}</Text>
        <Icon name={open ? "ChevronDown" : "ChevronRight"} size={16} color={theme.colors.foregroundMuted} />
      </Pressable>
      {open ? <View style={{ padding: 12, gap: 8 }}>{children}</View> : null}
    </View>
  );
}

export type FactoryResultStyles = {
  label: TextStyle;
  body: TextStyle;
  hash: TextStyle;
  error: TextStyle;
  conflict: TextStyle;
  ok: TextStyle;
  card: ViewStyle;
  button: ViewStyle;
  buttonText: TextStyle;
};

export function ResultView({
  result,
  styles,
  actions,
}: {
  result: FactoryPanelResult | null;
  styles: FactoryResultStyles;
  actions: FactoryResultActions;
}) {
  if (!result) return <Text style={styles.label}>No /factory result yet.</Text>;

  const { title, summary, output, details, warnings, tone, confirmation } = describeFactoryResult(result, actions);
  return (
    <View style={styles.card}>
      <Text accessibilityRole="header" style={[styles.body, { fontWeight: "600" }]}>{title}</Text>
      <Text style={styles.label}>{result.at}</Text>
      {summary ? <Text style={styles.body}>{summary}</Text> : null}
      {output ? <Text selectable style={tone ? styles[tone] : styles.body}>{output}</Text> : null}
      {warnings?.map((warning, index) => <Text key={index} style={styles.conflict}>{warning}</Text>)}
      {details ? (
        <Text selectable style={tone ? styles[tone] : styles.body}>{JSON.stringify(details, null, 2)}</Text>
      ) : null}
      {confirmation ? (
        <Pressable accessibilityRole="button" style={styles.button} disabled={actions.busy} onPress={confirmation.press}>
          <Text style={styles.buttonText}>{confirmation.label}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}
