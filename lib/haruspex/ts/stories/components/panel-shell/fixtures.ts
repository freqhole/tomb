import type { PanelPopoverTabOption, PanelToolbarTranslate } from "@freqhole/haruspex/solid/ui";

const toolbarCopy = {
  requests: "friend requests",
  "requests-count": "waiting",
  profile: "your profile",
} satisfies Record<Parameters<PanelToolbarTranslate>[0], string>;

export const translatePanelToolbar: PanelToolbarTranslate = key => toolbarCopy[key];

export const panelTabs = [
  { id: "friends", label: "friends", count: 7 },
  { id: "requests", label: "requests", count: 2 },
  { id: "profile", label: "profile" },
  { id: "settings", label: "settings" },
] satisfies readonly PanelPopoverTabOption[];
