// the unified friendz protocol message set - the normative wire-message
// shapes for peer-to-peer presence, friend requests, knocks, and identity
// updates. shared fixtures exercise Rust and TypeScript wire behavior;
// JavaScript number precision and JSON lexical forms leave some differences.
//
// normalization:
//   - the wire discriminant is a `type` field, kebab-case values.
//   - every other field is camelCase.
//   - every message carries `v` (defaulting to 1 when the sender omits it,
//     for a transition window where not every peer sends it yet).
//   - identity naming: `nodeId` everywhere; `username` for handle-like
//     names; avatars use a blob-id reference (`avatarBlobId`) on the
//     hello/hello-ok handshake, and an inline data url (`avatarDataUrl`)
//     on profile-response/identity-update.
//   - knock outcome status is `pending | accepted | denied`.

import { z } from "zod";
import {
  AclChangeSchema,
  BlobOfferSchema,
  BlobSeekSchema,
  ErrorMessageSchema,
  FriendAcceptSchema,
  FriendAcceptAckSchema,
  FriendRejectSchema,
  FriendRemoveSchema,
  FriendRequestSchema,
  GossipDigestSchema,
  GossipDigestFriendRequestOutcomeSchema,
  GossipDigestPendingFriendRequestSchema,
  GossipDigestProfileEntrySchema,
  HeartbeatSchema,
  HelloSchema,
  HelloOkSchema,
  IdentityUpdateSchema,
  InviteReplySchema,
  InviteRequestSchema,
  KnockAckSchema,
  KnockOutcomeSchema,
  KnockRequestSchema,
  OfflineAnnouncementSchema,
  ProfileRequestSchema,
  ProfileResponseSchema,
} from "./codegen/schema.js";
import { ACL_KINDS } from "./kinds/acl.js";
import { BLOB_KINDS } from "./kinds/blob.js";
import { CORE_KINDS, ERROR_KIND } from "./kinds/core.js";
import { FRIEND_KINDS } from "./kinds/friend.js";
import { GOSSIP_KINDS } from "./kinds/gossip.js";
import { KNOCK_KINDS } from "./kinds/knock.js";
import { IDENTITY_KIND, PROFILE_KINDS } from "./kinds/profile.js";
import type { KindDefinition } from "./kinds/types.js";

export {
  GossipDigestFriendRequestOutcomeSchema,
  GossipDigestPendingFriendRequestSchema,
  GossipDigestProfileEntrySchema,
};
export {
  BrowseCapabilitySchema,
  CapabilitiesSchema,
  GossipDigestPendingKnockSchema,
  ProfileExtSchema,
  WireKnockScopeSchema,
  WireKnockStatusSchema,
  WireRoleSchema,
} from "./schema.js";
export type {
  BrowseCapability,
  Capabilities,
  GossipDigestPendingKnock,
  WireKnockScope,
  WireKnockStatus,
  WireRole,
} from "./schema.js";

/** a profile-doc pointer entry in a gossip digest. */
export type GossipDigestProfileEntry = z.infer<typeof GossipDigestProfileEntrySchema>;

/** a friend request being relayed toward `toNodeId` through mutual friends or hubs. */
export type GossipDigestPendingFriendRequest = z.infer<typeof GossipDigestPendingFriendRequestSchema>;

/** the accept or reject of a friend request, relayed back to the original requester `fromNodeId`. */
export type GossipDigestFriendRequestOutcome = z.infer<typeof GossipDigestFriendRequestOutcomeSchema>;

/** the discriminated union of every core (non-namespaced) friendz message. */
export const CoreMessageSchema = z.discriminatedUnion("type", [
  ProfileRequestSchema,
  ProfileResponseSchema,
  FriendRequestSchema,
  FriendAcceptSchema,
  FriendAcceptAckSchema,
  FriendRejectSchema,
  FriendRemoveSchema,
  HeartbeatSchema,
  OfflineAnnouncementSchema,
  HelloSchema,
  HelloOkSchema,
  KnockRequestSchema,
  KnockAckSchema,
  KnockOutcomeSchema,
  InviteRequestSchema,
  InviteReplySchema,
  IdentityUpdateSchema,
  AclChangeSchema,
  GossipDigestSchema,
  BlobSeekSchema,
  BlobOfferSchema,
  ErrorMessageSchema,
]);

