import { readFileSync } from "node:fs";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { describe, expect, it } from "vitest";

import type { GossipDigestPendingKnock } from "../protocol/messages.js";
import { mergeRelayedKnock } from "./relay.js";
import { createIdbKnockStore } from "./store.js";

interface FixtureCase {
  name: string;
  result: "inserted" | "ignored" | "error";
  knockId?: string;
  knockedAt?: string;
  role?: string;
  resourceId?: string;
  isFriend?: boolean;
  receivedFrom?: string;
  createdAt?: number;
}

const fixture = JSON.parse(readFileSync(
  new URL("../../../rust/fixtures/knock/k2-relay.json", import.meta.url),
  "utf8",
)) as { entry: GossipDigestPendingKnock; cases: FixtureCase[] };

describe("shared knock relay cases", () => {
  it.each(fixture.cases)("$name", async (testCase) => {
    globalThis.indexedDB = new IDBFactory();
    globalThis.IDBKeyRange = IDBKeyRange;
    const store = createIdbKnockStore({ databaseName: "relay-fixture", storeName: "knocks" });
    const entry = {
      ...fixture.entry,
      knockId: testCase.knockId ?? fixture.entry.knockId,
      knockedAt: testCase.knockedAt ?? fixture.entry.knockedAt,
    };
    const receivedFrom = testCase.receivedFrom ?? "relay";
    const result = mergeRelayedKnock(store, entry, {
      receivedFrom,
      isFriend: testCase.isFriend ?? true,
      membership: { resourceId: testCase.resourceId ?? "doc-1", role: testCase.role ?? "member" },
    });
    if (testCase.result === "error") {
      await expect(result).rejects.toThrow();
    } else if (testCase.result === "ignored") {
      expect(await result).toBeNull();
    } else {
      const merged = await result;
      expect(merged?.record.id).toBe("550e8400-e29b-41d4-a716-446655440000");
      expect(merged?.record.createdAt).toBe(testCase.createdAt);
      expect(merged?.record.metadata).toMatchObject({
        relayedBy: receivedFrom,
        knockedAt: entry.knockedAt,
      });
    }
    expect(await store.listAll()).toHaveLength(testCase.result === "inserted" ? 1 : 0);
  });
});
