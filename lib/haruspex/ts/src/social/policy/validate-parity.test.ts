import { readFileSync } from "node:fs";

import { expect, it } from "vitest";

import type { AcceptAction, AcceptRule } from "../request/accept.js";
import {
  defaultPolicyBounds,
  defaultSocialPolicy,
  effectivePolicy,
  validateSocialPolicy,
  type AcceptConditionKind,
} from "./validate.js";

interface Case {
  name: string;
  rules: AcceptRule[];
  stored_allowed: AcceptConditionKind[];
  external_allowed: AcceptConditionKind[];
  stored_minimum: AcceptAction;
  external_minimum: AcceptAction;
  expected: AcceptRule[];
}

it("matches shared accept-policy bound cases", () => {
  const cases = JSON.parse(readFileSync(
    new URL("../../../../rust/fixtures/record/social-policy-accept.json", import.meta.url),
    "utf8",
  )) as Case[];
  expect(cases.length).toBeGreaterThan(0);
  for (const testCase of cases) {
    const policy = defaultSocialPolicy();
    const result = effectivePolicy({
      ...policy,
      accept: { ...policy.accept, rules: testCase.rules },
      appBounds: {
        ...policy.appBounds,
        allowedAcceptConditions: testCase.stored_allowed,
        acceptMinimumAction: testCase.stored_minimum,
      },
    }, {
      ...defaultPolicyBounds(),
      allowedAcceptConditions: testCase.external_allowed,
      acceptMinimumAction: testCase.external_minimum,
    });
    expect(result.ok, testCase.name).toBe(true);
    if (result.ok) expect(result.value.accept.rules, testCase.name).toEqual(testCase.expected);
  }
});

it("matches shared tombstone retention bounds", () => {
  const cases = JSON.parse(readFileSync(
    new URL("../../../../rust/fixtures/record/social-policy-retention.json", import.meta.url),
    "utf8",
  )) as Array<{
    name: string;
    user: number | null;
    stored: number | null;
    external: number | null;
    expected: number | null;
  }>;
  expect(cases.length).toBeGreaterThan(0);
  for (const testCase of cases) {
    const policy = defaultSocialPolicy();
    const result = effectivePolicy({
      ...policy,
      tombstones: { retainDays: testCase.user },
      appBounds: { ...policy.appBounds, minTombstoneRetainDays: testCase.stored },
    }, {
      ...defaultPolicyBounds(),
      minTombstoneRetainDays: testCase.external,
    });
    expect(result.ok, testCase.name).toBe(true);
    if (result.ok) expect(result.value.tombstones.retainDays, testCase.name).toBe(testCase.expected);
  }
});

interface RelayCase {
  name: string;
  user_namespaces: { default: "pass_through" | "drop"; overrides: Record<string, "pass_through" | "drop"> };
  user_kinds: Array<{ namespace: string | null; kind: string; rule: "pass_through" | "drop" }>;
  stored_allowed_namespaces: {
    default_rule: "pass_through" | "drop";
    overrides: Record<string, "pass_through" | "drop">;
  };
  stored_allowed_kinds: {
    default_rule: "pass_through" | "drop";
    overrides: Array<{ namespace: string | null; kind: string; rule: "pass_through" | "drop" }>;
  };
  external_allowed_namespaces: RelayCase["stored_allowed_namespaces"];
  external_allowed_kinds: RelayCase["stored_allowed_kinds"];
  expected_namespaces: RelayCase["user_namespaces"] | null;
  expected_kinds: RelayCase["user_kinds"] | null;
  expect_error: boolean;
}

it("matches shared relay namespace and kind projection cases", () => {
  const cases = JSON.parse(readFileSync(
    new URL("../../../../rust/fixtures/record/social-policy-relay.json", import.meta.url),
    "utf8",
  )) as RelayCase[];
  expect(cases.length).toBeGreaterThan(0);
  const namespaceRule = (value: RelayCase["user_namespaces"]) => ({
    defaultRule: value.default,
    overrides: value.overrides,
  });
  const namespaceBounds = (value: RelayCase["stored_allowed_namespaces"]) => ({
    defaultRule: value.default_rule,
    overrides: value.overrides,
  });
  const kindBounds = (value: RelayCase["stored_allowed_kinds"]) => ({
    defaultRule: value.default_rule,
    overrides: value.overrides,
  });

  for (const testCase of cases) {
    const policy = defaultSocialPolicy();
    const result = effectivePolicy({
      ...policy,
      relay: {
        ...policy.relay,
        namespaces: namespaceRule(testCase.user_namespaces),
        kinds: testCase.user_kinds,
      },
      appBounds: {
        ...policy.appBounds,
        allowedNamespaces: namespaceBounds(testCase.stored_allowed_namespaces),
        allowedKinds: kindBounds(testCase.stored_allowed_kinds),
      },
    }, {
      ...defaultPolicyBounds(),
      allowedNamespaces: namespaceBounds(testCase.external_allowed_namespaces),
      allowedKinds: kindBounds(testCase.external_allowed_kinds),
    });

    expect(result.ok, testCase.name).toBe(!testCase.expect_error);
    if (result.ok && !testCase.expect_error) {
      expect(result.value.relay.namespaces).toEqual({
        defaultRule: testCase.expected_namespaces?.default,
        overrides: testCase.expected_namespaces?.overrides,
      });
      expect(result.value.relay.kinds).toEqual(testCase.expected_kinds);
    }
  }
});

it("preserves shared ext/extra and unknown record data without mutating it", () => {
  const fixture = JSON.parse(readFileSync(
    new URL("../../../../rust/fixtures/record/social-policy-record.json", import.meta.url),
    "utf8",
  )) as Record<string, unknown>;
  const user = { ...defaultSocialPolicy(), ...fixture };
  const before = JSON.stringify(user);

  expect(validateSocialPolicy(user).ok).toBe(true);
  expect(effectivePolicy(user).ok).toBe(true);
  expect(user.ext).toEqual(fixture.ext);
  expect(user.extra).toEqual(fixture.extra);
  expect((user as Record<string, unknown>).future_social_field)
    .toEqual(fixture.future_social_field);
  expect(JSON.stringify(user)).toBe(before);
});

it("matches shared profile alias projection cases", () => {
  const cases = JSON.parse(readFileSync(
    new URL("../../../../rust/fixtures/social/policy/disclosure-projection.json", import.meta.url),
    "utf8",
  )) as Array<{
    name: string;
    user: import("../profile/profile.js").ProfileField;
    stored: import("../profile/profile.js").ProfileField;
    external: import("../profile/profile.js").ProfileField;
    allowed: boolean;
  }>;
  for (const testCase of cases) {
    const policy = defaultSocialPolicy();
    const result = effectivePolicy({
      ...policy,
      profile: { disclosure: [{ audience: "relay", fields: [testCase.user] }] },
      relay: { ...policy.relay, carries: [testCase.user] },
      appBounds: { ...policy.appBounds, allowedProfileFields: [testCase.stored] },
    }, { ...defaultPolicyBounds(), allowedProfileFields: [testCase.external] });
    expect(result.ok, testCase.name).toBe(true);
    if (result.ok) {
      const expected = testCase.allowed ? [testCase.user] : [];
      expect(result.value.profile.disclosure[0].fields, testCase.name).toEqual(expected);
      expect(result.value.relay.carries, testCase.name).toEqual(expected);
    }
  }
});
