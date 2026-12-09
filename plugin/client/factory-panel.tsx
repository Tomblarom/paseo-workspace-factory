import type { RpcInput } from "@getpaseo/plugin";
import type { PluginClientContext, PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useHosts, useRpc } from "@getpaseo/plugin/client";
import { Icon, Modal } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AccessibilityInfo, findNodeHandle, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import type { TextStyle, ViewStyle } from "react-native";
import {
  factoryApply,
  factoryAssign,
  factoryAssignPreview,
  factoryCheckpoint,
  factoryCheckpointPreview,
  factoryCleanup,
  factoryFresh,
  factoryFreshPreview,
  factoryPlan,
  factoryQuota,
  factoryResume,
  factoryResumeApply,
  factoryScopes,
  factoryScopesCandidates,
  factoryStatus,
  factorySteerAdd,
  factorySteerAddPreview,
  factorySwitch,
  factorySwitchPreview,
} from "../shared/factory.js";
import { factoryHelp } from "../shared/factory-args.js";
import type {
  AssignPreviewInputs,
  CheckpointPreviewInputs,
  FactoryPanelResult,
  FactoryResultStore,
  SteerAddPreviewInputs,
} from "./factory-store.js";
import { label, record, registrationFailure, registrationPreview, REGISTER_WORKSPACE, UNREGISTERED_WORKSPACE, type FactorySteerFeed } from "./factory-workspace-state.js";
import { FactoryWorkspaceActivity } from "./factory-workspace-activity.js";
import { FactoryWorkspaceResources } from "./factory-workspace-resources.js";
import { factorySupervisionSettings } from "../shared/settings.js";
import { useAutosave } from "./settings-autosave.js";
import { FactoryWorkspaceStatus } from "./factory-workspace-status.js";
import { describeFactoryResult, type FactoryResultActions } from "./factory-result-card.js";

export type { FactoryResultActions } from "./factory-result-card.js";

