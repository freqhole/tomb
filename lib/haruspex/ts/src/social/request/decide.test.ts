import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import type { AcceptFacts } from "./accept.js";
import { friendEdgeSchema } from "../../record/friend-edge.js";
import {
  defaultPolicyBounds,
  defaultSocialPolicy,
  effectivePolicy,
} from "../policy/validate.js";
import {
  decideFriendRequestOutcome,
  decideIncomingFriendRequest,
  decideResolveRequest,
} from "./decide.js";
import type {
  DecisionIds,
  FriendRequestOutcomeEvent,
  IncomingFriendRequest,
} from "../core/decision.js";
import type {
  EffectiveSocialPolicy,
  ResolveRequestEvent,
  SocialSnapshot,
} from "../core/contracts.js";
import { ResolveRequestEventSchema, SocialSnapshotSchema } from "../core/contracts.js";
import {
  claimIdForTarget,
  claimIdLookupKey,
  FriendRequestOutcomeEventSchema,
  IncomingFriendRequestSchema,
  lockTargetFor,
} from "../core/decision.js";
import { outboundRequestFromWire } from "../core/model.js";
import { edgeOperation } from "../../testing/social/edge-operation.js";
import type { UnixMillis } from "../core/primitives.js";
import type { PeerKey } from "../../identity/index.js";

function decisionIds(eventKey: string, eventKind: string, peer: PeerKey, requestId: string) {
  const target = lockTargetFor(peer, requestId, eventKind);
  return {
    eventKey,
    values: {
      [claimIdLookupKey(eventKey, eventKind, target)]: claimIdForTarget(target),
    },
  } as DecisionIds;
}

interface RequestTransitionCase {
  name: string;
  request_id: string;
  expected_claim_id: string | null;
  source: string;
  request_mode: "everyone" | "nobody";
  relayed_requests: "same_as_direct" | "drop";
  gossip_invites: "same_as_direct" | "drop";
  outbound_pending: boolean;
  blocked: boolean;
  now: number;
  sent_at: number | null;
  expires_at: number | null;
  ttl_days: number;
  expected_claim: string | null;
  expected_status: string | null;
  expected_expires_at: number | null;
  expected_edge?: ExpectedEdge | null;
  expected_effects?: unknown[];
}

interface ExpectedEdge {
  status: string;
  direction: string;
  rev: number;
  deleted: boolean;
}

const transitions = JSON.parse(readFileSync(
  new URL("../../../../rust/fixtures/social/request-transitions.json", import.meta.url),
  "utf8",
)) as {
  local_peer: string;
  remote_peer: string;
  cases: RequestTransitionCase[];
};

