// relay and delivery handling: friend requests and outcomes that arrive from a peer, directly or
// through a relay, checked against the transport sender, the delivery target and the origin proof.

import { parsePeerKey, type PeerKey } from "../../identity/index.js";
import { DEFAULT_RECORD_LIMITS } from "../../record/extra.js";
import { canonicalJson } from "../../record/canonical.js";
import type { ExtRegistry } from "../../record/ext_registry.js";
import {
  DecisionIdsSchema,
  FriendRequestOutcomeEventSchema,
  IncomingFriendRequestSchema,
  claimIdLookupKey,
  decisionIdsToWire,
  friendRequestOutcomeEventToWire,
  incomingFriendRequestToWire,
  lockTargetFor,
  type DecisionIds,
  type FriendRequestOutcomeEvent,
  type IncomingFriendRequest,
} from "../core/decision.js";
import type { AcceptFacts } from "../request/accept.js";
import {
  SocialScopeSchema,
  SocialStoreError,
  type OriginProofFailure,
  type Result,
  type SocialError,
  type SocialScope,
  type SocialServiceResult,
  type SocialSnapshot,
  type SocialTransaction,
} from "../core/contracts.js";
import { decideFriendRequestOutcome, decideIncomingFriendRequest } from "../request/decide.js";
import {
  failure,
  hasScopeKinds,
  rollback,
  settleClaimless,
  settleExisting,
  settleNew,
  storeFailure,
  type SocialServiceOptions,
} from "./support.js";
import {
  signedOriginVerifier,
  type SocialOriginBinding,
  type SocialOriginVerifier,
} from "../request/origin.js";
import { effectivePolicy, type PolicyBounds } from "../policy/validate.js";
import { grantsFromRecords } from "../access/grant.js";
import { authorize } from "../access/rules.js";
import {
  RecordIdSchema,
  UnixMillisSchema,
  type RecordId,
  type UnixMillis,
} from "../core/primitives.js";

export type FriendRelayEvent =
  | { readonly type: "incoming_friend_request"; readonly event: IncomingFriendRequest }
  | { readonly type: "friend_request_outcome"; readonly event: FriendRequestOutcomeEvent };

/** host-authenticated delivery context; target is checked against the local store owner. */
export interface RelayDeliveryContext {
  readonly target: PeerKey;
  /** the origin's signed statement, required for every request and outcome, direct or relayed. */
  readonly originProof: unknown;
  /** unsigned display data from a direct frame, not part of the statement. */
  readonly directApps?: unknown;
  /** the requester's unsigned mutuals ticket from a direct frame; it carries its own signature. */
  readonly directMutuals?: unknown;
  /** the holder is a relay hub the local owner has a role on and pulled itself, so it may hand over
   * a signed first request or its answer without being a friend. */
  readonly usedHub?: boolean;
}

function trustedSenderMatches(
  event: FriendRelayEvent,
  sender: PeerKey,
  delivery?: RelayDeliveryContext,
): boolean {
  if (event.type === "incoming_friend_request") {
    const request = event.event;
    if (request.source === "direct") return request.from === sender;
    return (request.source === "relayed" || request.source === "gossip") &&
      request.relayedBy === sender && delivery !== undefined;
  }
  if (event.event.from === sender && event.event.resolvedBy === sender) return true;
  return delivery !== undefined && event.event.from === event.event.resolvedBy;
}

function relayClaimId(
  event: FriendRelayEvent,
  ids: DecisionIds,
): Result<{ readonly id: RecordId; readonly target: string }, SocialError> {
  let target: string;
  try {
    target = lockTargetFor(event.event.from, event.event.requestId, event.type);
  } catch (error) {
    return failure(
      "claim.target",
      error instanceof Error ? error.message : "invalid claim target",
    );
  }
  const key = claimIdLookupKey(ids.eventKey, event.type, target);
  const id = RecordIdSchema.safeParse(ids.values[key]);
  if (!id.success) {
    return failure("decision_ids.values", `missing stable claim id: ${key}`);
  }
  return { ok: true, value: { id: id.data, target } };
}

function serializedBinding(binding: SocialOriginBinding): string {
  return new TextDecoder().decode(canonicalJson(binding));
}

async function originProofFailure(
  verifier: SocialOriginVerifier,
  proof: unknown,
  binding: SocialOriginBinding,
): Promise<OriginProofFailure | undefined> {
  if (proof === undefined || proof === null) return "friend_request_without_proof";
  try {
    const expected = serializedBinding(binding);
    const result = await verifier.verify(proof, binding);
    return result !== null &&
      result.evidenceId.length > 0 &&
      serializedBinding(result.binding) === expected &&
      serializedBinding(binding) === expected
      ? undefined
      : "friend_proof_invalid";
  } catch {
    return "friend_proof_invalid";
  }
}

