import type { PluginClientContext, PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { usePaseo, useRpc, useSettings } from "@getpaseo/plugin/client";
import { copyText, Icon, Modal, ProviderIcon, SettingsCard, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Fragment, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { CACHE_CHECK_INTERVAL_MS } from "../shared/cache-profiles.js";
import { factoryFresh, factoryFreshPreview, factoryResume, factoryResumeApply, factoryStatus } from "../shared/factory.js";
import { resumeFingerprint } from "../shared/preview.js";
import { factorySteerMenuSettings } from "../shared/settings.js";
import { ActivateSteer } from "./activate-steer.js";
import type { FactoryResultStyles } from "./factory-panel.js";
import {
  handoverRouteLabel,
  label,
  record,
  REGISTER_WORKSPACE,
  steerAccount,
  steerActionEligibility,
  steerPresentation,
  steerCreateAction,
  steerModelName,
  steerName,
  workspaceSteers,
  workspaceWorkers,
  type FactorySteerFeed,
  type WorkspaceStatus,
} from "./factory-workspace-state.js";
import { copyCurrentBrief, describeSteerMenu, handoffTargets, isExpiredPreviewError, normalizeAfterReset, quotaConfirmationText, resetQuotaConfirmationText, resetSteer, steerQuotaConfirmation, type HandoffTarget } from "./steer-menu.js";
import { WorkspaceLimitPolicy } from "./workspace-limit-policy.js";
import type { LimitPolicy } from "../shared/limit-policy.js";
import { NewSteerForm } from "./new-steer-form.js";
import { HandoverForm } from "./handover-form.js";
import { resetEffect } from "./reset-text.js";
import { FactorySteerOperation } from "./factory-steer-operation.js";
import { steerContextFace, type SteerPillRow } from "./steer-pill.js";

type Theme = PluginWorkspacePanelProps["theme"];
type Tone = "foreground" | "statusSuccess" | "statusWarning" | "statusDanger" | "foregroundMuted";
type Operation =
  | { kind: "create"; epoch?: number }
  | { kind: "reset" | "resume" | "staged"; steer: SteerPillRow }
  | { kind: "activate"; steer: SteerPillRow; epoch: number; alternatives?: { agentId: string; slot: string }[] }
  | { kind: "handover"; steer: SteerPillRow; target?: HandoffTarget | "new" };

interface Props extends Pick<PluginWorkspacePanelProps, "workspaceId" | "layout" | "host" | "navigation" | "theme"> {
  feed: FactorySteerFeed;
  composers: PluginClientContext["composers"];
  styles: FactoryResultStyles;
  status: WorkspaceStatus | undefined;
  statusError: Error | null;
  statusFetching: boolean;
  offline: boolean;
  refresh: () => void;
  setup: () => void;
  setupBusy: boolean;
  setupError: string | null;
  paused: boolean;
  resumeFactory: () => void;
  resumeFactoryDisabled: boolean;
  workerPermissions: ReadonlySet<string>;
  limitOverride: LimitPolicy | null;
  focusContent: (element: View) => void;
}

const inline = { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 } as const;
const between = { ...inline, justifyContent: "space-between" } as const;
const heading = { fontSize: 14, fontWeight: "600" } as const;

export function Action({ theme, icon, title, name, hint, disabled, emphasized, compact, onPress }: {
  theme: Theme;
  icon: string;
  title: string;
  name?: string;
  hint?: string;
  disabled?: boolean;
  emphasized?: boolean;
  compact?: boolean;
  onPress: () => void;
}) {
  const color = disabled ? theme.colors.foregroundMuted : emphasized ? theme.colors.accentForeground : theme.colors.foreground;
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={name ?? title} accessibilityHint={hint}
      accessibilityState={{ disabled }} disabled={disabled} onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, minHeight: compact ? 40 : 34,
        paddingHorizontal: compact ? 10 : 12, borderRadius: 8, borderWidth: 1, opacity: disabled ? 0.6 : 1,
        borderColor: emphasized && !disabled ? theme.colors.accent : theme.colors.border,
        backgroundColor: emphasized && !disabled ? theme.colors.accent : pressed ? theme.colors.surface2 : "transparent",
      })}>
      {compact ? null : <Icon name={icon} size={15} color={color} />}
      <Text style={{ color, fontSize: 13, fontWeight: "500", flexShrink: 1 }}>{title}</Text>
    </Pressable>
  );
}

