import { parsePeerKey, type PeerKey } from "../identity/index.js";
import { DEFAULT_RECORD_LIMITS } from "../record/extra.js";
import { canonicalJson } from "../record/canonical.js";
import { createExtRegistry, type ExtRegistry } from "../record/ext_registry.js";
import {
  DecisionIdsSchema,
  FriendRequestOutcomeEventSchema,
  IncomingFriendRequestSchema,
  claimIdLookupKey,
  decisionIdsToWire,
  friendRequestOutcomeEventToWire,
  incomingFriendRequestToWire,
  lockTargetFor,
  requestIdLookupKey,
  type DecisionIds,
  type FriendRequestOutcomeEvent,
  type IncomingFriendRequest,
} from "./decision.js";
import type { AcceptFacts } from "./accept.js";
import {
  ResolveRequestEventSchema,
  SocialScopeSchema,
  SocialStoreError,
  type Decision,
  type EffectiveSocialPolicy,
  type Result,
  type ResolveRequestEvent,
  type SocialError,
  type SocialScope,
  type SocialServiceResult,
  type SocialSnapshot,
  type SocialStore,
  type SocialTransaction,
} from "./contracts.js";
import { claimReference } from "./decide-shared.js";
import { listBlocked, type BlockedPage, type BlockedQuery } from "./blocked.js";
import {
  decideBlockPeer,
  decideFriendRequestOutcome,
  decideIncomingFriendRequest,
  decidePruneExpired,
  decideRemoveFriend,
  decideResolveRequest,
  decideSendFriendRequest,
  decideUnblockPeer,
  type SendFriendRequestEvent,
} from "./decide.js";
import {
  loadAuthorized,
  rollback,
  settleExisting,
  settleNew,
  settleClaimless,
  storeFailure,
  type EffectExecutor,
} from "./service-support.js";
import type { SenderProfile } from "./wire-messages.js";
import {
  defaultPolicyBounds,
  effectivePolicy,
  type PolicyBounds,
} from "./policy.js";
import { grantsFromRecords } from "./grant.js";
import { authorize } from "./rules.js";
import type { Caller } from "./scope.js";
import {
  RecordIdSchema,
  RequestIdSchema,
  UnixMillisSchema,
  type RecordId,
  type RequestId,
  type UnixMillis,
} from "./primitives.js";

type FriendRelayEvent =
  | { readonly type: "incoming_friend_request"; readonly event: IncomingFriendRequest }
  | { readonly type: "friend_request_outcome"; readonly event: FriendRequestOutcomeEvent };

export type SocialOriginBinding =
  | {
      readonly kind: "incoming_friend_request";
      readonly immediateSender: PeerKey;
      readonly target: PeerKey;
      readonly event: ReturnType<typeof incomingFriendRequestToWire>;
    }
  | {
      readonly kind: "friend_request_outcome";
      readonly immediateSender: PeerKey;
      readonly target: PeerKey;
      readonly event: ReturnType<typeof friendRequestOutcomeEventToWire>;
    };

export interface VerifiedSocialOrigin {
  readonly binding: SocialOriginBinding;
  readonly evidenceId: string;
}

/** a trusted app verifier validates origin evidence against the complete request binding. */
export interface SocialOriginVerifier {
  verify(
    proof: unknown,
    binding: SocialOriginBinding,
  ): Promise<VerifiedSocialOrigin | null> | VerifiedSocialOrigin | null;
}

/** host-authenticated relay delivery context; target is checked against the local store owner. */
export interface RelayDeliveryContext {
  readonly target: PeerKey;
  readonly originProof: unknown;
}

export interface SocialServiceOptions {
  readonly store: SocialStore;
  readonly caller: Caller;
  readonly policyBounds?: PolicyBounds;
  readonly registry?: ExtRegistry;
  readonly originVerifier?: SocialOriginVerifier;
  /** runs send effects; without it a decision that carries effects is refused. */
  readonly effects?: EffectExecutor;
  /** the local card used in replies the engine sends on its own (auto-accept and auto-reject). */
  readonly localProfile?: SenderProfile;
}

