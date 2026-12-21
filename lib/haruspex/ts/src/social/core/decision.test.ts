import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  DecisionClaimSchema,
  decisionClaimToWire,
  DecisionIdsSchema,
  decisionIdsToWire,
  FriendRequestOutcomeEventSchema,
  friendRequestOutcomeEventToWire,
  IncomingFriendRequestSchema,
  incomingFriendRequestToWire,
  RateWindowSchema,
  SocialRecordKindSchema,
  socialRecordKindToWire,
} from "../index.js";

const cases = JSON.parse(readFileSync(
  new URL("../../../../rust/fixtures/record/social-decision-inputs.json", import.meta.url),
  "utf8",
)) as { name: string; type: string; valid: boolean; value: unknown }[];

function runFixture(testCase: { type: string; value: unknown }): unknown {
  switch (testCase.type) {
    case "ids":
      return decisionIdsToWire(DecisionIdsSchema.parse(testCase.value));
    case "claim":
      return decisionClaimToWire(DecisionClaimSchema.parse(testCase.value));
    case "rate":
      return RateWindowSchema.parse(testCase.value);
    case "incoming":
      return incomingFriendRequestToWire(IncomingFriendRequestSchema.parse(testCase.value));
    case "outcome":
      return friendRequestOutcomeEventToWire(FriendRequestOutcomeEventSchema.parse(testCase.value));
    case "kind":
      return socialRecordKindToWire(SocialRecordKindSchema.parse(testCase.value));
    default:
      throw new Error(`unknown fixture type: ${testCase.type}`);
  }
}

describe("shared decision input fixtures", () => {
  for (const testCase of cases) {
    it(testCase.name, () => {
      if (testCase.valid) expect(runFixture(testCase)).toEqual(testCase.value);
      else expect(() => runFixture(testCase)).toThrow(z.ZodError);
    });
  }

  it("does not mistake an unknown fixture type for an invalid value", () => {
    expect(() => runFixture({ type: "unknown", value: null })).toThrow("unknown fixture type");
    expect(() => runFixture({ type: "unknown", value: null })).not.toThrow(z.ZodError);
  });
});
