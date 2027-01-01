// local request resolution: the owner accepts or rejects a pending request and gets the outcome
// event to deliver back to the requester.

import { DEFAULT_RECORD_LIMITS } from "../../record/extra.js";
import type { PeerKey } from "../../identity/index.js";
import type { ExtRegistry } from "../../record/ext_registry.js";
import {
  DecisionIdsSchema,
  FriendRequestOutcomeEventSchema,
  claimIdLookupKey,
  decisionIdsToWire,
  lockTargetFor,
  type DecisionIds,
  type FriendRequestOutcomeEvent,
} from "../core/decision.js";
import {
  ResolveRequestEventSchema,
  SocialScopeSchema,
  SocialStoreError,
  type Result,
  type ResolveRequestEvent,
  type SocialError,
  type SocialScope,
  type SocialServiceResult,
  type SocialTransaction,
} from "../core/contracts.js";
import { decideResolveRequest } from "../request/decide.js";
import {
  failure,
  hasScopeKinds,
  rollback,
  storeFailure,
  type SocialServiceOptions,
} from "./support.js";
import { effectivePolicy, type PolicyBounds } from "../policy/validate.js";
import { grantsFromRecords } from "../access/grant.js";
import { authorize } from "../access/rules.js";
import {
  RecordIdSchema,
  UnixMillisSchema,
  type RecordId,
  type UnixMillis,
} from "../core/primitives.js";

export interface ResolvedFriendRequest {
  readonly result: SocialServiceResult;
  readonly outcome: FriendRequestOutcomeEvent;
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

export async function resolveFriendRequest(
  options: SocialServiceOptions,
  bounds: PolicyBounds,
  registry: ExtRegistry,
  eventInput: ResolveRequestEvent,
  scopeInput: SocialScope,
  nowInput: UnixMillis,
  idsInput: DecisionIds,
  writeIgnore?: (tx: SocialTransaction, peer: PeerKey, now: UnixMillis) => Promise<unknown>,
): Promise<Result<ResolvedFriendRequest | { result: SocialServiceResult; outcome: null }, SocialError>> {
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
  if (writeIgnore ? event.outcome !== "ignored" : event.outcome !== "accepted" && event.outcome !== "rejected") {
    return failure("resolve_request.outcome", writeIgnore ? "request outcome must be ignored" : "request outcome must be accepted or rejected");
  }
  const claimId = resolveClaimId(event, ids);
  if (!claimId.ok) return claimId;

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
    const grants = grantsFromRecords(snapshot.appGrants, registry, DEFAULT_RECORD_LIMITS);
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
      await writeIgnore?.(tx, event.peer, now);
    }
    const savedClaim = result.decision.delta.claim;
    if (savedClaim?.decision !== event.outcome) {
      throw new SocialStoreError("claim_mismatch", "request resolution differs from saved claim");
    }
    if (event.outcome === "ignored") {
      await tx.commit();
      return { ok: true, value: { result, outcome: null } };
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
