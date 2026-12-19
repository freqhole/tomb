import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

import { authorize } from "./rules.js";
import { createExtRegistry } from "../record/ext_registry.js";
import type { AppGrantBody, AuthorizationDecision, Scope, Verb } from "./scope.js";

interface Case {
  name: string;
  family_apps: string[];
  app: string;
  scope: Scope;
  verb: Verb;
  grants: AppGrantBody[];
  now: number;
  expected: AuthorizationDecision;
}

it("matches shared app authorization cases", () => {
  const cases = JSON.parse(readFileSync(
    new URL("../../../rust/fixtures/social/policy/authorization.json", import.meta.url),
    "utf8",
  )) as Case[];
  for (const testCase of cases) {
    expect(authorize(
      { family_apps: testCase.family_apps },
      testCase.grants,
      createExtRegistry(),
      { app: testCase.app },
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
