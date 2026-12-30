import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

import {
  defaultSocialPolicy,
  defaultPolicyBounds,
  effectivePolicy,
  socialPolicyBodyFromWire,
  socialPolicyBodySpec,
  socialPolicyBodyToWire,
} from "./validate.js";
import { authorize } from "../access/rules.js";
import { ProfileRules } from "../profile/profile.js";
import { createExtRegistry } from "../../record/ext_registry.js";
import { ProfileRulesSchema, SocialPolicyBodySchema, SocialPolicyRecordSchema } from "../codegen/schema.js";
import type { AppGrantBody, Scope, Verb } from "../access/scope.js";

const wire = JSON.parse(readFileSync(
  new URL("../../../../rust/fixtures/social/policy/body.json", import.meta.url),
  "utf8",
)) as Record<string, unknown>;

it("accepts shared and legacy policy shapes through generated schemas", () => {
  expect(SocialPolicyBodySchema.safeParse(wire).success).toBe(true);
  expect(SocialPolicyBodySchema.safeParse({ app_bounds: {} }).success).toBe(true);
  expect(SocialPolicyRecordSchema.safeParse({
    ...wire, id: "policy", rev: 1, updated_at: 0, deleted_at: null, v: 1, ext: {}, extra: {},
  }).success).toBe(true);
  expect(ProfileRulesSchema.safeParse({ bio_max_chars: 2001 }).success).toBe(false);
  expect(SocialPolicyBodySchema.safeParse({
    app_bounds: { profile_rules: { bio_max_lines: 2001 } },
  }).success).toBe(false);
});

it("matches the shared policy body wire and retains unknown fields", () => {
  const { id, rev, updated_at, deleted_at, v, ext, extra, ...body } = defaultSocialPolicy();
  void [id, rev, updated_at, deleted_at, v, ext, extra];
  expect(socialPolicyBodySpec.kind).toBe("social.policy");
  expect(socialPolicyBodyToWire(body)).toEqual(wire);
  expect(socialPolicyBodyFromWire(wire)).toEqual(body);
  const future = { ...wire, future_policy: { nested_key: { value: 1 } } };
  expect(socialPolicyBodyToWire(socialPolicyBodyFromWire(future))).toEqual(future);
  const special = JSON.parse('{"__proto__":{"kept":true},"constructor":"kept"}');
  const withSpecial = { ...wire, ...special };
  expect(socialPolicyBodyToWire(socialPolicyBodyFromWire(withSpecial))).toEqual(withSpecial);
});

it("rejects malformed, reserved, and invalid policy body fields", () => {
  expect(() => socialPolicyBodyFromWire({ ...wire, request_mode: "future" })).toThrow();
  expect(() => socialPolicyBodyFromWire({ ...wire, id: "reserved" })).toThrow();
  expect(() => socialPolicyBodyFromWire({ ...wire, relay: { ttl_days: 0 } })).toThrow();
  expect(() => socialPolicyBodyFromWire({ ...wire, accept: { unknown: true } })).toThrow();
  expect(() => socialPolicyBodyFromWire({
    ...wire, requestMode: "nobody",
  })).toThrow();
  expect(() => socialPolicyBodyFromWire({ requestMode: "nobody" })).toThrow();
  expect(() => socialPolicyBodySpec.validate({ request_mode: "nobody" } as never)).toThrow();
  expect(() => socialPolicyBodySpec.validate({ requestMode: "nobody" } as never)).toThrow();
});

it("uses the same defaults for partial app bounds", () => {
  const expected = JSON.parse(readFileSync(
    new URL("../../../../rust/fixtures/social/policy/body-bounds-defaults.json", import.meta.url),
    "utf8",
  ));
  expect(socialPolicyBodyToWire(socialPolicyBodyFromWire({ app_bounds: {} })).app_bounds)
    .toEqual(expected);
  expect(socialPolicyBodyToWire(
    socialPolicyBodyFromWire({ relay: { namespaces: {} } }),
  ).relay).toMatchObject({ namespaces: { default: "pass_through", overrides: {} } });
  expect(() => socialPolicyBodyFromWire({ app_bounds: { relay_scope: { friends: true } } }))
    .toThrow();
  expect(() => socialPolicyBodyFromWire({ profile: {} })).toThrow();
  expect(() => socialPolicyBodyFromWire({ blocked: {} })).toThrow();
});

it("uses persisted app settings for authorization without permissive fallbacks", () => {
  const body = socialPolicyBodyFromWire({ apps: { unlisted: "deny" } });
  const scope = { kind: "dataset" as const, name: "profile" };
  expect(authorize(body.apps, [], createExtRegistry(), { app: "other" }, scope, "read", 0))
    .toBe("deny");
  expect(socialPolicyBodyToWire(body).apps).toEqual({ family_apps: [], unlisted: "deny" });
  expect(socialPolicyBodyFromWire({}).apps.unlisted).toBe("prompt");
  expect(() => socialPolicyBodyFromWire({ apps: { unlisted: null } })).toThrow();
  expect(() => socialPolicyBodyFromWire({ apps: { unlisted: undefined } })).toThrow();
  expect(() => socialPolicyBodyFromWire({ apps: undefined })).toThrow();
});

