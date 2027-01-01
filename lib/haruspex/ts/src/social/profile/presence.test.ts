import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import type { PeerKey } from "../../identity/index.js";
import { friendEdgeSchema } from "../../record/friend-edge.js";
import {
  DEFAULT_PRESENCE_AUDIENCE,
  acceptPresence,
  mayReceivePresence,
  parsePresenceAudience,
} from "./presence.js";

interface EdgeInput { status: string; deleted: boolean; peer_key?: "remote" | "other" | null }

interface Fixture {
  remote_peer: PeerKey;
  other_peer: PeerKey;
  default: string;
  parse_cases: { name: string; input: unknown; expected: string }[];
  send_cases: { name: string; audience: string; edge: EdgeInput | null; expected: boolean }[];
  accept_cases: {
    name: string; edge: EdgeInput | null; transport_peer: "remote" | "other" | null;
    body_node_id: string; expected: boolean;
  }[];
}

const fixture = JSON.parse(readFileSync(
  new URL("../../../../rust/fixtures/presence/audience.json", import.meta.url),
  "utf8",
)) as Fixture;

function peer(name: "remote" | "other" | null | undefined): PeerKey | null {
  if (name === null || name === undefined) return null;
  return name === "remote" ? fixture.remote_peer : fixture.other_peer;
}

function edge(input: EdgeInput | null) {
  if (input === null) return undefined;
  const key = input.peer_key === undefined ? fixture.remote_peer : peer(input.peer_key);
  return friendEdgeSchema().parse({
    id: "edge", rev: 0, updated_at: 1, deleted_at: input.deleted ? 1 : null, v: 1,
    peer_key: key, peer_key_status: key === null ? "unresolved" : "resolved", iroh_node_id: null,
    status: input.status, direction: "inbound", alias: null, tags: [], card: null, last_seen_at: null,
    created_at: 1, ext: {},
  });
}

describe("shared presence audience cases", () => {
  it("defaults to friends", () => {
    expect(DEFAULT_PRESENCE_AUDIENCE).toBe(fixture.default);
  });

  it.each(fixture.parse_cases)("parse: $name", (testCase) => {
    expect(parsePresenceAudience(testCase.input)).toBe(testCase.expected);
  });

  it.each(fixture.send_cases)("send: $name", (testCase) => {
    expect(mayReceivePresence(parsePresenceAudience(testCase.audience), edge(testCase.edge))).toBe(testCase.expected);
  });

  it.each(fixture.accept_cases)("accept: $name", (testCase) => {
    expect(acceptPresence(edge(testCase.edge), peer(testCase.transport_peer))).toBe(testCase.expected);
  });
});
