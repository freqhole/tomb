export type PanelTab = "friends" | "requests" | "knocks" | "shares" | "profile";

export interface PanelCard {
  id: string;
  title: string;
  subtitle?: string;
  kind: string;
  safe: boolean;
  action?: "accept" | "decline" | "dismiss" | "open";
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
