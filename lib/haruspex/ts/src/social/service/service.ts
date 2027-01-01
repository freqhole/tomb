import { parsePeerKey, type PeerKey } from "../../identity/index.js";
import { createExtRegistry, type ExtRegistry } from "../../record/ext_registry.js";
import {
  DecisionIdsSchema,
  decisionIdsToWire,
  requestIdLookupKey,
  type DecisionIds,
} from "../core/decision.js";
import {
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
  type SocialTransaction,
} from "../core/contracts.js";
import { claimReference } from "../core/decide-shared.js";
import { listBlocked, type BlockedPage, type BlockedQuery } from "../friend/blocked.js";
import {
  decideBlockPeer,
  decidePruneExpired,
  decideRemoveFriend,
  decideSendFriendRequest,
  decideUnblockPeer,
  type SendFriendRequestEvent,
} from "../request/decide.js";
import {
  applyLocalDecision,
  failure,
  hasScopeKinds,
  loadAuthorized,
  rollback,
  settleExisting,
  settleNew,
  storeFailure,
  type SocialServiceOptions,
} from "./support.js";
import { handleFriendRelay, type FriendRelayEvent, type RelayDeliveryContext } from "./relay.js";
import { resolveFriendRequest, type ResolvedFriendRequest } from "./resolve.js";
import { defaultPolicyBounds, type PolicyBounds } from "../policy/validate.js";
import {
  RequestIdSchema,
  UnixMillisSchema,
  type RequestId,
  type UnixMillis,
} from "../core/primitives.js";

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
    return handleFriendRelay(
      this.options,
      this.bounds,
      this.registry,
      event,
      scopeInput,
      authenticatedSender,
      nowInput,
      idsInput,
      delivery,
    );
  }

  async resolveFriendRequest(
    eventInput: ResolveRequestEvent,
    scopeInput: SocialScope,
    nowInput: UnixMillis,
    idsInput: DecisionIds,
  ): Promise<Result<ResolvedFriendRequest, SocialError>> {
    const result = await resolveFriendRequest(
      this.options,
      this.bounds,
      this.registry,
      eventInput,
      scopeInput,
      nowInput,
      idsInput,
    );
    if (!result.ok) return result;
    const { result: decision, outcome } = result.value;
    if (!outcome) throw new Error("a transmitted request outcome was expected");
    return { ok: true, value: { result: decision, outcome } };
  }

  ignoreFriendRequest(
    event: Omit<ResolveRequestEvent, "outcome">,
    scope: SocialScope,
    now: UnixMillis,
    ids: DecisionIds,
    writeIgnore: NonNullable<Parameters<typeof resolveFriendRequest>[7]>,
  ) {
    return resolveFriendRequest(this.options, this.bounds, this.registry, { ...event, outcome: "ignored" },
      scope, now, ids, writeIgnore);
  }

  /**
   * creates an outbound request for `event.to` and sends it, or stages caller-owned delivery in
   * the same transaction. replaying the same ids replays the
   * saved claim: no second record and no second send. a peer who is blocked, already a friend,
   * ourselves or already has a live request is refused with a claimed drop decision.
   */
  async sendFriendRequest(
    eventInput: SendFriendRequestEvent,
    scopeInput: SocialScope,
    nowInput: UnixMillis,
    idsInput: DecisionIds,
    stage?: (tx: SocialTransaction, decision: Decision) => Promise<void>,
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
        if (stage && existing.state === "pending" && existing.decision.effects.length === 0) {
          await stage(tx, existing.decision);
        }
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
        if (stage) await stage(tx, decision.value);
        settled = await settleNew(
          this.options.store,
          this.options.effects,
          tx,
          stage ? { ...decision.value, effects: [] } : decision.value,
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

  /** removing a friend tombstones the edge and cancels a request still waiting for them. */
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

  private applyLocal(
    scope: SocialScope,
    now: UnixMillis,
    decide: (snapshot: SocialSnapshot, policy: EffectiveSocialPolicy) => Result<Decision, SocialError>,
  ): Promise<Result<Decision, SocialError>> {
    return applyLocalDecision(
      this.options.store,
      this.options.caller,
      this.bounds,
      this.registry,
      scope,
      now,
      decide,
    );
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
