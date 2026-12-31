import { parseFriendLink } from "../../../share/peer-addr.js";

const destinations = {
  "friend-link": ["friends", "add-friend"],
  "friend-request": ["inbox", "request"],
  "request-outcome": ["inbox", "entry"],
  "group-invite": ["inbox", "group-invite"],
  share: ["inbox", "share"],
  knock: ["inbox", "access-request"],
  "knock-outcome": ["inbox", "app"],
  "app-consent": ["inbox", "app-consent"],
  app: ["apps", "app"],
  conversation: ["conversations", "conversation"],
  "chat-message": ["conversations", "conversation"],
  // an admin event is about one app (someone joined it), so it opens that app; the target id is the app.
  "admin-event": ["inbox", "app"],
  // an app-added notice is informational; its target is the inbox row itself.
  "app-added": ["inbox", "entry"],
  security: ["settings", "security"],
  "device-link": ["settings", "device-link"],
  "request-failed": ["inbox", "outgoing"],
  system: ["inbox", "entry"],
} as const;

export interface SocialPanelTarget {
  kind: string;
  id: string;
}

export interface SocialPanelRoute {
  tab: string;
  screens?: readonly {
    screen: (typeof destinations)[keyof typeof destinations][1];
    id: string;
  }[];
}

/** resolve an inbox target to a route; app-defined and unknown kinds open their inbox entry. */
export function navigate(target: SocialPanelTarget): SocialPanelRoute {
  const [tab, screen] = Object.hasOwn(destinations, target.kind)
    ? destinations[target.kind as keyof typeof destinations] : destinations.system;
  return { tab, screens: [{ screen, id: target.id }] };
}

/** a friend link opens the composer; invite links belong to first run's invite review. */
export function openedFriendRoute(hash: string): SocialPanelRoute | undefined {
  const id = parseFriendLink(hash);
  if (id) return navigate({ kind: "friend-link", id });
}
