/** virtual lists focus the item; forward activation to its row trigger. */
export function activateRow(event: KeyboardEvent) {
  const row = event.target as HTMLElement;
  if (!row.hasAttribute("data-index")) return;
  const trigger = row.querySelector<HTMLButtonElement>("[data-row-trigger]") ?? row.querySelector<HTMLButtonElement>("button");
  if (trigger?.getAttribute("aria-haspopup") === "menu" &&
    (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10"))) {
    event.preventDefault();
    trigger.dispatchEvent(new KeyboardEvent("keydown", {
      key: event.key, shiftKey: event.shiftKey, repeat: event.repeat, bubbles: true, cancelable: true,
    }));
    return;
  }
  if (event.key !== "Enter" && event.key !== " ") return;
  event.preventDefault();
  trigger?.click();
}
