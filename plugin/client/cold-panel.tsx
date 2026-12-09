import { useAgent, type PluginButtonContentProps } from "@getpaseo/plugin/client";
import { useSyncExternalStore } from "react";
import { Text, View } from "react-native";
import { attentionStatus } from "../shared/context-continuation.js";
import { ColdActions } from "./cold-actions.js";
import type { FactorySteerFeed } from "./factory-workspace-state.js";

function WorkerAttention({ agentId, theme, layout, close, feed }: Extract<
  PluginButtonContentProps, { context: "agent" }
> & { feed: FactorySteerFeed }) {
  const { attention } = useSyncExternalStore(feed.subscribe, feed.getSnapshot, feed.getSnapshot);
  const row = attention.find((entry) => entry.agentId === agentId);
  const agent = useAgent(agentId, ({ status }) => ({ status }));
  if (!row) return null;
  return (
    <View style={{ padding: 8, gap: 6 }}>
      <Text style={{ color: theme.colors.foreground, fontSize: layout.compact ? 15 : 16 }}>
        {attentionStatus(row)}
      </Text>
      {row.reason === "limit" ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
          Wait until your usage limit resets.
        </Text>
      ) : null}
      <ColdActions agentId={agentId} hasHistory={row.hasHistory} theme={theme} close={close}
        running={agent?.status === "running" || agent?.status === "initializing"} />
    </View>
  );
}

export function FactoryColdPillContent(props: PluginButtonContentProps & { feed: FactorySteerFeed }) {
  return props.context === "agent" ? <WorkerAttention key={props.agentId} {...props} /> : null;
}