describe("C0 decision contracts", () => {
  it("drops blocked peers before incoming effects", () => {
    const snapshot = {
      localPeer: "ed25519-v1:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      edges: [{ peer_key: "ed25519-v1:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", status: "blocked" }],
    } as unknown as SocialSnapshot;
    const event = {
      requestId: "request",
      from: "ed25519-v1:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      source: "direct",
    } as IncomingFriendRequest;
    const policy = { requestMode: "everyone", accept: { relayedRequests: "same_as_direct", gossipInvites: "same_as_direct" } } as unknown as EffectiveSocialPolicy;
    const result = decideIncomingFriendRequest(
      snapshot,
      event,
      policy,
      { friendStatus: "blocked", isFriend: true, hasOutboundRequest: true } as AcceptFacts,
      1 as UnixMillis,
      decisionIds(
        "event",
        "incoming_friend_request",
        "ed25519-v1:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as PeerKey,
        "request",
      ),
    );
    expect(result).toMatchObject({
      ok: true,
      value: {
        delta: {
          claim: null,
          operations: [],
        },
        effects: [],
      },
    });
  });

  it.each(transitions.cases)("matches shared request transition fixture: $name", (testCase) => {
    const event = IncomingFriendRequestSchema.parse({
      request_id: testCase.request_id,
      from: transitions.remote_peer,
      introduction: {
        name: "peer",
        bio: null,
        avatar: null,
        accent: null,
        message: "hello",
        via: null,
        vouched_by: null,
      },
      sent_at: testCase.sent_at,
      expires_at: testCase.expires_at,
      relayed_by: null,
      source: testCase.source,
    });
    const outbound = testCase.outbound_pending
      ? [outboundRequestFromWire({
          id: `outbound-${testCase.request_id}`,
          rev: 0,
          updated_at: 1,
          deleted_at: null,
          v: 1,
          ext: {},
          extra: {},
          to: { key: transitions.remote_peer, card: null },
          sent_at: 1,
          expires_at: null,
          status: "pending",
        })]
      : [];
    const edge = testCase.blocked
      ? [friendEdgeSchema().parse({
          id: `blocked-${testCase.request_id}`,
          rev: 0,
          updated_at: 1,
          deleted_at: null,
          v: 1,
          peer_key: transitions.remote_peer,
          peer_key_status: "resolved",
          iroh_node_id: null,
          status: "blocked",
          direction: "inbound",
          alias: null,
          tags: [],
          card: null,
          last_seen_at: null,
          created_at: 1,
          ext: {},
        })]
      : [];
    const snapshot = SocialSnapshotSchema.parse({
      localPeer: transitions.local_peer,
      policy: defaultSocialPolicy(),
      edges: edge,
      pendingRequests: [],
      outboundRequests: outbound,
      relayedRequests: [],
      relayedOutcomes: [],
      rateWindows: [],
      relayItems: [],
      appGrants: [],
      groupMemberships: null,
    });
    const userPolicy = defaultSocialPolicy();
    const policy = effectivePolicy({
      ...userPolicy,
      requestMode: testCase.request_mode,
      accept: {
        ...userPolicy.accept,
        relayedRequests: testCase.relayed_requests,
        gossipInvites: testCase.gossip_invites,
      },
      relay: { ...userPolicy.relay, ttlDays: testCase.ttl_days },
    }, defaultPolicyBounds());
    if (!policy.ok) throw new Error("invalid transition fixture policy");
    const facts: AcceptFacts = {
      isFriend: false,
      hasOutboundRequest: false,
      friendStatus: null,
      knownIdentity: false,
      vouchedSources: [],
      access: [],
      relayedBy: null,
      validInviteCode: false,
    };
    const result = decideIncomingFriendRequest(
      snapshot,
      event,
      policy.value,
      facts,
      testCase.now as UnixMillis,
      decisionIds(
        `event-${testCase.request_id}`,
        "incoming_friend_request",
        transitions.remote_peer as PeerKey,
        testCase.request_id,
      ),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.delta.claim?.decision ?? null).toBe(testCase.expected_claim);
    expect(result.value.delta.claim?.id ?? null).toBe(testCase.expected_claim_id);
    if (testCase.expected_claim_id !== null) {
      expect(`claim/${result.value.delta.claim?.target}`).toBe(testCase.expected_claim_id);
    }
    const pending = result.value.delta.operations.find((operation) =>
      operation.op === "upsert" && operation.record.kind === "pending_request"
    );
    if (testCase.expected_status === null) {
      expect(pending).toBeUndefined();
    } else {
      expect(pending).toMatchObject({
        op: "upsert",
        record: {
          kind: "pending_request",
          record: {
            status: testCase.expected_status,
            expires_at: testCase.expected_expires_at,
          },
        },
      });
    }
    if (testCase.expected_edge !== undefined) {
      expect(edgeOperation(result.value.delta.operations)).toEqual(testCase.expected_edge);
    }
    if (testCase.expected_effects !== undefined) {
      expect(result.value.effects.map((effect) => effect.kind)).toEqual(testCase.expected_effects);
    }
    if (testCase.expected_status === "accepted" && testCase.outbound_pending) {
      expect(result.value.delta.operations).toContainEqual(expect.objectContaining({
        op: "upsert",
        record: expect.objectContaining({
          kind: "outbound_request",
          record: expect.objectContaining({ status: "accepted" }),
        }),
      }));
    }
  });

  it("applies an outcome only to a matching pending outbound request", () => {
    const requestId = "outcome-request";
    const outbound = outboundRequestFromWire({
      id: requestId,
      rev: 2,
      updated_at: 5,
      deleted_at: null,
      v: 1,
      ext: {},
      extra: {},
      to: { key: transitions.remote_peer, card: null },
      sent_at: 5,
      expires_at: 2000,
      status: "pending",
    });
    const snapshot = SocialSnapshotSchema.parse({
      localPeer: transitions.local_peer,
      policy: defaultSocialPolicy(),
      edges: [],
      pendingRequests: [],
      outboundRequests: [outbound],
      relayedRequests: [],
      relayedOutcomes: [],
      rateWindows: [],
      relayItems: [],
      appGrants: [],
      groupMemberships: null,
    });
    const event: FriendRequestOutcomeEvent = FriendRequestOutcomeEventSchema.parse({
      request_id: requestId,
      from: transitions.remote_peer,
      resolved_by: transitions.remote_peer,
      outcome: "accepted",
      resolved_at: 1000,
      request_deadline: 2000,
    });
    const policy = effectivePolicy(defaultSocialPolicy(), defaultPolicyBounds());
    if (!policy.ok) throw new Error("invalid default transition policy");
    const ids = decisionIds(
      "outcome-event",
      "friend_request_outcome",
      transitions.remote_peer as PeerKey,
      requestId,
    );

    const result = decideFriendRequestOutcome(
      snapshot,
      event,
      policy.value,
      1000 as UnixMillis,
      ids,
    );
    expect(result).toMatchObject({
      ok: true,
      value: {
        delta: {
          claim: { decision: "accepted" },
          operations: [{
            op: "upsert",
            record: {
              kind: "outbound_request",
              record: { id: requestId, rev: 3, status: "accepted" },
            },
          }, {
            op: "upsert",
            record: {
              kind: "friend_edge",
              record: {
                id: `${claimIdForTarget(lockTargetFor(transitions.remote_peer as PeerKey, requestId, "friend_request_outcome"))}/friend_edge`,
                peer_key: transitions.remote_peer,
                status: "accepted",
                direction: "outbound",
                peer_key_status: "resolved",
              },
            },
          }],
        },
      },
    });

    const noPending = decideFriendRequestOutcome(
      { ...snapshot, outboundRequests: [] },
      event,
      policy.value,
      1000 as UnixMillis,
      ids,
    );
    expect(noPending).toMatchObject({
      ok: true,
      value: {
        delta: {
          claim: { decision: "drop_without_pending_outbound" },
          operations: [],
        },
      },
    });
  });

  it("keeps resolver decisions explicit", () => {
    const snapshot = {
      localPeer: "ed25519-v1:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      edges: [],
      pendingRequests: [],
    } as unknown as SocialSnapshot;
    const event: ResolveRequestEvent = ResolveRequestEventSchema.parse({
      request_id: "request",
      peer: "ed25519-v1:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      outcome: "accepted",
      resolver_profile: { name: "b", bio: "", avatar: "", accent: 0 },
    });
    const policy = {} as EffectiveSocialPolicy;
    const result = decideResolveRequest(
      snapshot,
      event,
      policy,
      1 as UnixMillis,
      decisionIds(
        "event",
        "resolve_request",
        "ed25519-v1:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as PeerKey,
        "request",
      ),
    );
    expect(result).toMatchObject({
      ok: true,
      value: {
        delta: {
          claim: { decision: "drop_without_pending_request" },
          operations: [],
        },
      },
    });
  });
});
