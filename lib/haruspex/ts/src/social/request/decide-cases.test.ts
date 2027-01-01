import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import type { PeerKey } from "../../identity/index.js";
import { friendEdgeSchema } from "../../record/friend-edge.js";
import type { AcceptFacts } from "./accept.js";
import { SocialSnapshotSchema, type EffectiveSocialPolicy, type SocialSnapshot } from "../core/contracts.js";
import {
  decideBlockPeer,
  decideFriendRequestOutcome,
  decideIncomingFriendRequest,
  decidePruneExpired,
  decideRemoveFriend,
  decideSendFriendRequest,
} from "./decide.js";
import { edgeOperation } from "../../testing/social/edge-operation.js";
import {
  claimIdForTarget,
  claimIdLookupKey,
  FriendRequestOutcomeEventSchema,
  IncomingFriendRequestSchema,
  lockTargetFor,
  recordIdLookupKey,
  requestIdLookupKey,
  type DecisionIds,
  type Introduction,
} from "../core/decision.js";
import { outboundRequestFromWire } from "../core/model.js";
import { defaultPolicyBounds, defaultSocialPolicy, effectivePolicy } from "../policy/validate.js";
import type { UnixMillis } from "../core/primitives.js";

interface Fixture {
  local_peer: PeerKey;
  remote_peer: PeerKey;
  outcome_cases: {
    name: string; request_id: string; expected_claim_id: string | null; outcome: string; outbound_pending: boolean;
    outbound_expires_at: number | null; event_deadline: number | null; blocked: boolean;
    now: number; expected_claim: string | null; expected_outbound_status: string | null;
    expected_edge: unknown;
  }[];
  send_cases: {
    name: string; request_id: string; expected_claim_id: string; to: "local" | "remote"; blocked: boolean;
    already_friend: boolean; pending_outbound: boolean; now: number; ttl_days: number;
    introduction: {
      name: string; bio: string | null; avatar: string | null; accent: number | null;
      message: string | null;
    };
    expected_claim: string;
    expected_outbound: { status: string; sent_at: number; expires_at: number } | null;
    expected_effects: unknown[];
  }[];
  local_cases: {
    name: string; command: "block" | "remove";
    existing_edge: { status: string; deleted: boolean } | null; now: number;
    expected_edge: unknown;
  }[];
}

const fixture = JSON.parse(readFileSync(
  new URL("../../../../rust/fixtures/social/request-transitions.json", import.meta.url),
  "utf8",
)) as Fixture;

const local = fixture.local_peer;
const remote = fixture.remote_peer;

function edge(status: string, deleted = false) {
  return friendEdgeSchema().parse({
    id: "existing-edge",
    rev: 0,
    updated_at: 1,
    deleted_at: deleted ? 1 : null,
    v: 1,
    peer_key: remote,
    peer_key_status: "resolved",
    iroh_node_id: null,
    status,
    direction: "inbound",
    alias: null,
    tags: [],
    card: null,
    last_seen_at: null,
    created_at: 1,
    ext: {},
  });
}

function outbound(id: string, expiresAt: number | null, status = "pending") {
  return outboundRequestFromWire({
    id,
    rev: 0,
    updated_at: 1,
    deleted_at: null,
    v: 1,
    ext: {},
    extra: {},
    to: { key: remote, card: null },
    sent_at: 1,
    expires_at: expiresAt,
    status,
  });
}

function snapshot(edges: unknown[] = [], outboundRequests: unknown[] = []): SocialSnapshot {
  return SocialSnapshotSchema.parse({
    localPeer: local,
    policy: defaultSocialPolicy(),
    edges,
    pendingRequests: [],
    outboundRequests,
    relayedRequests: [],
    relayedOutcomes: [],
    rateWindows: [],
    relayItems: [],
    appGrants: [],
    groupMemberships: null,
  });
}

function policy(ttlDays = 1): EffectiveSocialPolicy {
  const base = defaultSocialPolicy();
  const effective = effectivePolicy(
    { ...base, relay: { ...base.relay, ttlDays } },
    defaultPolicyBounds(),
  );
  if (!effective.ok) throw new Error("invalid policy");
  return effective.value;
}

