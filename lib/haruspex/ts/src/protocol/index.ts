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
  FriendRemoveMessage,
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

export type { DecodeOutcome, FriendzMessage, RegisteredFriendzMessage, RegistryDecodeOutcome } from "./codec.js";
export {
  decodeWithRegistry,
  decodeFriendzMessage,
  decodeFriendzMessageTolerant,
  decodeMessage,
  decodeMessageTolerant,
  decodeMessageWithRegistry,
  encodeFriendzMessageToJson,
  encodeWithRegistry,
  encodeMessage,
  encodeMessageWithRegistry,
  frameMessage,
  frameMessageWithRegistry,
  friendzMessageType,
  FrameReader,
  FrameTooLargeError,
  MAX_FRAME_BYTES,
} from "./codec.js";
export { isRequestWithRegistry } from "./registry.js";
export { decodeMessageWithGossip, encodeRawGossipDigest } from "./gossip.js";
export {
  dispatchRelayPayload,
  INBOX_ITEM_KIND,
  INBOX_NAMESPACE,
  RELAY_KINDS,
} from "./client/relay.js";
export type { RelayDispatch, RelayKindEntry } from "./client/relay.js";
export { decodeRequesterKnockOutcomeV1, encodeRequesterKnockOutcomeV1 } from "./client/requester-knock.js";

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
  INBOX_FEATURE,
  INBOX_VERSION,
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
  FriendzClientWithRawGossip,
  FriendzClientOptions,
  GossipStreamContext,
  MiddenNodeLike,
  UnsupportedCount,
  UnsupportedEvent,
} from "./client/client.js";
export {
  createFriendzClient,
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_HEARTBEAT_TIMEOUT_MS,
} from "./client/client.js";
