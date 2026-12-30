import { type RpcInput, type RpcOutput } from "@getpaseo/plugin";
import { useEffect, useSyncExternalStore } from "react";
import type {
  PluginAgentCommandContext,
  PluginButtonBehavior,
  PluginButtonIconProps,
  PluginButtonMenuEntry,
  PluginButtonRegistration,
  PluginClientContext,
  PluginWorkspaceCommandContext,
  PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import { copyText, Icon, Modal, useToast, type ToastApi } from "@getpaseo/plugin/client/ui";
import { FactoryColdPillContent } from "./client/cold-panel.js";
import { CheckpointShort, checkpointShortSchema } from "./client/checkpoint-short.js";
import {
  initCheckpointDisplay,
  syncCheckpointDisplayFromSettings,
} from "./client/checkpoint-display.js";
import { FactoryPanel } from "./client/factory-panel.js";
import { createFactoryResultStores } from "./client/factory-store.js";
import { createFactorySteerFeed } from "./client/factory-workspace-state.js";
import { FactorySidebarItem } from "./client/factory-sidebar-item.js";
import { submitFactoryCommand } from "./client/factory-submit.js";
import { FactorySettings } from "./client/settings-factory.js";
import { ActivateSteer } from "./client/activate-steer.js";
import { ResetSteerForm } from "./client/steer-menu-content.js";
import {
  activationMenuBehavior,
  copyCurrentBrief,
  describeSteerMenu,
  handoverSteer,
  menuKeyFor,
  quotaConfirmationText,
  type resetSteer,
  transferStagedBrief,
  type AfterReset,
} from "./client/steer-menu.js";
import {
  attentionPillId,
  markSteerPillsDisconnected,
  steerAgentIds,
  steerRowsOf,
  syncSteerPills,
  teardownSteerPills,
  type SteerPillMap,
  type SteerPillRow,
} from "./client/steer-pill.js";
import { assertSteerContext } from "./shared/agent-guard.js";
import { attentionStatus } from "./shared/context-continuation.js";
import {
  factoryResume, factorySteerActivate, factorySteerBrief, factorySteers, factorySwitch, factorySwitchPreview,
} from "./shared/factory.js";

const SETTINGS_SCREEN_ID = "factory-settings";

function guardAgent(agent: PluginAgentCommandContext["agent"], what: string): void {
  assertSteerContext(agent, what);
}

function openFactory({ openPanel }: PluginWorkspaceCommandContext | PluginAgentCommandContext): void {
  openPanel("factory");
}

function buildSteerMenuBehavior(
  row: SteerPillRow,
  rows: SteerPillRow[],
  actions: {
    reportActivation: (row: SteerPillRow, result: RpcOutput<typeof factorySteerActivate>, toast?: ToastApi) => void;
    activate: (input: RpcInput<typeof factorySteerActivate>, toast?: ToastApi) => Promise<void>;
    handover: (source: SteerPillRow, target: { slot: string; agentId: string }, toast?: ToastApi) => Promise<void>;
    reset: (row: SteerPillRow) => void;
    copyBrief: (row: SteerPillRow, toast?: ToastApi) => Promise<void>;
    openFactory: (row: SteerPillRow) => void;
  },
): { behavior: PluginButtonBehavior; menuKey: string } {
  let menuToast: ToastApi | undefined;
  function CopyBriefIcon({ size, color }: PluginButtonIconProps) {
    const toast = useToast();
    // The host toast API remains available after the menu closes.
    useEffect(() => { menuToast = toast; }, [toast]);
    return <Icon name="Copy" size={size} color={color} />;
  }
  const descriptor = describeSteerMenu(row, rows);
  const items = descriptor.map((entry): PluginButtonMenuEntry => {
    if (entry.kind === "separator") return entry;
    const item = { kind: "item" as const, id: entry.id, title: entry.title, icon: entry.icon, disabled: entry.disabled };
    switch (entry.kind) {
      case "activate": {
        const condition = entry.quotaConfirmation;
        if (!condition) return { ...item, behavior: activationMenuBehavior(row, entry.activationEpoch, (input) => actions.activate(input, menuToast)) };
        return { ...item, behavior: { kind: "popover", Content: (props) => props.context === "agent" && (
          <ActivateSteer {...props} epoch={entry.activationEpoch} alternatives={entry.activationAlternatives}
            quota={{ condition, text: quotaConfirmationText(condition, row) }}
            onResult={(result, toast) => actions.reportActivation(row, result, toast)} />
        ) } };
      }
      case "handover": {
        const { target } = entry;
        return { ...item, behavior: { kind: "action", onPress: () => {
          if (!entry.disabled) return actions.handover(row, target, menuToast);
        } } };
      }
      case "reset":
        return { ...item, behavior: { kind: "action", onPress: () => actions.reset(row) } };
      case "copy-brief":
        return { ...item, icon: CopyBriefIcon,
          behavior: { kind: "action", onPress: () => actions.copyBrief(row, menuToast) } };
      case "open-factory":
        return { ...item, behavior: { kind: "action", onPress: () => actions.openFactory(row) } };
    }
  });
  return { behavior: { kind: "menu", items }, menuKey: menuKeyFor(descriptor) };
}

export default function contribute(client: PluginClientContext) {
  const panelSteers = createFactorySteerFeed();
  const workspaceResults = createFactoryResultStores();
  let resetRequest: Pick<SteerPillRow, "agentId" | "workspaceId"> | null = null;
  const resetListeners = new Set<() => void>();

  function setResetRequest(request: typeof resetRequest) {
    resetRequest = request;
    for (const listener of resetListeners) listener();
  }

  function getResetRequest() {
    return resetRequest;
  }

  function subscribeToReset(listener: () => void) {
    resetListeners.add(listener);
    return () => { resetListeners.delete(listener); };
  }

  function reportSteerResult(
    { workspaceId, agentId }: Pick<SteerPillRow, "workspaceId" | "agentId">,
    detail: string,
    notice?: "error" | "warning",
    toast?: ToastApi,
    message = detail,
  ) {
    workspaceResults(workspaceId).setResult({ kind: "info", at: new Date().toISOString(), text: detail });
    if (!notice) return;
    if (toast) toast.show(message, { variant: notice });
    else client.openPanel("factory", { workspaceId, agentId });
  }

  async function briefResult(workspaceId: string, result: {
    epoch: number;
    delivered: boolean;
    stageId?: string;
    stagedTo?: string | null;
    deliveryError?: unknown;
    stagingError?: unknown;
    resetStatusError?: unknown;
  }, afterReset: AfterReset): Promise<{ detail: string; failed: boolean }> {
    const warning = result.resetStatusError;
    const feedback = (detail: string) => ({ detail: [detail, warning].filter(Boolean).join(" "), failed: Boolean(warning) });
    const error = result.deliveryError ?? result.stagingError;
    if (result.delivered && !error) return feedback("The continuation brief was sent.");
    const { stageId, stagedTo } = result;
    if (!stageId || !stagedTo) return { detail: String(error ?? warning ?? ""), failed: Boolean(error ?? warning) };
    const staged = "Review the staged brief in Factory.";
    if (error) return { detail: `${error} ${staged}`, failed: true };
    if (afterReset !== "composer") return feedback(staged);
    const composer = () => client.composers({ agentId: stagedTo })[0];
    if (!composer()) return feedback(staged);
    try {
      const claimId = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36)}`;
      await transferStagedBrief((input) => client.rpc(factorySteerBrief, input),
        { workspaceId, agentId: stagedTo, stageId, epoch: result.epoch }, composer, { claimId, placed: false }, true);
      void composer()?.focus().catch(() => {});
      return feedback("The continuation brief was placed in the destination composer.");
    } catch (thrown) {
      return { detail: `${thrown instanceof Error ? thrown.message : String(thrown)} ${staged}`, failed: true };
    }
  }

  async function reportReset(
    source: Pick<SteerPillRow, "workspaceId" | "agentId">,
    { result, afterReset }: Awaited<ReturnType<typeof resetSteer>>,
    toast?: ToastApi,
  ) {
    if (result.idempotent) return;
    const brief = await briefResult(source.workspaceId, result, afterReset);
    const destination = typeof result.to === "string" && result.to ? { ...source, agentId: result.to } : source;
    const message = result.refreshMode === "noop" ? "This standby steer is already empty." : "Steer reset.";
    reportSteerResult(destination, [message, brief.detail].filter(Boolean).join(" "),
      brief.failed ? "error" : !result.delivered && result.stageId ? "warning" : undefined, toast, brief.detail);
  }

  function reportActivation(
    source: Pick<SteerPillRow, "workspaceId" | "agentId">,
    result: RpcOutput<typeof factorySteerActivate>,
    toast?: ToastApi,
  ) {
    reportSteerResult(source, result.detail, result.status === "blocked" ? "error" :
      result.status === "pending" ? "warning" : undefined, toast);
  }

  const steerActions = {
    reportActivation,
    async activate(input: RpcInput<typeof factorySteerActivate>, toast?: ToastApi) {
      try {
        const result = await client.rpc(factorySteerActivate, input);
        reportActivation(input, result, toast);
      } catch (thrown) {
        reportSteerResult(input, thrown instanceof Error ? thrown.message : String(thrown), "error", toast);
      }
    },
    async handover(source: SteerPillRow, target: { slot: string; agentId: string }, toast?: ToastApi) {
      try {
        const result = await handoverSteer(source, target,
          (input) => client.rpc(factorySwitchPreview, input), (input) => client.rpc(factorySwitch, input));
        if (!result.applied) throw new Error(String(result.deliveryError ?? "Factory could not confirm the handover."));
        const brief = await briefResult(source.workspaceId, result, "wait");
        const detail = result.workerHandoverPending ? "Worker transfer is pending."
          : result.deliveryPending ? "The brief is queued pending context renewal."
          : result.deliveryBlocked ? String(result.deliveryError ?? "Continuation is blocked. Review recovery in Factory.")
            : brief.detail;
        const notice = result.deliveryBlocked || brief.failed ? "error"
          : result.workerHandoverPending || result.deliveryPending || (!result.delivered && result.stageId) ? "warning" : undefined;
        reportSteerResult(source, [`Steer ${result.to} is now active (epoch ${result.epoch}).`, detail].filter(Boolean).join(" "),
          notice, toast, detail);
      } catch (thrown) {
        reportSteerResult(source, thrown instanceof Error ? thrown.message : String(thrown), "error", toast);
      }
    },
    reset({ workspaceId, agentId }: SteerPillRow) {
      client.openPanel("factory", { workspaceId, agentId });
      setResetRequest({ workspaceId, agentId });
    },
    async copyBrief(row: SteerPillRow, toast?: ToastApi) {
      try {
        await copyCurrentBrief(row, (input) => client.rpc(factoryResume, input), copyText);
        reportSteerResult(row, "Brief copied.");
      } catch (thrown) {
        reportSteerResult(row, thrown instanceof Error ? thrown.message : String(thrown), "error", toast);
      }
    },
    openFactory({ workspaceId, agentId }: SteerPillRow) {
      client.openPanel("factory", { workspaceId, agentId });
    },
  };

  const openSettings = () => client.openSettings(SETTINGS_SCREEN_ID);

  function FactoryWorkspacePanel(props: PluginWorkspacePanelProps) {
    const request = useSyncExternalStore(subscribeToReset, getResetRequest, getResetRequest);
    const close = () => {
      if (getResetRequest() === request) setResetRequest(null);
    };
    return (
      <>
        <FactoryPanel key={props.workspaceId} {...props} steerFeed={panelSteers}
          results={workspaceResults(props.workspaceId)} composers={client.composers} openSettings={openSettings} />
        {request?.workspaceId === props.workspaceId ? (
          <Modal open title="Reset Steer" onOpenChange={(open) => { if (!open) close(); }}>
            <Modal.Content>
              <ResetSteerForm key={request.agentId} {...request} host={props.host} theme={props.theme}
                close={close} feed={panelSteers} onReset={reportReset} />
            </Modal.Content>
          </Modal>
        ) : null}
      </>
    );
  }

  client.addWorkspacePanel({
    id: "factory",
    title: "Factory",
    icon: "Factory",
    locations: ["workspace", "explorer"],
    minWidth: 520,
    Component: FactoryWorkspacePanel,
  });
  client.addSlashCommand({
    name: "factory",
    description: "Hand work between steers, check status, set up projects (try: /factory help)",
    argumentHint: "help | status | switch --to B | resume | plan …",
    context: "agent",
    async onSubmit({ args, agent, workspace, rpc, openPanel }) {
      guardAgent(agent, "/factory");
      // Errors propagate and appear as an error toast; that is the only toast
      // path in onSubmit.
      const results = workspaceResults(workspace.id);
      const showResult = await submitFactoryCommand(args, {
        rpc,
        workspaceId: workspace.id,
        agentId: agent.id,
        setFactoryResult: results.setResult,
      });
      if (showResult) openPanel("factory");
    },
  });
  const attentionPills = new Map<string, PluginButtonRegistration>();
  const steerPills: SteerPillMap = new Map();
  // Paseo re-subscribes after a reconnect. Steer pills stay Unknown until
  // the single feed delivers a fresh snapshot.
  const steerFeed = client.subscribe(
    factorySteers,
    {},
    (event) => {
      const steers = steerRowsOf(event);
      const steerIds = steerAgentIds(steers);
      const attention = (event.attention ?? []).filter((row) => !steerIds.has(row.agentId));
      panelSteers.update(steers, attention);
      syncSteerPills(client, steerPills, steers, (row, allRows) =>
        buildSteerMenuBehavior(row, allRows, steerActions));
      const seen = new Set<string>();
      for (const row of attention) {
        seen.add(row.agentId);
        const title = attentionStatus(row);
        const icon = row.reason !== "cold" ? "RotateCcw" : "Snowflake";
        const known = attentionPills.get(row.agentId);
        if (known) {
          try {
            known.update({ title, icon });
          } catch {
            // The composer went away; the next event re-adds the pill.
            attentionPills.delete(row.agentId);
          }
          continue;
        }
        try {
          attentionPills.set(
            row.agentId,
            client.addComposerPill({
              id: attentionPillId(row.agentId),
              workspaceId: row.workspaceId,
              agentId: row.agentId,
              button: {
                title,
                icon,
                behavior: {
                  kind: "popover",
                  Content: (props) => <FactoryColdPillContent {...props} feed={panelSteers} />,
                },
              },
            }),
          );
        } catch {
          // The agent or composer is gone; skip it until the next event.
        }
      }
      for (const [id, pill] of attentionPills) {
        if (seen.has(id)) continue;
        try {
          pill.remove();
        } catch {
          // Already gone.
        }
        attentionPills.delete(id);
      }
    },
    { onClosed: () => {
      panelSteers.disconnect();
      markSteerPillsDisconnected(steerPills);
    } },
  );
  client.addCommandCenterItem({
    id: "factory-open-panel",
    title: "Factory: open panel",
    icon: "Factory",
    keywords: ["steer", "panel", "status", "checkpoint", "plan", "switch"],
    context: "workspace",
    onSelect: openFactory,
  });
  client.addSettingsScreen({
    id: SETTINGS_SCREEN_ID,
    title: "Workspace Factory",
    icon: "Factory",
    Component: FactorySettings,
  });
  // Synchronous and unconditional: Paseo lists the entry in its own
  // sidebar settings, where the user shows or hides it.
  client.addSidebarHeaderItem({
    id: "factory",
    title: "Workspace Factory",
    Component: (props) => (
      <FactorySidebarItem {...props} openSettings={openSettings} />
    ),
  });
  client.addTimelineRenderer({
    kind: "factory-checkpoint",
    version: 1,
    schema: checkpointShortSchema,
    Component: CheckpointShort,
  });
  const stopCheckpointDisplay = initCheckpointDisplay(client);
  void syncCheckpointDisplayFromSettings();
  return () => {
    stopCheckpointDisplay();
    for (const pill of attentionPills.values()) {
      try {
        pill.remove();
      } catch {
        // Already gone.
      }
    }
    attentionPills.clear();
    setResetRequest(null);
    panelSteers.disconnect();
    void steerFeed.release().catch(() => {});
    teardownSteerPills(steerPills);
  };
}