it("matches shared serialized effective-authorization cases", () => {
  const cases = JSON.parse(readFileSync(
    new URL("../../../../rust/fixtures/social/policy/effective-authorization.json", import.meta.url),
    "utf8",
  )) as Array<{
    name: string;
    policy: unknown;
    app: string;
    scope: Scope;
    verb: Verb;
    grants: AppGrantBody[];
    expected: string;
  }>;
  for (const testCase of cases) {
    let actual = "invalid";
    try {
      const body = socialPolicyBodyFromWire(testCase.policy);
      const persisted = JSON.stringify(socialPolicyBodyToWire(body));
      const restored = socialPolicyBodyFromWire(JSON.parse(persisted));
      const effective = effectivePolicy({ ...defaultSocialPolicy(), ...restored }, defaultPolicyBounds());
      if (effective.ok) {
        actual = authorize(
          effective.value.apps, testCase.grants, createExtRegistry(),
          { app: testCase.app }, testCase.scope, testCase.verb, 0,
        );
      }
    } catch {
      // invalid persisted policy is rejected before authorization
    }
    expect(actual, testCase.name).toBe(testCase.expected);
  }
});

it("matches shared persisted profile-limit cases", () => {
  const cases = JSON.parse(readFileSync(
    new URL("../../../../rust/fixtures/profile/policy-rules.json", import.meta.url),
    "utf8",
  )) as Array<{
    name: string;
    policy: unknown;
    app_limits?: unknown;
    stored_app_limits?: unknown;
    field: "display_name" | "bio" | "avatar";
    value: string;
    expected: string;
  }>;
  for (const testCase of cases) {
    let actual = "invalid_policy";
    try {
      const body = socialPolicyBodyFromWire(testCase.policy);
      const storedRules = testCase.stored_app_limits === undefined
        ? body.appBounds.profileRules
        : socialPolicyBodyFromWire({ profile_rules: testCase.stored_app_limits }).profileRules;
      const persisted = JSON.stringify(socialPolicyBodyToWire({
        ...body, appBounds: { ...body.appBounds, profileRules: storedRules },
      }));
      const restored = socialPolicyBodyFromWire(JSON.parse(persisted));
      const appLimits = testCase.app_limits === undefined
        ? new ProfileRules()
        : ProfileRules.fromLimits(
          socialPolicyBodyFromWire({ profile_rules: testCase.app_limits }).profileRules,
        );
      const effective = effectivePolicy({ ...defaultSocialPolicy(), ...restored }, {
        ...defaultPolicyBounds(), profileRules: { ...appLimits },
      });
      if (effective.ok) {
        expect(effective.value.trace.some((entry) =>
          entry.field === "profileRules" && entry.appBound === "app_bounds.profile_rules"
        ), testCase.name).toBe(
          JSON.stringify(effective.value.profileRules) !== JSON.stringify(restored.profileRules),
        );
        const rules = ProfileRules.fromLimits(effective.value.profileRules);
        const result = testCase.field === "display_name" ? rules.validateDisplayName(testCase.value) :
          testCase.field === "bio" ? rules.validateBio(testCase.value) : rules.validateAvatar(testCase.value);
        actual = result.ok ? "accepted" : "rejected";
      }
    } catch {
      // invalid profile limits cannot be used by a writer
    }
    expect(actual, testCase.name).toBe(testCase.expected);
  }
  expect(() => socialPolicyBodyFromWire({ profile_rules: undefined })).toThrow();
  expect(() => socialPolicyBodyFromWire({ profile_rules: { bio_max_chars: undefined } })).toThrow();
  expect(() => socialPolicyBodyFromWire({ app_bounds: { profile_rules: undefined } })).toThrow();
  expect(() => socialPolicyBodyFromWire({ app_bounds: { profile_rules: null } })).toThrow();
});

it("matches shared policy body validation cases", () => {
  const cases = JSON.parse(readFileSync(
    new URL("../../../../rust/fixtures/social/policy/body-cases.json", import.meta.url),
    "utf8",
  )) as Array<{
    name: string;
    path: [string, string];
    value: unknown;
    accepted: boolean;
  }>;
  for (const testCase of cases) {
    const body = structuredClone(wire);
    const parent = body[testCase.path[0]] as Record<string, unknown>;
    parent[testCase.path[1]] = testCase.value;
    let decoded: ReturnType<typeof socialPolicyBodyFromWire> | undefined;
    try {
      decoded = socialPolicyBodyFromWire(body);
    } catch {
      decoded = undefined;
    }
    expect(decoded !== undefined, testCase.name).toBe(testCase.accepted);
    if (decoded) expect(socialPolicyBodyToWire(decoded), testCase.name).toEqual(body);
  }
});
