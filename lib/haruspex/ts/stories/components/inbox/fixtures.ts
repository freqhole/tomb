import type { HxInboxPanelProps, InboxAppCardProps, ShareItem } from "@freqhole/haruspex/solid/ui";

type AppPreview = Omit<InboxAppCardProps, "class" | "onAction">;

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

// app, unread and received date are story-only for now; dismissal stays in the story's own state.
export const shareItems: readonly ShareItem[] = [
  { ...mixedInbox.shares![0]!, app: "playlistz", unread: true, receivedAt: "2026-12-22T09:30:00Z" },
  { id: "poster", rev: 1, kind: "share", title: "tape swap poster", subtitle: "aunt fritzi shared a canvas", safe: true, action: "open", app: "canvas", receivedAt: "2026-12-20T18:00:00Z" },
  { id: "notes", rev: 3, kind: "share", title: "listening notes", subtitle: "rollo shared club notes", safe: true, action: "open", app: "playlistz", unread: true, receivedAt: "2026-12-21T21:15:00Z" },
  { ...mixedInbox.shares![1]!, receivedAt: "2026-12-19T12:00:00Z" },
];
