// the public peer api: what an app, a story or a test holds to use haruspex. types only, no logic.
// it sits over the peer core (which runs the engine) and speaks the panel view-models, so the same
// shapes drive the ui and the assertions. a command whose capability is not built yet answers
// `not_implemented` and names the capability; it never pretends to work.

import type { ExistingDeviceLink, LinkApprovalGate } from "../devices/link/existing.js";
import type { PeerKey } from "../identity/index.js";
import type { AddFriendViewModel, PersonView } from "../panel/view-models/add-friend.js";
import type { DeviceSnapshot } from "../panel/view-models/devices.js";
import type { FriendAction, FriendListViewModel } from "../panel/view-models/friend-list.js";
import type { FriendRequestAction, FriendRequestListViewModel } from "../panel/view-models/friend-requests.js";
import type { VersionNoticeViewModel } from "../panel/view-models/version-notice.js";
import type { LimitReached, SocialLimitCounts, SocialLimits } from "../social/core/limits.js";
import type { PresenceAudience } from "../social/profile/presence.js";
import type { Reachability } from "../social/profile/reachability.js";
import type { LinkOfferOptions, OpenLinkOffer } from "./core/devices/link.js";
import type { OwnProfile, ProfilePatch, ProfileUpdateError } from "./core/profile/rules.js";
import type {
  PeerSettings, RequestsAnswer, SettingLock, SettingLocks, SettingName, SettingsPatch, SettingValues,
} from "./core/settings/rules.js";
import type { PeerGroups, PeerGroupsSnapshot } from "./groups.js";
import type { Cancel } from "./ports.js";
import type { TraceFeed } from "./trace.js";

export type { OwnProfile, PresenceAudience, ProfilePatch, ProfileUpdateError, Reachability };
export type { LimitReached, SocialLimitCounts, SocialLimits };
export type {
  PeerSettings, RequestsAnswer, SettingLock, SettingLocks, SettingName, SettingsPatch, SettingValues,
};

/**
 * every `needs: peer.<name>` annotation in a view-model, component or story names one of these,
 * and every one of these is either in IMPLEMENTED_CAPABILITIES or annotated somewhere: a test
 * keeps the contract and the annotations in step. a capability that is annotated but not
 * implemented is a gap.
 */
export type PeerCapability =
  | "addFriend"
  | "respondToRequest"
  | "ignoreRequest"
  | "friendManagement"
  | "friendDirectory"
  | "friendTags"
  | "requestInbox"
  | "requestOutcomes"
  | "requestExpiry"
  | "resendRequest"
  | "retry"
  | "profileDisclosure"
  | "presence"
  | "lastSeen"
  | "introductions"
  | "relayMarker"
  | "relayPolicy"
  | "relayList"
  | "versionPolicy"
  | "settings"
  | "backupExport"
  | "connectionControl"
  | "destroyIdentity"
  | "setProfile"
  | "avatarBlob"
  | "sendMessage"
  | "reactions"
  | "chatDelivery"
  | "chatHistory"
  | "readMarkers"
  | "appConsent"
  | "accessRequests"
  | "groupAccess"
  | "groups"
  | "grantLifetime"
  | "extensionSupport"
  | "devices"
  | "deviceActivity"
  | "deviceSightings"
  | "deviceLink"
  | "deviceSync"
  | "deviceOps"
  | "devicePresence"
  | "deviceRename"
  | "securityKeys"
  | "keyRotation"
  | "emergencyRemoval"
  | "identityMove"
  | "sealedBackup"
  | "groupMembershipCredentials"
  | "groupDirectory"
  | "instanceTrust"
  | "connectedInstances";

export type PeerFailure =
  /** the command is understood but its capability is not built yet. */
  | { readonly ok: false; readonly reason: "not_implemented"; readonly capability: PeerCapability }
  /** the engine refused it (self, blocked, already a friend, no such request). */
  | { readonly ok: false; readonly reason: "refused"; readonly detail: string }
  | { readonly ok: false; readonly reason: "busy" | "bad_offer" | "expired" | "not_active" | "would_leave_no_devices"; readonly detail: string }
  /** something broke (store, transport); the state is unchanged or safely retryable. */
  | { readonly ok: false; readonly reason: "failed"; readonly detail: string }
  /** a profile change broke a profile rule; nothing was written. */
  | { readonly ok: false; readonly reason: "invalid_profile"; readonly error: ProfileUpdateError; readonly detail: string }
  /** the app has fixed this setting; `detail` carries the app's reason. nothing was written. */
  | { readonly ok: false; readonly reason: "locked"; readonly setting: SettingName; readonly detail: string }
  /** the command would grow a collection past its limit (`snapshot.limits`); nothing was written or sent. */
  | LimitReached;

export type PeerResult<T = void> =
  | ([T] extends [void] ? { readonly ok: true } : { readonly ok: true; readonly value: T })
  | PeerFailure;

export type PeerDeviceLink = Pick<ExistingDeviceLink, "state" | "words" | "subscribe" | "idle" | "confirm" | "cancel">;

export interface PeerLinkOffer extends Pick<OpenLinkOffer, "offer" | "text"> {
  readonly link: Pick<OpenLinkOffer["link"], keyof PeerDeviceLink>;
}

