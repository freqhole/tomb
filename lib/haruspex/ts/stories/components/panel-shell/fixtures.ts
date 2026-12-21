import type { PanelPopoverTabOption } from "@freqhole/haruspex/solid/ui";

export const panelTabs = [
  { id: "friends", label: "friends", count: 7 },
  { id: "requests", label: "requests", count: 2 },
  { id: "profile", label: "profile" },
  { id: "settings", label: "settings" },
] satisfies readonly PanelPopoverTabOption[];
