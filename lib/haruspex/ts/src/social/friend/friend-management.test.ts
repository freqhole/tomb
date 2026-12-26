import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import type { PeerKey } from "../../identity/index.js";
import { friendEdgeSchema } from "../../record/friend-edge.js";
import { SocialSnapshotSchema, type SocialSnapshot } from "../core/contracts.js";
import { decideFriendLabel, type FriendLabelCommand } from "./decide.js";
import { defaultSocialPolicy } from "../policy/validate.js";
import type { UnixMillis } from "../core/primitives.js";

interface ExistingEdge {
  status: string;
  deleted: boolean;
  alias: string | null;
  tags: string[];
}

interface CommandCase {
  name: string;
  command: "set_alias" | "add_tag" | "remove_tag";
  value: string | null;
  existing_edge: ExistingEdge | null;
  now: number;
  expected: {
    edge: { status: string; alias: string | null; tags: string[]; rev: number; updated_at: number; deleted: boolean } | null;
    error: string | null;
  };
}

interface Fixture {
  local_peer: PeerKey;
  remote_peer: PeerKey;
  command_cases: CommandCase[];
  tag_list_cases: { name: string; tags: string[]; valid: boolean }[];
}

const fixture = JSON.parse(readFileSync(
  new URL("../../../../rust/fixtures/social/friend-management.json", import.meta.url),
  "utf8",
)) as Fixture;
const { local_peer: local, remote_peer: remote } = fixture;

function edgeInput(existing: ExistingEdge) {
  return {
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
    alias: existing.alias,
    tags: existing.tags,
    card: null,
    last_seen_at: null,
    created_at: 1,
    ext: {},
  };
}

function snapshot(edges: unknown[]): SocialSnapshot {
  return SocialSnapshotSchema.parse({
    localPeer: local,
    policy: defaultSocialPolicy(),
    edges,
    pendingRequests: [],
    outboundRequests: [],
    relayedRequests: [],
    relayedOutcomes: [],
    rateWindows: [],
    relayItems: [],
    appGrants: [],
    groupMemberships: null,
  });
}

function command(testCase: CommandCase): FriendLabelCommand {
  if (testCase.command === "set_alias") return { kind: "set_alias", peer: remote, value: testCase.value };
  return { kind: testCase.command, peer: remote, tag: testCase.value as string };
}

describe("shared friend management cases", () => {
  it.each(fixture.command_cases)("$name", (testCase) => {
    const edges = testCase.existing_edge === null ? [] : [friendEdgeSchema().parse(edgeInput(testCase.existing_edge))];
    const result = decideFriendLabel(snapshot(edges), command(testCase), testCase.now as UnixMillis);
    if (testCase.expected.error !== null) {
      expect(result).toMatchObject({ ok: false, error: { code: "invalid_record", field: testCase.expected.error } });
      return;
    }
    if (!result.ok) throw new Error(`decision failed: ${JSON.stringify(result.error)}`);
    expect(result.value.delta.claim).toBeNull();
    expect(result.value.effects).toEqual([]);
    const operations = result.value.delta.operations;
    if (testCase.expected.edge === null) {
      expect(operations).toEqual([]);
      return;
    }
    expect(operations).toHaveLength(1);
    const operation = operations[0];
    if (operation.op !== "upsert" || operation.record.kind !== "friend_edge") throw new Error("expected an edge upsert");
    const edge = operation.record.record;
    expect({
      status: edge.status,
      alias: edge.alias,
      tags: edge.tags,
      rev: edge.rev,
      updated_at: edge.updated_at,
      deleted: edge.deleted_at !== null,
    }).toEqual(testCase.expected.edge);
  });

  it.each(fixture.tag_list_cases)("stored tags: $name", (testCase) => {
    const parsed = friendEdgeSchema().safeParse({
      ...edgeInput({ status: "accepted", deleted: false, alias: null, tags: [] }),
      tags: testCase.tags,
    });
    expect(parsed.success).toBe(testCase.valid);
  });

  it("replaying a change on its result changes nothing", () => {
    const first = decideFriendLabel(
      snapshot([friendEdgeSchema().parse(edgeInput({ status: "accepted", deleted: false, alias: null, tags: [] }))]),
      { kind: "add_tag", peer: remote, tag: "family" },
      5000 as UnixMillis,
    );
    if (!first.ok) throw new Error("decision failed");
    const operation = first.value.delta.operations[0];
    if (operation.op !== "upsert" || operation.record.kind !== "friend_edge") throw new Error("expected an edge upsert");
    const second = decideFriendLabel(
      snapshot([operation.record.record]),
      { kind: "add_tag", peer: remote, tag: "family" },
      6000 as UnixMillis,
    );
    expect(second).toMatchObject({ ok: true, value: { delta: { operations: [] } } });
  });
});