const factoryViews = [
  { name: "Overview", icon: "LayoutDashboard" },
  { name: "Steers", icon: "Compass" },
  { name: "Resources", icon: "Gauge" },
  { name: "Activity", icon: "Activity" },
] as const;
type FactoryView = typeof factoryViews[number]["name"] | "Diagnostics";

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
  const [view, setView] = useState<FactoryView>(() => {
    const needsReview = result?.kind.endsWith("Preview") ||
      (result?.kind === "plan" && result.plan.plans.some((plan) => plan.ops.length > 0));
    return needsReview ? "Diagnostics" : "Overview";
  });
  const setFactoryResult = results.setResult;
  const lastResult = useRef(result);
  const scroll = useRef<ScrollView>(null);
  const dashboard = useRef<View>(null);
  const tabHandles = useRef<Partial<Record<FactoryView, View | null>>>({});
  const [focusedSteerId, setFocusedSteerId] = useState<string | null>(null);
  const selectView = (next: FactoryView, steerAgentId?: string) => {
    setFocusedSteerId(next === "Steers" ? steerAgentId ?? null : null);
    setView(next);
  };
  const openView = (next: FactoryView, steerAgentId?: string) => {
    selectView(next, steerAgentId);
    if (!steerAgentId) requestAnimationFrame(() => tabHandles.current[next]?.focus());
  };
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
  useEffect(() => {
    if (result && result !== lastResult.current) {
      setFocusedSteerId(null);
      setView("Diagnostics");
    }
    lastResult.current = result;
  }, [result]);
  useEffect(() => { scroll.current?.scrollTo({ y: 0, animated: false }); }, [view, result]);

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
    retry: false,
  });

  const styles = useMemo(
    () => ({
      screen: {
        flex: 1,
        gap: layout.compact ? 8 : 12,
        backgroundColor: theme.colors.surface0,
      },
      dashboard: {
        alignSelf: "center" as const,
        width: "100%" as const,
        maxWidth: 1100,
        padding: layout.compact ? 12 : 22,
        gap: layout.compact ? 10 : 14,
      },
      header: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
      },
      navigation: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: layout.compact ? 2 : 10,
        borderBottomColor: theme.colors.border,
        borderBottomWidth: 1,
      },
      viewButton: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        paddingHorizontal: layout.compact ? 7 : 12,
        minHeight: 42,
        gap: 6,
        borderBottomWidth: 2,
        borderBottomColor: "transparent",
      },
      selectedView: { borderBottomColor: theme.colors.accent },
      viewLabel: { color: theme.colors.foregroundMuted, fontSize: 13, fontWeight: "500" as const },
      selectedViewLabel: { color: theme.colors.foreground, fontWeight: "600" as const },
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
      if (preview.status === "blocked") fail(preview.message);
      if (preview.status === "registered") void workspaceStatus.refetch();
    },
    onError: (error) => fail(registrationFailure(error, "preview")),
  });
  const confirmRegistration = useMutation({
    mutationFn: async (hash: string) => {
      const { report } = await callApply({ hash });
      const outcome = Array.isArray(report) && report.length === 1 ? record(report[0]) : undefined;
      return outcome?.status === "complete" ? null : registrationFailure(outcome?.error, "apply");
    },
    onSuccess: (problem) => {
      registration.reset();
      if (problem) fail(problem);
      void workspaceStatus.refetch();
    },
    onError: (error) => {
      registration.reset();
      fail(registrationFailure(error, "apply"));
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

  const tools = view === "Diagnostics" ? (
    <>
      {busy ? <Text style={styles.label}>Working…</Text> : null}
      {result ? (
        <ResultView
          result={result}
          styles={styles}
          actions={{
            busy,
            apply: (hash: string) => applyMutation.mutate(hash),
            confirmCheckpoint,
            confirmSwitch,
            confirmResume,
            confirmFresh,
            confirmAssign,
            confirmSteerAdd,
          }}
        />
      ) : null}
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
  ) : null;

  return (
    <ScrollView ref={scroll} style={styles.screen}>
      <View ref={dashboard} collapsable={false} testID="factory-dashboard" style={styles.dashboard}>
      <View style={styles.header}>
        <View style={styles.row}>
          <Icon name="Factory" size={18} color={theme.colors.foregroundMuted} />
          <Text style={[styles.body, { fontWeight: "600" }]}>Workspace Factory</Text>
        </View>
        <View style={styles.row}>
          <Pressable accessibilityRole="button" accessibilityLabel={paused ? "Resume Factory" : "Pause Factory"}
            disabled={offline || paused === undefined || pauseAction.isPending}
            accessibilityState={{ disabled: offline || paused === undefined || pauseAction.isPending, busy: pauseAction.isPending }}
            onPress={() => pauseAction.mutate(!paused)}
            style={({ pressed }) => [{ flexDirection: "row", alignItems: "center", gap: 6, minHeight: 38,
              paddingHorizontal: 8, borderRadius: 6, opacity: offline || paused === undefined ? 0.6 : 1 },
              (pressed || paused) && { backgroundColor: theme.colors.surface2 }]}>
            <Icon name={paused ? "Play" : "Pause"} size={15} color={theme.colors.foregroundMuted} />
            <Text style={styles.label}>{paused ? "Resume Factory" : "Pause Factory"}</Text>
          </Pressable>
          <Pressable accessibilityRole="button" accessibilityLabel="Diagnostics" aria-expanded={view === "Diagnostics"}
            style={({ pressed }) => [{ flexDirection: "row", alignItems: "center", gap: 6, minHeight: 38,
              borderRadius: 6, paddingHorizontal: 8 }, (pressed || view === "Diagnostics") && { backgroundColor: theme.colors.surface2 }]}
            onPress={() => selectView(view === "Diagnostics" ? "Overview" : "Diagnostics")}>
            <Icon name="Terminal" size={15} color={theme.colors.foregroundMuted} />
            {!layout.compact ? <Text style={styles.label}>Diagnostics</Text> : null}
          </Pressable>
        </View>
      </View>
      {supervisionErrors.pause ? <Text accessibilityRole="alert" style={styles.error}>{supervisionErrors.pause}</Text> : null}
      <View accessibilityRole="tablist" style={styles.navigation}>
        {factoryViews.map(({ name, icon }, index) => (
          <Pressable
            key={name}
            ref={(handle) => { tabHandles.current[name] = handle; }}
            accessibilityRole="tab"
            aria-selected={view === name}
            {...(layout.platform === "web" ? {
              tabIndex: view === name || (view === "Diagnostics" && index === 0) ? 0 : -1,
              onKeyDown: (event: { key: string; preventDefault(): void }) => {
                const next = event.key === "Home" ? 0 : event.key === "End" ? factoryViews.length - 1
                  : event.key === "ArrowLeft" ? (index + factoryViews.length - 1) % factoryViews.length
                    : event.key === "ArrowRight" ? (index + 1) % factoryViews.length : null;
                if (next === null) return;
                event.preventDefault();
                const target = factoryViews[next].name;
                selectView(target);
                tabHandles.current[target]?.focus();
              },
            } : {})}
            style={({ pressed }) => [styles.viewButton, view === name && styles.selectedView,
              pressed && { backgroundColor: theme.colors.surface1 }]}
            onPress={() => selectView(name)}
          >
            {!layout.compact ? <Icon name={icon} size={15} color={view === name ? theme.colors.accent : theme.colors.foregroundMuted} /> : null}
            <Text style={[styles.viewLabel, view === name && styles.selectedViewLabel]}>{name}</Text>
          </Pressable>
        ))}
      </View>
      {view === "Resources" ? (
        <FactoryWorkspaceResources workspaceId={workspaceId} layout={layout} host={host} offline={offline} styles={styles} />
      ) : view === "Activity" ? (
        <FactoryWorkspaceActivity workspaceId={workspaceId} layout={layout} host={host} offline={offline} styles={styles} navigation={props.navigation} />
      ) : view !== "Diagnostics" ? (
        <FactoryWorkspaceStatus
          view={view}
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
          refresh={() => { void workspaceStatus.refetch(); }}
          setup={() => registration.mutate()}
          setupBusy={busy}
          openView={openView}
          focusedSteerId={focusedSteerId}
          focusContent={focusContent}
        />
      ) : tools}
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