function ids(eventKey: string, kind: string, peer: PeerKey, requestId: string): DecisionIds {
  const target = lockTargetFor(peer, requestId, kind);
  return {
    eventKey,
    values: {
      [claimIdLookupKey(eventKey, kind, target)]: claimIdForTarget(target),
      [requestIdLookupKey(eventKey)]: requestId,
    },
  };
}

function expectClaimId(
  claim: { readonly id: string; readonly target: string } | null | undefined,
  expectedId: string,
): void {
  expect(claim?.id).toBe(expectedId);
  expect(`claim/${claim?.target}`).toBe(expectedId);
}

describe("shared outcome cases", () => {
  it.each(fixture.outcome_cases)("$name", (testCase) => {
    const edges = testCase.blocked ? [edge("blocked")] : [];
    const requests = testCase.outbound_pending
      ? [outbound(testCase.request_id, testCase.outbound_expires_at)]
      : [];
    const event = FriendRequestOutcomeEventSchema.parse({
      request_id: testCase.request_id,
      from: remote,
      resolved_by: remote,
      outcome: testCase.outcome,
      resolved_at: testCase.now,
      request_deadline: testCase.event_deadline,
    });
    const result = decideFriendRequestOutcome(
      snapshot(edges, requests),
      event,
      policy(),
      testCase.now as UnixMillis,
      ids(`event-${testCase.request_id}`, "friend_request_outcome", remote, testCase.request_id),
    );
    if (!result.ok) throw new Error("decision failed");
    expect(result.value.delta.claim?.decision ?? null).toBe(testCase.expected_claim);
    if (testCase.expected_claim_id === null) {
      expect(result.value.delta.claim).toBeNull();
    } else {
      expectClaimId(result.value.delta.claim, testCase.expected_claim_id);
    }
    expect(result.value.effects).toEqual([]);
    const updated = result.value.delta.operations.find((operation) =>
      operation.op === "upsert" && operation.record.kind === "outbound_request"
    );
    expect(
      updated?.op === "upsert" && updated.record.kind === "outbound_request"
        ? updated.record.record.status
        : null,
    ).toBe(testCase.expected_outbound_status);
    expect(edgeOperation(result.value.delta.operations)).toEqual(testCase.expected_edge);
  });
});

describe("shared send cases", () => {
  it.each(fixture.send_cases)("$name", (testCase) => {
    const to = testCase.to === "local" ? local : remote;
    const edges = testCase.blocked ? [edge("blocked")] : testCase.already_friend ? [edge("accepted")] : [];
    const requests = testCase.pending_outbound ? [outbound("older-request", null)] : [];
    const introduction: Introduction = {
      ...testCase.introduction,
      via: null,
      vouchedBy: null,
    };
    const result = decideSendFriendRequest(
      snapshot(edges, requests),
      { to, introduction },
      policy(testCase.ttl_days),
      testCase.now as UnixMillis,
      ids(`event-${testCase.request_id}`, "send_friend_request", to, testCase.request_id),
    );
    if (!result.ok) throw new Error("decision failed");
    expect(result.value.delta.claim?.decision).toBe(testCase.expected_claim);
    expectClaimId(result.value.delta.claim, testCase.expected_claim_id);
    expect(result.value.effects.map((effect) => effect.kind)).toEqual(testCase.expected_effects);
    const created = result.value.delta.operations.find((operation) =>
      operation.op === "upsert" && operation.record.kind === "outbound_request"
    );
    if (testCase.expected_outbound === null) {
      expect(created).toBeUndefined();
    } else {
      expect(created).toMatchObject({
        record: {
          record: {
            id: testCase.request_id,
            rev: 0,
            status: testCase.expected_outbound.status,
            sent_at: testCase.expected_outbound.sent_at,
            expires_at: testCase.expected_outbound.expires_at,
            to: { key: remote },
          },
        },
      });
      expect(result.value.effects[0]?.id).toBe(`${testCase.expected_claim_id}/effect/0`);
    }
  });

  it("needs a host-supplied request id", () => {
    const result = decideSendFriendRequest(
      snapshot(),
      { to: remote, introduction: { name: "n", bio: null, avatar: null, accent: null, message: null, via: null, vouchedBy: null } },
      policy(),
      1000 as UnixMillis,
      { eventKey: "e", values: {} },
    );
    expect(result).toMatchObject({ ok: false, error: { code: "invalid_record" } });
  });
});