export type CoreMessage = z.infer<typeof CoreMessageSchema>;

export type ProfileRequestMessage = z.infer<typeof ProfileRequestSchema>;
export type ProfileResponseMessage = z.infer<typeof ProfileResponseSchema>;
export type FriendRequestMessage = z.infer<typeof FriendRequestSchema>;
export type FriendAcceptMessage = z.infer<typeof FriendAcceptSchema>;
export type FriendAcceptAckMessage = z.infer<typeof FriendAcceptAckSchema>;
export type FriendRejectMessage = z.infer<typeof FriendRejectSchema>;
export type FriendRemoveMessage = z.infer<typeof FriendRemoveSchema>;
export type HeartbeatMessage = z.infer<typeof HeartbeatSchema>;
export type OfflineAnnouncementMessage = z.infer<typeof OfflineAnnouncementSchema>;
export type HelloMessage = z.infer<typeof HelloSchema>;
export type HelloOkMessage = z.infer<typeof HelloOkSchema>;
export type KnockRequestMessage = z.infer<typeof KnockRequestSchema>;
export type KnockAckMessage = z.infer<typeof KnockAckSchema>;
export type KnockOutcomeMessage = z.infer<typeof KnockOutcomeSchema>;
export type InviteRequestMessage = z.infer<typeof InviteRequestSchema>;
export type InviteReplyMessage = z.infer<typeof InviteReplySchema>;
export type IdentityUpdateMessage = z.infer<typeof IdentityUpdateSchema>;
export type AclChangeMessage = z.infer<typeof AclChangeSchema>;
export type GossipDigestMessage = z.infer<typeof GossipDigestSchema>;
export type BlobSeekMessage = z.infer<typeof BlobSeekSchema>;
export type BlobOfferMessage = z.infer<typeof BlobOfferSchema>;
export type ErrorMessage = z.infer<typeof ErrorMessageSchema>;

export type KindEntry<M extends { type: string } = CoreMessage> = KindDefinition & {
  decode(value: unknown): M;
  encode(message: M): M;
  handle?(message: M, fromNodeId: string): void | Promise<void>;
};

const KIND_DEFINITIONS = [
  ...PROFILE_KINDS,
  ...FRIEND_KINDS,
  ...CORE_KINDS,
  ...KNOCK_KINDS,
  ...IDENTITY_KIND,
  ...ACL_KINDS,
  ...GOSSIP_KINDS,
  ...BLOB_KINDS,
  ...ERROR_KIND,
] as const;

export type CoreMessageType = (typeof KIND_DEFINITIONS)[number]["ty"];

function kindEntry<T extends (typeof KIND_DEFINITIONS)[number]>(definition: T) {
  return {
    ...definition,
    decode(value: unknown): CoreMessage {
      if (
        typeof value !== "object" ||
        value === null ||
        !("type" in value) ||
        value.type !== definition.ty
      ) {
        throw new Error(`expected ${definition.ty} message`);
      }
      return CoreMessageSchema.parse(value);
    },
    encode(message: CoreMessage): CoreMessage {
      if (message.type !== definition.ty) {
        throw new Error(`expected ${definition.ty} message`);
      }
      return CoreMessageSchema.parse(message);
    },
  } as const;
}

export const KINDS = KIND_DEFINITIONS.map(kindEntry);
export const CORE_MESSAGE_TYPES = KINDS.map((kind) => kind.ty);
export const MAX_V = Object.fromEntries(
  KINDS.map(({ ty, max_v }) => [ty, max_v]),
) as Record<CoreMessageType, number>;

export function getKindEntry(type: string): (typeof KINDS)[number] | undefined {
  return KINDS.find((kind) => kind.ty === type);
}

export function isCoreMessageType(type: string): boolean {
  return getKindEntry(type) !== undefined;
}

export function isRequestType(type: string): boolean {
  return getKindEntry(type)?.request ?? (type === "hello" || type.endsWith("-request"));
}
