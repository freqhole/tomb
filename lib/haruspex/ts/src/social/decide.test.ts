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
  it("keeps unresolved incoming-request behavior explicitly unimplemented", () => {
    expect(decideIncomingFriendRequest(
      {} as SocialSnapshot,
      {} as IncomingFriendRequest,
      {} as EffectiveSocialPolicy,
      {} as AcceptFacts,
      1 as UnixMillis,
      {} as DecisionIds,
    )).toEqual({
      ok: false,
      error: {
        code: "not_yet_implemented",
        operation: "decide_incoming_friend_request",
      },
    });
  });

  it("requires resolver profile behavior to remain owned by the decision card", () => {
    expect(decideResolveRequest(
      {} as SocialSnapshot,
      {} as ResolveRequestEvent,
      {} as EffectiveSocialPolicy,
      1 as UnixMillis,
      {} as DecisionIds,
    )).toEqual({
      ok: false,
      error: {
        code: "not_yet_implemented",
        operation: "decide_resolve_request",
      },
    });
  });
});
