import type { PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { View } from "react-native";

/** Plain sidebar row: no warnings or status text; those live in the panels. */
export function FactorySidebarItem({ openSettings }: PluginSidebarItemProps & { openSettings: () => void }) {
  // Paseo 0.23 insets rows added with addSidebarItem by 8 px, but not custom header
  // items. Match the neighbouring plugin rows in the sidebar's Plugins group.
  return (
    <View style={{ paddingHorizontal: 8 }}>
      <SidebarRow icon="Factory" label="Workspace Factory" onPress={openSettings} />
    </View>
  );
}
