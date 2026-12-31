/** What a confirmed reset does to the visible chat. */
export function resetEffect({ refreshMode, keepsMessages }: { refreshMode?: unknown; keepsMessages?: boolean }): string {
  if (refreshMode === "noop") return "This standby steer is already empty.";
  if (refreshMode !== "rewind") return "The steer starts fresh in a new tab. This chat moves to the archive.";
  return keepsMessages ? "The steer starts fresh in this tab. Your messages stay visible."
    : "The steer starts fresh in this tab. Its messages are removed.";
}
