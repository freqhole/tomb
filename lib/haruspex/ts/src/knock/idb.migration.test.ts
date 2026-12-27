import { IDBDatabase, IDBObjectStore } from "fake-indexeddb";
import { describe, expect, it, vi } from "vitest";

import { KnockConflictError } from "./index.js";
import {
  acceptDecision,
  denyDecision,
  abortNextWrite,
  committed,
  deferred,
  inbound,
  legacyRecord,
  makeStore,
  openDatabase,
  OTHER_NODE_ID,
  rawRow,
  seedLegacy,
  setupKnockStoreTestEnvironment,
} from "../testing/knock/idb.test-helpers.js";
import type { KnockScope } from "./types.js";

setupKnockStoreTestEnvironment();

describe("IndexedDB migration and failure boundaries", () => {
  it("rejects request errors without committing a row or retrying the mutation", async () => {
    const store = makeStore();
    await store.createKnock(inbound());
    const db = await openDatabase("app-db", 3, (_db, tx) => {
      tx.objectStore("knocks").createIndex("host-unique-message", "message", { unique: true });
    });
    db.close();
    const writes = vi.spyOn(IDBObjectStore.prototype, "put");
    await expect(store.createKnock({ ...inbound("conflict"), nodeId: OTHER_NODE_ID }))
      .rejects.toThrow();
    expect(writes).toHaveBeenCalledTimes(1);
    expect(await store.getKnock("conflict")).toBeNull();
    expect((await store.getKnock("knock"))?.status).toBe("pending");
  });

  it("quarantines only legacy inbound pending rows, preserving the active target blocker on reopen", async () => {
    const incoming = legacyRecord("legacy");
    const outbound = legacyRecord("outbound", { direction: "outbound", nodeId: OTHER_NODE_ID });
    const terminal = legacyRecord("terminal", { status: "accepted" });
    await seedLegacy([incoming, outbound, terminal]);
    const store = makeStore();
    expect(await store.listQuarantinedKnocks()).toEqual([incoming]);
    expect(await store.listPending()).toEqual([outbound]);
    expect(await store.getKnock("legacy")).toEqual(incoming);
    await expect(store.createKnock(inbound("different-id"))).rejects.toThrow(KnockConflictError);
    await expect(store.createKnock({ ...inbound("legacy"), nodeId: "different-node" }))
      .rejects.toThrow(/quarantined/);
    await expect(store.claimDecision("legacy", acceptDecision)).rejects.toThrow(/quarantined/);
    await expect(store.denyDecision("legacy", denyDecision)).rejects.toThrow();
    await expect(store.deleteKnock("legacy")).rejects.toThrow(/quarantined/);
    await expect(store.recordDecision("legacy", acceptDecision)).rejects.toThrow(/inbound/);
    expect(await store.markMayHaveStarted("legacy", "forged")).toBe(false);
    await expect(store.completeDecision("legacy", "forged", {})).rejects.toThrow(/claim/);
    const fresh = await store.createKnock({ ...inbound("fresh"), nodeId: "fresh-peer" });
    expect(await makeStore().listQuarantinedKnocks()).toEqual([incoming]);
    expect(await makeStore().listPending()).toEqual([fresh, outbound]);
    expect(await makeStore().getKnock("terminal")).toEqual(terminal);
    const db = await openDatabase();
    const tx = db.transaction(["knocks__haruspex_k1", "host-data"], "readonly");
    const marker = tx.objectStore("knocks__haruspex_k1").get("quarantine-v1");
    const host = tx.objectStore("host-data").get("host");
    await committed(tx);
    expect(marker.result).toEqual({ key: "quarantine-v1", version: 1 });
    expect(host.result).toEqual({ id: "host", value: "untouched" });
    db.close();
  });

  it("reindexes legacy scopes and separates resource ids and roles containing colons", async () => {
    const scope: KnockScope = { kind: "resource", resourceId: "a:b", requestedRole: "c" };
    const old = legacyRecord("legacy", { scope, direction: "outbound" });
    await seedLegacy([{ ...old, scopeKey: "resource:a:b:c" }]);
    const store = makeStore();
    const distinct = await store.createKnock({
      ...inbound(), scope: { kind: "resource", resourceId: "a", requestedRole: "b:c" },
    });
    await expect(store.createKnock({ ...inbound("conflict"), scope }))
      .rejects.toThrow(KnockConflictError);
    expect(await rawRow("legacy")).toHaveProperty("scopeKey", JSON.stringify(["resource", "a:b", "c"]));
    expect((await store.listPending()).map((row) => row.id)).toEqual([distinct.id, old.id]);
  });

  it("rolls back quarantine flags and the marker together on upgrade abort, then permits explicit retry", async () => {
    await seedLegacy([legacyRecord("legacy")]);
    abortNextWrite("put", "versionchange");
    await expect(makeStore().listAll()).rejects.toThrow(/abort/i);
    expect(await rawRow("legacy")).not.toHaveProperty("__haruspexK1Quarantined");
    const db = await openDatabase();
    expect(db.version).toBe(1);
    expect(db.objectStoreNames.contains("knocks__haruspex_k1")).toBe(false);
    db.close();
    expect(await makeStore().listQuarantinedKnocks()).toEqual([legacyRecord("legacy")]);
  });

  it.each([
    { kind: "resource", resourceId: 7 },
    { kind: "future" },
  ])("rejects invalid legacy scope $kind without dropping rows or committing a migration marker", async (scope) => {
    await seedLegacy([
      legacyRecord("valid"),
      legacyRecord("invalid", { scope: scope as never }),
    ]);
    await expect(makeStore().listAll()).rejects.toThrow(/invalid stored knock/);
    expect(await rawRow("valid")).not.toHaveProperty("__haruspexK1Quarantined");
    expect(await rawRow("invalid")).toHaveProperty("scope", scope);
    const db = await openDatabase();
    expect(db.version).toBe(1);
    expect(db.objectStoreNames.contains("knocks__haruspex_k1")).toBe(false);
    db.close();
  });

  it.each(["schema", "marker", "autoIncrement"] as const)("rejects an incompatible private %s without overwriting it", async (kind) => {
      const db = await openDatabase("app-db", 1, (db) => {
        db.createObjectStore("knocks__haruspex_k1", {
          keyPath: kind === "schema" ? "hostKey" : "key",
          autoIncrement: kind === "autoIncrement",
        });
      });
      const tx = db.transaction("knocks__haruspex_k1", "readwrite");
      const value = kind === "schema"
        ? { hostKey: "quarantine-v1", hostValue: "keep" }
        : { key: "quarantine-v1", version: 99 };
      tx.objectStore("knocks__haruspex_k1").put(value);
      await committed(tx);
      db.close();
      await expect(makeStore().listAll()).rejects.toThrow(/incompatible/);
      const reopened = await openDatabase();
      const read = reopened.transaction("knocks__haruspex_k1", "readonly");
      const request = read.objectStore("knocks__haruspex_k1").get("quarantine-v1");
      await committed(read);
      expect(request.result).toEqual(value);
      expect(reopened.version).toBe(1);
      reopened.close();
  });

  it("rejects a blocked upgrade and aborts its late upgrade handler without hidden migration", async () => {
    await seedLegacy([legacyRecord("legacy")]);
    const blocker = await openDatabase();
    let versionChangeSeen = false;
    blocker.onversionchange = () => { versionChangeSeen = true; };
    await expect(makeStore().listAll()).rejects.toThrow(/blocked/);
    expect(versionChangeSeen).toBe(true);
    blocker.close();
    // a queued open runs only after the rejected upgrade's late handler finishes.
    const db = await openDatabase();
    expect(db.version).toBe(1);
    expect(db.objectStoreNames.contains("knocks__haruspex_k1")).toBe(false);
    db.close();
    expect(await rawRow("legacy")).not.toHaveProperty("__haruspexK1Quarantined");
    expect(await makeStore().listQuarantinedKnocks()).toHaveLength(1);
  });

  it("closes owned connections on versionchange so a host upgrade can proceed", async () => {
    const store = makeStore();
    await store.createKnock(inbound());
    const observed = deferred<boolean>();
    const hostReady = deferred<IDBDatabase>();
    const original = IDBDatabase.prototype.transaction;
    const spy = vi.spyOn(IDBDatabase.prototype, "transaction").mockImplementation(function (
      this: IDBDatabase, ...args: Parameters<IDBDatabase["transaction"]>
    ) {
      const tx = Reflect.apply(original, this, args) as IDBTransaction;
      if (args[1] === "readwrite") {
        expect(this.onversionchange).toEqual(expect.any(Function));
        this.addEventListener("versionchange", () => observed.resolve(true), { once: true });
        const upgraded = indexedDB.open("app-db", this.version + 1);
        upgraded.onsuccess = () => hostReady.resolve(upgraded.result);
      }
      return tx;
    });
    const token = await store.claimDecision("knock", acceptDecision);
    expect(token).toEqual(expect.any(String));
    expect(await observed.promise).toBe(true);
    const host = await hostReady.promise;
    expect(host.version).toBe(3);
    host.close();
    spy.mockRestore();
    expect(await makeStore().claimDecision("knock", acceptDecision)).toBeNull();
  });

  it.each(["create", "claim", "start", "complete", "deny", "reply", "delete"] as const)(
    "never reports a %s mutation successful when its transaction aborts after request success",
    async (operation) => {
      const store = makeStore();
      if (operation === "create") {
        await store.listAll();
      } else {
        await store.createKnock({
          ...inbound(), direction: operation === "reply" ? "outbound" : "inbound",
        });
      }
      let token = "";
      if (operation === "start" || operation === "complete") {
        token = (await store.claimDecision("knock", acceptDecision))!;
      }
      if (operation === "complete") await store.markMayHaveStarted("knock", token);
      const before = await rawRow();
      abortNextWrite(operation === "delete" ? "delete" : "put");
      const run = {
        create: () => store.createKnock(inbound()),
        claim: () => store.claimDecision("knock", acceptDecision),
        start: () => store.markMayHaveStarted("knock", token),
        complete: () => store.completeDecision("knock", token, { grantedRole: "member" }),
        deny: () => store.denyDecision("knock", denyDecision),
        reply: () => store.recordDecision("knock", acceptDecision),
        delete: () => store.deleteKnock("knock"),
      }[operation];
      await expect(run()).rejects.toThrow(/abort/i);
      expect(await rawRow()).toEqual(before);
    },
  );
});
