import type { Signer } from "../../../identity/signing.js";
import {
  friendRequestOutcomeEventToWire, incomingFriendRequestToWire, IntroductionSchema,
} from "../../../social/core/decision.js";
import type { Result, SocialError, SocialServiceResult, SocialStore } from "../../../social/core/contracts.js";
import { RequestIdSchema, type UnixMillis } from "../../../social/core/primitives.js";
import type { ContactCardInput } from "../../../social/friend/labels.js";
import { FriendEdgeService } from "../../../social/friend/service.js";
import { calculateFriendRequestDeadline } from "../../../social/request/deadline.js";
import { statementBytes, type SocialOriginBinding } from "../../../social/request/origin.js";
import { SocialService } from "../../../social/service/service.js";
import { decisionIds, PEER_CORE_CALLER, scopeFor } from "../../core/ids.js";

function checked<T>(result: Result<T, SocialError>): T {
  if (!result.ok) {
    const { error } = result;
    throw new Error(`could not seed social graph: ${
      error.code === "store" ? error.error.message : "reason" in error ? error.reason : error.code
    }`);
  }
  return result.value;
}

/** replays only the selected owner's side of each demo exchange, without delivering any send effect. */
export function seedSocial(store: SocialStore, local: Signer, now: UnixMillis, ttlDays: number) {
  const options = { store, caller: PEER_CORE_CALLER };
  const friends = new FriendEdgeService(options);
  const social = new SocialService({
    ...options,
    effects: {
      async execute(effects) {
        return effects.map(({ id }) => ({ type: "executed", receipt: { effectId: id, status: "failed" } }));
      },
    },
  });

  return async (
    id: string,
    remote: Signer,
    from: ContactCardInput,
    to: ContactCardInput,
    outgoing: boolean,
    tags?: readonly string[],
  ) => {
    const peer = remote.key;
    const requestId = RequestIdSchema.parse(id);
    const scope = scopeFor(local.key, [peer]);
    const ids = (kind: string) => decisionIds({ eventKey: id, kind, peer, requestId });
    const expiresAt = calculateFriendRequestDeadline({ now, ttlDays });
    const introduction = IntroductionSchema.parse(from);
    const receive = async (event: Parameters<SocialService["handleFriendRelay"]>[0]) => {
      const address = { immediateSender: peer, target: local.key };
      const binding: SocialOriginBinding = event.type === "incoming_friend_request"
        ? { ...address, kind: event.type, event: incomingFriendRequestToWire(event.event) }
        : { ...address, kind: event.type, event: friendRequestOutcomeEventToWire(event.event) };
      return checked(await social.handleFriendRelay(event, scope, peer, now, ids(event.type), {
        target: local.key, originProof: await remote.sign(statementBytes(binding)),
      }));
    };
    let accepted: SocialServiceResult | undefined;

    if (outgoing) {
      const sent = checked(await social.sendFriendRequest({ to: peer, introduction }, scope, now, ids("send_friend_request")));
      if (sent.outcome.kind !== "sent") throw new Error(`could not seed outbound request: ${id}`);
      if (tags !== undefined) {
        accepted = await receive({
          type: "friend_request_outcome",
          event: {
            requestId, from: peer, resolvedBy: peer, outcome: "accepted",
            resolvedAt: now, requestDeadline: expiresAt, profile: to,
          },
        });
      }
    } else {
      const received = await receive({
        type: "incoming_friend_request",
        event: { requestId, from: peer, introduction, sentAt: now, expiresAt, relayedBy: null, source: "direct" },
      });
      if (received.decision.delta.claim?.decision !== "pending") {
        throw new Error(`could not seed incoming request: ${id}`);
      }
      if (tags !== undefined) {
        accepted = checked(await social.resolveFriendRequest({
          peer, requestId, outcome: "accepted", resolverProfile: { name: to.name, bio: to.bio ?? undefined },
        }, scope, now, ids("resolve_request"))).result;
      }
    }
    if (tags === undefined) return;
    if (!accepted?.decision.delta.operations.some(operation =>
      operation.op === "upsert" && operation.record.kind === "friend_edge" &&
      operation.record.record.peer_key === peer && operation.record.record.status === "accepted"
    )) throw new Error(`could not seed accepted friendship: ${id}`);
    for (const tag of tags) checked(await friends.addTag(peer, tag, scope, now));
  };
}
