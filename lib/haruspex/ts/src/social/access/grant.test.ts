import "fake-indexeddb/auto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

import { parsePeerKey } from "../../identity/index.js";
import { createExtRegistry } from "../../record/ext_registry.js";
import { SocialDeltaSchema, SocialSnapshotSchema, type SocialStore } from "../core/contracts.js";
import { appGrantBodySpec, appGrantRecordFromWire, grantsFromRecords } from "./grant.js";
import { AppGrantBodySchema, AppGrantSchema } from "../codegen/schema.js";
import { createIndexedDbSocialStore } from "../store/idb.js";
import { createMemorySocialStore } from "../store/memory.js";
import { defaultPolicyBounds, defaultSocialPolicy, effectivePolicy } from "../policy/validate.js";
import { authorize } from "./rules.js";
import type { Verb } from "./scope.js";

it("uses generated grant structures without authorizing unknown fields", () => {
  const body = {
    app: "calendar",
    scopes: [{ scope: { kind: "dataset", name: "contacts" }, verb: "read" }],
    granted_at: 0,
    expires_at: null,
    future: { v: 2 },
  };
  const wire = { ...body, id: "grant", rev: 0, updated_at: 0, deleted_at: null, v: 1, ext: {}, extra: {} };
  expect(AppGrantBodySchema.safeParse(body).success).toBe(true);
  expect(AppGrantSchema.safeParse(wire).success).toBe(true);
  expect(appGrantRecordFromWire(wire)).toEqual(wire);
  expect(() => grantsFromRecords([wire])).toThrow();
  expect(AppGrantBodySchema.safeParse({
    ...body, scopes: [{ scope: { kind: "dataset", name: "contacts", future: true }, verb: "read" }],
  }).success).toBe(false);
});

it("matches shared stored-grant authorization and preservation cases", () => {
  const fixture = JSON.parse(readFileSync(
    new URL("../../../../rust/fixtures/social/policy/grant-records.json", import.meta.url),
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

it("refreshes persisted grants, policy, revocations and expiration across adapters", async () => {
  const fixture = JSON.parse(readFileSync(
    new URL("../../../../rust/fixtures/social/policy/grant-lifecycle.json", import.meta.url), "utf8",
  )) as {
    base: Record<string, unknown>;
    steps: Array<
      | { op: "check"; name: string; verb: Verb; now: number; expected: string }
      | { op: "grant"; rev: number; verb: Verb; expires_at: number | null }
      | { op: "revoke"; rev: number; deleted_at: number }
      | { op: "policy"; rev: number; unlisted: "deny" | "prompt" }
    >;
  };
  const parsed = parsePeerKey(`ed25519-v1:${"a".repeat(64)}`);
  if (!parsed.ok) throw new Error("invalid owner");
  const peer = parsed.peer_key;
  const initial = SocialSnapshotSchema.parse({
    localPeer: peer, policy: defaultSocialPolicy(), edges: [], pendingRequests: [],
    outboundRequests: [], relayedRequests: [], relayedOutcomes: [], rateWindows: [],
    relayItems: [], appGrants: [], groupMemberships: null,
  });
  const stores: SocialStore[] = [
    createMemorySocialStore(initial),
    createIndexedDbSocialStore("policy-grant-lifecycle", initial),
  ];
  for (const store of stores) {
    for (const step of fixture.steps) {
      const tx = await store.begin();
      if (step.op === "check") {
        for (const peers of [[], [peer]]) {
          const snapshot = await tx.load({
            localPeer: peer, peers, recordKinds: ["app_grant"], groupIds: [],
          });
          const effective = effectivePolicy(snapshot.policy, defaultPolicyBounds());
          if (!effective.ok) throw new Error("invalid stored policy");
          expect(authorize(
            effective.value.apps, grantsFromRecords(snapshot.appGrants), createExtRegistry(),
            { app: "calendar" }, { kind: "dataset", name: "friends" }, step.verb, step.now,
          ), step.name).toBe(step.expected);
        }
        await tx.rollback();
        continue;
      }
      const operation = step.op === "grant"
        ? {
          op: "upsert",
          record: {
            kind: "app_grant",
            record: {
              ...fixture.base, rev: step.rev, expires_at: step.expires_at,
              scopes: [{ scope: { kind: "dataset", name: "friends" }, verb: step.verb }],
            },
          },
        }
        : step.op === "policy"
          ? {
            op: "upsert",
            record: {
              kind: "social_policy",
              record: { ...defaultSocialPolicy(), rev: step.rev, apps: { family_apps: [], unlisted: step.unlisted } },
            },
          }
          : {
            op: "tombstone", record_kind: "app_grant", id: fixture.base.id,
            expected_rev: step.rev, deleted_at: step.deleted_at,
          };
      await tx.apply(SocialDeltaSchema.parse({
        operations: [operation], claim: null, rateWindows: [], policyTrace: [],
      }));
      await tx.commit();
    }
  }
});
