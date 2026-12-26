import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import type { PeerKey } from "../../identity/index.js";
import { friendEdgeSchema } from "../../record/friend-edge.js";
import {
  DEFAULT_BLOCKED_LIMIT,
  listBlocked,
  MAX_BLOCKED_LIMIT,
} from "./blocked.js";
import {
  SocialSnapshotSchema,
  type DeltaOperation,
  type SocialSnapshot,
} from "../core/contracts.js";
import { decideBlockPeer, decideIncomingFriendRequest, decideUnblockPeer } from "../request/decide.js";
import type { AcceptFacts } from "../request/accept.js";
import {
  claimIdForTarget,
  claimIdLookupKey,
  IncomingFriendRequestSchema,
  lockTargetFor,
  recordIdLookupKey,
  type DecisionIds,
} from "../core/decision.js";
import { outboundRequestSchema, pendingRequestSchema } from "../core/model.js";
import { defaultPolicyBounds, defaultSocialPolicy, effectivePolicy } from "../policy/validate.js";
import type { UnixMillis } from "../core/primitives.js";
import { edgeOperation } from "../../testing/social/edge-operation.js";

interface RequestInput {
  id: string;
  from?: string;
  to?: string;
  status: string;
  deleted?: boolean;
}

interface BlockCase {
  name: string;
  command: "block" | "unblock";
  existing_edge: { status: string; deleted: boolean } | null;
  pending?: RequestInput[];
  outbound?: RequestInput[];
  now: number;
  expected_edge: unknown;
  expected_requests: unknown[];
}

interface ListCase {
  name: string;
  edges: { peer: string; status: string; deleted: boolean; updated_at: number }[];
  limit: number | null;
  after: { blocked_at: number; peer: string } | null;
  expected: { peer: string; blocked_at: number }[];
  expected_next: { blocked_at: number; peer: string } | null;
}

interface ResendStep {
  do: "block" | "unblock" | "incoming";
  now: number;
  expected_claim?: string | null;
  expected_operations?: number;
}

interface ResendCase {
  name: string;
  request_id: string;
  steps: ResendStep[];
}

interface Fixture {
  local_peer: PeerKey;
  remote_peer: PeerKey;
  other_peer: PeerKey;
  named_peers: Record<string, PeerKey>;
  block_cases: BlockCase[];
  resend_cases: ResendCase[];
  blocked_list_cases: ListCase[];
}

const fixture = JSON.parse(readFileSync(
  new URL("../../../../rust/fixtures/social/block-management.json", import.meta.url),
  "utf8",
)) as Fixture;

const { local_peer: local, remote_peer: remote, other_peer: other } = fixture;
const peerNamed = (name: string): PeerKey =>
  name === "remote" ? remote : name === "other" ? other : fixture.named_peers[name] as PeerKey;

