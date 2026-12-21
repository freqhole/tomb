import type { HxInboxPanelProps, InboxAppCardAction, InboxAppCardProps } from "@freqhole/haruspex/solid/ui";

const actionStrings: Record<InboxAppCardAction, string> = {
  accept: "accept",
  decline: "decline",
  dismiss: "dismiss",
};

export const translateActions = (key: InboxAppCardAction) => actionStrings[key];

type AppPreview = Omit<InboxAppCardProps, "class" | "onAction" | "translate">;

export const musicShare: AppPreview = {
  id: "music-share",
  app: "music",
  title: "late night tapes",
  detail: "sluggo shared a playlist with nancy.",
  actions: ["accept", "decline", "dismiss"],
};

export const canvasInvitation: AppPreview = {
  id: "canvas-invitation",
  app: "canvas",
  title: "tape swap poster",
  detail: "aunt fritzi invited nancy to collaborate.",
  actions: ["accept", "decline"],
};

export const opaqueItem: AppPreview = {
  id: "flyer",
  app: "unknown app",
  title: "an invitation from another app",
  detail: "this version cannot open its contents.",
  actions: ["accept", "decline", "dismiss"],
};

export const mixedInbox: HxInboxPanelProps["input"] = {
  shares: [
    { id: "mix", rev: 1, kind: "share", title: "a mix from sluggo", subtitle: "tape swap radio", safe: true, action: "open" },
    { id: "flyer", rev: 1, kind: "flyer-invite", title: "an invitation from another app", subtitle: "this version cannot open it", safe: false },
  ],
};
