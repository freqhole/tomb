import type { LocalPeer } from "./api.js";
import {
  assemblePeer,
  createPeerFromLink,
  type PeerFromLinkOptions,
  type PeerOptions,
} from "./assemble.js";
import { IMPLEMENTED_CAPABILITIES } from "./capabilities.js";

export type { DeviceAppearance } from "../devices/schema.js";
export type {
  LimitReached, LocalPeer, OwnProfile, Peer, PeerCapability, PeerDeviceLink, PeerDevices, PeerFinding, PeerLinkOffer, PeerProfile, PeerResult,
  PeerAccessSnapshot, PeerSettingsApi, PeerSnapshot, PresenceAudience, ProfilePatch, ProfileUpdateError, Reachability,
  SocialLimitCounts, SocialLimits,
} from "./api.js";
export type { PeerStorage, StorageKind, StorageReport } from "./api.js";
export type { AppRegistration, AppResult, PeerApps } from "./apps.js";
export type { AppConsent, ScopedPeer, ScopedResult } from "./apps.js";
export type { AppData, AppDataListener, AppDataPeer, AppSend, AppSubscription } from "./apps.js";
export { APP_DATA_MAX_BYTES, APP_DATA_PER_SENDER_PER_MINUTE, APP_DATA_SUBSCRIBERS_PER_APP } from "./apps.js";
export type { PeerAccess, KnockFailure, KnockResult } from "./access.js";
export type { PeerInvites, InviteInput, InviteResult } from "./invites.js";
export { PeerAdminError } from "./admin.js";
export type {
  AdminFailureReason, AdminInvite, AdminInviteOptions, AdminInvitePayload, AdminMember, AdminMemberListOptions, AdminRequest, AdminRequestDecision,
  AdminRequestExpiry, AdminRequestFilter, AdminRequestOutcome, AdminRequestTrust, AdminResource, GrantableAdminRole, LocalAdminAuthority,
  LocalAdminSession, PeerAdmin,
} from "./admin.js";
export type { KnocksAnswer } from "./core/settings/rules.js";
export type {
  CarrierReceipt, ChatCarrierEnvelope, Ciphertext, CiphertextCarrier, OpenedChat, PeerChatOptions, SealPort,
} from "./chat.js";
export type { PeerShares, ShareCounts, ShareDraft, ShareFailure, ShareFilter, ShareSendResult } from "./shares.js";
export {
  backupCatalogKey, type BackupEnabled, type BackupReason, type BackupReasonCode, type BackupRestored, type BackupResult,
  type BackupDatasetUsage, type BackupHubUsage, type BackupState, type BackupStatus, type BackupUsage, type PeerBackup,
  type PrfUnavailable, type BackupExportSummary, type BackupFile, type BackupImported, type BackupScope, type RecoveryCodeState,
} from "./backup.js";
export type {
  InboxCounts, InboxEntry, InboxEntryState, InboxFilter, InboxKind, InboxListOptions, InboxListSource, InboxMessage,
  InboxResult, Notification, NotificationContext, NotificationFilter, NotificationPolicy, NotificationSink, PeerEvent, PeerInbox, PeerNotifications,
} from "../inbox/read-model/contracts.js";
export type { GroupResult, PeerGroups, PeerGroupsSnapshot } from "./groups.js";
export type {
  OutboxChanged, OutboxCounts, OutboxDelivery, OutboxDraft, OutboxFailure, OutboxFilter, OutboxItem,
  OutboxKind, OutboxPage, OutboxResult, PeerOutbox,
} from "./outbox.js";
export type { LinkApprovalGate } from "../devices/link/existing.js";
export type { DeviceNotice, DeviceSnapshot } from "../panel/view-models/devices.js";
export type { DevicePlatform } from "../sync/records.js";
export type { ProfileStatus } from "../social/profile/profile.js";
export type { LinkOfferOptions } from "./core/devices/link.js";
export type { PeerOptions };
export type { PeerFromLinkOptions };
export { createPeerFromLink };
export type { AvatarStore } from "../avatar/ports.js";
export { createIndexedDbAvatarStore } from "../avatar/idb.js";
export { createMemoryAvatarStore } from "../avatar/memory.js";
export { IMPLEMENTED_CAPABILITIES };
export { peerCoreSnapshot as createPeerSocialSnapshot } from "./core/ids.js";
export { randomIds, systemClock } from "./clock.js";
export { createLinkHost, LinkHostError } from "./link-host.js";
export type { LinkHost, LinkHostOptions, LinkHostResult } from "./link-host.js";
export { createRemotePeer } from "./remote.js";
export type { BridgeEvent, BridgeReply, BridgeRequest, Channel, RemotePeer } from "./remote.js";
export { createRemoteBootstrap, type RemoteBootstrap } from "./bootstrap/remote.js";
export { openWebBootstrap } from "./bootstrap/web.js";
export type {
  MiddenNodeFactory,
  MiddenNodeLike,
  WebBootstrapOptions,
  WebBootstrapPorts,
  WebBootstrapStores,
} from "./bootstrap/web.js";

export function createPeer(options: PeerOptions): LocalPeer {
  return assemblePeer(options).peer;
}
