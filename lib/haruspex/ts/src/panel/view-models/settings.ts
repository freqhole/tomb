import type { PeerSettings, Reachability, SettingName, SettingsPatch, SettingValues } from "../../peer/api.js";

/**
 * one privacy answer as a settings row or a first-run question shows it, bound to the peer:
 * `onChange` writes it, `lockedReason` is set when the app fixed it.
 */
export interface PrivacySettingView<K extends SettingName> {
  value: SettingValues[K];
  /** true when the answer follows the person to their other devices. */
  synced: boolean;
  lockedReason?: string;
  onChange: (value: SettingValues[K]) => void;
}

export type PrivacySettingsView = { [K in SettingName]: PrivacySettingView<K> };

const SYNCED: Record<SettingName, boolean> = { presence: true, requests: true, knocks: true, reachability: false };

/** the privacy answers from `snapshot.settings` (or `peer.settings.get()`), each written through `update`. */
export function privacySettingsView(settings: PeerSettings, update: (patch: SettingsPatch) => void): PrivacySettingsView {
  const values: SettingValues = { ...settings, knocks: settings.knocks ?? "friends" };
  const row = <K extends SettingName>(name: K): PrivacySettingView<K> => {
    const reason = settings.locks[name]?.reason;
    return {
      value: values[name], synced: SYNCED[name], ...(reason === undefined ? {} : { lockedReason: reason }),
      onChange: value => update({ [name]: value }),
    };
  };
  return { presence: row("presence"), requests: row("requests"), knocks: row("knocks"), reachability: row("reachability") };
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