function Signal({ theme, icon, children, tone = "foregroundMuted" }: {
  theme: Theme;
  icon: string;
  tone?: Tone;
  children: ReactNode;
}) {
  const color = theme.colors[tone];
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 5, minWidth: 0, flexShrink: 1 }}>
      <Icon name={icon} size={14} color={color} />
      <Text style={{ color, fontSize: 12, flexShrink: 1 }}>{children}</Text>
    </View>
  );
}

function SectionHeading({ theme, icon, children }: { theme: Theme; icon: string; children: ReactNode }) {
  return (
    <View style={inline}>
      <Icon name={icon} color={theme.colors.foregroundMuted} size={16} />
      <Text accessibilityRole="header" style={{ ...heading, color: theme.colors.foreground }}>{children}</Text>
    </View>
  );
}

function AttentionLink({ theme, detail, icon, onPress }: {
  theme: Theme;
  detail: string;
  icon: string;
  onPress?: () => void;
}) {
  if (!onPress) return <Signal theme={theme} icon={icon} tone="statusWarning">{detail}</Signal>;
  return (
    <Pressable accessibilityRole="button" onPress={onPress}
      style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 44,
        paddingHorizontal: 6, borderRadius: 6, backgroundColor: pressed ? theme.colors.surface2 : "transparent" })}>
      <Icon name={icon} size={15} color={theme.colors.statusWarning} />
      <Text style={{ flex: 1, color: theme.colors.foreground, fontSize: 13 }}>{detail}</Text>
      <Icon name="ChevronRight" size={15} color={theme.colors.foregroundMuted} />
    </Pressable>
  );
}