describe("shared local cases", () => {
  it.each(fixture.local_cases)("$name", (testCase) => {
    const edges = testCase.existing_edge === null
      ? []
      : [edge(testCase.existing_edge.status, testCase.existing_edge.deleted)];
    const eventKey = "local-event";
    const values = { [recordIdLookupKey(eventKey, "friend_edge", remote)]: "new-edge" };
    const result = testCase.command === "block"
      ? decideBlockPeer(snapshot(edges), { peer: remote }, testCase.now as UnixMillis, { eventKey, values })
      : decideRemoveFriend(snapshot(edges), { peer: remote }, testCase.now as UnixMillis);
    if (!result.ok) throw new Error("decision failed");
    expect(result.value.delta.claim).toBeNull();
    expect(result.value.effects).toEqual([]);
    expect(edgeOperation(result.value.delta.operations)).toEqual(testCase.expected_edge);
  });

  it("revives a removed edge instead of adding a second record", () => {
    const result = decideBlockPeer(
      snapshot([edge("accepted", true)]),
      { peer: remote },
      2000 as UnixMillis,
      { eventKey: "e", values: {} },
    );
    expect(result).toMatchObject({
      ok: true,
      value: { delta: { operations: [{ record: { record: { id: "existing-edge", rev: 1, status: "blocked", deleted_at: null } } }] } },
    });
  });

  it("refuses to create a blocked edge without an id", () => {
    const result = decideBlockPeer(snapshot(), { peer: remote }, 1000 as UnixMillis, { eventKey: "e", values: {} });
    expect(result).toMatchObject({ ok: false, error: { code: "invalid_record" } });
  });

  it("a removed edge no longer blocks or befriends", () => {
    const result = decideSendFriendRequest(
      snapshot([edge("blocked", true)]),
      { to: remote, introduction: { name: "n", bio: null, avatar: null, accent: null, message: null, via: null, vouchedBy: null } },
      policy(),
      1000 as UnixMillis,
      ids("e", "send_friend_request", remote, "r1"),
    );
    expect(result).toMatchObject({ ok: true, value: { delta: { claim: { decision: "sent" } } } });
  });
});

describe("outcome effects and pruning", () => {
  const facts: AcceptFacts = {
    isFriend: false, hasOutboundRequest: false, friendStatus: null, knownIdentity: false,
    vouchedSources: [], access: [], relayedBy: null, validInviteCode: false,
  };
  const incoming = (source: string) => IncomingFriendRequestSchema.parse({
    request_id: "req-1",
    from: remote,
    introduction: { name: "them", bio: null, avatar: null, accent: null, message: null, via: null, vouched_by: null },
    sent_at: 10,
    expires_at: null,
    relayed_by: null,
    source,
  });

  it("a policy rejection replies with friend-reject", () => {
    const base = defaultSocialPolicy();
    const effective = effectivePolicy(
      { ...base, accept: { ...base.accept, rules: [{ when: { type: "has_outbound_request" }, then: "reject" }] } },
      defaultPolicyBounds(),
    );
    if (!effective.ok) throw new Error("invalid policy");
    const result = decideIncomingFriendRequest(
      snapshot([], [outbound("mine", null)]),
      incoming("direct"),
      effective.value,
      facts,
      1000 as UnixMillis,
      ids("e", "incoming_friend_request", remote, "req-1"),
    );
    if (!result.ok) throw new Error("decision failed");
    expect(result.value.delta.claim?.decision).toBe("rejected");
    expect(edgeOperation(result.value.delta.operations)).toBeNull();
    expect(result.value.effects.map((effect) => effect.kind)).toEqual([{
      type: "send",
      to: remote,
      message: {
        type: "friend-reject",
        v: 1,
        fromNodeId: local,
        requestId: "req-1",
        resolvedAt: 1000,
        requestDeadline: 10 + 60 * 86_400_000,
      },
    }]);
  });

  it("prune leaves already removed records alone", () => {
    const removed = { ...outbound("gone", 5), deleted_at: 6 };
    const result = decidePruneExpired(snapshot([], [removed, outbound("late", 5)]), policy(), 10 as UnixMillis);
    if (!result.ok) throw new Error("decision failed");
    expect(result.value.delta.operations.map((operation) => operation.op === "tombstone" ? operation.id : null))
      .toEqual(["late"]);
  });
});
