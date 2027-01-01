// the public peer api: what an app, a story or a test holds to use haruspex. types only, no logic.
// it sits over the peer core (which runs the engine) and speaks the panel view-models, so the same
// shapes drive the ui and the assertions. a command whose capability is not built yet answers
// `not_implemented` and names the capability; it never pretends to work.

import type { ExistingDeviceLink, LinkApprovalGate } from "../devices/link/existing.js";
import type { DeviceAppearance } from "../devices/schema.js";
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
import type { PeerChat, PeerChatSnapshot } from "./chat.js";
import type { PeerApps } from "./apps.js";
import type { OutboxCounts, OutboxKind, PeerOutbox } from "./outbox.js";
import type { Cancel, PeerFinding } from "./ports.js";
import type { TraceFeed } from "./trace.js";
import type { InboxCounts, PeerEvent, PeerInbox, PeerNotifications } from "../inbox/read-model/contracts.js";
import type { PeerShares, ShareCounts } from "./shares.js";
import type { PeerBackup } from "./backup.js";
import type { AppConsent, ScopedPeer } from "./apps.js";
import type { ConsentRequestView } from "../panel/view-models/consent.js";
import type { AppGrantRecord } from "../social/access/grant.js";
import type { PeerAccess } from "./access.js";
import type { PeerInvites } from "./invites.js";
import type { AppAccessStatus, JoinedApp } from "./joined-apps/schema.js";
import type { KnockRecord } from "../knock/types.js";
import type { AdminResource, PeerAdmin } from "./admin.js";
import type { BridgeSnapshot } from "./codegen/schema.js";

export type { OwnProfile, PresenceAudience, ProfilePatch, ProfileUpdateError, Reachability };
export type { PeerFinding };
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
  | "relayUse"
  | "relayDelivery"
  | "versionPolicy"
  | "settings"
  | "storage"
  | "backupExport"
  | "connectionControl"
  | "destroyIdentity"
  | "wipe"
  | "setProfile"
  | "avatarBlob"
  | "sendMessage"
  | "reactions"
  | "chatDelivery"
  | "chatHistory"
  | "readMarkers"
  | "appConsent"
  | "appGrants"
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
  | { readonly ok: false; readonly reason: "not_available"; readonly detail: string }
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

export type StorageKind = "profile" | "chat" | "apps" | "relay" | "backup" | "cache";

/**
 * the exact stored payload bytes of this peer's haruspex data in its selected local stores, per
 * kind; `totalBytes` is their sum. stored data, not disk size: database pages, indexes, the WAL,
 * other owners' rows and unattributed kinds are left out, and there is no capacity.
 */
export interface StorageReport {
  readonly totalBytes: number;
  readonly kinds: readonly { readonly kind: StorageKind; readonly bytes: number }[];
}

/** `peer.storage`: read-only; a store that cannot measure itself gives `not_available`, never a partial total. */
export interface PeerStorage {
  report(): Promise<PeerResult<StorageReport>>;
}

export type PeerDeviceLink = Pick<ExistingDeviceLink, "state" | "words" | "subscribe" | "idle" | "confirm" | "cancel">;

export interface PeerLinkOffer extends Pick<OpenLinkOffer, "offer" | "text"> {
  readonly link: Pick<OpenLinkOffer["link"], keyof PeerDeviceLink>;
}

export interface PeerDevices {
  /** for a device that already knows which identity it wants to join. */
  openLinkOffer(options?: LinkOfferOptions): Promise<PeerResult<PeerLinkOffer>>;
  /** starts the ceremony; its handle reports the subsequent confirmation and outcome. */
  linkNewDevice(offerText: string, gate?: LinkApprovalGate): Promise<PeerResult<PeerDeviceLink>>;
  removeDevice(key: string): Promise<PeerResult>;
  /** restores a suspended key, not a permanently removed key. also used to undo a disputed removal. */
  restoreDevice(key: string): Promise<PeerResult>;
  /**
   * privately names an active device of this identity; siblings learn it through device sync.
   * the label is 1 to 64 characters and is not trimmed; renaming to the current label is a no-op.
   */
  renameDevice(key: string, label: string): Promise<PeerResult>;
  /** saves a private label or icon, without changing signed device history. the app is stated by each device itself. */
  editDeviceAppearance(key: string, appearance: Omit<DeviceAppearance, "app">): Promise<PeerResult>;
  /**
   * removes this device, retracts its backup slot, tells its siblings, relays and friends within
   * `ERASE_WINDOW_MS`, closes the peer and calls the host's `wipe` once. refuses with no side
   * effects on the last active device. `progress` sees each recipient's outcome as it is known.
   */
  eraseDevice(progress?: (notice: EraseNotice) => void): Promise<PeerResult<EraseReport>>;
  /** revokes all devices, announces retirement, then wipes this device only. */
  destroyIdentity(progress?: (notice: EraseNotice) => void): Promise<PeerResult<EraseReport>>;
  /** wipes an already removed or retired device without announcing. */
  wipeLocal(): Promise<PeerResult<EraseReport>>;
}

export type EraseRecipient = "device" | "relay" | "friend";
/** `sent` means the frame left this device; device-ops carries no acknowledgement. */
export type EraseOutcome = "sent" | "unreachable" | "timed_out" | "failed";

export interface EraseNotice {
  readonly peer: PeerKey;
  readonly to: EraseRecipient;
  readonly outcome: EraseOutcome;
}

export interface EraseReport {
  readonly notified: readonly EraseNotice[];
  /** one entry per hub asked to drop this device's backup slot: `retracted` or the backup reason code. */
  readonly backup: readonly { readonly hub: PeerKey; readonly outcome: string }[];
  /** false when the host's wipe failed; the device is removed either way. */
  readonly wiped: boolean;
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
  update(patch: Omit<SettingsPatch, "knocks">): Promise<PeerResult>;
}

