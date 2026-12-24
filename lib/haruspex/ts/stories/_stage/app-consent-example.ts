import { createSignal } from "solid-js";
import type { ConnectedAppView, ConsentRequestView } from "@freqhole/haruspex/solid/ui";

export const appConsentRequest: ConsentRequestView = {
  id: "record-club-player", app: "record club player", reason: "show your saved records and let you update the list from the player.",
  read: ["saved records"], write: ["saved records"], expires: "2026-12-25", status: "pending",
};

const freqholeIcon = "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAzMiAzMiI+PHJlY3Qgd2lkdGg9IjMyIiBoZWlnaHQ9IjMyIiByeD0iOCIgZmlsbD0iIzdjM2FlZCIvPjxjaXJjbGUgY3g9IjE2IiBjeT0iMTYiIHI9IjciIGZpbGw9IiNmZmYiLz48Y2lyY2xlIGN4PSIxNiIgY3k9IjE2IiByPSIyIiBmaWxsPSIjN2MzYWVkIi8+PC9zdmc+";

// icon and description are story-only until app registrations carry them (a follow-up).
export const connectedApps: readonly ConnectedAppView[] = [
  { id: "freqhole", app: "freqhole", icon: freqholeIcon, description: "your music library: songs, albums and shared playlists.", read: ["profile", "friends"], write: ["music shares"], expires: "never" },
  { id: "skein", app: "skein", description: "group chat threads for your friends and groups.", read: ["profile", "groups"], write: ["messages"], expires: "never" },
  { id: "record-shelf", app: "record shelf", read: ["saved records"], write: [], expires: "2027-01-15" },
];

export function createAppConsentExample(
  request: () => ConsentRequestView,
  initial: readonly ConnectedAppView[],
  onDecision: (decision: "granted" | "read-only" | "declined") => void,
  onRevoke: (id: string) => void,
) {
  const [status, setStatus] = createSignal<ConsentRequestView["status"]>();
  const [apps, setApps] = createSignal(initial);
  return {
    request: () => ({ ...request(), status: status() ?? request().status }),
    apps,
    decide(decision: "granted" | "read-only" | "declined") {
      onDecision(decision);
      setStatus(decision);
      const current = request();
      if (decision !== "declined") setApps(list => [
        ...list.filter(app => app.id !== current.id),
        { ...current, write: decision === "read-only" ? [] : current.write },
      ]);
    },
    revoke(id: string) {
      onRevoke(id);
      setApps(list => list.filter(app => app.id !== id));
    },
  };
}
