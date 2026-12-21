// frames in: decode, route by kind, build the engine event with the transport's authenticated
// peer as `from` (never the message body), and hand it to the service. relay messages are served
// only on a stream whose hello agreed on relay-items.

import { fromBase64url } from "../../identity/foundation/base64url.js";
import type { PeerKey } from "../../identity/index.js";
import type {
  FriendAcceptMessage,
  FriendRejectMessage,
  FriendRequestMessage,
  ProfileResponseMessage,
} from "../../protocol/messages.js";
import type { RelayItems } from "../../relay/messages.js";
import type { SocialService } from "../../social/service/service.js";
import type { Stream } from "../../transport/ports.js";
import type { CoreContext } from "./context.js";
import { decisionIds, scopeFor } from "./ids.js";
import { answerResolvedDuplicate } from "./outbound.js";
import { outcomeEvent, requestEvent } from "./proof.js";
import { hold } from "./relay/hold.js";
import { FRIEND_OUTCOME_KIND, FRIEND_REQUEST_KIND, readFriendPayload } from "./relay/payload.js";
import { agrees, decodeWire, encodeWire, hello, isRelayMessage, type WireMessage } from "./relay/session.js";

type FriendEvent = Parameters<SocialService["handleFriendRelay"]>[0];

/**
 * hands a friend event to the engine, direct or relayed: `sender` is the peer whose stream carried
 * it and `event.event.from` its author. a missing or failed origin proof is its own finding.
 */
async function handleFriend(
  ctx: CoreContext, sender: PeerKey, event: FriendEvent, proof: unknown, item: string = event.event.requestId,
): Promise<void> {
  const { from, requestId } = event.event;
  if (event.type === "incoming_friend_request" && await answerResolvedDuplicate(ctx, from, requestId)) return;
  const result = await ctx.service.handleFriendRelay(
    event,
    scopeFor(ctx.key, [...new Set([from, sender])]),
    sender,
    ctx.clock.now(),
    decisionIds({ eventKey: ctx.ids.next("event"), kind: event.type, peer: from, requestId }),
    { target: ctx.key, originProof: proof },
  );
  if (!result.ok) {
    const { error } = result;
    const code = error.code === "origin_proof" ? error.reason
      : event.type === "incoming_friend_request" ? "incoming_request_failed" : "outcome_failed";
    ctx.emergent(code, ctx.describe(error), sender, item);
    return;
  }
  if (result.value.decision.delta.claim?.decision === "drop_expired") {
    ctx.emergent("friend_statement_expired", `a ${event.type} past its signed deadline was dropped`, sender, item);
  }
  if (event.type === "incoming_friend_request") {
    // a dropped request leaves no row, so the peer is not added to what this peer reads.
    if (result.value.decision.delta.operations.length > 0) await ctx.remember(from);
  } else if (event.event.outcome === "accepted") {
    // a new friend should see us online without waiting for the next heartbeat.
    ctx.track(ctx.presence.beatTo(from));
  }
}

async function onRequest(ctx: CoreContext, from: PeerKey, message: FriendRequestMessage): Promise<void> {
  if (message.requestId === undefined) {
    ctx.emergent("friend_request_without_id", "a friend-request without a requestId was dropped", from);
    return;
  }
  const event = requestEvent(from, message.requestId, message);
  await handleFriend(ctx, from, { type: "incoming_friend_request", event }, message.signature);
}

async function onOutcome(
  ctx: CoreContext,
  from: PeerKey,
  message: FriendAcceptMessage | FriendRejectMessage,
): Promise<void> {
  if (message.requestId === undefined) {
    ctx.emergent("outcome_without_id", `a ${message.type} without a requestId was dropped`, from);
    return;
  }
  const event = outcomeEvent(from, message.requestId, message, ctx.clock.now());
  await handleFriend(ctx, from, { type: "friend_request_outcome", event }, message.signature);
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
  if (!stored.ok) ctx.emergent("profile_response_failed", ctx.describe(stored.error), from);
}

/** verifies and applies each item a relay pushed; returns the ids this peer is done with. */
async function receive(ctx: CoreContext, from: PeerKey, message: RelayItems): Promise<string[]> {
  if (ctx.trace.active) {
    ctx.trace.emit({ kind: "delivered", items: message.items.map(({ id }) => id), peer: from, direction: "in" });
  }
  const taken: string[] = [];
  for (const { id, kind, payload } of message.items) {
    const bytes = fromBase64url(payload);
    if (kind !== FRIEND_REQUEST_KIND && kind !== FRIEND_OUTCOME_KIND) {
      ctx.emergent("relay_item_unknown", `a held item of kind ${kind} was dropped`, from, id);
    } else {
      const item = bytes && readFriendPayload(kind, bytes, from, ctx.key);
      if (item === undefined) ctx.emergent("friend_proof_invalid", "a held friend statement that does not parse was dropped", from, id);
      else await handleFriend(ctx, from, item.event, item.signature, id);
    }
    taken.push(id);
  }
  return taken;
}

async function onCore(ctx: CoreContext, from: PeerKey, message: WireMessage): Promise<void> {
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
  let agreed = false;
  try {
    for await (const frame of stream.frames()) {
      let item: string | undefined;
      try {
        const message = decodeWire(frame);
        if (message === undefined) {
          ctx.emergent("unsupported_message", "a frame that is not a supported core message was ignored", from);
        } else if (message.type === "hello") {
          // always answered, so a dialer that offers features never waits on a peer without them.
          agreed = agrees(ctx, message.capabilities.features);
          await stream.send(encodeWire(hello(ctx, "hello-ok")));
        } else if (!isRelayMessage(message)) {
          if (ctx.trace.active && "requestId" in message) item = message.requestId;
          await onCore(ctx, from, message);
        } else if (!agreed) {
          ctx.emergent("relay_not_agreed", `a ${message.type} on a stream that did not agree on relay-items was dropped`, from);
        } else if (message.type === "haruspex:relay-put") {
          await stream.send(encodeWire(await hold(ctx, from, message)));
        } else if (message.type === "haruspex:relay-items") {
          await stream.send(encodeWire({ type: "haruspex:relay-taken", v: 1, ids: await receive(ctx, from, message) }));
        }
      } catch (error) {
        ctx.emergent("inbound_error", error instanceof Error ? error.message : String(error), from, item);
      }
    }
  } finally {
    stream.close();
  }
  // a stream from this peer proves it is reachable: keep our own requests to it alive and give it
  // what waits for it here.
  try {
    await ctx.timers.reconcile();
    await ctx.timers.flush(from);
    await ctx.relay.arrived(from);
  } catch (error) {
    ctx.emergent("inbound_error", error instanceof Error ? error.message : String(error));
  }
}
