import { createSignal } from "solid-js";
import type { ConnectedAppView, ConsentRequestView } from "@freqhole/haruspex/solid/ui";

export const appConsentRequest: ConsentRequestView = {
  id: "record-club-player", app: "record club player", reason: "show your saved records and let you update the list from the player.",
  read: ["saved records"], write: ["saved records"], expires: "dec 28, 2026", status: "pending",
};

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
