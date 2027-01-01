import { describe, expect, it } from "vitest";

import {
  MAX_ACCEPT_RULES,
  defaultAcceptRules,
  evaluateAccept,
  type AcceptCondition,
  type AcceptFacts,
  type AcceptRule,
} from "./accept.js";

const emptyFacts: AcceptFacts = {
  isFriend: false,
  hasOutboundRequest: false,
  friendStatus: null,
  knownIdentity: false,
  vouchedSources: [],
  access: [],
  relayedBy: null,
  validInviteCode: false,
};

const rule = (when: AcceptCondition, then: AcceptRule["then"] = "accept"): AcceptRule => ({
  when,
  then,
});

describe("accept rule evaluation", () => {
  it("uses the first matching rule and reports its original index", () => {
    const result = evaluateAccept([
      rule({ type: "known_identity" }, "reject"),
      rule({ type: "is_friend" }, "accept"),
      rule({ type: "is_friend" }, "ignore"),
    ], { ...emptyFacts, isFriend: true });

    expect(result).toEqual({
      ok: true,
      value: { kind: "action", action: "accept", matchedRuleIndex: 1 },
    });
  });

  it("returns blocked before any positive rule can authorize", () => {
    const result = evaluateAccept(
      [rule({ type: "is_friend" }, "accept")],
      { ...emptyFacts, isFriend: true, friendStatus: "blocked" },
    );

    expect(result).toEqual({ ok: true, value: { kind: "blocked" } });
  });

  it("returns pending with a null index when no rule matches", () => {
    expect(evaluateAccept([rule({ type: "known_identity" }, "ignore")], emptyFacts)).toEqual({
      ok: true,
      value: { kind: "action", action: "pending", matchedRuleIndex: null },
    });
  });

  it("provides deterministic friend then outbound-request defaults", () => {
    const defaults = defaultAcceptRules();
    expect(defaults).toEqual([
      rule({ type: "is_friend" }),
      rule({ type: "has_outbound_request" }),
    ]);
    expect(evaluateAccept(defaults, { ...emptyFacts, hasOutboundRequest: true })).toEqual({
      ok: true,
      value: { kind: "action", action: "accept", matchedRuleIndex: 1 },
    });
    expect(evaluateAccept(defaults, { ...emptyFacts, isFriend: true })).toEqual({
      ok: true,
      value: { kind: "action", action: "accept", matchedRuleIndex: 0 },
    });
  });

  it("matches each known condition against its corresponding fact", () => {
    const cases: Array<[AcceptCondition, AcceptFacts]> = [
      [{ type: "is_friend" }, { ...emptyFacts, isFriend: true }],
      [{ type: "has_outbound_request" }, { ...emptyFacts, hasOutboundRequest: true }],
      [{ type: "friend_status_is", status: "accepted" }, { ...emptyFacts, friendStatus: "accepted" }],
      [{ type: "vouched_by", source: "alice" }, { ...emptyFacts, vouchedSources: ["alice"] }],
      [{ type: "known_identity" }, { ...emptyFacts, knownIdentity: true }],
      [
        { type: "has_access_elsewhere", service: "music", minRole: "member" },
        { ...emptyFacts, access: [{ service: "music", role: "admin" }] },
      ],
      [{ type: "relayed_by", kind: "hub" }, { ...emptyFacts, relayedBy: "hub" }],
      [{ type: "valid_invite_code" }, { ...emptyFacts, validInviteCode: true }],
    ];

    for (const [condition, facts] of cases) {
      expect(evaluateAccept([rule(condition)], facts)).toEqual({
        ok: true,
        value: { kind: "action", action: "accept", matchedRuleIndex: 0 },
      });
    }
  });

  it("compares same-service access roles in viewer-to-root order", () => {
    const condition: AcceptCondition = {
      type: "has_access_elsewhere",
      service: "music",
      minRole: "member",
    };
    expect(evaluateAccept([rule(condition)], {
      ...emptyFacts,
      access: [{ service: "music", role: "viewer" }],
    })).toMatchObject({ ok: true, value: { action: "pending", matchedRuleIndex: null } });
    expect(evaluateAccept([rule({
      type: "has_access_elsewhere",
      service: "music",
      minRole: "root",
    })], {
      ...emptyFacts,
      access: [{ service: "music", role: "admin" }],
    })).toMatchObject({ ok: true, value: { action: "pending", matchedRuleIndex: null } });
    expect(evaluateAccept([rule(condition)], {
      ...emptyFacts,
      access: [{ service: "music", role: "member" }],
    })).toMatchObject({ ok: true, value: { action: "accept", matchedRuleIndex: 0 } });
    expect(evaluateAccept([rule(condition)], {
      ...emptyFacts,
      access: [{ service: "music", role: "root" }],
    })).toMatchObject({ ok: true, value: { action: "accept", matchedRuleIndex: 0 } });
    expect(evaluateAccept([rule(condition)], {
      ...emptyFacts,
      access: [{ service: "other", role: "root" }],
    })).toMatchObject({ ok: true, value: { action: "pending", matchedRuleIndex: null } });
  });

  it("reports invalid rules, actions, conditions, and facts explicitly", () => {
    const forged = (value: unknown) => evaluateAccept(value as readonly AcceptRule[], emptyFacts);
    expect(forged(null)).toMatchObject({ ok: false, error: { code: "invalid_rules" } });
    expect(forged([{ condition: { type: "is_friend" }, action: "accept" }]))
      .toMatchObject({ ok: false, error: { code: "invalid_rule", ruleIndex: 0 } });
    expect(forged([{ when: { type: "is_friend" }, then: "auto_accept" }]))
      .toMatchObject({ ok: false, error: { code: "invalid_rule", ruleIndex: 0 } });
    expect(forged([{ when: { type: "future_condition" }, then: "accept" }]))
      .toMatchObject({ ok: false, error: { code: "invalid_rule", ruleIndex: 0 } });
    expect(forged([{ when: { type: "vouched_by", source: "" }, then: "accept" }]))
      .toMatchObject({ ok: false, error: { code: "invalid_rule", ruleIndex: 0 } });
    expect(forged([{
      when: { type: "has_access_elsewhere", service: "", minRole: "admin" },
      then: "accept",
    }])).toMatchObject({ ok: false, error: { code: "invalid_rule", ruleIndex: 0 } });
    expect(evaluateAccept([], { ...emptyFacts, friendStatus: "future" } as unknown as AcceptFacts))
      .toMatchObject({ ok: false, error: { code: "invalid_facts" } });
    expect(evaluateAccept([], {
      ...emptyFacts,
      access: [{ service: "music", role: "owner" }],
    } as unknown as AcceptFacts)).toMatchObject({ ok: false, error: { code: "invalid_facts" } });
  });

  it("enforces the rule limit and accepts the maximum", () => {
    const many = Array.from({ length: MAX_ACCEPT_RULES }, () => rule({ type: "known_identity" }));
    expect(evaluateAccept(many, emptyFacts)).toMatchObject({ ok: true });
    expect(evaluateAccept([...many, rule({ type: "is_friend" })], emptyFacts))
      .toMatchObject({ ok: false, error: { code: "too_many_rules" } });
  });

  it("does not mutate rules, facts, or the shared defaults", () => {
    const rules = [rule({ type: "vouched_by", source: "alice" })];
    const facts: AcceptFacts = {
      ...emptyFacts,
      vouchedSources: ["alice"],
      access: [{ service: "music", role: "member" }],
    };
    const rulesBefore = structuredClone(rules);
    const factsBefore = structuredClone(facts);
    const defaults = defaultAcceptRules();

    evaluateAccept(rules, facts);

    expect(rules).toEqual(rulesBefore);
    expect(facts).toEqual(factsBefore);
    expect(Object.isFrozen(defaults)).toBe(true);
    expect(Object.isFrozen(defaults[0].when)).toBe(true);
  });
});
