export {
  BrowseCapabilitySchema,
  CapabilitiesSchema,
  CORE_MESSAGE_TYPES,
  CoreMessageSchema,
  KINDS,
  getKindEntry,
  GossipDigestFriendRequestOutcomeSchema,
  GossipDigestPendingFriendRequestSchema,
  GossipDigestPendingKnockSchema,
  GossipDigestProfileEntrySchema,
  isCoreMessageType,
  WireKnockScopeSchema,
  WireKnockStatusSchema,
  WireRoleSchema,
} from "./messages.js";
export type {
  AclChangeMessage,
  BlobOfferMessage,
  BlobSeekMessage,
  BrowseCapability,
  Capabilities,
  CoreMessage,
  KindEntry,
  ErrorMessage,
  FriendAcceptAckMessage,
  FriendAcceptMessage,
  FriendRejectMessage,
  FriendRequestMessage,
  GossipDigestMessage,
  GossipDigestFriendRequestOutcome,
  GossipDigestPendingFriendRequest,
  GossipDigestPendingKnock,
  GossipDigestProfileEntry,
  HeartbeatMessage,
  HelloMessage,
  HelloOkMessage,
  IdentityUpdateMessage,
  KnockAckMessage,
  KnockOutcomeMessage,
  KnockRequestMessage,
  OfflineAnnouncementMessage,
  ProfileRequestMessage,
  ProfileResponseMessage,
  WireKnockScope,
  WireKnockStatus,
  WireRole,
} from "./messages.js";

export type { AppExtensionMessage, AppExtensionRegistry } from "./extensions.js";
export { createAppExtensionRegistry, isAppExtensionType } from "./extensions.js";

export type { DecodeOutcome, FriendzMessage } from "./codec.js";
export {
  decodeFriendzMessage,
  decodeFriendzMessageTolerant,
  decodeMessage,
  decodeMessageTolerant,
  encodeFriendzMessageToJson,
  encodeMessage,
  frameMessage,
  friendzMessageType,
  FrameReader,
} from "./codec.js";

export { MAX_V } from "./versions.js";
export type { CoreMessageType } from "./versions.js";
export {
  buildUnsupportedReply,
  describeUnsupported,
  dropUnsupportedDigestEntries,
  isRequestType,
  UnsupportedMessageError,
} from "./tolerant.js";
export type { UnsupportedMessage, UnsupportedReason } from "./tolerant.js";
export {
  HARUSPEX_FEATURES,
  negotiate,
  NO_FEATURES,
  peerRelays,
  RELAY_FEATURE,
} from "./features.js";
export type { Agreed, FeatureMap } from "./features.js";

export type {
  BiStreamLike,
  DroppedEntriesEvent,
  FriendzClient,
  FriendzClientOptions,
  MiddenNodeLike,
  UnsupportedCount,
  UnsupportedEvent,
} from "./client.js";
export {
  createFriendzClient,
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_HEARTBEAT_TIMEOUT_MS,
} from "./client.js";