function edge(peer: PeerKey, status: string, deleted: boolean, updatedAt = 1) {
  return friendEdgeSchema().parse({
    id: `edge-${peer.slice(-4)}`,
    rev: 0,
    updated_at: updatedAt,
    deleted_at: deleted ? updatedAt : null,
    v: 1,
    peer_key: peer,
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

function pending(input: RequestInput) {
  return pendingRequestSchema().parse({
    id: input.id,
    rev: 0,
    updated_at: 1,
    deleted_at: input.deleted === true ? 1 : null,
    v: 1,
    ext: {},
    extra: {},
    request_id: input.id,
    from: { key: peerNamed(input.from ?? "remote"), card: null },
    received_at: 1,
    status: input.status,
    relayed_by: null,
    expires_at: null,
    message: null,
    via: null,
    vouched_by: null,
  });
}

function outbound(input: RequestInput) {
  return outboundRequestSchema().parse({
    id: input.id,
    rev: 0,
    updated_at: 1,
    deleted_at: input.deleted === true ? 1 : null,
    v: 1,
    ext: {},
    extra: {},
    to: { key: peerNamed(input.to ?? "remote"), card: null },
    sent_at: 1,
    expires_at: null,
    status: input.status,
  });
}

function snapshot(edges: unknown[] = [], pendingRequests: unknown[] = [], outboundRequests: unknown[] = []) {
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

function blockIds(): DecisionIds {
  return { eventKey: "block-event", values: { [recordIdLookupKey("block-event", "friend_edge", remote)]: "new-edge" } };
}

function decide(command: "block" | "unblock", from: SocialSnapshot, now: number) {
  const result = command === "block"
    ? decideBlockPeer(from, { peer: remote }, now as UnixMillis, blockIds())
    : decideUnblockPeer(from, { peer: remote }, now as UnixMillis);
  if (!result.ok) throw new Error(`decision failed: ${JSON.stringify(result.error)}`);
  return result.value;
}

/** the request operations of a delta in the shape the shared fixture uses. */
function requestOperations(operations: readonly DeltaOperation[]): unknown[] {
  return operations.flatMap((operation): unknown[] => {
    if (operation.op === "tombstone") {
      return [{ kind: operation.record_kind, op: "tombstone", id: operation.id, expected_rev: operation.expected_rev }];
    }
    if (operation.record.kind === "pending_request") {
      const { record } = operation.record;
      return [{ kind: "pending_request", op: "upsert", id: record.id, status: record.status, rev: record.rev }];
    }
    return [];
  });
}

/** applies a delta the way a store would, for the replay check. */
function apply(from: SocialSnapshot, operations: readonly DeltaOperation[]): SocialSnapshot {
  let next = from;
  for (const operation of operations) {
    if (operation.op === "tombstone") {
      next = {
        ...next,
        outboundRequests: next.outboundRequests.map((request) => request.id === operation.id
          ? { ...request, rev: request.rev + 1, updated_at: operation.deleted_at, deleted_at: operation.deleted_at }
          : request),
      };
    } else if (operation.record.kind === "friend_edge") {
      const { record } = operation.record;
      next = {
        ...next,
        edges: next.edges.some((row) => row.id === record.id)
          ? next.edges.map((row) => row.id === record.id ? record : row)
          : [...next.edges, record],
      };
    } else if (operation.record.kind === "pending_request") {
      const { record } = operation.record;
      next = { ...next, pendingRequests: next.pendingRequests.map((row) => row.id === record.id ? record : row) };
    }
  }
  return next;
}

describe("shared block management cases", () => {
  it.each(fixture.block_cases)("$name", (testCase) => {
    const stored = snapshot(
      testCase.existing_edge === null ? [] : [edge(remote, testCase.existing_edge.status, testCase.existing_edge.deleted)],
      (testCase.pending ?? []).map(pending),
      (testCase.outbound ?? []).map(outbound),
    );
    const decision = decide(testCase.command, stored, testCase.now);
    expect(decision.delta.claim).toBeNull();
    expect(decision.effects).toEqual([]);
    expect(edgeOperation(decision.delta.operations)).toEqual(testCase.expected_edge);
    expect(requestOperations(decision.delta.operations)).toEqual(testCase.expected_requests);

    // replaying the command on the resulting state changes nothing.
    const replay = decide(testCase.command, apply(stored, decision.delta.operations), testCase.now + 1);
    expect(replay.delta.operations).toEqual([]);
  });

  it("refuses to block yourself", () => {
    const result = decideBlockPeer(snapshot(), { peer: local }, 1 as UnixMillis, blockIds());
    expect(result).toMatchObject({ ok: false, error: { code: "invalid_record" } });
  });
});

describe("shared resend cases", () => {
  const policy = effectivePolicy(defaultSocialPolicy(), defaultPolicyBounds());
  if (!policy.ok) throw new Error("invalid default policy");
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

  it.each(fixture.resend_cases)("$name", (testCase) => {
    const event = IncomingFriendRequestSchema.parse({
      request_id: testCase.request_id,
      from: remote,
      introduction: { name: "peer", bio: null, avatar: null, accent: null, message: null, via: null, vouched_by: null },
      sent_at: null,
      expires_at: null,
      relayed_by: null,
      source: "direct",
    });
    const target = lockTargetFor(remote, testCase.request_id, "incoming_friend_request");
    const ids: DecisionIds = {
      eventKey: "resend-event",
      values: { [claimIdLookupKey("resend-event", "incoming_friend_request", target)]: claimIdForTarget(target) },
    };
    let state = snapshot();
    for (const step of testCase.steps) {
      if (step.do !== "incoming") {
        state = apply(state, decide(step.do, state, step.now).delta.operations);
        continue;
      }
      const result = decideIncomingFriendRequest(state, event, policy.value, facts, step.now as UnixMillis, ids);
      if (!result.ok) throw new Error(`decision failed: ${JSON.stringify(result.error)}`);
      expect(result.value.delta.claim?.decision ?? null).toBe(step.expected_claim);
      expect(result.value.delta.operations).toHaveLength(step.expected_operations ?? 0);
      state = apply(state, result.value.delta.operations);
    }
  });
});

describe("shared blocked list cases", () => {
  it.each(fixture.blocked_list_cases)("$name", (testCase) => {
    const stored = snapshot(testCase.edges.map((row) =>
      edge(peerNamed(row.peer), row.status, row.deleted, row.updated_at)
    ));
    const page = listBlocked(stored, {
      ...(testCase.limit === null ? {} : { limit: testCase.limit }),
      ...(testCase.after === null
        ? {}
        : { after: { blockedAt: testCase.after.blocked_at, peer: peerNamed(testCase.after.peer) } }),
    });
    expect(page.items.map((item) => ({ peer: item.peer, blocked_at: item.blockedAt })))
      .toEqual(testCase.expected.map((item) => ({ peer: peerNamed(item.peer), blocked_at: item.blocked_at })));
    expect(page.next === null ? null : { blocked_at: page.next.blockedAt, peer: page.next.peer })
      .toEqual(testCase.expected_next === null
        ? null
        : { blocked_at: testCase.expected_next.blocked_at, peer: peerNamed(testCase.expected_next.peer) });
  });

  it("bounds the page size", () => {
    const edges = Array.from({ length: MAX_BLOCKED_LIMIT + 5 }, (_, index) =>
      edge(`ed25519-v1:${index.toString(16).padStart(64, "0")}` as PeerKey, "blocked", false, index + 1));
    const stored = snapshot(edges);
    expect(listBlocked(stored).items).toHaveLength(DEFAULT_BLOCKED_LIMIT);
    expect(listBlocked(stored, { limit: 10_000 }).items).toHaveLength(MAX_BLOCKED_LIMIT);
  });
});