export async function handleFriendRelay(
  options: SocialServiceOptions,
  bounds: PolicyBounds,
  registry: ExtRegistry,
  event: FriendRelayEvent,
  scopeInput: SocialScope,
  authenticatedSender: PeerKey,
  nowInput: UnixMillis,
  idsInput: DecisionIds,
  delivery?: RelayDeliveryContext,
): Promise<Result<SocialServiceResult, SocialError>> {
  let eventValue: FriendRelayEvent;
  let scope: SocialScope;
  let now: UnixMillis;
  let ids: DecisionIds;
  let deliveryValue: RelayDeliveryContext | undefined;
  try {
    const peer = parsePeerKey(authenticatedSender);
    if (!peer.ok) return failure("authenticated_sender", "invalid authenticated sender peer");
    eventValue = event.type === "incoming_friend_request"
      ? {
          type: event.type,
          event: IncomingFriendRequestSchema.parse(incomingFriendRequestToWire(event.event)),
        }
      : {
          type: event.type,
          event: FriendRequestOutcomeEventSchema.parse(
            friendRequestOutcomeEventToWire(event.event),
          ),
        };
    scope = SocialScopeSchema.parse(scopeInput);
    now = UnixMillisSchema.parse(nowInput);
    ids = DecisionIdsSchema.parse(decisionIdsToWire(idsInput));
    if (delivery !== undefined) {
      const target = parsePeerKey(delivery.target);
      if (!target.ok) return failure("relay_delivery.target", "invalid relay target peer");
      deliveryValue = { ...delivery, target: target.peer_key };
    }
  } catch (error) {
    return failure(
      "social service input",
      error instanceof Error ? error.message : "invalid social service input",
    );
  }

  const remotePeer = eventValue.event.from;
  if (!trustedSenderMatches(eventValue, authenticatedSender, deliveryValue)) {
    return failure("authenticated_sender", "event identity does not match transport sender");
  }
  if (deliveryValue !== undefined && deliveryValue.target !== scope.localPeer) {
    return failure("relay_delivery.target", "relay target does not match the local owner");
  }
  if (!scope.peers.includes(remotePeer) || !scope.peers.includes(authenticatedSender)) {
    return failure("scope.peers", "scope must include the event peer and authenticated sender");
  }
  const relayDeliveryRequired = eventValue.type === "incoming_friend_request"
    ? eventValue.event.source === "relayed" || eventValue.event.source === "gossip"
    : eventValue.event.from !== authenticatedSender;
  if (relayDeliveryRequired && deliveryValue === undefined) {
    return failure("relay_delivery", "relayed events require target-bound delivery context");
  }
  const requiredKinds = eventValue.type === "incoming_friend_request"
    ? ["social_policy", "app_grant", "friend_edge", "pending_request", "outbound_request"]
    : ["social_policy", "app_grant", "friend_edge", "outbound_request"];
  if (!hasScopeKinds(scope, requiredKinds)) {
    return failure("scope.record_kinds", "scope omits records required for authorization or transition");
  }
  const claimResult = relayClaimId(eventValue, ids);
  if (!claimResult.ok) return claimResult;

  let transaction: SocialTransaction | undefined;
  try {
    const tx = await options.store.begin();
    transaction = tx;
    const snapshot = await tx.load(scope);
    if (snapshot.localPeer !== scope.localPeer) {
      throw new SocialStoreError("unavailable", "loaded owner does not match trusted scope");
    }
    const effective = effectivePolicy(snapshot.policy, bounds);
    if (!effective.ok) {
      await rollback(tx);
      transaction = undefined;
      return failure(
        "social_policy",
        "message" in effective.error ? effective.error.message : effective.error.code,
      );
    }
    let grants;
    try {
      grants = grantsFromRecords(snapshot.appGrants, registry, DEFAULT_RECORD_LIMITS);
    } catch (error) {
      await rollback(tx);
      transaction = undefined;
      return failure(
        "app_grants",
        error instanceof Error ? error.message : "invalid app grant records",
      );
    }
    const authorization = authorize(
      effective.value.apps,
      grants,
      registry,
      options.caller,
      { kind: "dataset", name: "friends" },
      "write",
      now,
    );
    if (authorization !== "allow") {
      throw new SocialStoreError("unavailable", "social write authorization denied");
    }

    const relayedRequest = eventValue.type === "incoming_friend_request" &&
      (eventValue.event.source === "relayed" || eventValue.event.source === "gossip");
    const relayedOutcome = eventValue.type === "friend_request_outcome" &&
      eventValue.event.from !== authenticatedSender;
    let outcomeOutbound: SocialSnapshot["outboundRequests"][number] | undefined;
    const relayEdge = relayedRequest || relayedOutcome
      ? snapshot.edges.find((edge) => edge.peer_key === authenticatedSender)
      : undefined;
    if ((relayedRequest || relayedOutcome) && deliveryValue?.usedHub !== true &&
        relayEdge?.status !== "accepted" && relayEdge?.status !== "allowed") {
      await rollback(tx);
      transaction = undefined;
      return failure("relay_sender", "relay sender is not an accepted friend of the owner");
    }

    if (eventValue.type === "friend_request_outcome" && relayedOutcome) {
      const outcome = eventValue.event;
      outcomeOutbound = snapshot.outboundRequests.find((request) =>
        request.id === outcome.requestId &&
        request.to.key === outcome.from &&
        request.deleted_at == null
      );
      if (outcomeOutbound === undefined ||
          outcomeOutbound.expires_at !== outcome.requestDeadline) {
        await rollback(tx);
        transaction = undefined;
        return failure(
          "request_deadline",
          "relayed outcome does not match a live outbound request and deadline",
        );
      }
    }
    const binding: SocialOriginBinding = eventValue.type === "incoming_friend_request"
      ? {
          kind: eventValue.type,
          immediateSender: authenticatedSender,
          target: scope.localPeer,
          event: incomingFriendRequestToWire(eventValue.event),
        }
      : {
          kind: eventValue.type,
          immediateSender: authenticatedSender,
          target: scope.localPeer,
          event: friendRequestOutcomeEventToWire(eventValue.event),
        };
    const proofFailure = await originProofFailure(
      options.originVerifier ?? signedOriginVerifier,
      deliveryValue?.originProof,
      binding,
    );
    if (proofFailure !== undefined) {
      await rollback(tx);
      transaction = undefined;
      return { ok: false, error: { code: "origin_proof", reason: proofFailure } };
    }
    if (eventValue.type === "incoming_friend_request" &&
        await options.suppressRequest?.(tx, eventValue.event.from, now)) {
      await rollback(tx);
      transaction = undefined;
      return { ok: false, error: { code: "request_suppressed" } };
    }

    const existing = await tx.loadClaim(claimResult.value.id);
    if (existing !== undefined) {
      transaction = undefined;
      return await settleExisting(
        options.store,
        options.effects,
        tx,
        claimResult.value.id,
        existing,
      );
    }
    if (outcomeOutbound !== undefined &&
        (outcomeOutbound.status !== "pending" ||
         (outcomeOutbound.expires_at != null && outcomeOutbound.expires_at <= now))) {
      await rollback(tx);
      transaction = undefined;
      return failure("outbound_request", "relayed outcome requires a live pending request");
    }

    const facts: AcceptFacts = {
      isFriend: false,
      hasOutboundRequest: false,
      friendStatus: null,
      knownIdentity: false,
      vouchedSources: [],
      access: [],
      relayedBy: relayedRequest &&
          (relayEdge?.status === "accepted" || relayEdge?.status === "allowed")
        ? "friend"
        : null,
      validInviteCode: false,
    };
    const decision = eventValue.type === "incoming_friend_request"
      ? decideIncomingFriendRequest(
          snapshot,
          eventValue.event,
          effective.value,
          facts,
          now,
          ids,
          options.localProfile ?? null,
          deliveryValue?.directApps,
          deliveryValue?.directMutuals,
        )
      : decideFriendRequestOutcome(snapshot, eventValue.event, effective.value, now, ids);
    if (!decision.ok) {
      await rollback(tx);
      transaction = undefined;
      return decision;
    }
    if (decision.value.delta.claim === null) {
      transaction = undefined;
      return await settleClaimless(tx, decision.value);
    }
    if (decision.value.delta.claim.id !== claimResult.value.id ||
        decision.value.delta.claim.target !== claimResult.value.target) {
      throw new SocialStoreError("claim_mismatch", "decision claim does not match relay event identity");
    }
    transaction = undefined;
    return await settleNew(
      options.store,
      options.effects,
      tx,
      decision.value,
      claimResult.value.id,
    );
  } catch (error) {
    if (transaction) await rollback(transaction);
    return { ok: false, error: storeFailure(error) };
  }
}
