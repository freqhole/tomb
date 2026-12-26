import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import type { PeerKey } from "../../identity/index.js";
import { friendEdgeSchema } from "../../record/friend-edge.js";
import type { AcceptFacts } from "../request/accept.js";
import { ResolveRequestEventSchema, SocialSnapshotSchema, type SocialSnapshot } from "../core/contracts.js";
import {
  decideFriendRequestOutcome,
  decideIncomingFriendRequest,
  decideResolveRequest,
} from "../request/decide.js";
import { decideContactCard, decideLastSeen } from "../friend/decide.js";
import {
  claimIdForTarget,
  claimIdLookupKey,
  FriendRequestOutcomeEventSchema,
  IncomingFriendRequestSchema,
  lockTargetFor,
  requestIdLookupKey,
  type DecisionIds,
} from "../core/decision.js";
import { outboundRequestFromWire, pendingRequestFromWire } from "../core/model.js";
import { defaultPolicyBounds, defaultSocialPolicy, effectivePolicy } from "../policy/validate.js";
import type { UnixMillis } from "../core/primitives.js";
import { edgeOperation } from "../../testing/social/edge-operation.js";

interface StoredCard { name: string; bio: string | null; avatar: string | null; accent: number | null }
interface CardInput { name: string; bio: string | null; accent: number | null }
interface ExistingEdge { status: string; deleted: boolean; card: StoredCard | null; last_seen_at: number | null }

interface Fixture {
  local_peer: PeerKey;
  remote_peer: PeerKey;
  other_peer: PeerKey;
  card_cases: {
    name: string; existing_edge: ExistingEdge | null; authenticated: boolean; card: CardInput; now: number;
    expected: { card: StoredCard; rev: number; updated_at: number } | null;
  }[];
  accept_cases: {
    name: string; kind: "incoming" | "outcome_accepted" | "outcome_rejected" | "resolve";
    source: "direct" | "relayed"; card: CardInput | null; existing_edge: ExistingEdge | null;
    expected: { edge: unknown; card: StoredCard | null };
  }[];
  last_seen_cases: {
    name: string; existing_edge: ExistingEdge | null; now: number;
    expected: { last_seen_at: number; rev: number; updated_at: number } | null;
  }[];
}

const fixture = JSON.parse(readFileSync(
  new URL("../../../../rust/fixtures/social/contact-card.json", import.meta.url),
  "utf8",
)) as Fixture;
const { local_peer: local, remote_peer: remote, other_peer: other } = fixture;

function edge(existing: ExistingEdge) {
  return friendEdgeSchema().parse({
    id: "existing-edge",
    rev: 3,
    updated_at: 100,
    deleted_at: existing.deleted ? 100 : null,
    v: 1,
    peer_key: remote,
    peer_key_status: "resolved",
    iroh_node_id: null,
    status: existing.status,
    direction: "inbound",
    alias: null,
    tags: [],
    card: existing.card,
    last_seen_at: existing.last_seen_at,
    created_at: 1,
    ext: {},
  });
}

function snapshot(edges: unknown[] = [], pendingRequests: unknown[] = [], outboundRequests: unknown[] = []): SocialSnapshot {
  return SocialSnapshotSchema.parse({
    localPeer: local,
    policy: defaultSocialPolicy(),
    edges,
    pendingRequests,
    outboundRequests,
    relayedRequests: [],
    relayedOutcomes: [],
    rateWindows: [],
    relayItems: [],
    appGrants: [],
    groupMemberships: null,
  });
}

function ids(kind: string): DecisionIds {
  const target = lockTargetFor(remote, "req-1", kind);
  return {
    eventKey: "event",
    values: { [claimIdLookupKey("event", kind, target)]: claimIdForTarget(target), [requestIdLookupKey("event")]: "req-1" },
  };
}

function policy() {
  const base = defaultSocialPolicy();
  const effective = effectivePolicy(
    { ...base, accept: { ...base.accept, relayedRequests: "same_as_direct" } },
    defaultPolicyBounds(),
  );
  if (!effective.ok) throw new Error("invalid policy");
  return effective.value;
}

const facts: AcceptFacts = {
  isFriend: false, hasOutboundRequest: false, friendStatus: null, knownIdentity: false,
  vouchedSources: [], access: [], relayedBy: null, validInviteCode: false,
};

function outbound() {
  return outboundRequestFromWire({
    id: "req-1", rev: 0, updated_at: 1, deleted_at: null, v: 1, ext: {}, extra: {},
    to: { key: remote, card: null }, sent_at: 1, expires_at: null, status: "pending",
  });
}

function pending(card: CardInput, relayed: boolean) {
  return pendingRequestFromWire({
    id: "req-1", rev: 0, updated_at: 1, deleted_at: null, v: 1, ext: {}, extra: {},
    request_id: "req-1",
    from: {
      key: remote,
      card: {
        display_name: card.name,
        bio: card.bio ?? undefined,
        ext: card.accent === null ? {} : { presentation: { v: 1, accent: card.accent } },
      },
    },
    received_at: 1, status: "pending", relayed_by: relayed ? other : null, expires_at: null,
    message: null, via: null, vouched_by: null,
  });
}

function upsertedEdge(operations: readonly { op: string; record?: { kind: string; record: unknown } }[]) {
  const found = operations.find((operation) => operation.op === "upsert" && operation.record?.kind === "friend_edge");
  return found?.record?.record as { card: StoredCard | null; last_seen_at: number | null; rev: number; updated_at: number } | undefined;
}

