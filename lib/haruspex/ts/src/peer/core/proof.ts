// the engine events a direct friend message stands for, and the signature that proves them.
// the sender and the receiver build the same event from the same message, so the receiver
// can rebuild the statement the sender signed.

import type { DeviceOp } from "../../devices/ops.js";
import type { FriendSignature } from "../../devices/schema.js";
import type { PeerKey } from "../../identity/index.js";
import type { Signer } from "../../identity/signing.js";
import type { CoreMessage, FriendAcceptMessage, FriendRejectMessage, FriendRequestMessage } from "../../protocol/messages.js";
import {
  FriendRequestOutcomeEventSchema,
  IncomingFriendRequestSchema,
  friendRequestOutcomeEventToWire,
  incomingFriendRequestToWire,
  type FriendRequestOutcomeEvent,
  type IncomingFriendRequest,
} from "../../social/core/decision.js";
import { removalStatementBytes, statementBytes, type SocialOriginBinding } from "../../social/request/origin.js";

export interface FriendProof {
  readonly signature: FriendSignature;
  readonly authority?: readonly DeviceOp[];
}

export function requestEvent(
  from: PeerKey,
  requestId: string,
  message: FriendRequestMessage,
): IncomingFriendRequest {
  return IncomingFriendRequestSchema.parse({
    request_id: requestId,
    from,
    introduction: {
      name: message.fromUsername,
      bio: message.bio ?? null,
      avatar: message.avatarDataUrl ?? null,
      accent: message.accentColor ?? null,
      message: message.message ?? null,
      via: null,
      vouched_by: null,
    },
    sent_at: message.sentAt ?? null,
    expires_at: message.expiresAt ?? null,
    relayed_by: null,
    source: "direct",
  });
}

/** a missing `resolvedAt` stands for `now`; every sender in this package sets it. */
export function outcomeEvent(
  from: PeerKey,
  requestId: string,
  message: FriendAcceptMessage | FriendRejectMessage,
  now: number,
): FriendRequestOutcomeEvent {
  const accepted = message.type === "friend-accept";
  return FriendRequestOutcomeEventSchema.parse({
    request_id: requestId,
    from,
    resolved_by: from,
    outcome: accepted ? "accepted" : "rejected",
    resolved_at: message.resolvedAt ?? now,
    request_deadline: message.requestDeadline ?? null,
    // the card rides on an accept that came straight from the authenticated peer.
    profile: accepted
      ? { name: message.fromUsername, bio: message.bio ?? null, accent: message.accentColor ?? null }
      : null,
  });
}

function isFriendMessage(
  message: CoreMessage,
): message is FriendRequestMessage | FriendAcceptMessage | FriendRejectMessage {
  return message.type === "friend-request" || message.type === "friend-accept" || message.type === "friend-reject";
}

/** the origin binding a friend request or outcome from `from` to `to` stands for; undefined for any other message. */
export function bindingFor(
  from: PeerKey,
  to: PeerKey,
  message: CoreMessage,
  now: number,
): SocialOriginBinding | undefined {
  if (!isFriendMessage(message)) return undefined;
  const requestId = message.requestId;
  if (requestId === undefined) return undefined;
  return message.type === "friend-request"
    ? {
        kind: "incoming_friend_request",
        immediateSender: from,
        target: to,
        event: incomingFriendRequestToWire(requestEvent(from, requestId, message)),
      }
    : {
        kind: "friend_request_outcome",
        immediateSender: from,
        target: to,
        event: friendRequestOutcomeEventToWire(outcomeEvent(from, requestId, message, now)),
      };
}

/** signs a friend request, outcome or removal for `to` as `signer`; any other message passes unchanged. */
export async function signed(
  signer: Signer,
  to: PeerKey,
  message: CoreMessage,
  now: number,
): Promise<CoreMessage> {
  if (message.type === "friend-remove") {
    return { ...message, signature: await signer.sign(removalStatementBytes(signer.key, to, message.removedAt)) };
  }
  if (!isFriendMessage(message)) return message;
  const binding = bindingFor(signer.key, to, message, now);
  return binding === undefined ? message : { ...message, signature: await signer.sign(statementBytes(binding)) };
}
