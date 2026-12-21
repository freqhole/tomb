// the engine events a direct friend message stands for, and the signature that proves them.
// the sender and the receiver build the same event from the same message, so the receiver
// can rebuild the statement the sender signed.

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
import { statementBytes } from "../../social/request/origin.js";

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

/** signs a friend request or outcome for `to` as `signer`; any other message passes unchanged. */
export async function signed(
  signer: Signer,
  to: PeerKey,
  message: CoreMessage,
  now: number,
): Promise<CoreMessage> {
  if (message.type !== "friend-request" && message.type !== "friend-accept" &&
      message.type !== "friend-reject") {
    return message;
  }
  const requestId = message.requestId;
  if (requestId === undefined) return message;
  const bytes = message.type === "friend-request"
    ? statementBytes({
        kind: "incoming_friend_request",
        immediateSender: signer.key,
        target: to,
        event: incomingFriendRequestToWire(requestEvent(signer.key, requestId, message)),
      })
    : statementBytes({
        kind: "friend_request_outcome",
        immediateSender: signer.key,
        target: to,
        event: friendRequestOutcomeEventToWire(outcomeEvent(signer.key, requestId, message, now)),
      });
  return { ...message, signature: await signer.sign(bytes) };
}
