import { createSignal } from "solid-js";
import type { AppConsentChoice, ConnectedAppView, ConsentRequestView } from "@freqhole/haruspex/solid/ui";
import { skeinIcon } from "../_data/apps/sample-apps";

export const appConsentRequest: Omit<ConsentRequestView, "relay"> = {
  id: "record-club-player", app: "record club player", reason: "show your saved records and let you update the list from the player.",
  read: ["saved records"], write: ["saved records"], expires: "2026-12-25", status: "pending",
};


// icon and description are story-only until app registrations carry them (a follow-up).
export const connectedApps: readonly ConnectedAppView[] = [
  { id: "freqhole", app: "freqhole", icon: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aXcAAAAASUVORK5CYII=", description: "your music library: songs, albums and shared playlists.", read: ["profile", "friends"], write: ["music shares"], expires: "never", relay: { key: "freqhole-relay", provides: true } },
  { id: "skein", app: "skein", icon: skeinIcon, description: "group chat threads for your friends and groups.", read: ["profile", "groups"], write: ["messages"], expires: "never", relay: { key: "skein-relay", provides: true }, relayUse: "off" },
  { id: "record-shelf", app: "record shelf", read: ["saved records"], write: [], expires: "2027-01-15" },
];

export function createAppConsentExample(
  request: () => ConsentRequestView,
  initial: readonly ConnectedAppView[],
  onDecision: (decision: "granted" | "read-only" | "declined", choice?: AppConsentChoice) => void,
  onRevoke: (id: string) => void,
  onRelayUse?: (id: string, use: "use" | "off") => void,
) {
  const [status, setStatus] = createSignal<ConsentRequestView["status"]>();
  const [apps, setApps] = createSignal(initial);
  return {
    request: () => ({ ...request(), status: status() ?? request().status }),
    apps,
    decide(decision: "granted" | "read-only" | "declined", choice?: AppConsentChoice) {
      onDecision(decision, choice);
      setStatus(decision);
      const { relay, ...current } = request();
      if (decision !== "declined") setApps(list => [
        ...list.filter(app => app.id !== current.id),
        { ...current, write: decision === "read-only" ? [] : current.write, ...relay ? { relay: { key: `${current.id}-relay`, provides: true }, relayUse: choice?.useRelay === false ? "off" : "use" } : {} },
      ]);
    },
    relayUse(id: string, use: "use" | "off") {
      onRelayUse?.(id, use);
      setApps(list => list.map(app => app.id === id ? { ...app, relayUse: use } : app));
    },
    revoke(id: string) {
      onRevoke(id);
      setApps(list => list.filter(app => app.id !== id));
    },
  };
}