export interface PeerDevices {
  /** for a device that already knows which identity it wants to join. */
  openLinkOffer(options?: LinkOfferOptions): Promise<PeerResult<PeerLinkOffer>>;
  /** starts the ceremony; its handle reports the subsequent confirmation and outcome. */
  linkNewDevice(offerText: string, gate?: LinkApprovalGate): Promise<PeerResult<PeerDeviceLink>>;
  removeDevice(key: PeerKey): Promise<PeerResult>;
  /** restores a suspended key, not a permanently removed key. also used to undo a disputed removal. */
  restoreDevice(key: PeerKey): Promise<PeerResult>;
}

export interface PeerProfile {
  /** the own profile as stored, with every app namespace. */
  get(): Promise<OwnProfile>;
  /**
   * validates the change with the profile rules, stores it (name, bio, avatar, accent and status
   * sync to this identity's other devices) and sends the disclosed card to friends that are
   * reachable now. `status` sets the status line or, with null, clears it; the peer's clock clears
   * it by itself once its `clearAt` passes, also when that happened while the peer was closed.
   */
  update(patch: ProfilePatch): Promise<PeerResult>;
}

export interface PeerSettingsApi {
  /** the privacy settings in effect, and which of them the app has locked. */
  get(): Promise<PeerSettings>;
  /**
   * changes any of the settings. presence and the request answer sync to this identity's other
   * devices; reachability is this device's own and does not. a locked setting can only be set to
   * its locked value.
   */
  update(patch: SettingsPatch): Promise<PeerResult>;
}

export interface PeerSnapshot {
  /** who this peer is; its id is the peer key text. */
  readonly self: PersonView;
  /** transport state for this peer. a transport without status reports online once started. */
  readonly connection: "online" | "connecting" | "offline";
  readonly friends: FriendListViewModel;
  readonly requests: FriendRequestListViewModel;
  readonly groups: PeerGroupsSnapshot;
  /** blocked people, most recently blocked first. */
  readonly blocked: readonly PersonView[];
  /** who may see this peer online; changes take effect at the next heartbeat. */
  readonly presence: { readonly audience: PresenceAudience };
  readonly reachability: Reachability;
  /** the privacy settings in effect and the app's locks. */
  readonly settings: PeerSettings;
  /**
   * the limits in effect (the defaults with the app's `limits`, clamped to the policy bounds) and
   * how much of each is used; a command past one answers `limit_reached`.
   */
  readonly limits: { readonly effective: SocialLimits; readonly current: SocialLimitCounts };
  readonly devices: DeviceSnapshot;
  /** the state of this peer's add-friend attempt to each person it has asked, by person id. */
  readonly attempts: Readonly<Record<string, AddFriendViewModel>>;
  /** what was dropped, unsent or not understood since the peer opened; for logs and the gaps list. */
  readonly findings: readonly { readonly code: string; readonly detail: string }[];
  /**
   * by person id, the notice for each peer whose reported release the app's version policy marks
   * deprecated or too old; a peer that is simply another release has none.
   */
  readonly versionNotices: Readonly<Record<string, VersionNoticeViewModel>>;
}

/**
 * one identity per peer. on first run without an identity, open an offer with `createLinkHost`,
 * then use `createPeerFromLink` to wait for completion and hand intake over to the peer.
 */
export interface Peer {
  readonly key: PeerKey;
  /** reads the current state; cheap enough to call after every change. */
  snapshot(): Promise<PeerSnapshot>;
  /** runs `listener` after any state change, local or from the network, coalesced; returns a canceller. */
  subscribe(listener: () => void): Cancel;
  /** typed network events as they happen; for logs, tests and the network view. */
  trace: TraceFeed;
  readonly devices: PeerDevices;
  readonly profile: PeerProfile;
  readonly settings: PeerSettingsApi;
  readonly groups: PeerGroups;

  addFriend(to: PeerKey, introduction?: string): Promise<PeerResult>;
  respondToRequest(requestId: string, action: FriendRequestAction): Promise<PeerResult>;
  /**
   * "alias" sets the alias (`value` blank or absent clears it), "tag" and "untag" add and remove
   * the tag in `value`; "block" and "remove" take no value. alias and tags are local and never
   * sent, and only a person that is already a friend (or blocked) can be edited.
   */
  manageFriend(personId: string, action: FriendAction, value?: string): Promise<PeerResult>;
  unblock(personId: string): Promise<PeerResult>;
  /** who may see this peer online (friends by default); an unknown value reads as nobody. */
  setPresenceAudience(audience: PresenceAudience): Promise<PeerResult>;
  /** who may open a connection to this device; set per device and never synced. */
  setReachability(reachability: Reachability): Promise<PeerResult>;

  /** the capabilities this build can do; everything annotated in the view-models and not listed is a gap. */
  capabilities(): ReadonlySet<PeerCapability>;
  /** resolves when work started by timers or incoming streams has settled (tests and stories). */
  idle(): Promise<void>;
  /** closes and reopens on the same store, as an app does at launch. */
  restart(): Promise<void>;
  close(): Promise<void>;
}
