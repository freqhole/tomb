import { describe, expect, it, vi } from "vitest";

import { acceptKnock } from "./responder.js";
import {
  acceptDecision,
  abortNextWrite,
  denyDecision,
  inbound,
  makeStore,
  committed,
  openDatabase,
  OTHER_NODE_ID,
  rawRow,
  setupKnockStoreTestEnvironment,
} from "../testing/knock/idb.test-helpers.js";

setupKnockStoreTestEnvironment();

describe("durable deleted-id fencing", () => {
  it("allows completed deletion but prevents the accepted request from running again after reopen", async () => {
    const store = makeStore();
    await store.createKnock(inbound());
    const policy = vi.fn(() => ({ grantedRole: "member" }));
    await acceptKnock(store, "knock", policy, "actor");
    const claimId = (await rawRow())!.__haruspexK1ClaimId as string;
    await store.deleteKnock("knock");
    const reopened = makeStore();
    expect(await reopened.getKnock("knock")).toBeNull();
    expect(await reopened.listAll()).toEqual([]);
    await expect(reopened.createKnock(inbound())).rejects.toThrow(/deleted.*cannot be reused/);
    await expect(acceptKnock(reopened, "knock", policy, "retry")).rejects.toThrow(/not found/);
    const replacement = await reopened.createKnock(inbound("fresh-id"));
    expect(await reopened.markMayHaveStarted("knock", claimId)).toBe(false);
    await expect(reopened.completeDecision("knock", claimId, { grantedRole: "member" }))
      .rejects.toThrow(/claim/);
    await expect(reopened.denyDecision("knock", denyDecision)).rejects.toThrow(/not found/);
    await expect(reopened.recordDecision("knock", acceptDecision)).rejects.toThrow(/not found/);
    expect(await reopened.getKnock(replacement.id)).toEqual(replacement);
    expect(policy).toHaveBeenCalledTimes(1);
  });

  it.each(["inbound", "outbound"] as const)(
    "keeps ordinary %s pending deletion working with fresh ids but never reuses a deleted id",
    async (direction) => {
      const store = makeStore();
      const input = { ...inbound(), direction };
      const record = await store.createKnock(input);
      expect(await store.createKnock({ ...input, createdAt: 999 })).toEqual(record);
      await store.deleteKnock(record.id);
      await store.deleteKnock(record.id);
      const reopened = makeStore();
      await expect(reopened.createKnock(input)).rejects.toThrow(/deleted/);
      await expect(reopened.createKnock({
        ...input, nodeId: OTHER_NODE_ID, scope: { kind: "account" },
      })).rejects.toThrow(/deleted/);
      const fresh = await reopened.createKnock({ ...input, id: "fresh-id" });
      expect(await reopened.createKnock({ ...input, id: "fresh-id", createdAt: 999 }))
        .toEqual(fresh);
      expect(await reopened.getKnock(record.id)).toBeNull();
    },
  );

  it.each(["put", "delete"] as const)(
    "rolls back both the tombstone and active-row deletion when %s succeeds but its transaction aborts",
    async (method) => {
      const store = makeStore();
      const record = await store.createKnock(inbound());
      abortNextWrite(method);
      await expect(store.deleteKnock(record.id)).rejects.toThrow(/abort/i);
      const reopened = makeStore();
      expect(await reopened.getKnock(record.id)).toEqual(record);
      expect(await reopened.createKnock(inbound())).toEqual(record);
      await reopened.deleteKnock(record.id);
      await expect(makeStore().createKnock(inbound())).rejects.toThrow(/deleted/);
      expect((await makeStore().createKnock(inbound("fresh-id"))).status).toBe("pending");
    },
  );

  it("namespaces fences by store and separates deleted ids from the initialization marker", async () => {
    const a = makeStore("a", "shared-db");
    const b = makeStore("b", "shared-db");
    const input = inbound("quarantine-v1");
    const [first, other] = await Promise.all([a.createKnock(input), b.createKnock(input)]);
    await a.deleteKnock(first.id);
    await expect(makeStore("a", "shared-db").createKnock(input)).rejects.toThrow(/deleted/);
    expect(await b.createKnock(input)).toEqual(other);
    const looksLikeKey = JSON.stringify(["deleted-knock-v1", first.id]);
    const fresh = await a.createKnock(inbound(looksLikeKey));
    expect(fresh.id).toBe(looksLikeKey);
    await a.deleteKnock(fresh.id);
    await expect(a.createKnock(inbound(looksLikeKey))).rejects.toThrow(/deleted/);
    const db = await openDatabase("shared-db");
    const tx = db.transaction("a__haruspex_k1", "readonly");
    const marker = tx.objectStore("a__haruspex_k1").get("quarantine-v1");
    await committed(tx);
    expect(marker.result).toEqual({ key: "quarantine-v1", version: 1 });
    db.close();
  });

  it("serializes deletion against a concurrent stable-id retry without permitting resurrection", async () => {
    const store = makeStore();
    const record = await store.createKnock(inbound());
    const [deletion, retry] = await Promise.allSettled([
      store.deleteKnock(record.id),
      makeStore().createKnock(inbound()),
    ]);
    expect(deletion.status).toBe("fulfilled");
    if (retry.status === "fulfilled") expect(retry.value).toEqual(record);
    else expect(retry.reason.message).toMatch(/deleted/);
    expect(await makeStore().getKnock(record.id)).toBeNull();
    await expect(makeStore().createKnock(inbound())).rejects.toThrow(/deleted/);
  });
});
