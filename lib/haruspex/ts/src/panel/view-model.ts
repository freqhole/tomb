import type { InboxItem } from "../inbox/model.js";

export type PanelTab = "friends" | "requests" | "knocks" | "shares" | "profile";

export interface PanelCard {
  id: string;
  title: string;
  subtitle?: string;
  kind: string;
  safe: boolean;
  action?: "accept" | "decline" | "dismiss" | "open";
  rev?: number;
}

export interface PanelViewModel {
  tab: PanelTab;
  cards: PanelCard[];
  emptyText: string;
}

export interface InboxPanelInput {
  friends?: readonly PanelCard[];
  requests?: readonly PanelCard[];
  knocks?: readonly PanelCard[];
  shares?: readonly PanelCard[];
  profile?: readonly PanelCard[];
}

export function createPanelViewModel(
  tab: PanelTab,
  input: InboxPanelInput,
): PanelViewModel {
  const cards = tab === "friends" ? input.friends ?? []
    : tab === "requests" ? input.requests ?? []
      : tab === "knocks" ? input.knocks ?? []
        : tab === "shares" ? input.shares ?? []
          : input.profile ?? [];
  return {
    tab,
    cards: cards.map(card => ({ ...card, safe: card.safe !== false })),
    emptyText: `no ${tab}`,
  };
}

export function unknownKindSummary(kind: string, title: string): PanelCard {
  return { id: kind, title, kind, safe: false };
}

const kindTabs = new Map<string, PanelTab>([
  ["friend-request", "requests"],
  ["friend-outcome", "requests"],
  ["device-link", "requests"],
  ["knock", "knocks"],
  ["knock-outcome", "knocks"],
  ["share", "shares"],
  ["group-invite", "shares"],
]);

export function isKnownInboxKind(kind: string): boolean {
  return kindTabs.has(kind);
}

export function projectInboxItems(items: readonly InboxItem[], now: number): InboxPanelInput {
  const result: { requests: PanelCard[]; knocks: PanelCard[]; shares: PanelCard[] } = {
    requests: [], knocks: [], shares: [],
  };
  if (!Number.isSafeInteger(now) || now < 0) return result;
  for (const item of items) {
    if (item.deleted_at !== null ||
        (item.expiresAt !== Number.MAX_SAFE_INTEGER && item.expiresAt <= now)) continue;
    const tab = kindTabs.get(item.kind);
    const card: PanelCard = {
      id: item.id,
      rev: item.rev,
      title: item.summary.title,
      subtitle: item.summary.subtitle,
      kind: item.kind,
      safe: tab !== undefined && item.actions.includes("open"),
    };
    if (card.safe) card.action = "open";
    (tab === "requests" ? result.requests : tab === "knocks" ? result.knocks : result.shares).push(card);
  }
  return result;
}
