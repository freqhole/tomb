import { describe, expect, it } from "vitest";

import type { AcceptFacts } from "./accept.js";
import {
  decideIncomingFriendRequest,
  decideResolveRequest,
} from "./decide.js";
import type {
  DecisionIds,
  IncomingFriendRequest,
} from "./decision.js";
import type {
  EffectiveSocialPolicy,
  ResolveRequestEvent,
  SocialSnapshot,
} from "./contracts.js";
import type { UnixMillis } from "./primitives.js";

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
      { eventKey: "event", values: {} } as DecisionIds,
    );
    expect(result.ok).toBe(false);
  });

  it("keeps resolver decisions explicit", () => {
    const snapshot = {
      localPeer: "ed25519-v1:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      edges: [],
    } as unknown as SocialSnapshot;
    const event = {
      request_id: "request",
      peer: "ed25519-v1:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      outcome: "accepted",
      resolver_profile: { name: "b", bio: "", avatar: "", accent: null },
    } as unknown as ResolveRequestEvent;
    const policy = {} as EffectiveSocialPolicy;
    const result = decideResolveRequest(
      snapshot,
      event,
      policy,
      1 as UnixMillis,
      { eventKey: "event", values: {} } as DecisionIds,
    );
    expect(result.ok).toBe(true);
  });
});
