// the privacy settings and how they map onto what the core already holds. who may see us online and
// whether strangers may send friend requests are answers the person gives once, synced to their
// other devices; reachability is how open this one device is, set on the device and never synced.

import type { PeerKey } from "../../../identity/index.js";
import type { RelayPolicy } from "../../../relay/ports.js";
import type { SocialPolicy } from "../../../social/policy/types.js";
import type { PresenceAudience } from "../../../social/profile/presence.js";
import type { Reachability } from "../../../social/profile/reachability.js";

/** whether strangers may send friend requests; `not_allowed` drops them without a reply. */
export type RequestsAnswer = "allowed" | "not_allowed";
export type KnocksAnswer = "friends" | "anyone" | "off";

export interface SettingValues {
  /** who may see this person online (synced). */
  readonly presence: PresenceAudience;
  /** whether strangers may send friend requests (synced). */
  readonly requests: RequestsAnswer;
  readonly knocks: KnocksAnswer;
  /** who may open a connection to this device (this device only). */
  readonly reachability: Reachability;
}

export type SettingName = keyof SettingValues;
export type SettingsPatch = Partial<SettingValues>;
/** an answer the app fixes, with the reason the person sees. */
export interface SettingLock<T> { readonly value: T; readonly reason: string }
export type SettingLocks = { readonly [K in SettingName]?: SettingLock<SettingValues[K]> };

/** the settings in effect, and which of them the app has locked. */
export interface PeerSettings extends Omit<SettingValues, "knocks"> {
  /** absent on older bridges. */
  readonly knocks?: KnocksAnswer;
  readonly locks: SettingLocks;
}

export type RelayUse = "use" | "off";
export interface RelayConnections {
  readonly relays: readonly { readonly key: PeerKey; readonly policy: RelayUse }[];
  readonly holding: RelayPolicy;
}

/** what the synced peer_settings record holds for these answers; optional answers are absent until set. */
export interface SyncedSettings {
  readonly audience: PresenceAudience;
  readonly requests?: RequestsAnswer;
  readonly knocks?: KnocksAnswer;
}

/** the answers with the app's locks over them. */
export function lockedValue<K extends SettingName>(
  name: K, value: SettingValues[K], locks: SettingLocks | undefined,
): SettingValues[K] {
  const lock = locks?.[name] as SettingLock<SettingValues[K]> | undefined;
  return lock === undefined ? value : lock.value;
}

/** the stored social policy with the request answer written into it. */
export function projectPolicy(policy: SocialPolicy, requests: RequestsAnswer): SocialPolicy {
  const requestMode = requests === "allowed" ? "everyone" : "nobody";
  return policy.requestMode === requestMode ? policy : { ...policy, requestMode };
}

/** the request answer the stored social policy already gives, for a person who has not answered. */
export function policyAnswer(policy: SocialPolicy): RequestsAnswer {
  return policy.requestMode === "everyone" ? "allowed" : "not_allowed";
}
