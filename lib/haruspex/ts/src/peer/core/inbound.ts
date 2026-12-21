// frames in: decode, route by kind, build the engine event with the transport's authenticated
// peer as `from` (never the message body), and hand it to the service.

import type { PeerKey } from "../../identity/index.js";
import { decodeMessageTolerant } from "../../protocol/codec.js";
import type {
  FriendAcceptMessage,
  FriendRejectMessage,
  FriendRequestMessage,
  ProfileResponseMessage,
} from "../../protocol/messages.js";
import {
  FriendRequestOutcomeEventSchema,
  IncomingFriendRequestSchema,
} from "../../social/core/decision.js";
import type { Stream } from "../../transport/ports.js";
import type { CoreContext } from "./context.js";
import { decisionIds, scopeFor } from "./ids.js";
import { answerResolvedDuplicate } from "./outbound.js";

async function onRequest(ctx: CoreContext, from: PeerKey, message: FriendRequestMessage): Promise<void> {
  const requestId = message.requestId;
  if (requestId === undefined) {
    ctx.emergent("friend_request_without_id", "a friend-request without a requestId was dropped");
    return;
  }
  if (await answerResolvedDuplicate(ctx, from, requestId)) return;
  const event = IncomingFriendRequestSchema.parse({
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
  const result = await ctx.service.handleFriendRelay(
    { type: "incoming_friend_request", event },
    scopeFor(ctx.key, [from]),
    from,
    ctx.clock.now(),
    decisionIds({
      eventKey: ctx.ids.next("event"),
      kind: "incoming_friend_request",
      peer: from,
      requestId,
    }),
  );
  if (!result.ok) {
    ctx.emergent("incoming_request_failed", ctx.describe(result.error));
    return;
  }
  // a dropped request leaves no row, so the peer is not added to what this peer reads.
  if (result.value.decision.delta.operations.length > 0) await ctx.remember(from);
}

async function onOutcome(
  ctx: CoreContext,
  from: PeerKey,
  message: FriendAcceptMessage | FriendRejectMessage,
): Promise<void> {
  const requestId = message.requestId;
  if (requestId === undefined) {
    ctx.emergent("outcome_without_id", `a ${message.type} without a requestId was dropped`);
    return;
  }
  const now = ctx.clock.now();
  const accepted = message.type === "friend-accept";
  const event = FriendRequestOutcomeEventSchema.parse({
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
  const result = await ctx.service.handleFriendRelay(
    { type: "friend_request_outcome", event },
    scopeFor(ctx.key, [from]),
    from,
    now,
    decisionIds({
      eventKey: ctx.ids.next("event"),
      kind: "friend_request_outcome",
      peer: from,
      requestId,
    }),
  );
  if (!result.ok) {
    ctx.emergent("outcome_failed", ctx.describe(result.error));
    return;
  }
  // a new friend should see us online without waiting for the next heartbeat.
  if (accepted) ctx.track(ctx.presence.beatTo(from));
}

async function onProfileResponse(ctx: CoreContext, from: PeerKey, message: ProfileResponseMessage): Promise<void> {
  const stored = await ctx.friends.storeContactCard(
    {
      peer: from,
      card: { name: message.username, bio: message.bio, accent: message.accentColor ?? null },
      authenticated: true,
    },
    scopeFor(ctx.key, [from]),
    ctx.clock.now(),
  );
  if (!stored.ok) ctx.emergent("profile_response_failed", ctx.describe(stored.error));
}

async function onFrame(ctx: CoreContext, from: PeerKey, frame: Uint8Array): Promise<void> {
  const decoded = decodeMessageTolerant(frame);
  if (decoded.kind !== "message" || decoded.message.kind !== "core") {
    ctx.emergent("unsupported_message", "a frame that is not a supported core message was ignored");
    return;
  }
  const message = decoded.message.message;
  if (message.type === "friend-request") return onRequest(ctx, from, message);
  if (message.type === "friend-accept" || message.type === "friend-reject") {
    return onOutcome(ctx, from, message);
  }
  // the sender is the transport's peer; the node id and name inside a heartbeat are not used.
  if (message.type === "heartbeat") return ctx.presence.received(from);
  if (message.type === "profile-response") return onProfileResponse(ctx, from, message);
  // friend-accept-ack and every other kind have no direct-friend handling in v0.
}

export async function handleStream(ctx: CoreContext, from: PeerKey, stream: Stream): Promise<void> {
  try {
    for await (const frame of stream.frames()) {
      try {
        await onFrame(ctx, from, frame);
      } catch (error) {
        ctx.emergent("inbound_error", error instanceof Error ? error.message : String(error));
      }
    }
  } finally {
    stream.close();
  }
  // a stream from this peer proves it is reachable: keep our own requests to it alive.
  try {
    await ctx.timers.reconcile();
    await ctx.timers.flush(from);
  } catch (error) {
    ctx.emergent("inbound_error", error instanceof Error ? error.message : String(error));
  }
}