function ResetOrResumeSteer({ kind, steer, liveSteer, workspaceId, host, theme, styles, reviewStaged }: {
  kind: "reset" | "resume";
  steer: SteerPillRow;
  liveSteer: SteerPillRow | undefined;
  workspaceId: string;
  host: Props["host"];
  theme: Theme;
  styles: FactoryResultStyles;
  reviewStaged: (agentId: string) => void;
}) {
  const { agentId, slot } = steer;
  const callFreshPreview = useRpc(factoryFreshPreview);
  const callFresh = useRpc(factoryFresh);
  const callResume = useRpc(factoryResume);
  const callResumeApply = useRpc(factoryResumeApply);
  const callStatus = useRpc(factoryStatus);
  const menuSettings = useSettings(factorySteerMenuSettings);
  const [renewedPreview, setRenewedPreview] = useState(false);
  const applying = useRef(false);
  const blocked = liveSteer ? steerActionEligibility(liveSteer)[kind] : "This steer is no longer available.";
  const ready = kind !== "reset" || menuSettings.status === "ready";
  const quota = liveSteer ? steerQuotaConfirmation(liveSteer) : null;
  const resetQuota = quota ?? "available";
  const preview = useQuery({
    queryKey: ["workspace-factory", "steer-action", host.id, workspaceId, agentId, kind, resetQuota],
    queryFn: async () => {
      if (blocked || !liveSteer || !slot) throw new Error(blocked ?? "Steer slot is unavailable.");
      if (kind === "reset") {
        const details = await callFreshPreview({ workspaceId, slot, resetQuota });
        if (details.workspaceId !== workspaceId || details.from !== agentId || details.slot !== slot) {
          throw new Error("The steer changed. Open Reset Steer again for the current holder.");
        }
        if (details.refreshMode !== "rewind" && details.refreshMode !== "new-agent" && details.refreshMode !== "noop") {
          throw new Error("Factory could not verify how the reset would change this tab.");
        }
        return { kind, details } as const;
      }
      const status = await callStatus({ workspaceId });
      const state = record(status.state);
      const checkpoint = record(status.checkpoint);
      const target = status.steers.find(({ id }) => id === agentId);
      if (record(status.workspace)?.id !== workspaceId || !target || target.status !== liveSteer.liveStatus) {
        throw new Error("The steer changed. Open Resume work again for the current holder.");
      }
      const details = await callResume({ workspaceId, agentId });
      if (details.agentId !== agentId || details.epoch !== state?.epoch) {
        throw new Error("The controller changed. Open Resume work again to review the current state.");
      }
      const stamp = checkpoint?.capturedAt ?? checkpoint?.updatedAt;
      const fingerprint = resumeFingerprint({ agentId, status: liveSteer.liveStatus, sessionId: liveSteer.sessionId,
        checkpointAt: typeof stamp === "string" ? stamp : null });
      return { kind, details, fingerprint } as const;
    },
    enabled: ready && !blocked,
    retry: false,
    gcTime: 0,
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
  });
  const confirmation = useMutation({
    mutationFn: async () => {
      if (blocked || !ready || !preview.data || preview.isFetching) throw new Error(blocked ?? "Review the current preview first.");
      if (preview.data.kind === "resume") {
        const result = await callResumeApply({ workspaceId, agentId, fingerprint: preview.data.fingerprint, takeover: false });
        return { tone: result.status === "blocked" ? "statusDanger" : result.status === "pending" ? "statusWarning" : "statusSuccess",
          detail: result.detail, stagedTo: null } as const;
      }
      const { details } = preview.data;
      const afterReset = normalizeAfterReset(menuSettings.status === "ready" ? menuSettings.values.afterReset : undefined);
      const { result } = await resetSteer({ workspaceId, agentId, slot: details.slot }, details, afterReset, callFresh, resetQuota);
      const error = label(result.deliveryError) ?? label(result.stagingError);
      if (!result.applied && result.idempotent !== true) throw new Error(error ?? "Factory could not confirm the reset.");
      const completed = result.refreshMode === "noop" ? "This standby steer is already empty." : result.idempotent ? "This reset was already applied." :
        result.refreshMode === "new-agent" ? "Replacement steer created. Previous chat archived." : "Steer reset.";
      return { tone: error ? "statusWarning" : "statusSuccess", stagedTo: result.staged ? result.stagedTo : null,
        detail: `${completed}${error ? ` ${error}` : result.staged ? " The continuation brief is ready."
          : result.delivered ? " The continuation brief was sent." : ""}` } as const;
    },
    onError: (error) => {
      if (!isExpiredPreviewError(error)) return;
      setRenewedPreview(true);
      void preview.refetch();
    },
    onSettled: () => { applying.current = false; },
  });
  const details = preview.data;
  const result = confirmation.data;
  const stagedTo = result?.stagedTo;
  const error = !blocked ? preview.error ?? (confirmation.error && !isExpiredPreviewError(confirmation.error) ? confirmation.error : null) : null;
  return (
    <View style={{ gap: 8, padding: 8 }}>
      {result ? (
        <>
          <Signal theme={theme} icon={result.tone === "statusSuccess" ? "CircleCheck" : "CircleAlert"} tone={result.tone}>{result.detail}</Signal>
          {stagedTo ? <Action theme={theme} icon="ArrowRight" title="View steer" onPress={() => reviewStaged(stagedTo)} /> : null}
        </>
      ) : (
        <>
          {blocked ? <Text accessibilityRole="alert" style={styles.conflict}>{blocked}</Text> : null}
          {kind === "reset" && (menuSettings.status === "error" || menuSettings.status === "invalid")
            ? <Text accessibilityRole="alert" style={styles.error}>{menuSettings.error}</Text> : null}
          {error ? <Text accessibilityRole="alert" style={styles.error}>{error.message}</Text> : null}
          {!blocked && preview.isFetching ? <Text style={styles.label}>Preparing preview…</Text> : null}
          {!blocked && renewedPreview && !preview.isFetching && !preview.error ? <Text style={styles.conflict}>The preview expired. Review the new preview.</Text> : null}
          {details?.kind === "reset" && ready && !blocked && !error && !preview.isFetching ? (
            <>
              {quota && details.details.refreshMode !== "noop" ? <Text style={styles.conflict}>{resetQuotaConfirmationText(quota, liveSteer)}</Text> : null}
              <Text style={styles.body}>{resetEffect(details.details)}</Text>
              {(details.details.workerCount ?? 0) > 0 ? (
                <Text style={styles.body}>{details.details.workerCount === 1 ? "1 worker moves" : `${details.details.workerCount} workers move`} to the new steer.</Text>
              ) : null}
              {details.details.refreshMode === "new-agent" && typeof details.details.provider === "string" && typeof details.details.model === "string"
                ? <Text style={styles.label}>{details.details.provider}/{details.details.model}. Paseo may use a different account.</Text> : null}
              {details.details.warnings?.map((warning) => <Text key={warning} style={styles.conflict}>{warning}</Text>)}
            </>
          ) : details?.kind === "resume" ? (
            <>
              <Text style={styles.body}>{steer.detail || "Recovery pending"}</Text>
              <Text style={styles.label}>Factory may renew the context before continuing.</Text>
              <Text style={styles.label}>{details.details.brief.slice(0, 400)}</Text>
            </>
          ) : null}
          {details && !error && !blocked ? <Action theme={theme} icon={kind === "reset" ? "ListRestart" : "RotateCcw"}
            title={confirmation.isPending ? "Applying…" : details.kind === "reset"
              ? details.details.refreshMode === "new-agent" ? "Replace steer" : "Confirm reset"
              : "Confirm resume"}
            emphasized disabled={!ready || preview.isFetching || confirmation.isPending} onPress={() => {
              if (applying.current) return;
              applying.current = true;
              confirmation.mutate();
            }} /> : null}
        </>
      )}
    </View>
  );
}

