import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  defaultProfilePolicy,
  evaluateProfileDisclosure,
  ProfileAudienceSchema,
  ProfilePolicySchema,
} from "./profile.js";

interface Case {
  name: string;
  policy: unknown;
  facts: unknown;
  allowed: unknown;
  expected: { error?: boolean; fields?: string[]; matched_rule_index?: number | null };
}
const cases = JSON.parse(readFileSync(
  new URL("../../../../rust/fixtures/record/social-profile.json", import.meta.url),
  "utf8",
)) as Case[];

describe("shared profile disclosure cases", () => {
  it.each(cases)("$name", (testCase) => {
    const result = evaluateProfileDisclosure(testCase.policy, testCase.facts, testCase.allowed);
    if (testCase.expected.error) {
      expect(result.ok).toBe(false);
    } else {
      expect(result).toEqual({
        ok: true,
        value: {
          fields: testCase.expected.fields,
          matchedRuleIndex: testCase.expected.matched_rule_index,
        },
      });
    }
  });

  it("validates audiences while preserving exact group ids", () => {
    for (const audience of ["group:雪 ", "group: ", "group:*", "group:a:b"]) {
      expect(ProfileAudienceSchema.parse(audience)).toBe(audience);
    }
    for (const audience of ["group:", "Friend", "future", null, 1]) {
      expect(ProfileAudienceSchema.safeParse(audience).success).toBe(false);
    }
  });

  it("creates independent explicit defaults without publishing apps", () => {
    const policy = defaultProfilePolicy();
    expect(ProfilePolicySchema.parse(policy)).toEqual(policy);
    expect(evaluateProfileDisclosure(policy, { audiences: ["requester"], groups: [] }, ["name"]))
      .toEqual({ ok: true, value: { fields: ["name"], matchedRuleIndex: 0 } });
    expect(evaluateProfileDisclosure(policy, { audiences: ["stranger"], groups: [] }, ["name"]))
      .toEqual({ ok: true, value: { fields: [], matchedRuleIndex: 4 } });
    expect(defaultProfilePolicy()).not.toBe(policy);
  });

  it("rejects sparse arrays and extra authorization data", () => {
    const policy = { disclosure: [{ audience: "everyone", fields: ["name"] }] };
    expect(evaluateProfileDisclosure(policy, { audiences: ["friend"], groups: [], extra: true }, ["name"]).ok)
      .toBe(false);
    expect(evaluateProfileDisclosure(policy, { audiences: new Array(1), groups: [] }, ["name"]).ok)
      .toBe(false);
    expect(evaluateProfileDisclosure(policy, { audiences: [], groups: [] }, new Array(1)).ok)
      .toBe(false);
  });
});
