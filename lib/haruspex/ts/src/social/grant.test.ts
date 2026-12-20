import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

import { createExtRegistry } from "../record/ext_registry.js";
import { appGrantBodySpec, appGrantRecordFromWire, grantsFromRecords } from "./grant.js";
import { authorize } from "./rules.js";
import type { Verb } from "./scope.js";

it("matches shared stored-grant authorization and preservation cases", () => {
  const fixture = JSON.parse(readFileSync(
    new URL("../../../rust/fixtures/social/policy/grant-records.json", import.meta.url),
    "utf8",
  )) as {
    base: Record<string, unknown>;
    cases: Array<{
      name: string;
      records: Array<Record<string, unknown>>;
      verb: Verb;
      now: number;
      expected: string;
      roundtrip?: boolean;
    }>;
  };
  for (const testCase of fixture.cases) {
    let result = "error";
    try {
      const records = testCase.records.map((patch) => {
        const wire = { ...fixture.base, ...patch };
        const parsed = appGrantRecordFromWire(JSON.parse(JSON.stringify(wire)));
        if (testCase.roundtrip) expect(parsed, testCase.name).toEqual(wire);
        return parsed;
      });
      const grants = grantsFromRecords(records);
      result = authorize(
        { unlisted: "deny" }, grants, createExtRegistry(), { app: "calendar" },
        { kind: "dataset", name: "contacts" }, testCase.verb, testCase.now,
      );
    } catch {
      // invalid or unsupported records cannot produce authorization grants
    }
    expect(result, testCase.name).toBe(testCase.expected);
  }
});

it("exposes the registered body shape and validates record limits", () => {
  const body = {
    app: "calendar", scopes: [], granted_at: 0, expires_at: null,
  };
  expect(appGrantBodySpec.kind).toBe("social.app_grant");
  expect(appGrantBodySpec.index(body)).toEqual([["app", "calendar"]]);
  expect(() => appGrantRecordFromWire({
    id: "x", rev: 0, updated_at: 0, v: 1, ...body, future: "x".repeat(20),
  }, createExtRegistry(), { maxBytes: 16, maxDepth: 8 })).toThrow();
  expect(() => appGrantRecordFromWire({
    id: "x", rev: 0, updated_at: 0, deleted_at: undefined, v: 1, ...body,
  })).toThrow();
});

it("validates app-owned extensions with the supplied registry", () => {
  const registry = createExtRegistry();
  registry.register({
    namespace: "calendar", owner: "calendar", version: 1,
    carriageKinds: ["social.app_grant"], maxBytes: 128,
    validateV1: (value) => typeof value === "object" && value !== null &&
      "ok" in value && value.ok === true,
  });
  const wire = {
    id: "x", rev: 0, updated_at: 0, v: 1, app: "calendar", scopes: [],
    granted_at: 0, expires_at: null, ext: { calendar: { v: 1, ok: true } },
  };
  expect(grantsFromRecords([wire], registry)).toHaveLength(1);
  expect(() => grantsFromRecords([{
    ...wire, ext: { calendar: { v: 1, ok: false } },
  }], registry)).toThrow();
});

it("detaches authorization grants from mutable stored records", () => {
  const wire = {
    id: "x", rev: 0, updated_at: 0, v: 1, app: "calendar",
    scopes: [{ scope: { kind: "dataset", name: "contacts" }, verb: "read" }],
    granted_at: 0, expires_at: null,
  };
  const grants = grantsFromRecords([wire]);
  wire.scopes[0].scope.name = "policy";
  wire.scopes[0].verb = "write";
  expect(grants[0].scopes).toEqual([
    { scope: { kind: "dataset", name: "contacts" }, verb: "read" },
  ]);
});
