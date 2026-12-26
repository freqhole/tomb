import { describe, expect, it } from "vitest";

import {
  defaultPolicyBounds,
  defaultSocialPolicy,
  effectivePolicy,
  validateSocialPolicy,
  type PolicyBounds,
  type SocialPolicy,
} from "./validate.js";
import { EXTRA_MAX_BYTES, EXTRA_MAX_DEPTH } from "../../record/extra.js";

function policyWith(patch: Partial<SocialPolicy>): SocialPolicy {
  return { ...defaultSocialPolicy(), ...patch };
}

function boundsWith(patch: Partial<PolicyBounds>): PolicyBounds {
  return { ...defaultPolicyBounds(), ...patch };
}

describe("social policy defaults", () => {
  it("default_envelope", () => {
    const policy = defaultSocialPolicy();
    expect([
      policy.id,
      policy.rev,
      policy.updated_at,
      policy.deleted_at,
      policy.v,
      policy.ext,
      policy.extra,
    ]).toEqual(["social-policy", 1, 0, null, 1, {}, {}]);
    expect(validateSocialPolicy(policy)).toEqual({ ok: true, value: undefined });
  });

  it("default_rules", () => {
    expect(defaultSocialPolicy().accept.rules).toEqual([
      { when: { type: "is_friend" }, then: "accept" },
      { when: { type: "has_outbound_request" }, then: "accept" },
    ]);
  });

  it("default_disclosure", () => {
    expect(defaultSocialPolicy().profile.disclosure).toEqual([
      { audience: "requester", fields: ["name", "avatar", "bio", "accent", "apps", "ext:presentation"] },
      { audience: "group:*", fields: ["name", "avatar", "bio", "accent", "apps", "ext:presentation"] },
      { audience: "friend", fields: ["name", "avatar", "bio", "accent", "apps", "ext:presentation"] },
      { audience: "relay", fields: ["name", "avatar", "bio", "accent", "apps", "ext:presentation"] },
      { audience: "stranger", fields: [] },
    ]);
  });

  it("relay_disclosure_uses_first_relay_or_everyone_rule", () => {
    const defaults = defaultSocialPolicy();
    const user = (disclosure: SocialPolicy["profile"]["disclosure"]) => policyWith({
      profile: { disclosure },
      relay: { ...defaults.relay, carries: ["name", "bio"] },
    });

    const everyoneFirst = effectivePolicy(user([
      { audience: "everyone", fields: ["name"] },
      { audience: "relay", fields: ["bio"] },
    ]), defaultPolicyBounds());
    expect(everyoneFirst.ok).toBe(true);
    if (everyoneFirst.ok) expect(everyoneFirst.value.relay.carries).toEqual(["name"]);

    const relayFirst = effectivePolicy(user([
      { audience: "relay", fields: ["bio"] },
      { audience: "everyone", fields: ["name"] },
    ]), defaultPolicyBounds());
    expect(relayFirst.ok).toBe(true);
    if (relayFirst.ok) expect(relayFirst.value.relay.carries).toEqual(["bio"]);
  });

  it("default_limits", () => {
    const policy = defaultSocialPolicy();
    expect(policy.limits).toEqual({ maxPendingPerPeer: 1, requestsPerPeerPerHour: 5 });
    expect(policy.relay).toMatchObject({
      ttlDays: 60,
      outcomeRetentionDays: 60,
      maxItemBytes: 65_536,
      maxBatchBytes: 262_144,
    });
    expect(policy.knock).toEqual({
      acceptFrom: "anyone",
      retryAfterHours: 24,
      expireAfterHours: null,
    });
    const bounds = defaultPolicyBounds();
    expect(bounds.allowedRequestModes).toEqual(["everyone", "nobody"]);
    expect(bounds.allowedRelayedRequests).toEqual(["same_as_direct", "drop"]);
    expect(bounds.allowedGossipInvites).toEqual(["same_as_direct", "drop"]);
    expect(bounds.allowedShareAudiences).toEqual(["friends", "groups", "nobody"]);
    expect(bounds.allowedAcceptConditions).toEqual([
      "is_friend",
      "has_outbound_request",
      "friend_status_is",
      "vouched_by",
      "known_identity",
      "has_access_elsewhere",
      "relayed_by",
      "valid_invite_code",
    ]);
    expect(bounds.allowedProfileFields).toEqual(["name", "avatar", "bio", "accent", "apps", "ext:presentation"]);
    expect(bounds.allowedKnockAcceptFrom).toEqual(["friends"]);
  });

  it("default_bound_denies_unknown_namespace", () => {
    const user = policyWith({
      relay: {
        ...defaultSocialPolicy().relay,
        namespaces: { defaultRule: "pass_through", overrides: {} },
      },
    });
    const result = effectivePolicy(user, defaultPolicyBounds());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.relay.namespaces.defaultRule).toBe("drop");
      expect(result.value.relay.namespaces.overrides).toEqual({});
    }
    expect(defaultPolicyBounds().allowedNamespaces).toEqual({
      defaultRule: "drop",
      overrides: {},
    });
    const missingBounds = effectivePolicy(defaultSocialPolicy());
    expect(missingBounds.ok).toBe(true);
    if (missingBounds.ok) {
      expect(missingBounds.value.requestMode).toBe("nobody");
      expect(missingBounds.value.accept.rules).toEqual([]);
      expect(missingBounds.value.relay.namespaces.defaultRule).toBe("drop");
      expect(missingBounds.value.relay.ttlDays).toBe(0);
    }
  });

  it("partial_policy_defaults", () => {
    const result = validateSocialPolicy({ accept: { rules: [] } });
    expect(result).toEqual({ ok: true, value: undefined });
    const effective = effectivePolicy({ accept: { rules: [] } }, defaultPolicyBounds());
    expect(effective.ok).toBe(true);
    if (effective.ok) {
      expect(effective.value.accept.rules).toEqual([]);
      expect(effective.value.requestMode).toBe("everyone");
      expect(effective.value.tombstones).toEqual({ retainDays: null });
    }
  });

  it("reject_invalid_numbers", () => {
    const validPolicy = defaultSocialPolicy();
    const check = (patch: Partial<SocialPolicy>) =>
      validateSocialPolicy(policyWith(patch)).ok;
    expect(check({ relay: { ...validPolicy.relay, maxItemBytes: 65_536 } })).toBe(true);
    expect(check({ relay: { ...validPolicy.relay, maxItemBytes: 65_537 } })).toBe(false);
    expect(check({ relay: { ...validPolicy.relay, maxBatchBytes: 262_144 } })).toBe(true);
    expect(check({ relay: { ...validPolicy.relay, maxBatchBytes: 262_145 } })).toBe(false);
    for (const ttlDays of [1, 60]) {
      expect(check({ relay: { ...validPolicy.relay, ttlDays } })).toBe(true);
    }
    for (const ttlDays of [0, 61, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expect(check({ relay: { ...validPolicy.relay, ttlDays } })).toBe(false);
    }
    for (const retryAfterHours of [1, 720]) {
      expect(check({ knock: { ...validPolicy.knock, retryAfterHours } })).toBe(true);
    }
    for (const retryAfterHours of [0, 721, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expect(check({ knock: { ...validPolicy.knock, retryAfterHours } })).toBe(false);
    }
    expect(check({
      relay: { ...validPolicy.relay, scope: { groups: [""] } },
    })).toBe(false);
    expect(check({ tombstones: { retainDays: null } })).toBe(true);
    expect(validateSocialPolicy({ ...validPolicy, v: 2 })).toMatchObject({
      ok: false,
      error: { code: "unsupported_version", version: 2 },
    });
  });

  it("reject_malformed_bounds_and_oversized_extension_bags", () => {
    const defaults = defaultSocialPolicy();
    expect(effectivePolicy(defaults, { relayScope: "not-an-object" })).toMatchObject({
      ok: false,
      error: { code: "invalid_field", field: "appBounds.relayScope" },
    });
    expect(validateSocialPolicy({
      ...defaults,
      appBounds: { relayScope: null },
    })).toMatchObject({
      ok: false,
      error: { code: "invalid_field", field: "appBounds.relayScope" },
    });

    const tooLarge = { payload: "x".repeat(EXTRA_MAX_BYTES) };
    expect(validateSocialPolicy(policyWith({ ext: tooLarge }))).toMatchObject({
      ok: false,
      error: { code: "invalid_field", field: "ext", message: "exceeds the V4 65536-byte limit" },
    });

    let nested: unknown = "leaf";
    for (let depth = 0; depth < EXTRA_MAX_DEPTH; depth++) nested = { next: nested };
    expect(validateSocialPolicy(policyWith({ extra: { nested } }))).toMatchObject({
      ok: false,
      error: { code: "invalid_field", field: "extra", message: "exceeds the V4 depth limit of 8" },
    });
    for (let depth = 0; depth < 10_000; depth++) nested = { next: nested };
    expect(validateSocialPolicy(policyWith({ extra: { nested } }))).toMatchObject({
      ok: false,
      error: { code: "invalid_field", field: "extra" },
    });
    expect(validateSocialPolicy(policyWith({ extra: { sparse: Array(1) } }))).toMatchObject({
      ok: false,
      error: { code: "invalid_field", field: "extra" },
    });
  });

  it("rejects_oversized_and_invalid_unknown_top_level_fields_without_mutation", () => {
    const defaults = defaultSocialPolicy();
    const future = { payload: "x".repeat(EXTRA_MAX_BYTES) };
    const user = { ...defaults, future_social_field: future };

    expect(validateSocialPolicy(user)).toMatchObject({
      ok: false,
      error: { code: "invalid_field", field: "unknown_fields" },
    });
    expect(effectivePolicy(user)).toMatchObject({
      ok: false,
      error: { code: "invalid_field", field: "unknown_fields" },
    });
    expect(user.future_social_field).toBe(future);

    const invalid = { ...defaults, future_social_field: { payload: undefined } };
    expect(validateSocialPolicy(invalid)).toMatchObject({
      ok: false,
      error: { code: "invalid_field", field: "unknown_fields" },
    });
    expect(effectivePolicy(invalid)).toMatchObject({
      ok: false,
      error: { code: "invalid_field", field: "unknown_fields" },
    });
    expect(invalid.future_social_field.payload).toBeUndefined();
  });

  it("reject_invalid_rules", () => {
    const validPolicy = defaultSocialPolicy();
    const rule = { when: { type: "is_friend" as const }, then: "accept" as const };
    expect(validateSocialPolicy(policyWith({
      accept: { ...validPolicy.accept, rules: Array.from({ length: 32 }, () => rule) },
    })).ok).toBe(true);
    expect(validateSocialPolicy(policyWith({
      accept: { ...validPolicy.accept, rules: Array.from({ length: 33 }, () => rule) },
    })).ok).toBe(false);
    expect(validateSocialPolicy(policyWith({
      accept: {
        ...validPolicy.accept,
        rules: [{ when: { type: "is_friend" }, then: "auto" } as never],
      },
    })).ok).toBe(false);
  });

  it("reject_duplicate_overrides", () => {
    const validPolicy = defaultSocialPolicy();
    const duplicate = [
      { namespace: null, kind: "friend-request", rule: "pass_through" as const },
      { namespace: null, kind: "friend-request", rule: "drop" as const },
    ];
    expect(validateSocialPolicy(policyWith({
      relay: { ...validPolicy.relay, kinds: duplicate },
    })).ok).toBe(false);
    const bounds = boundsWith({
      allowedKinds: { defaultRule: "drop", overrides: duplicate },
    });
    expect(effectivePolicy(validPolicy, bounds)).toMatchObject({
      ok: false,
      error: { code: "invalid_field" },
    });
  });

  it("reject_unknown_authorization", () => {
    const validPolicy = defaultSocialPolicy();
    const result = validateSocialPolicy(policyWith({
      accept: {
        ...validPolicy.accept,
        rules: [{ when: { type: "future_condition" } as never, then: "accept" }],
      },
    }));
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: "unknown_authorization_condition",
        field: "accept.rules[0].when",
        condition: "future_condition",
      },
    });
    const invalidBounds = effectivePolicy(validPolicy, boundsWith({
      allowedAcceptConditions: ["is_friend", { kind: "unknown", raw: "future_condition" }],
    }));
    expect(invalidBounds).toMatchObject({
      ok: false,
      error: {
        code: "unknown_authorization_condition",
        field: "appBounds.allowedAcceptConditions",
        condition: "future_condition",
      },
    });
  });

  it("groups_any_and_only", () => {
    const validPolicy = defaultSocialPolicy();
    const user = policyWith({
      relay: { ...validPolicy.relay, scope: { groups: ["home", "work"] } },
    });
    const anyResult = effectivePolicy(user, defaultPolicyBounds());
    expect(anyResult.ok).toBe(true);
    if (anyResult.ok) expect(anyResult.value.relay.scope).toEqual({ groups: ["home", "work"] });

    const onlyResult = effectivePolicy(user, boundsWith({
      relayScope: { friends: true, groups: { mode: "only", ids: ["home"] } },
    }));
    expect(onlyResult.ok).toBe(true);
    if (onlyResult.ok) expect(onlyResult.value.relay.scope).toEqual({ groups: ["home"] });
  });

  it("drop_wins", () => {
    const validPolicy = defaultSocialPolicy();
    const user = policyWith({
      relay: {
        ...validPolicy.relay,
        kinds: [{ namespace: "remote", kind: "payload", rule: "pass_through" }],
        namespaces: { defaultRule: "pass_through", overrides: {} },
      },
    });

    const bounds = boundsWith({
      allowedNamespaces: { defaultRule: "pass_through", overrides: {} },
      allowedKinds: {
        defaultRule: "pass_through",
        overrides: [{ namespace: "remote", kind: "payload", rule: "drop" }],
      },
    });
    const result = effectivePolicy(user, bounds);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.relay.kinds).toContainEqual({
        namespace: "remote",
        kind: "payload",
        rule: "drop",
      });
    }
  });

  it("denies_unknown_namespaced_kinds_when_app_kind_default_drops", () => {
    const defaults = defaultSocialPolicy();
    const user = policyWith({
      relay: { ...defaults.relay, namespaces: { defaultRule: "pass_through", overrides: {} } },
    });
    const bounds = boundsWith({
      allowedNamespaces: { defaultRule: "pass_through", overrides: {} },
      allowedKinds: { defaultRule: "drop", overrides: [] },
    });
    const result = effectivePolicy(user, bounds);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.relay.namespaces.defaultRule).toBe("drop");
      expect(result.value.trace).toContainEqual({
        field: "relay.namespaces.defaultRule",
        userRuleIndex: null,
        appBound: "app_bounds.allowed_kinds.default_rule",
        effectiveValue: "drop",
      });
    }
  });

  it("rejects_unrepresentable_namespaced_kind_allow_exceptions", () => {
    const defaults = defaultSocialPolicy();
    const user = policyWith({
      relay: {
        ...defaults.relay,
        namespaces: { defaultRule: "pass_through", overrides: {} },
      },
    });
    const bounds = boundsWith({
      allowedNamespaces: { defaultRule: "pass_through", overrides: {} },
      allowedKinds: {
        defaultRule: "drop",
        overrides: [{ namespace: "remote", kind: "payload", rule: "pass_through" }],
      },
    });
    expect(effectivePolicy({ ...user, appBounds: bounds }, bounds)).toMatchObject({
      ok: false,
      error: {
        code: "invalid_field",
        field: "app_bounds.allowed_kinds.default_rule",
        message: "effective RelayPolicy cannot represent exact namespaced allows with a drop kind default",
      },
    });
  });

  it("applies_namespace_rules_and_unambiguous_adversarial_names", () => {
    const defaults = defaultSocialPolicy();
    const user = policyWith({
      relay: {
        ...defaults.relay,
        kinds: [
          { namespace: "constructor", kind: "payload", rule: "pass_through" },
          { namespace: "a\u0000b", kind: "c", rule: "pass_through" },
          { namespace: "a", kind: "b\u0000c", rule: "drop" },
        ],
        namespaces: { defaultRule: "pass_through", overrides: {} },
      },
    });
    const bounds = boundsWith({
      allowedNamespaces: { defaultRule: "pass_through", overrides: {} },
      allowedKinds: { defaultRule: "pass_through", overrides: [] },
    });
    const result = effectivePolicy({ ...user, appBounds: bounds }, bounds);
    expect(result.ok).toBe(true);
    if (result.ok) {
      const namespaced = result.value.relay.kinds.filter((item) => item.namespace !== null);
      expect(namespaced).toHaveLength(3);
      expect(namespaced).toContainEqual({
        namespace: "constructor",
        kind: "payload",
        rule: "pass_through",
      });
      expect(namespaced).toContainEqual({
        namespace: "a\u0000b",
        kind: "c",
        rule: "pass_through",
      });
      expect(namespaced).toContainEqual({
        namespace: "a",
        kind: "b\u0000c",
        rule: "drop",
      });
    }
  });

  it("keeps_user_namespace_drop_even_with_exact_pass_override", () => {
    const defaults = defaultSocialPolicy();
    const user = policyWith({
      relay: {
        ...defaults.relay,
        kinds: [{ namespace: "remote", kind: "payload", rule: "pass_through" }],
        namespaces: {
          defaultRule: "pass_through",
          overrides: { remote: "drop" },
        },
      },
    });
    const bounds = boundsWith({
      allowedNamespaces: { defaultRule: "pass_through", overrides: { remote: "pass_through" } },
      allowedKinds: {
        defaultRule: "pass_through",
        overrides: [{ namespace: "remote", kind: "payload", rule: "pass_through" }],
      },
    });
    const result = effectivePolicy({ ...user, appBounds: bounds }, bounds);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.relay.namespaces.overrides.remote).toBe("drop");
      expect(result.value.relay.kinds).toContainEqual({
        namespace: "remote",
        kind: "payload",
        rule: "drop",
      });
    }
  });

  it("trace_original_rule_indices", () => {
    const validPolicy = defaultSocialPolicy();
    const user = policyWith({
      accept: {
        ...validPolicy.accept,
        rules: [
          { when: { type: "known_identity" }, then: "accept" },
          { when: { type: "is_friend" }, then: "accept" },
        ],
      },
    });
    const bounds = boundsWith({
      allowedAcceptConditions: ["is_friend"],
      acceptMinimumAction: "reject",
      allowedNamespaces: { defaultRule: "pass_through", overrides: {} },
      allowedKinds: {
        defaultRule: "pass_through",
        overrides: defaultPolicyBounds().allowedKinds.overrides,
      },
      allowedKnockAcceptFrom: ["anyone", "friends"],
    });
    const result = effectivePolicy({ ...user, appBounds: bounds }, bounds);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.accept.rules).toEqual([
        { when: { type: "is_friend" }, then: "reject" },
      ]);
      expect(result.value.trace).toEqual([
        {
          field: "accept.rules[0]",
          userRuleIndex: 0,
          appBound: "app_bounds.allowed_accept_conditions",
          effectiveValue: null,
        },
        {
          field: "accept.rules[1].then",
          userRuleIndex: 1,
          appBound: "app_bounds.accept_minimum_action",
          effectiveValue: "reject",
        },
      ]);
    }
  });

  it("inputs_are_unchanged", () => {
    const validPolicy = defaultSocialPolicy();
    const user = policyWith({
      relay: { ...validPolicy.relay, scope: { groups: ["home", "work"] } },
    });
    const bounds = boundsWith({
      relayScope: { friends: false, groups: { mode: "only", ids: ["home"] } },
    });
    const userBefore = structuredClone(user);
    const boundsBefore = structuredClone(bounds);
    const result = effectivePolicy(user, bounds);
    expect(result.ok).toBe(true);
    expect(user).toEqual(userBefore);
    expect(bounds).toEqual(boundsBefore);
  });

  it.each(["embedded", "supplied"] as const)(
    "intersects_both_bounds_when_%s_is_stricter",
    (stricterSide) => {
      const permissive = boundsWith({
        allowedKnockAcceptFrom: ["anyone", "friends"],
        allowedNamespaces: { defaultRule: "pass_through", overrides: {} },
        allowedKinds: { defaultRule: "pass_through", overrides: [] },
      });
      const restrictive = {
        ...permissive,
        allowedKnockAcceptFrom: ["friends"] as const,
        relayScope: { friends: false, groups: { mode: "only", ids: ["home"] } } as const,
        maxItemBytes: 1024,
        acceptMinimumAction: "reject" as const,
        allowedNamespaces: {
          defaultRule: "drop" as const,
          overrides: { home: "pass_through" as const },
        },
        allowedKinds: {
          defaultRule: "pass_through" as const,
          overrides: [{ namespace: "home", kind: "private", rule: "drop" as const }],
        },
      };
      const embedded = stricterSide === "embedded" ? restrictive : permissive;
      const supplied = stricterSide === "supplied" ? restrictive : permissive;
      const defaults = defaultSocialPolicy();
      const user = policyWith({
        appBounds: embedded,
        relay: {
          ...defaults.relay,
          scope: { groups: ["home", "work"] },
          kinds: [
            { namespace: "home", kind: "public", rule: "pass_through" },
            { namespace: "home", kind: "private", rule: "pass_through" },
            { namespace: "work", kind: "public", rule: "pass_through" },
          ],
        },
      });
      const before = structuredClone({ user, supplied });
      const result = effectivePolicy(user, supplied);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value.relay.scope).toEqual({ groups: ["home"] });
        expect(result.value.relay.maxItemBytes).toBe(1024);
        expect(result.value.knock.acceptFrom).toBe("friends");
        expect(result.value.accept.rules.map((rule) => rule.then)).toEqual(["reject", "reject"]);
        expect(result.value.relay.namespaces).toEqual({
          defaultRule: "drop",
          overrides: { home: "pass_through" },
        });
        expect(result.value.relay.kinds).toEqual(expect.arrayContaining([
          { namespace: "home", kind: "public", rule: "pass_through" },
          { namespace: "home", kind: "private", rule: "drop" },
          { namespace: "work", kind: "public", rule: "drop" },
        ]));
      }
      expect({ user, supplied }).toEqual(before);
    },
  );

  it("intersects_exact_group_sets_and_requires_both_owner_knock_allows", () => {
    const user = policyWith({
      appBounds: boundsWith({
        relayScope: { friends: true, groups: { mode: "only", ids: ["home", "work"] } },
        allowedKnockAcceptFrom: ["anyone", "friends"],
      }),
      relay: { ...defaultSocialPolicy().relay, scope: { groups: ["home", "work", "other"] } },
    });
    const supplied = boundsWith({
      relayScope: { friends: true, groups: { mode: "only", ids: ["work", "other"] } },
      allowedKnockAcceptFrom: ["anyone", "friends"],
    });
    const result = effectivePolicy(user, supplied);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.relay.scope).toEqual({ groups: ["work"] });
      expect(result.value.knock.acceptFrom).toBe("anyone");
    }
    const genericOwner = effectivePolicy(defaultSocialPolicy(), supplied);
    expect(genericOwner.ok).toBe(true);
    if (genericOwner.ok) expect(genericOwner.value.knock.acceptFrom).toBe("friends");
  });

  it("intersects_retention_minima_without_shortening_indefinite_retention", () => {
    for (const [embeddedMinimum, suppliedMinimum, expected] of [
      [30, 60, 60],
      [60, 30, 60],
      [null, 30, null],
      [30, null, null],
    ] as const) {
      const user = policyWith({
        tombstones: { retainDays: 1 },
        appBounds: boundsWith({ minTombstoneRetainDays: embeddedMinimum }),
      });
      const result = effectivePolicy(user, boundsWith({
        minTombstoneRetainDays: suppliedMinimum,
      }));
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.value.tombstones.retainDays).toBe(expected);
    }
  });
});
