import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { evaluateAccept, type AcceptFacts, type AcceptRule } from "./accept.js";

interface FixtureCase {
  name: string;
  rules: Array<{ when: Record<string, unknown>; then: string }>;
  facts: {
    is_friend?: boolean;
    has_outbound_request?: boolean;
    friend_status?: AcceptFacts["friendStatus"];
    known_identity?: boolean;
    vouched_sources?: string[];
    access?: AcceptFacts["access"];
    relayed_by?: AcceptFacts["relayedBy"];
    valid_invite_code?: boolean;
  };
  expected: {
    action?: string;
    matched_rule_index?: number | null;
    blocked?: boolean;
    error?: boolean;
  };
}

const cases = JSON.parse(readFileSync(
  new URL("../../../../rust/fixtures/record/social-accept.json", import.meta.url),
  "utf8",
)) as FixtureCase[];

describe("shared accept-rule cases", () => {
  it.each(cases)("$name", (testCase) => {
    const facts: AcceptFacts = {
      isFriend: testCase.facts.is_friend ?? false,
      hasOutboundRequest: testCase.facts.has_outbound_request ?? false,
      friendStatus: testCase.facts.friend_status ?? null,
      knownIdentity: testCase.facts.known_identity ?? false,
      vouchedSources: testCase.facts.vouched_sources ?? [],
      access: testCase.facts.access ?? [],
      relayedBy: testCase.facts.relayed_by ?? null,
      validInviteCode: testCase.facts.valid_invite_code ?? false,
    };
    const rules = testCase.rules.map((rule) => {
      if (rule.when.type !== "has_access_elsewhere") return rule;
      const { min_role: minRole, ...condition } = rule.when;
      return { ...rule, when: { ...condition, minRole } };
    });
    const result = evaluateAccept(rules as AcceptRule[], facts);
    if (testCase.expected.error) {
      expect(result.ok).toBe(false);
    } else if (testCase.expected.blocked) {
      expect(result).toEqual({ ok: true, value: { kind: "blocked" } });
    } else {
      expect(result).toEqual({
        ok: true,
        value: {
          kind: "action",
          action: testCase.expected.action,
          matchedRuleIndex: testCase.expected.matched_rule_index,
        },
      });
    }
  });
});