export interface PeerSnapshot {
  /** who this peer is; its id is the peer key text. */
  readonly self: PersonView;
  /** transport state for this peer. a transport without status reports online once started. */
  readonly connection: "online" | "connecting" | "offline";
  readonly friends: FriendListViewModel;
  /** discoverable apps advertised by current friends; each map key is that app's authority. */
  readonly friendHostedApps?: NonNullable<BridgeSnapshot["friendHostedApps"]>;
  /** backing rows for the open and handled request views. */
  readonly requests: FriendRequestListViewModel;
  readonly groups: PeerGroupsSnapshot;
  /** chat threads, the most recent activity first, and the unread messages across them. */
  readonly chat: PeerChatSnapshot;
  /** present on local peers; older bridges do not report it. */
  readonly outbox?: OutboxCounts;
  readonly inbox?: InboxCounts;
  readonly shares?: ShareCounts;
  /** present on local peers and bridges that expose access. */
  readonly access?: PeerAccessSnapshot;
  /**
   * restored friends and joined apps still waiting for their own confirmation. they are not
   * in `friends` or `access.joinedApps` and grant nothing until confirmed; absent while none wait.
   */
  readonly waiting?: PeerWaitingSnapshot;
  /** apps attached to the active identity by the local host; absent when not reported. */
  readonly localAppHosts?: readonly string[];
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
  readonly findings: readonly PeerFinding[];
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
  readonly chat: PeerChat;
  readonly apps: PeerApps;
  readonly outbox?: PeerOutbox;
  readonly inbox?: PeerInbox;
  readonly shares?: PeerShares;
  readonly notifications?: PeerNotifications;
  subscribeEvents?(listener: (event: PeerEvent) => void): Cancel;
  registerOutboxKind?(kind: string, handler: OutboxKind): void;

  addFriend(to: string, introduction?: string): Promise<PeerResult>;
  /** ignore resolves the request without replying and suppresses later requests from its identity. */
  respondToRequest(requestId: string, action: FriendRequestAction): Promise<PeerResult>;
  /**
   * "alias" sets the alias (`value` blank or absent clears it), "tag" and "untag" add and remove
   * the tag in `value`; "block" takes no value. "remove" deletes the conversation on every device
   * of this identity unless `value` is "keep-chat", which keeps it with a line saying where the
   * friendship ended. alias and tags are local and never sent, and only a person that is already a
   * friend (or blocked) can be edited.
   */
  manageFriend(personId: string, action: FriendAction, value?: string): Promise<PeerResult>;
  unblock(personId: string): Promise<PeerResult>;
  /** who may see this peer online (friends by default); an unknown value reads as nobody. */
  setPresenceAudience(audience: PresenceAudience): Promise<PeerResult>;
  /** who may open a connection to this device; set per device and never synced. */
  setReachability(reachability: Reachability): Promise<PeerResult>;

  /** the capabilities this build can do; everything annotated in the view-models and not listed is a gap. */
  capabilities(): ReadonlySet<PeerCapability>;
  /** resolves when work started by timers, incoming streams or background app access checks has settled (tests and stories); reads never wait for those checks. */
  idle(): Promise<void>;
  /** closes and reopens on the same store, as an app does at launch. */
  restart(): Promise<void>;
  close(): Promise<void>;
}

/** a local peer owns the delivery engine; remote support follows the Rust implementation. */
export interface LocalPeer extends Peer {
  readonly invites: PeerInvites;
  /** with a held app authority, binds lazily to that exact endpoint; the host authorizes each operation. */
  admin(resource: AdminResource, authority?: string): Promise<PeerAdmin>;
  administeredResources(): Promise<AdminResource[]>;
  readonly access: PeerAccess & {
    /** checks this person's access at the exact authority; only confirmed no access clears a join. */
    checkAppAccess(authority: string, app: string): Promise<AppAccessStatus>;
    /** asks the exact online authority to revoke this member's grant; clears the join only on confirmation. */
    leaveApp(authority: string, app: string): Promise<PeerResult>;
    /** removes one local membership without changing the app registry or other authorities. */
    removeJoinedApp(authority: string, app: string): Promise<PeerResult>;
  };
  readonly apps: PeerApps & AppConsent;
  readonly settings: PeerSettingsApi & {
    /** the knock audience is synced to this identity's other devices. */
    update(patch: SettingsPatch): Promise<PeerResult>;
  };
  /** host-bound app identity; consent is checked for this id and the root peer stays host-only. */
  as(app: string): ScopedPeer;
  readonly inbox: PeerInbox;
  readonly shares: PeerShares;
  readonly backup: PeerBackup;
  readonly notifications: PeerNotifications;
  subscribeEvents(listener: (event: PeerEvent) => void): Cancel;
  readonly outbox: PeerOutbox;
  registerOutboxKind(kind: string, handler: OutboxKind): void;
  snapshot(): Promise<PeerSnapshot & {
    readonly outbox: OutboxCounts; readonly inbox: InboxCounts; readonly shares: ShareCounts;
    readonly access: PeerAccessSnapshot;
  }>;
}

export interface PeerAccessSnapshot {
  readonly knocksIn: readonly KnockRecord[];
  readonly knocksOut: readonly KnockRecord[];
  readonly consent: readonly ConsentRequestView[];
  readonly appGrants: readonly AppGrantRecord[];
  readonly joinedApps?: readonly JoinedApp[];
}

export interface PeerWaitingSnapshot {
  readonly friends: readonly PersonView[];
  readonly apps: readonly JoinedApp[];
}
