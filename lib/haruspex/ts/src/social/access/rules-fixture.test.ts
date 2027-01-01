import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

import { authorize } from "./rules.js";
import { createExtRegistry } from "../../record/ext_registry.js";
import type { AppGrantBody, AuthorizationDecision, AuthorizationPolicy, Caller, Scope, Verb } from "./scope.js";

interface Case {
  name: string;
  family_apps: string[];
  policy?: unknown;
  app: string;
  caller?: Caller;
  scope: Scope;
  verb: Verb;
  grants: AppGrantBody[];
  now: number;
  expected: AuthorizationDecision;
}

it("matches shared app authorization cases", () => {
  const cases = JSON.parse(readFileSync(
    new URL("../../../../rust/fixtures/social/policy/authorization.json", import.meta.url),
    "utf8",
  )) as Case[];
  for (const testCase of cases) {
    expect(authorize(
      (Object.hasOwn(testCase, "policy")
        ? testCase.policy
        : { family_apps: testCase.family_apps }) as AuthorizationPolicy,
      testCase.grants,
      createExtRegistry(),
      testCase.caller ?? { app: testCase.app },
      testCase.scope,
      testCase.verb,
      testCase.now,
    ), testCase.name).toBe(testCase.expected);
  }
});

it("fails closed for sparse in-memory grant lists", () => {
  const grants = new Array<AppGrantBody>(1);
  expect(authorize(
    { family_apps: ["family"] },
    grants,
    createExtRegistry(),
    { app: "family" },
    { kind: "dataset", name: "profile" },
    "read",
    0,
  )).toBe("deny");
});

it("fails closed for malformed in-memory app policies", () => {
  for (const policy of [
    new Date(),
    { unlisted: undefined },
    { family_apps: undefined },
    { family_apps: new Array(1) },
  ]) {
    expect(authorize(
      policy as AuthorizationPolicy, [], createExtRegistry(),
      { app: "other" }, { kind: "dataset", name: "profile" }, "read", 0,
    )).toBe("deny");
  }
});

it("fails closed when the extension registry is unavailable", () => {
  const caller = { app: "family" };
  const scope = { kind: "ext_namespace" as const, namespace: "presentation" };
  expect(authorize(
    { family_apps: ["family"] }, [], null as never, caller, scope, "read", 0,
  )).toBe("deny");
  expect(authorize(
    { family_apps: ["family"] }, [], { get: () => { throw new Error("failed"); } },
    caller, scope, "read", 0,
  )).toBe("deny");
  expect(authorize(
    { family_apps: ["family"] },
    [{ app: "family", scopes: [{ scope, verb: "read" }], granted_at: 0, expires_at: null }],
    { get: () => { throw new Error("failed"); } },
    caller, scope, "read", 0,
  )).toBe("deny");
});