export function FactoryWorkspaceStatus({
  workspaceId, layout, host, navigation, theme, feed, composers, styles, status,
  statusError, statusFetching, offline, refresh, setup, setupBusy, setupError,
  paused, resumeFactory, resumeFactoryDisabled, workerPermissions, limitOverride, focusContent,
}: Props) {
  const observation = useSyncExternalStore(feed.subscribe, feed.getSnapshot, feed.getSnapshot);
  const [expired, setExpired] = useState<typeof observation | null>(null);
  const [operation, setOperation] = useState<Operation | null>(null);
  const [focusedSteerId, setFocusedSteerId] = useState<string | null>(null);
  const focusedRow = useRef<View>(null);
  const paseo = usePaseo();
  const toast = useToast();
  const callResume = useRpc(factoryResume);
  const copyBrief = useMutation({
    mutationFn: (steer: SteerPillRow) => copyCurrentBrief(steer, callResume, copyText, toast),
    onError: (error) => toast.error(error.message),
  });
  const activationSteer = operation?.kind === "activate" ? operation.steer : undefined;
  const activationQuota = activationSteer ? steerQuotaConfirmation(activationSteer) : null;
  const catalog = useQuery({
    queryKey: ["workspace-factory", "provider-labels", host.id],
    queryFn: () => paseo.providers.snapshot(),
    enabled: !offline && Boolean(status && !status.unregistered),
    staleTime: 5 * 60_000,
    retry: false,
  });
  useEffect(() => {
    if (observation.disconnected) return;
    const deadline = observation.receivedAt + 2 * CACHE_CHECK_INTERVAL_MS;
    const timer = setTimeout(() => setExpired(observation), Math.max(0, deadline - Date.now()));
    return () => clearTimeout(timer);
  }, [observation]);
  const stale = offline || observation.disconnected || expired === observation;
  useEffect(() => {
    if (stale) setOperation((current) => !offline && current?.kind === "create" ? current : null);
  }, [offline, stale]);

  const state = record(status?.state);
  const checkpoint = record(status?.checkpoint);
  const task = label(checkpoint?.task);
  const next = label(checkpoint?.next);
  const tests = (Array.isArray(checkpoint?.tests) ? checkpoint.tests : []).map(label).filter((value) => value !== undefined);
  const blockers = (Array.isArray(checkpoint?.blockers) ? checkpoint.blockers : []).map(label).filter((value) => value !== undefined);
  const assignedSlot = label(state?.activeSteer);
  const { steers, controller, ambiguous, advisorAssigned } = workspaceSteers(observation.rows, workspaceId, assignedSlot);
  const otherSteers = steers.filter((steer) => steer !== controller)
    .sort((a, b) => (a.slot ?? "").localeCompare(b.slot ?? ""));
  const workers = workspaceWorkers(status, workerPermissions);
  const workersNeedingPermission = workers.filter(({ permissionNeeded }) => permissionNeeded);
  const needsAttention = blockers.length > 0 || workersNeedingPermission.length > 0;
  const controllerText = ambiguous ? "More than one chat may hold control. Review Other steers below."
    : advisorAssigned ? "An advisor is assigned to coordinate. Activate a steer below to restore control."
      : !observation.rows && !stale ? "Checking who’s in control…"
        : stale ? "The controlling steer could not be verified."
          : assignedSlot ? steers.length ? `Steer ${assignedSlot} is no longer open. Activate another steer below to continue.`
            : `Steer ${assignedSlot} is no longer open. A new steer can continue from the saved work.`
            : steers.length ? "No steer is in control. Activate one below." : "Create a steer to coordinate this workspace.";

  useEffect(() => {
    if (focusedSteerId && focusedRow.current) focusContent(focusedRow.current);
  }, [focusedSteerId, focusContent]);

  const steerLabels = (steer: SteerPillRow) => {
    const { provider, model } = steer;
    const entry = catalog.data?.entries.find((candidate) => candidate.provider === provider);
    return [model ? steerModelName(model, entry?.models) : null, entry?.label || provider, steerAccount(steer)].filter(Boolean).join(" · ");
  };
  // Picking a project up again after its last steer was archived.
  const continueEpoch = observation.rows && !stale && !steers.length && assignedSlot && typeof state?.epoch === "number" ? state.epoch : undefined;
  const createAction = steerCreateAction(status, offline || setupBusy || !!statusError);
  const card = { ...styles.card, padding: layout.compact ? 11 : 14, gap: 6 };
  const section = { gap: 6 };
  const grow = { flex: 1, minWidth: 0, gap: 3 } as const;
  const openAgent = navigation && ((agentId: string) => navigation.openAgent({ agentId, serverId: host.id }));
  const targets = controller ? handoffTargets(steers, controller.agentId)
    .filter(({ agentId }) => agentId !== controller.agentId) : [];
  const hasHandoverTarget = targets.some(({ eligible }) => eligible);
  const currentOperation = operation && (!stale || (!offline && operation.kind === "create")) ? operation : null;
  const closeOperation = () => setOperation(null);
  const focusSteer = (agentId: string) => {
    if (agentId === focusedSteerId && focusedRow.current) focusContent(focusedRow.current);
    else setFocusedSteerId(agentId);
  };

  const [showDetails, setShowDetails] = useState(false);
  const hasDetails = tests.length > 0 || (task?.length ?? 0) > 150 || (next?.length ?? 0) > 150;
  const compact = layout.compact;
  const work = (
    <View style={{ gap: 6 }}>
      {task ? <Text numberOfLines={showDetails ? undefined : 3} style={[styles.body, { lineHeight: 20 }]}>{task}</Text>
        : <Text style={styles.label}>Open the chat and tell the steer what to do.</Text>}
      {next ? <Text numberOfLines={showDetails ? undefined : 2} style={[styles.label, { lineHeight: 19 }]}>
        <Text style={{ fontWeight: "600", color: theme.colors.foreground }}>Next  </Text>{next}
      </Text> : null}
      {showDetails ? tests.map((test, index) => <Signal key={index} theme={theme} icon="ListChecks">Tests · {test}</Signal>) : null}
      {hasDetails ? (
        <Pressable accessibilityRole="button" accessibilityState={{ expanded: showDetails }} hitSlop={8}
          onPress={() => setShowDetails(!showDetails)} style={{ alignSelf: "flex-start", paddingVertical: 4 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13, fontWeight: "500" }}>{showDetails ? "Show less" : "Show more"}</Text>
        </Pressable>
      ) : null}
    </View>
  );

  function steerRow(steer: SteerPillRow, controlling = false) {
    const name = steerName(steer);
    const route = steerLabels(steer);
    const focused = steer.agentId === focusedSteerId;
    const { state: stateLabel, tone, icon, primary } = steerPresentation(steer, false, stale);
    const eligibility = steerActionEligibility(steer);
    const activation = controlling ? undefined : describeSteerMenu(steer, steers).find((item) => item.kind === "activate");
    const activationEpoch = activation?.activationEpoch;
    const indicator = !controlling && (steer.detail === "Membership ambiguous" || steer.active)
      ? { label: "Role needs checking", icon: "CircleAlert", tone: "statusWarning" as const }
      // Paseo closes the session of an idle standby. It reopens on takeover.
      : !controlling && (stateLabel === "Idle" || stateLabel === "Closed")
        ? { label: steer.advisor ? "Advisor" : ["Standby", steerContextFace(steer).state].filter(Boolean).join(" · "), icon: steer.advisor ? "MessagesSquare" : "Circle", tone: "foregroundMuted" as const }
        : { label: stateLabel, icon, tone };
    const actions = [
      { id: "open", icon: "ArrowUpRight", title: "Open chat", name: `Open ${name} chat`,
        show: Boolean(openAgent), onPress: () => openAgent?.(steer.agentId) },
      { id: "handover", icon: "ArrowRightLeft", title: "Hand over", name: `Hand over from ${name}`,
        show: controlling, disabled: stale,
        onPress: () => setOperation({ kind: "handover", steer }) },
      { id: "resume", icon: "RotateCcw", title: "Resume work", name: `Resume pending work in ${name}`,
        show: steer.state === "needs-resume", disabled: stale || !!eligibility.resume, hint: eligibility.resume ?? undefined,
        onPress: () => setOperation({ kind: "resume", steer }) },
      { id: "brief", icon: "Send", title: "Review brief", name: `Review brief for ${name}`,
        show: steer.stagedBrief, disabled: stale, onPress: () => setOperation({ kind: "staged", steer }) },
      { id: "reset", icon: "ListRestart", title: "Reset", name: `Reset ${name}`,
        show: true, disabled: stale || !!eligibility.reset, hint: eligibility.reset ?? undefined,
        onPress: () => setOperation({ kind: "reset", steer }) },
      { id: "copy", icon: "Copy", title: "Copy brief", name: "Copy current brief",
        show: controlling, disabled: stale || copyBrief.isPending, onPress: () => copyBrief.mutate(steer) },
    ];
    const primaryAction = controlling ? actions.find((action) => action.id === primary && action.show) : undefined;

    const activate = activation && activationEpoch !== undefined && !steer.active ? (
      <Action theme={theme} compact={compact} icon="Play" title="Activate" name={`Activate ${name}`} emphasized={!controller}
        disabled={stale || activation.disabled} hint={activation.disabled ? activation.title : undefined}
        onPress={() => {
          const target = targets.find(({ agentId }) => agentId === steer.agentId);
          setOperation(controller && target && activation.handoverFrom === controller.agentId
            ? { kind: "handover", steer: controller, target }
            : { kind: "activate", steer, epoch: activationEpoch, alternatives: activation.activationAlternatives });
        }} />
    ) : null;

    return (
      <View key={steer.agentId}
        style={[compact ? { gap: 10 } : { flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: 12, rowGap: 8 },
          controlling ? null : { paddingHorizontal: 12, paddingVertical: 10 },
          focused && { borderColor: theme.colors.accent }]}>
        <View ref={focused ? focusedRow : undefined} collapsable={!focused}
          accessible={focused && layout.platform !== "web" ? true : undefined}
          accessibilityLabel={focused ? name : undefined}
          {...(focused && layout.platform === "web" ? { tabIndex: -1 as const } : {})}
          style={[{ minWidth: 0, gap: 3 }, compact ? null : { flexGrow: 1, flexShrink: 1, flexBasis: 230 }]}>
          <View style={[inline, { columnGap: 10, rowGap: 2 }]}>
            <Text accessibilityRole="header" style={[styles.body, { fontSize: controlling ? 17 : 14, fontWeight: "600" }]}>{name}</Text>
            <Signal theme={theme} icon={indicator.icon} tone={indicator.tone}>
              {controlling && !stale ? `Active · ${indicator.label}` : indicator.label}
            </Signal>
          </View>
          {route ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
              {steer.provider ? <ProviderIcon provider={steer.provider} hostId={host.id} size={14} color={theme.colors.foregroundMuted} /> : null}
              <Text numberOfLines={1} style={[styles.label, { flexShrink: 1 }]}>{route}</Text>
            </View>
          ) : null}
        </View>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          {actions.filter((action) => action.show).map((action, index) => (
            <Fragment key={action.id}>
              <Action theme={theme} compact={compact} {...action} emphasized={action === primaryAction} />
              {index === 0 ? activate : null}
            </Fragment>
          ))}
        </View>
      </View>
    );
  }

  if (status?.unregistered) return (
    <View style={[card, { alignItems: "flex-start", gap: 12 }]}>
      <Text accessibilityRole="header" style={[styles.body, { fontSize: 24, fontWeight: "700" }]}>Set up Workspace Factory</Text>
      <Text style={styles.label}>Register this workspace to choose a steer and track its work.</Text>
      {offline || statusError || setupError ? <Text accessibilityRole="alert" style={styles.conflict}>
        {offline ? "Reconnect to register this workspace." : setupError ?? "Workspace status could not be loaded."}
      </Text> : null}
      {statusError && !offline ? (
        <Action theme={theme} icon="RefreshCw" title="Retry"
          emphasized disabled={statusFetching} onPress={refresh} />
      ) : (
        <Action theme={theme} icon="Plus" title={setupBusy ? "Preparing setup…" : REGISTER_WORKSPACE}
          name={REGISTER_WORKSPACE} emphasized disabled={createAction !== "register"} onPress={setup} />
      )}
    </View>
  );

  if (!status) return (
    <View style={[card, { alignItems: "flex-start" }]}>
      <Text accessibilityRole={offline || statusError ? "alert" : undefined} style={styles.label}>
        {offline ? "Host disconnected." : statusError ? "Workspace status could not be loaded." : "Checking workspace setup…"}
      </Text>
      {statusError ? <Action theme={theme} icon="RefreshCw" title="Retry" disabled={offline || statusFetching} onPress={refresh} /> : null}
    </View>
  );

  return (
    <>
      {offline || statusError || stale ? (
        <Text accessibilityRole="alert" style={styles.conflict}>
          {offline ? "Host disconnected. Showing the last available state."
            : statusError ? "Workspace status could not be loaded. Showing the last known status."
              : "Live steer updates unavailable. Showing the last known status."}
        </Text>
      ) : null}
      {status.toolsUnavailable?.length ? (
        <Text accessibilityRole="alert" style={styles.conflict}>
          Factory agent tools are disabled or restricted for {status.toolsUnavailable.join(", ")}. Use this panel to manage the scope, or enable Paseo tools and reopen the affected agents.
        </Text>
      ) : null}
      {statusError && !offline ? <Action theme={theme} icon="RefreshCw" title="Retry" disabled={statusFetching} onPress={refresh} /> : null}
      {paused ? (
        <View style={[card, between]}>
          <Text style={styles.body}>Factory paused</Text>
          <Action theme={theme} icon="Play" title="Resume" emphasized disabled={resumeFactoryDisabled} onPress={resumeFactory} />
        </View>
      ) : null}
      {needsAttention ? (
        <View style={section}>
          <SectionHeading theme={theme} icon="Bell">Needs you</SectionHeading>
          <View style={card}>
            {blockers.map((blocker, index) => <AttentionLink key={index} theme={theme} icon="CircleAlert" detail={blocker} />)}
            {workersNeedingPermission.map(({ id, title }) => (
              <AttentionLink key={id} theme={theme} icon="ShieldAlert"
                detail={`${title} · Permission requested`}
                onPress={openAgent && !offline ? () => openAgent(id) : undefined} />
            ))}
          </View>
        </View>
      ) : null}

      <View style={[card, { gap: 10 }]}>
        {controller ? steerRow(controller, true) : (
          <View style={between}>
            <Text style={[styles.body, { flexShrink: 1 }]}>{controllerText}</Text>
            {continueEpoch !== undefined ? (
              <Action theme={theme} compact={compact} icon="Play" title="Continue with new steer" emphasized disabled={createAction !== "create"}
                onPress={() => setOperation({ kind: "create", epoch: continueEpoch })} />
            ) : null}
          </View>
        )}
        <View style={{ height: 1, backgroundColor: theme.colors.border }} />
        {work}
      </View>

      {workers.length ? (
        <View style={section}>
          <SectionHeading theme={theme} icon="Users">Workers</SectionHeading>
          <SettingsCard>
            {workers.map(({ id, title, task, signal }) => (
              <Pressable key={id} accessibilityRole={openAgent ? "button" : undefined}
                accessibilityLabel={openAgent ? `Open worker ${title}` : undefined}
                disabled={!openAgent || offline} onPress={() => openAgent?.(id)}
                style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 8,
                  paddingHorizontal: 11, paddingVertical: 7, minHeight: 44,
                  backgroundColor: pressed ? theme.colors.surface2 : "transparent" })}>
                <View style={grow}>
                  <Text style={[styles.body, heading]}>{title}</Text>
                  {task ? <Text numberOfLines={1} style={styles.label}>{task}</Text> : null}
                </View>
                {signal ? <Signal theme={theme} icon={signal.icon} tone={signal.tone}>{signal.label}</Signal> : null}
                {openAgent ? <Icon name="ChevronRight" size={16} color={theme.colors.foregroundMuted} /> : null}
              </Pressable>
            ))}
          </SettingsCard>
        </View>
      ) : null}

      <View style={section}>
        <View style={between}>
          <SectionHeading theme={theme} icon="Compass">Other steers</SectionHeading>
          <Action theme={theme} compact={compact} icon="Plus" title="Create Steer" disabled={createAction !== "create"}
            onPress={() => setOperation({ kind: "create" })} />
        </View>
        {otherSteers.length ? (
          <SettingsCard>{otherSteers.map((steer) => steerRow(steer))}</SettingsCard>
        ) : null}
      </View>
      <WorkspaceLimitPolicy workspaceId={workspaceId} override={limitOverride} disabled={offline} />
      {currentOperation ? (
        <Modal open title={currentOperation.kind === "create" ? currentOperation.epoch === undefined ? "Create steer" : "Continue with new steer" : currentOperation.kind === "handover" ? currentOperation.target === "new" ? "Hand over to new steer" : "Hand over control"
          : `${{ activate: "Activate", reset: "Reset", resume: "Resume work in", staged: "Review brief for" }[currentOperation.kind]} ${steerName(currentOperation.steer)}`}
          onOpenChange={(open) => { if (!open) closeOperation(); }}>
          <Modal.Content contentContainerStyle={{ gap: 8, paddingHorizontal: 12, paddingBottom: 12 }}>
            {currentOperation.kind === "activate" ? (
              <ActivateSteer workspaceId={workspaceId} agentId={currentOperation.steer.agentId}
                theme={theme} close={closeOperation} epoch={currentOperation.epoch} alternatives={currentOperation.alternatives}
                quota={activationQuota ? { condition: activationQuota, text: quotaConfirmationText(activationQuota, activationSteer) } : undefined} />
            ) : currentOperation.kind === "reset" || currentOperation.kind === "resume" ? (
              <ResetOrResumeSteer kind={currentOperation.kind} steer={currentOperation.steer}
                liveSteer={steers.find(({ agentId }) => agentId === currentOperation.steer.agentId)}
                workspaceId={workspaceId} host={host} theme={theme} styles={styles} reviewStaged={(agentId) => {
                  closeOperation();
                  focusSteer(agentId);
                }} />
            ) : currentOperation.kind === "handover" && !currentOperation.target ? (
              <View style={{ gap: 8, padding: 8 }}>
                <Text style={styles.label}>{hasHandoverTarget ? "Choose the steer that will take over the current work."
                  : "No standby steer is ready to take over."}</Text>
                {targets.map((target) => {
                  const steer = steers.find(({ agentId }) => agentId === target.agentId);
                  const models = catalog.data?.entries.find(({ provider }) => provider === target.provider)?.models;
                  const route = handoverRouteLabel(steer ?? { model: target.model, thinking: null }, models);
                  return (
                    <Action key={target.agentId} theme={theme} icon={target.context.icon}
                      title={[`Steer ${target.slot}`, target.context.state, route].filter(Boolean).join(" · ")}
                      hint={target.reason ?? (target.needsRecovery ? "Recovery needed" : undefined)}
                      disabled={controller?.agentId !== currentOperation.steer.agentId || !target.eligible}
                      onPress={() => setOperation({ ...currentOperation, target })} />
                  );
                })}
                <Action theme={theme} icon="Plus" title="Handover to new steer…"
                  onPress={() => setOperation({ ...currentOperation, target: "new" })} />
              </View>
            ) : currentOperation.kind === "create" || (currentOperation.kind === "handover" && currentOperation.target === "new") ? (
              <NewSteerForm workspaceId={workspaceId} host={host} theme={theme} close={closeOperation} titled
                epoch={currentOperation.kind === "create" ? currentOperation.epoch : undefined}
                callerId={currentOperation.kind === "handover" ? currentOperation.steer.agentId : undefined} />
            ) : currentOperation.kind === "handover" && typeof currentOperation.target === "object" ? (
              <HandoverForm workspaceId={workspaceId} host={host} theme={theme} close={closeOperation}
                callerId={currentOperation.steer.agentId} targetId={currentOperation.target.agentId} />
            ) : (
              <FactorySteerOperation workspaceId={workspaceId}
                agentId={currentOperation.steer.agentId}
                theme={theme} compact={layout.compact} close={closeOperation} composers={composers} />
            )}
          </Modal.Content>
        </Modal>
      ) : null}
    </>
  );
}
