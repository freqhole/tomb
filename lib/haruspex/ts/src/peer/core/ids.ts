// ids, scopes and the store a peer core needs. claim ids are derived from the lock target, not
// drawn from the id source: a resent request must hit the same claim to be deduplicated.

import type { PeerKey } from "../../identity/index.js";
import type { SocialScope, SocialSnapshot, SocialStore } from "../../social/core/contracts.js";
import {
  claimIdForTarget,
  claimIdLookupKey,
  lockTargetFor,
  recordIdLookupKey,
  requestIdLookupKey,
  type DecisionIds,
} from "../../social/core/decision.js";
import { appGrantRecordFromWire } from "../../social/access/grant.js";
import { createMemorySocialStore } from "../../social/store/memory.js";
import { defaultSocialPolicy } from "../../social/policy/validate.js";
import type { Caller } from "../../social/access/scope.js";

/** the app name the peer core acts as; the store must grant it read and write access to the friends dataset. */
export const PEER_CORE_CALLER: Caller = { app: "haruspex.peer-core" };

const ALL_KINDS = [
  "social_policy", "app_grant", "friend_edge", "pending_request", "outbound_request",
] as const;

export function scopeFor(
  local: PeerKey, peers: readonly PeerKey[], recordKinds: readonly SocialScope["recordKinds"][number][] = ALL_KINDS,
): SocialScope {
  return {
    localPeer: local,
    peers: [...new Set([...peers, local])],
    recordKinds: [...recordKinds],
    groupIds: [],
  };
}

export interface DecisionRequest {
  readonly eventKey: string;
  readonly kind: string;
  readonly peer: PeerKey;
  readonly requestId: string;
  /** host-chosen id for the edge a decision may create. */
  readonly edgeId?: string;
}

export function decisionIds(request: DecisionRequest): DecisionIds {
  const target = lockTargetFor(request.peer, request.requestId, request.kind);
  const values: Record<string, string> = {
    [claimIdLookupKey(request.eventKey, request.kind, target)]: claimIdForTarget(target),
    [requestIdLookupKey(request.eventKey)]: request.requestId,
  };
  if (request.edgeId !== undefined) {
    values[recordIdLookupKey(request.eventKey, "friend_edge", request.peer)] = request.edgeId;
  }
  return { eventKey: request.eventKey, values };
}

/** the first snapshot of a peer's store: default policy, plus the grant that lets the peer core write friends. */
export function peerCoreSnapshot(local: PeerKey): SocialSnapshot {
  return {
    localPeer: local,
    policy: defaultSocialPolicy(),
    edges: [],
    pendingRequests: [],
    outboundRequests: [],
    relayedRequests: [],
    relayedOutcomes: [],
    rateWindows: [],
    relayItems: [],
    appGrants: [appGrantRecordFromWire({
      id: "peer-core-friends-grant",
      rev: 0,
      updated_at: 1,
      deleted_at: null,
      v: 1,
      ext: {},
      extra: {},
      app: PEER_CORE_CALLER.app,
      scopes: [
        { scope: { kind: "dataset", name: "friends" }, verb: "write" },
        { scope: { kind: "dataset", name: "friends" }, verb: "read" },
      ],
      granted_at: 1,
      expires_at: null,
    })],
    groupMemberships: null,
  };
}

export function createPeerCoreStore(local: PeerKey): SocialStore {
  return createMemorySocialStore(peerCoreSnapshot(local));
}
