import type { PeerSettings, Reachability, SettingName, SettingValues } from "../../peer/api.js";

/** one privacy answer as a settings row shows it; `lockedBecause` is set when the app fixed it. */
export interface PrivacySettingView<K extends SettingName> {
  value: SettingValues[K];
  /** true when the answer follows the person to their other devices. */
  synced: boolean;
  lockedBecause?: string;
}

export type PrivacySettingsView = { [K in SettingName]: PrivacySettingView<K> };

const SYNCED: Record<SettingName, boolean> = { presence: true, requests: true, reachability: false };

export function privacySettingsView(settings: PeerSettings): PrivacySettingsView {
  const row = <K extends SettingName>(name: K): PrivacySettingView<K> => {
    const reason = settings.locks[name]?.reason;
    return { value: settings[name], synced: SYNCED[name], ...(reason === undefined ? {} : { lockedBecause: reason }) };
  };
  return { presence: row("presence"), requests: row("requests"), reachability: row("reachability") };
}

export interface ReachabilityView {
  value: Reachability;
  relayCount: number;
}

export interface RelaySettingsView {
  holdsForFriends: boolean; // needs: peer.relayPolicy
  caps: { items: number; perPeer: number; bytes: number; days: number }; // needs: peer.relayPolicy
  relays: readonly { id: string; label: string; status: "online" | "offline" | "unknown" }[]; // needs: peer.relayList
}