describe("shared contact card cases", () => {
  it("retains a friend's avatar hash and ignores an invalid or inline avatar", () => {
    const existing = edge({ status: "accepted", deleted: false, card: null, last_seen_at: null });
    const hash = `blake3:${"a".repeat(64)}`;
    const input = { name: "sluggo", bio: null, accent: null, avatar: hash };
    const result = decideContactCard(snapshot([existing]), { peer: remote, card: input, authenticated: true }, 5000 as UnixMillis);
    if (!result.ok) throw new Error("decision failed");
    expect(upsertedEdge(result.value.delta.operations)?.card).toMatchObject({ avatar: hash });
    for (const avatar of ["blake3:invalid", "data:image/png;base64,AA=="]) {
      const invalid = decideContactCard(snapshot([existing]), {
        peer: remote, card: { ...input, avatar }, authenticated: true,
      }, 5000 as UnixMillis);
      if (!invalid.ok) throw new Error("decision failed");
      expect(invalid.value.delta.operations).toEqual([]);
    }
  });

  it("preserves an omitted hash, and replaces or clears an explicit hash", () => {
    const old = `blake3:${"a".repeat(64)}`;
    const next = `blake3:${"b".repeat(64)}`;
    const existing = edge({
      status: "accepted", deleted: false, last_seen_at: null,
      card: { name: "sluggo", bio: null, accent: null, avatar: old },
    });
    for (const [avatar, expected] of [[undefined, old], [next, next], [null, null]] as const) {
      const card = { name: "updated", bio: null, accent: null, avatar };
      const result = decideContactCard(snapshot([existing]), { peer: remote, card, authenticated: true }, 5000 as UnixMillis);
      if (!result.ok) throw new Error("decision failed");
      expect(upsertedEdge(result.value.delta.operations)?.card).toMatchObject({ avatar: expected });
    }
  });

  it.each(fixture.card_cases)("$name", (testCase) => {
    const edges = testCase.existing_edge === null ? [] : [edge(testCase.existing_edge)];
    const result = decideContactCard(
      snapshot(edges),
      { peer: remote, card: testCase.card, authenticated: testCase.authenticated },
      testCase.now as UnixMillis,
    );
    if (!result.ok) throw new Error("decision failed");
    expect(result.value.delta.claim).toBeNull();
    expect(result.value.effects).toEqual([]);
    const updated = upsertedEdge(result.value.delta.operations);
    if (testCase.expected === null) {
      expect(result.value.delta.operations).toEqual([]);
    } else {
      expect(updated).toMatchObject({
        card: testCase.expected.card, rev: testCase.expected.rev, updated_at: testCase.expected.updated_at,
      });
    }
  });
});

describe("shared accept cases", () => {
  it.each(fixture.accept_cases)("$name", (testCase) => {
    const edges = testCase.existing_edge === null ? [] : [edge(testCase.existing_edge)];
    const card = testCase.card;
    let operations: readonly { op: string; record?: { kind: string; record: unknown } }[];
    if (testCase.kind === "incoming") {
      const event = IncomingFriendRequestSchema.parse({
        request_id: "req-1",
        from: remote,
        introduction: { ...card, message: null, via: null, vouched_by: null, avatar: null },
        sent_at: 10,
        expires_at: null,
        relayed_by: testCase.source === "relayed" ? other : null,
        source: testCase.source,
      });
      const result = decideIncomingFriendRequest(
        snapshot(edges, [], [outbound()]), event, policy(), facts, 1000 as UnixMillis, ids("incoming_friend_request"),
      );
      if (!result.ok) throw new Error("decision failed");
      operations = result.value.delta.operations;
    } else if (testCase.kind === "resolve") {
      const event = ResolveRequestEventSchema.parse({
        request_id: "req-1", peer: remote, outcome: "accepted", resolver_profile: { name: "me" },
      });
      const result = decideResolveRequest(
        snapshot(edges, [pending(card as CardInput, testCase.source === "relayed")]),
        event, policy(), 1000 as UnixMillis, ids("resolve_request"),
      );
      if (!result.ok) throw new Error("decision failed");
      operations = result.value.delta.operations;
    } else {
      const event = FriendRequestOutcomeEventSchema.parse({
        request_id: "req-1",
        from: remote,
        resolved_by: remote,
        outcome: testCase.kind === "outcome_accepted" ? "accepted" : "rejected",
        resolved_at: 1000,
        request_deadline: null,
        profile: card,
      });
      const result = decideFriendRequestOutcome(
        snapshot(edges, [], [outbound()]), event, policy(), 1000 as UnixMillis, ids("friend_request_outcome"),
      );
      if (!result.ok) throw new Error("decision failed");
      operations = result.value.delta.operations;
    }
    expect(edgeOperation(operations as never)).toEqual(testCase.expected.edge);
    expect(upsertedEdge(operations)?.card ?? null).toEqual(testCase.expected.card);
  });
});

describe("shared last-seen cases", () => {
  it.each(fixture.last_seen_cases)("$name", (testCase) => {
    const edges = testCase.existing_edge === null ? [] : [edge(testCase.existing_edge)];
    const result = decideLastSeen(snapshot(edges), { peer: remote }, testCase.now as UnixMillis);
    if (!result.ok) throw new Error("decision failed");
    expect(result.value.delta.claim).toBeNull();
    const updated = upsertedEdge(result.value.delta.operations);
    if (testCase.expected === null) {
      expect(result.value.delta.operations).toEqual([]);
    } else {
      expect(updated).toMatchObject(testCase.expected);
    }
  });
});