export interface ResolvedFriendRequest {
  readonly result: SocialServiceResult;
  readonly outcome: FriendRequestOutcomeEvent;
}

export type SendFriendRequestOutcome =
  | { readonly kind: "sent" | "existing"; readonly requestId: RequestId }
  | {
    readonly kind: "refused";
    readonly reason: "self" | "blocked" | "already_friend" | "duplicate_pending";
  };

export interface SentFriendRequest {
  readonly result: SocialServiceResult;
  readonly outcome: SendFriendRequestOutcome;
}

function failure(field: string, reason: string): Result<never, SocialError> {
  return { ok: false, error: { code: "invalid_record", field, reason } };
}

function hasScopeKinds(scope: SocialScope, required: readonly string[]): boolean {
  const kinds = new Set(scope.recordKinds.map((kind) =>
    typeof kind === "string" ? kind : kind.unknown
  ));
  return required.every((kind) => kinds.has(kind));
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

function resolveClaimId(
  event: ResolveRequestEvent,
  ids: DecisionIds,
): Result<RecordId, SocialError> {
  let target: string;
  try {
    target = lockTargetFor(event.peer, event.requestId, "resolve_request");
  } catch (error) {
    return failure(
      "claim.target",
      error instanceof Error ? error.message : "invalid claim target",
    );
  }
  const key = claimIdLookupKey(ids.eventKey, "resolve_request", target);
  const id = RecordIdSchema.safeParse(ids.values[key]);
  if (!id.success) {
    return failure("decision_ids.values", `missing stable claim id: ${key}`);
  }
  return { ok: true, value: id.data };
}

function serializedBinding(binding: SocialOriginBinding): string {
  return new TextDecoder().decode(canonicalJson(binding));
}

async function verifiedOrigin(
  verifier: SocialOriginVerifier | undefined,
  proof: unknown,
  binding: SocialOriginBinding,
): Promise<boolean> {
  if (verifier === undefined || proof === undefined) return false;
  try {
    const expected = serializedBinding(binding);
    const result = await verifier.verify(proof, binding);
    return result !== null &&
      result.evidenceId.length > 0 &&
      serializedBinding(result.binding) === expected &&
      serializedBinding(binding) === expected;
  } catch {
    return false;
  }
}

export class SocialService {
  private readonly bounds: PolicyBounds;
  private readonly registry: ExtRegistry;

  constructor(private readonly options: SocialServiceOptions) {
    this.bounds = options.policyBounds ?? defaultPolicyBounds();
    this.registry = options.registry ?? createExtRegistry();
  }

  /** processes only friend-request relay events; inbox effects use a separate delivery port. */
  async handleFriendRelay(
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
        deliveryValue = { target: target.peer_key, originProof: delivery.originProof };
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
      const tx = await this.options.store.begin();
      transaction = tx;
      const snapshot = await tx.load(scope);
      if (snapshot.localPeer !== scope.localPeer) {
        throw new SocialStoreError("unavailable", "loaded owner does not match trusted scope");
      }
      const effective = effectivePolicy(snapshot.policy, this.bounds);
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
        grants = grantsFromRecords(snapshot.appGrants, this.registry, DEFAULT_RECORD_LIMITS);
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
        this.registry,
        this.options.caller,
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
      if ((relayedRequest || relayedOutcome) &&
          relayEdge?.status !== "accepted" && relayEdge?.status !== "allowed") {
        await rollback(tx);
        transaction = undefined;
        return failure("relay_sender", "relay sender is not an accepted friend of the owner");
      }

      if (eventValue.type === "incoming_friend_request" && relayedRequest) {
        const request = eventValue.event;
        const binding: SocialOriginBinding = {
          kind: "incoming_friend_request",
          immediateSender: authenticatedSender,
          target: scope.localPeer,
          event: incomingFriendRequestToWire(request),
        };
        if (!await verifiedOrigin(this.options.originVerifier, deliveryValue?.originProof, binding)) {
          await rollback(tx);
          transaction = undefined;
          return failure("origin_provenance", "relayed request origin could not be verified");
        }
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
        const binding: SocialOriginBinding = {
          kind: "friend_request_outcome",
          immediateSender: authenticatedSender,
          target: scope.localPeer,
          event: friendRequestOutcomeEventToWire(outcome),
        };
        if (!await verifiedOrigin(this.options.originVerifier, deliveryValue?.originProof, binding)) {
          await rollback(tx);
          transaction = undefined;
          return failure("origin_provenance", "relayed outcome origin could not be verified");
        }
      }

      const existing = await tx.loadClaim(claimResult.value.id);
      if (existing !== undefined) {
        transaction = undefined;
        return await settleExisting(
          this.options.store,
          this.options.effects,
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
            this.options.localProfile ?? null,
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
        this.options.store,
        this.options.effects,
        tx,
        decision.value,
        claimResult.value.id,
      );
    } catch (error) {
      if (transaction) await rollback(transaction);
      return { ok: false, error: storeFailure(error) };
    }
  }

  async resolveFriendRequest(
    eventInput: ResolveRequestEvent,
    scopeInput: SocialScope,
    nowInput: UnixMillis,
    idsInput: DecisionIds,
  ): Promise<Result<ResolvedFriendRequest, SocialError>> {
    let event: ResolveRequestEvent;
    let scope: SocialScope;
    let now: UnixMillis;
    let ids: DecisionIds;
    try {
      event = ResolveRequestEventSchema.parse({
        request_id: eventInput.requestId,
        peer: eventInput.peer,
        outcome: eventInput.outcome,
        resolver_profile: eventInput.resolverProfile,
      });
      scope = SocialScopeSchema.parse(scopeInput);
      now = UnixMillisSchema.parse(nowInput);
      ids = DecisionIdsSchema.parse(decisionIdsToWire(idsInput));
    } catch (error) {
      return failure(
        "social service input",
        error instanceof Error ? error.message : "invalid social service input",
      );
    }
    if (!scope.peers.includes(event.peer)) {
      return failure("scope.peers", "scope must include the request peer");
    }
    if (!hasScopeKinds(scope, ["social_policy", "app_grant", "friend_edge", "pending_request"])) {
      return failure("scope.record_kinds", "scope omits records required for request resolution");
    }
    if (event.outcome !== "accepted" && event.outcome !== "rejected") {
      return failure("resolve_request.outcome", "request outcome must be accepted or rejected");
    }
    const claimId = resolveClaimId(event, ids);
    if (!claimId.ok) return claimId;

    let transaction: SocialTransaction | undefined;
    try {
      const tx = await this.options.store.begin();
      transaction = tx;
      const snapshot = await tx.load(scope);
      if (snapshot.localPeer !== scope.localPeer) {
        throw new SocialStoreError("unavailable", "loaded owner does not match trusted scope");
      }
      const effective = effectivePolicy(snapshot.policy, this.bounds);
      if (!effective.ok) {
        await rollback(tx);
        transaction = undefined;
        return failure(
          "social_policy",
          "message" in effective.error ? effective.error.message : effective.error.code,
        );
      }
      const grants = grantsFromRecords(snapshot.appGrants, this.registry, DEFAULT_RECORD_LIMITS);
      const authorization = authorize(
        effective.value.apps,
        grants,
        this.registry,
        this.options.caller,
        { kind: "dataset", name: "friends" },
        "write",
        now,
      );
      if (authorization !== "allow") {
        throw new SocialStoreError("unavailable", "social write authorization denied");
      }

      const existing = await tx.loadClaim(claimId.value);
      let result: SocialServiceResult;
      if (existing?.state === "finalized") {
        const savedClaim = existing.result.decision.delta.claim;
        if (savedClaim?.decision !== event.outcome) {
          throw new SocialStoreError("claim_mismatch", "request resolution differs from saved claim");
        }
        result = existing.result;
      } else if (existing?.state === "pending") {
        if (existing.decision.effects.length > 0) {
          throw new SocialStoreError("unavailable", "request resolution cannot recover external effects");
        }
        result = await tx.applyAndFinalize(claimId.value, []);
      } else {
        const decision = decideResolveRequest(
          snapshot,
          event,
          effective.value,
          now,
          ids,
        );
        if (!decision.ok) {
          await rollback(tx);
          transaction = undefined;
          return decision;
        }
        if (decision.value.effects.length > 0 ||
            decision.value.delta.claim?.id !== claimId.value) {
          throw new SocialStoreError("claim_mismatch", "request resolution claim is invalid");
        }
        if (decision.value.delta.claim.decision !== event.outcome) {
          throw new SocialStoreError("unavailable", "request is not eligible for resolution");
        }
        await tx.claimFirstWins(decision.value);
        result = await tx.applyAndFinalize(claimId.value, []);
      }
      const savedClaim = result.decision.delta.claim;
      if (savedClaim?.decision !== event.outcome) {
        throw new SocialStoreError("claim_mismatch", "request resolution differs from saved claim");
      }
      const updatedPending = result.decision.delta.operations.flatMap((operation) =>
        operation.op === "upsert" &&
        operation.record.kind === "pending_request" &&
        operation.record.record.id === event.requestId
          ? [operation.record.record]
          : []
      )[0];
      const currentPending = updatedPending ??
        snapshot.pendingRequests.find((request) => request.id === event.requestId);
      if (currentPending === undefined || currentPending.from.key !== event.peer) {
        throw new SocialStoreError("claim_mismatch", "resolved request does not match its peer");
      }
      const outcome = FriendRequestOutcomeEventSchema.parse({
        request_id: event.requestId,
        from: scope.localPeer,
        resolved_by: scope.localPeer,
        outcome: event.outcome,
        resolved_at: savedClaim.decidedAt,
        request_deadline: currentPending.expires_at,
      });
      await tx.commit();
      return { ok: true, value: { result, outcome } };
    } catch (error) {
      if (transaction) await rollback(transaction);
      return { ok: false, error: storeFailure(error) };
    }
  }

  /**
   * creates an outbound request for `event.to` and sends it. replaying the same ids replays the
   * saved claim: no second record and no second send. a peer who is blocked, already a friend,
   * ourselves or already has a live request is refused with a claimed drop decision.
   */
  async sendFriendRequest(
    eventInput: SendFriendRequestEvent,
    scopeInput: SocialScope,
    nowInput: UnixMillis,
    idsInput: DecisionIds,
  ): Promise<Result<SentFriendRequest, SocialError>> {
    let event: SendFriendRequestEvent;
    let scope: SocialScope;
    let now: UnixMillis;
    let ids: DecisionIds;
    let requestId: RequestId;
    try {
      const to = parsePeerKey(eventInput.to);
      if (!to.ok) return failure("to", "invalid target peer");
      if (typeof eventInput.introduction?.name !== "string") {
        return failure("introduction", "an introduction needs a name");
      }
      event = { to: to.peer_key, introduction: eventInput.introduction };
      scope = SocialScopeSchema.parse(scopeInput);
      now = UnixMillisSchema.parse(nowInput);
      ids = DecisionIdsSchema.parse(decisionIdsToWire(idsInput));
      requestId = RequestIdSchema.parse(ids.values[requestIdLookupKey(ids.eventKey)]);
    } catch (error) {
      return failure(
        "social service input",
        error instanceof Error ? error.message : "invalid social service input",
      );
    }
    if (!scope.peers.includes(event.to)) return failure("scope.peers", "scope must include the target peer");
    if (!hasScopeKinds(scope, ["social_policy", "app_grant", "friend_edge", "outbound_request"])) {
      return failure("scope.record_kinds", "scope omits records required to send a request");
    }
    const claim = claimReference(ids, "send_friend_request", event.to, requestId);
    if (!claim.ok) return claim;
    const loaded = await loadAuthorized(
      this.options.store,
      this.options.caller,
      this.bounds,
      this.registry,
      scope,
      now,
    );
    if (!loaded.ok) return loaded;
    const { tx, snapshot, policy } = loaded.value;
    let settled: Result<SocialServiceResult, SocialError>;
    try {
      const existing = await tx.loadClaim(claim.value.id);
      if (existing !== undefined) {
        settled = await settleExisting(
          this.options.store,
          this.options.effects,
          tx,
          claim.value.id,
          existing,
        );
      } else {
        const decision = decideSendFriendRequest(snapshot, event, policy, now, ids);
        if (!decision.ok) {
          await rollback(tx);
          return decision;
        }
        if (decision.value.delta.claim?.id !== claim.value.id) {
          throw new SocialStoreError("claim_mismatch", "decision claim does not match the request");
        }
        settled = await settleNew(
          this.options.store,
          this.options.effects,
          tx,
          decision.value,
          claim.value.id,
        );
      }
    } catch (error) {
      await rollback(tx);
      return { ok: false, error: storeFailure(error) };
    }
    if (!settled.ok) return settled;
    return {
      ok: true,
      value: { result: settled.value, outcome: sendOutcome(settled.value, snapshot, event.to) },
    };
  }

  /** blocking sets the peer's edge to blocked; later requests, outcomes and digests from them are dropped. */
  async blockPeer(
    peerInput: PeerKey,
    scopeInput: SocialScope,
    nowInput: UnixMillis,
    idsInput: DecisionIds,
  ): Promise<Result<Decision, SocialError>> {
    const input = this.parseLocal(peerInput, scopeInput, nowInput, idsInput);
    if (!input.ok) return input;
    const { peer, scope, now, ids } = input.value;
    return this.applyLocal(scope, now, (snapshot) =>
      decideBlockPeer(snapshot, { peer }, now, ids));
  }

  /** removing a friend tombstones the edge. */
  async removeFriend(
    peerInput: PeerKey,
    scopeInput: SocialScope,
    nowInput: UnixMillis,
  ): Promise<Result<Decision, SocialError>> {
    const input = this.parseLocal(peerInput, scopeInput, nowInput, undefined);
    if (!input.ok) return input;
    const { peer, scope, now } = input.value;
    return this.applyLocal(scope, now, (snapshot) => decideRemoveFriend(snapshot, { peer }, now));
  }

  /** unblocking soft-deletes the blocked edge so the peer may ask again; a peer that is not blocked is left alone. */
  async unblockPeer(
    peerInput: PeerKey,
    scopeInput: SocialScope,
    nowInput: UnixMillis,
  ): Promise<Result<Decision, SocialError>> {
    const input = this.parseLocal(peerInput, scopeInput, nowInput, undefined);
    if (!input.ok) return input;
    const { peer, scope, now } = input.value;
    return this.applyLocal(scope, now, (snapshot) => decideUnblockPeer(snapshot, { peer }, now));
  }

  /** one page of blocked peers, newest first; the scope must name the peers to look at. */
  async listBlocked(
    scopeInput: SocialScope,
    nowInput: UnixMillis,
    query: BlockedQuery = {},
  ): Promise<Result<BlockedPage, SocialError>> {
    let scope: SocialScope;
    let now: UnixMillis;
    try {
      scope = SocialScopeSchema.parse(scopeInput);
      now = UnixMillisSchema.parse(nowInput);
    } catch (error) {
      return failure(
        "social service input",
        error instanceof Error ? error.message : "invalid social service input",
      );
    }
    if (!hasScopeKinds(scope, ["social_policy", "app_grant", "friend_edge"])) {
      return failure("scope.record_kinds", "scope omits records required for the blocked list");
    }
    const loaded = await loadAuthorized(
      this.options.store,
      this.options.caller,
      this.bounds,
      this.registry,
      scope,
      now,
      "read",
    );
    if (!loaded.ok) return loaded;
    await rollback(loaded.value.tx);
    return { ok: true, value: listBlocked(loaded.value.snapshot, query) };
  }

  /** tombstones requests past their deadline. */
  async pruneExpired(
    scopeInput: SocialScope,
    nowInput: UnixMillis,
  ): Promise<Result<Decision, SocialError>> {
    let scope: SocialScope;
    let now: UnixMillis;
    try {
      scope = SocialScopeSchema.parse(scopeInput);
      now = UnixMillisSchema.parse(nowInput);
    } catch (error) {
      return failure(
        "social service input",
        error instanceof Error ? error.message : "invalid social service input",
      );
    }
    if (!hasScopeKinds(scope, ["social_policy", "app_grant", "pending_request", "outbound_request"])) {
      return failure("scope.record_kinds", "scope omits records required for pruning");
    }
    return this.applyLocal(scope, now, (snapshot, policy) => decidePruneExpired(snapshot, policy, now));
  }

  private parseLocal(
    peerInput: PeerKey,
    scopeInput: SocialScope,
    nowInput: UnixMillis,
    idsInput: DecisionIds | undefined,
  ): Result<{ peer: PeerKey; scope: SocialScope; now: UnixMillis; ids: DecisionIds }, SocialError> {
    try {
      const peer = parsePeerKey(peerInput);
      if (!peer.ok) return failure("peer", "invalid peer");
      const scope = SocialScopeSchema.parse(scopeInput);
      const now = UnixMillisSchema.parse(nowInput);
      const ids = idsInput === undefined
        ? { eventKey: "none", values: {} }
        : DecisionIdsSchema.parse(decisionIdsToWire(idsInput));
      if (!scope.peers.includes(peer.peer_key)) return failure("scope.peers", "scope must include the peer");
      if (!hasScopeKinds(scope, ["social_policy", "app_grant", "friend_edge"])) {
        return failure("scope.record_kinds", "scope omits records required for the edge");
      }
      return { ok: true, value: { peer: peer.peer_key, scope, now, ids } };
    } catch (error) {
      return failure(
        "social service input",
        error instanceof Error ? error.message : "invalid social service input",
      );
    }
  }

  private async applyLocal(
    scope: SocialScope,
    now: UnixMillis,
    decide: (snapshot: SocialSnapshot, policy: EffectiveSocialPolicy) => Result<Decision, SocialError>,
  ): Promise<Result<Decision, SocialError>> {
    const loaded = await loadAuthorized(
      this.options.store,
      this.options.caller,
      this.bounds,
      this.registry,
      scope,
      now,
    );
    if (!loaded.ok) return loaded;
    const { tx, snapshot, policy } = loaded.value;
    try {
      const decision = decide(snapshot, policy);
      if (!decision.ok) {
        await rollback(tx);
        return decision;
      }
      await tx.apply(decision.value.delta);
      await tx.commit();
      return decision;
    } catch (error) {
      await rollback(tx);
      return { ok: false, error: storeFailure(error) };
    }
  }
}

function sendOutcome(
  result: SocialServiceResult,
  snapshot: SocialSnapshot,
  to: PeerKey,
): SendFriendRequestOutcome {
  const decision = result.decision.delta.claim?.decision;
  if (decision === "sent") {
    const created = result.decision.delta.operations.flatMap((operation) =>
      operation.op === "upsert" && operation.record.kind === "outbound_request"
        ? [operation.record.record.id]
        : []
    )[0];
    if (created !== undefined) return { kind: "sent", requestId: RequestIdSchema.parse(created) };
  }
  if (decision === "drop_self") return { kind: "refused", reason: "self" };
  if (decision === "drop_blocked") return { kind: "refused", reason: "blocked" };
  if (decision === "drop_already_friend") return { kind: "refused", reason: "already_friend" };
  const live = snapshot.outboundRequests.find((request) =>
    request.to.key === to && request.status === "pending" && request.deleted_at == null
  );
  return live === undefined
    ? { kind: "refused", reason: "duplicate_pending" }
    : { kind: "existing", requestId: RequestIdSchema.parse(live.id) };
}
