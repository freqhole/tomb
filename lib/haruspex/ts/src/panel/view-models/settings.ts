import type { Reachability } from "../../peer/api.js";

export interface ReachabilityView {
  value: Reachability;
  relayCount: number;
}

export interface RelaySettingsView {
  holdsForFriends: boolean; // needs: peer.relayPolicy
  caps: { items: number; perPeer: number; bytes: number; days: number }; // needs: peer.relayPolicy
  relays: readonly { id: string; label: string; status: "online" | "offline" | "unknown" }[]; // needs: peer.relayList
}
