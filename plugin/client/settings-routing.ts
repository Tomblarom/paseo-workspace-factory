import { profilePriority, type FactorySettingsValues, type ProfilePriority, type ProfileRef } from "../shared/settings-validate.js";
import type { SettingsEdit } from "./settings-edit.js";

type PriorityAction = "add" | "up" | "down" | "remove" | { replaceWith: string };

export function editPriority(key: ProfilePriority, ref: ProfileRef, action: PriorityAction): SettingsEdit<FactorySettingsValues> {
  return (current) => {
    const order = [...profilePriority(current, key)];
    const from = order.findIndex((entry) => JSON.stringify(entry) === JSON.stringify(ref));
    if (action === "add") {
      if (from >= 0) return current;
      order.push(ref);
    } else if (typeof action === "object") {
      if (from < 0) return "This profile was removed from the priority list.";
      if (order.some((entry) => "id" in entry && entry.id === action.replaceWith)) {
        return "That profile is already in the priority list.";
      }
      order[from] = { id: action.replaceWith };
    } else {
      if (from < 0) return "This profile was removed from the priority list.";
      const to = from + (action === "up" ? -1 : 1);
      if (action !== "remove" && (to < 0 || to >= order.length)) return current;
      order.splice(from, 1);
      if (action !== "remove") order.splice(to, 0, ref);
    }
    return { ...current, agentProfilePriority: { ...current.agentProfilePriority, [key]: order } };
  };
}
