import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

import { createIdbKnockStore } from "./idb.js";
import { KnockConflictError } from "./types.js";
import {
  committed,
  inbound,
  mergeRecord,
  openDatabase,
  setupKnockStoreTestEnvironment,
} from "../testing/knock/idb.test-helpers.js";

setupKnockStoreTestEnvironment();

const cases = JSON.parse(readFileSync(
  new URL("../../../rust/fixtures/knock/retry-policy.json", import.meta.url), "utf8",
)) as Array<{ retry_hours: number; elapsed_seconds: number; allowed: boolean }>;

describe("knock retry policy", () => {
  it.each(cases.flatMap((item) => (["create", "merge"] as const).map((mode) => ({ ...item, mode }))))(
    "$mode enforces $retry_hours hours at $elapsed_seconds seconds",
    async ({ retry_hours, elapsed_seconds, allowed, mode }) => {
      vi.spyOn(Date, "now").mockReturnValue(1_000_000);
      const store = createIdbKnockStore({
        databaseName: "app-db", storeName: "knocks",
        policy: { retryAfterHours: retry_hours },
      });
      await store.createKnock(inbound());
      await store.denyDecision("knock", { byNodeId: "admin", outcome: "denied", at: 1_000_000 });
      vi.mocked(Date.now).mockReturnValue(1_000_000 + elapsed_seconds * 1000);
      const request = mode === "create"
        ? store.createKnock(inbound("retry"))
        : store.mergeKnock(mergeRecord("retry"));
      if (allowed) await expect(request).resolves.toBeTruthy();
      else await expect(request).rejects.toThrow(KnockConflictError);
      expect((await store.getKnock("knock"))?.status).toBe("denied");
    },
  );

  it.each([0, 721, 1.5, Number.NaN])("rejects invalid retry policy %s", (retryAfterHours) => {
    expect(() => createIdbKnockStore({
      databaseName: "app-db", storeName: "knocks", policy: { retryAfterHours },
    })).toThrow(RangeError);
  });

  it("rejects a provided policy with no retry interval", () => {
    expect(() => createIdbKnockStore({
      databaseName: "app-db", storeName: "knocks", policy: {} as never,
    })).toThrow(RangeError);
  });

  it.each(["processedAt", "processedBy"] as const)(
    "fails closed on a denied record missing %s",
    async (field) => {
      const store = createIdbKnockStore({ databaseName: "app-db", storeName: "knocks" });
      await store.createKnock(inbound());
      await store.denyDecision("knock", { byNodeId: "admin", outcome: "denied", at: 1 });
      await store.createKnock(inbound("later"));
      await store.denyDecision("later", { byNodeId: "admin", outcome: "denied", at: 2 });
      const db = await openDatabase();
      const tx = db.transaction("knocks", "readwrite");
      const objectStore = tx.objectStore("knocks");
      const request = objectStore.get("knock");
      request.onsuccess = () => {
        const row = request.result;
        delete row[field];
        objectStore.put(row);
      };
      await committed(tx);
      db.close();
      await expect(store.createKnock(inbound("new"))).rejects.toThrow("invalid denied knock history");
      await expect(store.mergeKnock(mergeRecord("imported"))).rejects.toThrow("invalid denied knock history");
    },
  );
});
