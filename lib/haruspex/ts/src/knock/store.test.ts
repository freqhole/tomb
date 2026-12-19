import {
  IDBDatabase,
  IDBFactory,
  IDBKeyRange,
  IDBObjectStore,
} from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { acceptKnock, denyKnock } from "./responder.js";
import { createIdbKnockStore } from "./store.js";
import { KnockConflictError, KnockMergeConflictError } from "./index.js";
import type { CreateKnockInput, KnockDecision, KnockRecord, KnockScope } from "./types.js";

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
});

describe("durable IndexedDB decisions", () => {
  it("allows only one concurrent accept to invoke policy, after the start marker commits", async () => {
    const store = makeStore();
    const record = await store.createKnock(inbound());
    const entered = deferred<void>();
    const finish = deferred<void>();
    const policy = vi.fn(async (received: KnockRecord) => {
      expect(received).toEqual(record);
      expect(await rawRow()).toMatchObject({
        __haruspexK1ClaimState: "may_have_started",
        __haruspexK1ClaimDecision: expect.objectContaining({ byNodeId: "first" }),
      });
      entered.resolve();
      await finish.promise;
      return { grantedRole: "admin", grantedResourceIds: ["doc-1", "doc-2"] };
    });
    const first = acceptKnock(store, record.id, policy, "first");
    await entered.promise;
    await expect(acceptKnock(makeStore(), record.id, policy, "second")).rejects.toThrow(/claim/);
    finish.resolve();
    const accepted = await first;

    expect(policy).toHaveBeenCalledTimes(1);
    expect(accepted).toMatchObject({
      status: "accepted",
      processedBy: "first",
      grantedResourceIds: ["doc-1", "doc-2"],
      decisions: [{
        outcome: "accepted",
        byNodeId: "first",
        grantedRole: "admin",
        at: accepted.processedAt,
      }],
    });
    expect(Object.keys(accepted).some((key) => key.startsWith("__haruspex"))).toBe(false);
    expect(await makeStore().getKnock(record.id)).toEqual(accepted);
  });

  it("does not allow denial to overtake an acceptance whose callback is running", async () => {
    const store = makeStore();
    await store.createKnock(inbound());
    const entered = deferred<void>();
    const finish = deferred<void>();
    const policy = vi.fn(async () => {
      entered.resolve();
      await finish.promise;
      return {};
    });
    const accept = acceptKnock(store, "knock", policy, "acceptor");
    await entered.promise;
    await expect(denyKnock(makeStore(), "knock", "denier")).rejects.toThrow(/cannot be denied/);
    finish.resolve();
    expect((await accept).status).toBe("accepted");
    expect(policy).toHaveBeenCalledTimes(1);
  });

  it("lets a concurrent denial win atomically without invoking the acceptance callback", async () => {
    const store = makeStore();
    await store.createKnock(inbound());
    const policy = vi.fn(() => ({}));
    const results = await Promise.allSettled([
      denyKnock(makeStore(), "knock", "denier"),
      acceptKnock(store, "knock", policy, "acceptor"),
    ]);

    expect(results.map((result) => result.status)).toEqual(["fulfilled", "rejected"]);
    expect(policy).not.toHaveBeenCalled();
    const saved = await makeStore().getKnock("knock");
    expect(saved).toMatchObject({ status: "denied", processedBy: "denier" });
    expect(saved?.decisions).toEqual([{
      byNodeId: "denier", outcome: "denied", at: saved?.processedAt,
    }]);
    expect(await rawRow()).not.toHaveProperty("__haruspexK1ClaimId");
    expect(saved).not.toHaveProperty("reason");
  });

  it("ignores locally without recording a decision or allowing a later resolution", async () => {
    const store = makeStore();
    const record = await store.createKnock(inbound());

    const ignored = await store.ignoreKnock(record.id);

    expect(ignored).toMatchObject({
      status: "pending",
      dismissedAt: expect.any(Number),
      decisions: [],
    });
    expect(await makeStore().getKnock(record.id)).toEqual(ignored);
    expect(await store.listPending()).toEqual([]);
    expect(await store.listAll()).toEqual([ignored]);
    await expect(store.claimDecision(record.id, acceptDecision)).resolves.toBeNull();
    await expect(store.denyDecision(record.id, denyDecision)).rejects.toThrow(/cannot be denied/);
    await expect(store.createKnock(inbound("retry"))).rejects.toThrow(KnockConflictError);
  });

  it("serializes ignore against decline so exactly one local action wins", async () => {
    const store = makeStore();
    await store.createKnock(inbound());

    const [ignored, declined] = await Promise.allSettled([
      store.ignoreKnock("knock"),
      store.denyDecision("knock", denyDecision),
    ]);

    expect([ignored.status, declined.status].sort()).toEqual(["fulfilled", "rejected"]);
    const saved = await makeStore().getKnock("knock");
    if (ignored.status === "fulfilled") {
      expect(saved).toMatchObject({ status: "pending", dismissedAt: expect.any(Number), decisions: [] });
      expect(await makeStore().listPending()).toEqual([]);
    } else {
      expect(saved).toMatchObject({ status: "denied", decisions: [denyDecision] });
      expect(saved).not.toHaveProperty("dismissedAt");
    }
  });

  it.each(["not_started", "may_have_started"] as const)(
    "keeps a %s claim on reopen and never replays it",
    async (state) => {
      const store = makeStore();
      await store.createKnock(inbound());
      const claimId = await store.claimDecision("knock", acceptDecision);
      expect(claimId).toEqual(expect.any(String));
      if (state === "may_have_started") {
        expect(await store.markMayHaveStarted("knock", claimId!)).toBe(true);
      }

      const reopened = makeStore();
      const policy = vi.fn(() => ({}));
      await expect(acceptKnock(reopened, "knock", policy, "retry")).rejects.toThrow(/claim/);
      await expect(denyKnock(reopened, "knock", "retry")).rejects.toThrow();
      await expect(reopened.deleteKnock("knock")).rejects.toThrow(/claim/);
      await expect(reopened.createKnock(inbound("bypass"))).rejects.toThrow(KnockConflictError);
      expect(policy).not.toHaveBeenCalled();
      expect(await rawRow()).toMatchObject({
        __haruspexK1ClaimId: claimId,
        __haruspexK1ClaimState: state,
        __haruspexK1ClaimDecision: acceptDecision,
        status: "pending",
        decisions: [],
      });
    },
  );

  it("compares the knock id, token and start state before permitting an effect or finalization", async () => {
    const store = makeStore();
    await store.createKnock(inbound());
    const claimId = (await store.claimDecision("knock", acceptDecision))!;
    expect(await store.markMayHaveStarted("other", claimId)).toBe(false);
    expect(await store.markMayHaveStarted("knock", "wrong-token")).toBe(false);
    await expect(store.completeDecision("knock", claimId, {})).rejects.toThrow(/may_have_started/);
    const starts = await Promise.all([
      store.markMayHaveStarted("knock", claimId),
      makeStore().markMayHaveStarted("knock", claimId),
    ]);
    expect(starts.sort()).toEqual([false, true]);
    await expect(store.completeDecision("knock", "wrong-token", {})).rejects.toThrow(/claim/);
    const result = { grantedRole: "owner", grantedResourceIds: ["a", "b"] };
    const accepted = await store.completeDecision("knock", claimId, result);
    expect(accepted.processedAt).toBe(acceptDecision.at);
    expect(accepted.processedBy).toBe(acceptDecision.byNodeId);
    expect(accepted.decisions).toEqual([{ ...acceptDecision, grantedRole: "owner" }]);
    expect(accepted.grantedResourceIds).toEqual(["a", "b"]);
    expect(await makeStore().completeDecision("knock", claimId, result)).toEqual(accepted);
    expect((await store.getKnock("knock"))?.decisions).toHaveLength(1);
    await expect(store.completeDecision("knock", claimId, { ...result, grantedRole: "member" }))
      .rejects.toThrow(/mismatch/);
    await expect(store.completeDecision("knock", claimId, { ...result, grantedResourceIds: ["b", "a"] }))
      .rejects.toThrow(/mismatch/);
    await expect(store.completeDecision("knock", claimId, { grantedRole: "owner" }))
      .rejects.toThrow(/mismatch/);
    await store.deleteKnock("knock");
    expect(await store.getKnock("knock")).toBeNull();
  });

  it("preserves callback errors as causes, holds uncertainty and does not replay after reopening", async () => {
    const store = makeStore();
    await store.createKnock(inbound());
    const cause = new Error("partial grant failed");
    const policy = vi.fn(() => { throw cause; });
    await expect(acceptKnock(store, "knock", policy, "responder")).rejects.toMatchObject({
      message: expect.stringMatching(/effect may have occurred.*decision remains held/),
      cause,
    });
    await expect(acceptKnock(makeStore(), "knock", policy, "retry")).rejects.toThrow(/claim/);
    expect(policy).toHaveBeenCalledTimes(1);
    expect(await rawRow()).toMatchObject({
      status: "pending", decisions: [], __haruspexK1ClaimState: "may_have_started",
    });
  });

  it("holds the claim and reports uncertainty when finalization actually aborts after policy success", async () => {
    const store = makeStore();
    await store.createKnock(inbound());
    const policy = vi.fn(() => {
      abortNextWrite();
      return { grantedRole: "member", grantedResourceIds: ["doc"] };
    });
    await expect(acceptKnock(store, "knock", policy, "actor")).rejects.toMatchObject({
      message: expect.stringMatching(/effect may have occurred.*decision remains held/),
      cause: expect.objectContaining({ message: expect.stringMatching(/abort/i) }),
    });
    expect(await rawRow()).toMatchObject({
      status: "pending", decisions: [], __haruspexK1ClaimState: "may_have_started",
    });
    await expect(acceptKnock(makeStore(), "knock", policy, "retry")).rejects.toThrow(/claim/);
    expect(policy).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    "surfaces ambiguous finalization (committed: %s) and never replays on reopen",
    async (commitFirst) => {
      const store = makeStore();
      await store.createKnock(inbound());
      const complete = store.completeDecision.bind(store);
      const cause = new Error("lost finalization response");
      vi.spyOn(store, "completeDecision").mockImplementation(async (...args) => {
        if (commitFirst) await complete(...args);
        throw cause;
      });
      const policy = vi.fn(() => ({ grantedRole: "member" }));
      await expect(acceptKnock(store, "knock", policy, "responder")).rejects.toMatchObject({
        message: expect.stringMatching(/effect may have occurred.*decision remains held/),
        cause,
      });
      await expect(acceptKnock(makeStore(), "knock", policy, "retry")).rejects.toThrow(/claim/);
      expect(policy).toHaveBeenCalledTimes(1);
      expect((await makeStore().getKnock("knock"))?.status).toBe(commitFirst ? "accepted" : "pending");
      expect(await rawRow()).toHaveProperty("__haruspexK1ClaimState", "may_have_started");
    },
  );

  it("validates claim and denial decisions and rejects inbound status shortcuts", async () => {
    const store = makeStore();
    await store.createKnock(inbound());
    await expect(store.claimDecision("knock", denyDecision)).rejects.toThrow();
    await expect(store.claimDecision("knock", { ...acceptDecision, grantedRole: "owner" })).rejects.toThrow();
    await expect(store.denyDecision("knock", acceptDecision)).rejects.toThrow();
    await expect(store.denyDecision("knock", { ...denyDecision, grantedRole: "owner" })).rejects.toThrow();
    await expect(store.recordDecision("knock", acceptDecision)).rejects.toThrow(/inbound/);
    await expect(store.claimDecision("missing", acceptDecision)).rejects.toThrow(/not found/);
    expect((await store.getKnock("knock"))?.decisions).toEqual([]);
    await store.denyDecision("knock", denyDecision);
    expect(await store.claimDecision("knock", acceptDecision)).toBeNull();
  });

  it("prevents requester data from injecting adapter-private state", async () => {
    const store = makeStore();
    const record = await store.createKnock({
      ...inbound(),
      __haruspexK1Quarantined: true,
      __haruspexK1ClaimId: "forged",
      __haruspexK1ClaimState: "may_have_started",
      metadata: { __haruspexK1Quarantined: true, __haruspexK1ClaimId: "metadata" },
    } as CreateKnockInput);
    expect(await store.listQuarantinedKnocks()).toEqual([]);
    expect(record.metadata).toEqual({
      __haruspexK1Quarantined: true, __haruspexK1ClaimId: "metadata",
    });
    expect(await store.claimDecision("knock", acceptDecision)).not.toBe("forged");
  });

  it.each(["false", "error", "abort"] as const)("never invokes policy when marking start returns %s", async (failure) => {
    const store = makeStore();
    await store.createKnock(inbound());
    if (failure === "abort") {
      const start = store.markMayHaveStarted.bind(store);
      vi.spyOn(store, "markMayHaveStarted").mockImplementation((...args) => {
        abortNextWrite();
        return start(...args);
      });
    } else {
      vi.spyOn(store, "markMayHaveStarted").mockImplementation(async () => {
        if (failure === "error") throw new Error("start commit uncertain");
        return false;
      });
    }
    const policy = vi.fn(() => ({}));
    await expect(acceptKnock(store, "knock", policy, "actor")).rejects.toThrow();
    expect(policy).not.toHaveBeenCalled();
    expect(await rawRow()).toHaveProperty("__haruspexK1ClaimState", "not_started");
    await expect(acceptKnock(makeStore(), "knock", policy, "retry")).rejects.toThrow(/claim/);
    expect(policy).not.toHaveBeenCalled();
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const NODE_ID = "ab".repeat(32);
const OTHER_NODE_ID = "cd".repeat(32);

const browseScope: KnockScope = { kind: "browse" };
const acceptDecision: KnockDecision = { byNodeId: OTHER_NODE_ID, outcome: "accepted", at: 123 };
const denyDecision: KnockDecision = { byNodeId: OTHER_NODE_ID, outcome: "denied", at: 123 };

function makeStore(storeName = "knocks", databaseName = "app-db") {
  return createIdbKnockStore({ databaseName, storeName });
}

function inbound(id = "knock"): CreateKnockInput {
  return { id, nodeId: NODE_ID, direction: "inbound", scope: browseScope };
}

function mergeRecord(id = "knock", patch: Partial<KnockRecord> = {}): KnockRecord {
  return legacyRecord(id, patch);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function openDatabase(
  databaseName = "app-db",
  version?: number,
  upgrade?: (db: IDBDatabase, tx: IDBTransaction) => void,
) {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(databaseName, version);
    request.onupgradeneeded = () => upgrade?.(request.result, request.transaction!);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function committed(tx: IDBTransaction) {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("transaction aborted"));
    tx.onerror = () => reject(tx.error);
  });
}

async function seedLegacy(rows: Array<KnockRecord & { scopeKey?: string }>) {
  const db = await openDatabase("app-db", 1, (db) => {
    const active = db.createObjectStore("knocks", { keyPath: "id" });
    active.createIndex("nodeId", "nodeId");
    active.createIndex("dedup", ["nodeId", "scopeKey", "status"]);
    db.createObjectStore("host-data", { keyPath: "id" });
  });
  const tx = db.transaction(["knocks", "host-data"], "readwrite");
  const done = committed(tx);
  for (const row of rows) tx.objectStore("knocks").put(row);
  tx.objectStore("host-data").put({ id: "host", value: "untouched" });
  await done;
  db.close();
}

function legacyRecord(id: string, patch: Partial<KnockRecord> = {}): KnockRecord {
  return {
    id,
    nodeId: NODE_ID,
    direction: "inbound",
    scope: browseScope,
    message: "",
    status: "pending",
    createdAt: 1,
    decisions: [],
    ...patch,
  };
}

function abortNextWrite(method: "put" | "delete" = "put", mode: IDBTransactionMode = "readwrite") {
  const original = IDBObjectStore.prototype[method];
  const spy = vi.spyOn(IDBObjectStore.prototype, method);
  spy.mockImplementation(function (this: IDBObjectStore, ...args: unknown[]) {
    const request = Reflect.apply(original, this, args) as IDBRequest;
    if (this.transaction.mode === mode) {
      spy.mockRestore();
      const tx = this.transaction;
      request.addEventListener("success", () => tx.abort(), { once: true });
    }
    return request;
  });
  return spy;
}

async function rawRow(id = "knock") {
  const db = await openDatabase();
  try {
    const tx = db.transaction("knocks", "readonly");
    const request = tx.objectStore("knocks").get(id);
    return await new Promise<Record<string, unknown> | undefined>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  } finally {
    db.close();
  }
}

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

describe("createIdbKnockStore", () => {
  it("initializes its own private store and reopens a marked store without another upgrade", async () => {
    const record = await makeStore().createKnock(inbound());
    const initial = await openDatabase();
    const version = initial.version;
    const tx = initial.transaction("knocks__haruspex_k1", "readonly");
    const marker = tx.objectStore("knocks__haruspex_k1").get("quarantine-v1");
    await committed(tx);
    expect(marker.result).toEqual({ key: "quarantine-v1", version: 1 });
    initial.close();
    expect(await makeStore().createKnock(inbound())).toEqual(record);
    expect(await makeStore().getKnock(record.id)).toEqual(record);
    expect(await makeStore().listQuarantinedKnocks()).toEqual([]);
    const reopened = await openDatabase();
    expect(reopened.version).toBe(version);
    reopened.close();
  });

  it.each(["removed", "incompatible"] as const)(
    "revalidates private ownership inside an upgrade when a probed marker is %s",
    async (change) => {
      const store = makeStore();
      const record = await store.createKnock(inbound());
      const host = await openDatabase("app-db", 3, (_db, tx) => {
        tx.objectStore("knocks").deleteIndex("dedup");
      });
      host.onversionchange = () => host.close();
      const open = indexedDB.open.bind(indexedDB);
      let changed = false;
      vi.spyOn(indexedDB, "open").mockImplementation((name, version) => {
        if (version === 4 && !changed) {
          changed = true;
          const tx = host.transaction("knocks__haruspex_k1", "readwrite");
          const privateStore = tx.objectStore("knocks__haruspex_k1");
          if (change === "removed") privateStore.delete("quarantine-v1");
          else privateStore.put({ key: "quarantine-v1", version: 99 });
        }
        return open(name, version);
      });
      await expect(store.listAll()).rejects.toThrow(
        change === "removed" ? /unmarked.*private.*store/i : /incompatible.*marker/i,
      );
      expect(changed).toBe(true);
      const db = await openDatabase();
      expect(db.version).toBe(3);
      const tx = db.transaction(["knocks", "knocks__haruspex_k1"], "readonly");
      expect(tx.objectStore("knocks").indexNames.contains("dedup")).toBe(false);
      const marker = tx.objectStore("knocks__haruspex_k1").get("quarantine-v1");
      await committed(tx);
      expect(marker.result).toEqual(change === "removed" ? undefined : {
        key: "quarantine-v1", version: 99,
      });
      db.close();
      expect(await rawRow()).toMatchObject(record);
      expect(await rawRow()).not.toHaveProperty("__haruspexK1Quarantined");
    },
  );

  it.each([false, true])(
    "rejects a preexisting unmarked private-name host store without adopting it (populated: %s)",
    async (populated) => {
      const db = await openDatabase("app-db", 1, (db) => {
        db.createObjectStore("knocks__haruspex_k1", { keyPath: "key" });
      });
      const hostData = {
        key: JSON.stringify(["deleted-knock-v1", "knock"]),
        value: "host-owned",
      };
      if (populated) {
        const tx = db.transaction("knocks__haruspex_k1", "readwrite");
        tx.objectStore("knocks__haruspex_k1").put(hostData);
        await committed(tx);
      }
      db.close();

      await expect(makeStore().createKnock(inbound())).rejects.toThrow(/unmarked.*private.*store/i);
      const reopened = await openDatabase();
      expect(reopened.version).toBe(1);
      expect(Array.from(reopened.objectStoreNames)).toEqual(["knocks__haruspex_k1"]);
      const tx = reopened.transaction("knocks__haruspex_k1", "readonly");
      const rows = tx.objectStore("knocks__haruspex_k1").getAll();
      await committed(tx);
      expect(rows.result).toEqual(populated ? [hostData] : []);
      reopened.close();
    },
  );

  it("re-probes after a competing opener advances the version past the requested upgrade", async () => {
    const open = indexedDB.open.bind(indexedDB);
    let injected = false;
    vi.spyOn(indexedDB, "open").mockImplementation((name, version) => {
      if (version !== undefined && !injected) {
        injected = true;
        const winner = open(name, version + 1);
        winner.onsuccess = () => winner.result.close();
      }
      return open(name, version);
    });
    const record = await makeStore().createKnock(inbound());
    expect(injected).toBe(true);
    expect(await makeStore().getKnock(record.id)).toEqual(record);
    expect(await makeStore().listQuarantinedKnocks()).toEqual([]);
  });

  it("initializes the same store for simultaneous openers without quarantining their new records", async () => {
    const records = await Promise.all([
      makeStore().createKnock(inbound("first")),
      makeStore().createKnock({ ...inbound("second"), nodeId: OTHER_NODE_ID }),
    ]);
    expect(await makeStore().listQuarantinedKnocks()).toEqual([]);
    expect((await makeStore().listPending()).map((row) => row.id).sort())
      .toEqual(records.map((row) => row.id).sort());
  });

  it("initializes different stores opened concurrently in one database", async () => {
    const a = createIdbKnockStore({ databaseName: "shared-db", storeName: "a" });
    const b = createIdbKnockStore({ databaseName: "shared-db", storeName: "b" });
    const input = { nodeId: NODE_ID, direction: "inbound" as const, scope: browseScope };
    const records = await Promise.all([a.createKnock(input), b.createKnock(input)]);

    expect(await a.getKnock(records[0].id)).toEqual(records[0]);
    expect(await b.getKnock(records[1].id)).toEqual(records[1]);
    expect(await a.listQuarantinedKnocks()).toEqual([]);
    expect(await b.listQuarantinedKnocks()).toEqual([]);
  });

  it("rejects unknown scope kinds with an unreachable error", async () => {
    const store = createIdbKnockStore({ databaseName: "unknown-scope-db", storeName: "knocks" });

    await expect(
      store.createKnock({
        nodeId: NODE_ID,
        direction: "outbound",
        scope: { kind: "future" } as never,
      }),
    ).rejects.toThrow(/^unreachable/);
  });

  it("creates and round-trips a pending knock", async () => {
    const store = createIdbKnockStore({ databaseName: "app-db", storeName: "knocks" });
    const record = await store.createKnock({
      nodeId: NODE_ID,
      direction: "outbound",
      scope: browseScope,
      message: "let me in",
    });

    expect(record.status).toBe("pending");
    expect(record.decisions).toEqual([]);
    expect(await store.getKnock(record.id)).toEqual(record);
  });

  it("imports a pending inbound record once and preserves its content without adapter fields", async () => {
    const store = makeStore();
    const record = {
      ...mergeRecord("imported", {
        scope: { kind: "resource", resourceId: "doc", requestedRole: "reader" },
        message: "please let me read",
        createdAt: 123,
        metadata: { name: "alice", nested: { source: "peer" } },
      }),
      __haruspexK1ClaimId: "forged",
      __haruspexK1Quarantined: true,
    } as KnockRecord;

    expect(await store.mergeKnock(record)).toBe(true);
    expect(await store.mergeKnock(record)).toBe(false);
    expect(await store.getKnock("imported")).toEqual({
      id: "imported",
      nodeId: NODE_ID,
      direction: "inbound",
      scope: { kind: "resource", resourceId: "doc", requestedRole: "reader" },
      message: "please let me read",
      status: "pending",
      createdAt: 123,
      decisions: [],
      metadata: { name: "alice", nested: { source: "peer" } },
    });
    expect(await rawRow("imported")).not.toHaveProperty("__haruspexK1ClaimId");
    expect(await rawRow("imported")).not.toHaveProperty("__haruspexK1Quarantined");
    expect(await store.claimDecision("imported", acceptDecision)).toEqual(expect.any(String));
  });

  it("rejects a used id with a different sender, direction, or full scope", async () => {
    const store = makeStore();
    const record = mergeRecord();
    expect(await store.mergeKnock(record)).toBe(true);
    await expect(store.mergeKnock({ ...record, nodeId: OTHER_NODE_ID }))
      .rejects.toBeInstanceOf(KnockMergeConflictError);
    await expect(store.mergeKnock({ ...record, direction: "outbound" }))
      .rejects.toBeInstanceOf(KnockMergeConflictError);
    await expect(store.mergeKnock({
      ...record,
      scope: { kind: "resource", resourceId: "different" },
    })).rejects.toBeInstanceOf(KnockMergeConflictError);
  });

  it("does not overwrite a different pending id for the same node and full scope", async () => {
    const store = makeStore();
    const existing = await store.mergeKnock(mergeRecord("existing", { message: "original" }));
    const incoming = mergeRecord("other", { message: "replacement" });

    expect(existing).toBe(true);
    expect(await store.mergeKnock(incoming)).toBe(false);
    expect(await store.getKnock("existing")).toMatchObject({ message: "original" });
    expect(await store.getKnock("other")).toBeNull();
  });

  it("does not reopen a same-id record after it becomes terminal", async () => {
    const store = makeStore();
    const record = mergeRecord();
    expect(await store.mergeKnock(record)).toBe(true);
    const denied = await store.denyDecision(record.id, denyDecision);

    expect(await store.mergeKnock(record)).toBe(false);
    expect(await store.getKnock(record.id)).toEqual(denied);
  });

  it("rejects reuse of a deleted id", async () => {
    const store = makeStore();
    const record = await store.createKnock(inbound());
    await store.deleteKnock(record.id);

    await expect(store.mergeKnock(record)).rejects.toThrow(/deleted/);
    expect(await store.getKnock(record.id)).toBeNull();
  });

  it("enforces the denial retry window using store time, not imported creation time", async () => {
    vi.spyOn(Date, "now").mockReturnValue(10_000);
    const store = makeStore();
    const scope: KnockScope = { kind: "resource", resourceId: "doc" };
    await store.createKnock({ ...inbound(), scope });
    await store.denyDecision("knock", { ...denyDecision, at: 10_000 });
    vi.mocked(Date.now).mockReturnValue(10_000 + 86_400_000 - 1);
    await expect(store.mergeKnock(mergeRecord("too-early", { scope, createdAt: 0 })))
      .rejects.toThrow(KnockConflictError);
    vi.mocked(Date.now).mockReturnValue(10_000 + 86_400_000);
    expect(await store.mergeKnock(mergeRecord("eligible", { scope, createdAt: 0 }))).toBe(true);
  });

  it("serializes concurrent merges for the same id and pending scope", async () => {
    const store = makeStore();
    const sameId = await Promise.all([
      store.mergeKnock(mergeRecord("same")),
      store.mergeKnock(mergeRecord("same")),
    ]);
    expect(sameId.sort()).toEqual([false, true]);

    const differentIds = await Promise.all([
      store.mergeKnock(mergeRecord("first", { scope: { kind: "resource", resourceId: "doc" } })),
      store.mergeKnock(mergeRecord("second", { scope: { kind: "resource", resourceId: "doc" } })),
    ]);
    expect(differentIds.sort()).toEqual([false, true]);
    expect((await store.listAll()).filter((row) => row.scope.kind === "resource")).toHaveLength(1);
  });

  it("rolls back an imported record when its transaction aborts", async () => {
    const store = makeStore();
    await store.listAll();
    abortNextWrite();

    await expect(store.mergeKnock(mergeRecord("aborted"))).rejects.toThrow(/abort/i);
    expect(await store.getKnock("aborted")).toBeNull();
  });

  it.each([[[]], [["doc"]]])("rejects granted resources %j on new and replayed imports", async (grants) => {
    const store = makeStore();
    const record = mergeRecord();
    await expect(store.mergeKnock({ ...record, grantedResourceIds: grants }))
      .rejects.toThrow("knock merge record cannot contain granted resource ids");
    expect(await store.getKnock(record.id)).toBeNull();
    expect(await store.mergeKnock(record)).toBe(true);
    await expect(store.mergeKnock({ ...record, grantedResourceIds: grants }))
      .rejects.toThrow("knock merge record cannot contain granted resource ids");
    expect(await store.getKnock(record.id)).toEqual(record);
  });

  it.each([
    ["outbound", { direction: "outbound" }],
    ["terminal", { status: "denied" }],
    ["decision", { decisions: [denyDecision] }],
    ["processed timestamp", { processedAt: 1 }],
    ["actor", { processedBy: NODE_ID }],
  ] as const)("rejects an ineligible %s record", async (_label, patch) => {
    const store = makeStore();
    await expect(store.mergeKnock({ ...mergeRecord(), ...patch } as KnockRecord))
      .rejects.toThrow();
    expect(await store.listAll()).toEqual([]);
  });

  it("has no metadata field when none is supplied - non-breaking for existing callers", async () => {
    const store = createIdbKnockStore({ databaseName: "app-db", storeName: "knocks" });
    const record = await store.createKnock({
      nodeId: NODE_ID,
      direction: "outbound",
      scope: browseScope,
      message: "let me in",
    });

    expect(record.metadata).toBeUndefined();
    expect(await store.getKnock(record.id)).toEqual(record);
  });

  it("round-trips an app-populated metadata bag", async () => {
    const store = createIdbKnockStore({ databaseName: "app-db", storeName: "knocks" });
    const metadata = { name: "alice", avatarColor: "#ff00ff" };
    const record = await store.createKnock({
      nodeId: NODE_ID,
      direction: "inbound",
      scope: browseScope,
      message: "let me in",
      metadata,
    });

    expect(record.metadata).toEqual(metadata);
    expect((await store.getKnock(record.id))?.metadata).toEqual(metadata);
  });

  it("defaults message to an empty string and createdAt to now", async () => {
    const store = createIdbKnockStore({ databaseName: "app-db", storeName: "knocks" });
    const before = Date.now();
    const record = await store.createKnock({
      nodeId: NODE_ID,
      direction: "inbound",
      scope: browseScope,
    });
    expect(record.message).toBe("");
    expect(record.createdAt).toBeGreaterThanOrEqual(before);
  });

  it("rejects a second pending knock for the same node id + scope", async () => {
    const store = createIdbKnockStore({ databaseName: "app-db", storeName: "knocks" });
    await store.createKnock({ nodeId: NODE_ID, direction: "outbound", scope: browseScope });

    await expect(
      store.createKnock({ nodeId: NODE_ID, direction: "outbound", scope: browseScope }),
    ).rejects.toThrow(KnockConflictError);
  });

  it("allows a second pending knock for a different scope on the same node id", async () => {
    const store = createIdbKnockStore({ databaseName: "app-db", storeName: "knocks" });
    await store.createKnock({ nodeId: NODE_ID, direction: "outbound", scope: browseScope });

    const resourceKnock = await store.createKnock({
      nodeId: NODE_ID,
      direction: "outbound",
      scope: { kind: "resource", resourceId: "doc-1" },
    });
    expect(resourceKnock.status).toBe("pending");
  });

  it("allows a new knock once the prior one is no longer pending", async () => {
    const store = createIdbKnockStore({ databaseName: "app-db", storeName: "knocks" });
    const first = await store.createKnock({
      nodeId: NODE_ID,
      direction: "outbound",
      scope: browseScope,
    });
    await store.recordDecision(first.id, { byNodeId: NODE_ID, outcome: "accepted", at: Date.now() });

    const second = await store.createKnock({
      nodeId: NODE_ID,
      direction: "outbound",
      scope: browseScope,
    });
    expect(second.status).toBe("pending");
    expect(second.id).not.toBe(first.id);
  });

  it("allows a new knock once the prior one is deleted", async () => {
    const store = createIdbKnockStore({ databaseName: "app-db", storeName: "knocks" });
    const first = await store.createKnock({
      nodeId: NODE_ID,
      direction: "outbound",
      scope: browseScope,
    });
    await store.deleteKnock(first.id);

    const second = await store.createKnock({
      nodeId: NODE_ID,
      direction: "outbound",
      scope: browseScope,
    });
    expect(second.status).toBe("pending");
    expect(await store.getKnock(first.id)).toBeNull();
  });

  it("listPending returns only pending records, newest first", async () => {
    const store = createIdbKnockStore({ databaseName: "app-db", storeName: "knocks" });
    const a = await store.createKnock({
      nodeId: NODE_ID,
      direction: "outbound",
      scope: browseScope,
      createdAt: 1000,
    });
    const b = await store.createKnock({
      nodeId: OTHER_NODE_ID,
      direction: "outbound",
      scope: browseScope,
      createdAt: 2000,
    });
    await store.recordDecision(a.id, { byNodeId: NODE_ID, outcome: "accepted", at: 3000 });

    const pending = await store.listPending();
    expect(pending.map((r) => r.id)).toEqual([b.id]);
  });

  it("listAll returns every record, newest first", async () => {
    const store = createIdbKnockStore({ databaseName: "app-db", storeName: "knocks" });
    const a = await store.createKnock({
      nodeId: NODE_ID,
      direction: "outbound",
      scope: browseScope,
      createdAt: 1000,
    });
    const b = await store.createKnock({
      nodeId: OTHER_NODE_ID,
      direction: "outbound",
      scope: browseScope,
      createdAt: 2000,
    });
    expect((await store.listAll()).map((r) => r.id)).toEqual([b.id, a.id]);
  });

  it("findByNodeId returns the most recent record for that node id", async () => {
    const store = createIdbKnockStore({ databaseName: "app-db", storeName: "knocks" });
    const first = await store.createKnock({
      nodeId: NODE_ID,
      direction: "outbound",
      scope: browseScope,
      createdAt: 1000,
    });
    await store.recordDecision(first.id, { byNodeId: NODE_ID, outcome: "denied", at: 1500 });
    const second = await store.createKnock({
      nodeId: NODE_ID,
      direction: "outbound",
      scope: browseScope,
      createdAt: 2000,
    });

    const found = await store.findByNodeId(NODE_ID);
    expect(found?.id).toBe(second.id);
  });

  it("findByNodeId returns null for an unknown node id", async () => {
    const store = createIdbKnockStore({ databaseName: "app-db", storeName: "knocks" });
    expect(await store.findByNodeId(NODE_ID)).toBeNull();
  });

  it("recordDecision appends to the audit log and resolves status", async () => {
    const store = createIdbKnockStore({ databaseName: "app-db", storeName: "knocks" });
    const record = await store.createKnock({
      nodeId: NODE_ID,
      direction: "outbound",
      scope: browseScope,
    });

    const updated = await store.recordDecision(
      record.id,
      { byNodeId: OTHER_NODE_ID, outcome: "accepted", grantedRole: "member", at: 5000 },
      { grantedResourceIds: ["doc-1", "doc-2"] },
    );

    expect(updated.status).toBe("accepted");
    expect(updated.processedAt).toBe(5000);
    expect(updated.processedBy).toBe(OTHER_NODE_ID);
    expect(updated.decisions).toEqual([
      { byNodeId: OTHER_NODE_ID, outcome: "accepted", grantedRole: "member", at: 5000 },
    ]);
    expect(updated.grantedResourceIds).toEqual(["doc-1", "doc-2"]);
  });

  it("recordDecision throws for an unknown id", async () => {
    const store = createIdbKnockStore({ databaseName: "app-db", storeName: "knocks" });
    await expect(
      store.recordDecision("nope", { byNodeId: NODE_ID, outcome: "denied", at: 0 }),
    ).rejects.toThrow();
  });

  it("uses parameterized database and store names", async () => {
    const store = createIdbKnockStore({
      databaseName: "playlistz-db",
      storeName: "knocks",
    });
    await store.createKnock({ nodeId: NODE_ID, direction: "inbound", scope: browseScope });

    const otherStore = createIdbKnockStore({
      databaseName: "different-db",
      storeName: "knocks",
    });
    expect(await otherStore.listAll()).toEqual([]);
  });

  it("retries a stable id with normalized scope and ignores only the new timestamp", async () => {
    const store = makeStore();
    const input = {
      ...inbound(),
      scope: { kind: "account" as const },
      message: "hello",
      metadata: { name: "alice", nested: { resources: ["a"] } },
      createdAt: 1,
    };
    const first = await store.createKnock(input);
    const retried = await makeStore().createKnock({
      ...input,
      scope: { kind: "account", requestedUsername: "" },
      metadata: { nested: { resources: ["a"] }, name: "alice" },
      createdAt: 999,
    });
    expect(retried).toEqual(first);
    for (const patch of [
      { nodeId: OTHER_NODE_ID },
      { direction: "outbound" as const },
      { scope: { kind: "account" as const, requestedUsername: "bob" } },
      { message: "different" },
      { metadata: { name: "different" } },
      { metadata: undefined },
    ]) {
      await expect(store.createKnock({ ...input, ...patch })).rejects.toThrow(/conflict/);
    }
    const token = await store.claimDecision("knock", acceptDecision);
    expect(await makeStore().createKnock(input)).toEqual(first);
    expect(await rawRow()).toHaveProperty("__haruspexK1ClaimId", token);
    await expect(store.createKnock({ ...input, id: "another-id" }))
      .rejects.toThrow(KnockConflictError);
  });

  it("applies the 24-hour denial retry boundary without an omitted/empty scope bypass", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1000);
    const store = makeStore();
    const scope: KnockScope = { kind: "resource", resourceId: "doc" };
    const input = { ...inbound(), scope };
    await store.createKnock(input);
    await store.denyDecision("knock", { ...denyDecision, at: 1000 });
    vi.mocked(Date.now).mockReturnValue(1000 + 86_400_000 - 1);
    await expect(store.createKnock({
      ...input, id: "early", scope: { kind: "resource", resourceId: "doc", requestedRole: "" },
    })).rejects.toThrow(KnockConflictError);
    vi.mocked(Date.now).mockReturnValue(1000 + 86_400_000);
    expect((await store.createKnock({ ...input, id: "eligible" })).status).toBe("pending");
    await expect(store.createKnock(input)).rejects.toThrow(/terminal/);
  });

  it("never expires pending requests and preserves account username and resource role distinctions", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1000);
    const store = makeStore();
    const first = await store.createKnock(inbound());
    vi.mocked(Date.now).mockReturnValue(1000 + 365 * 86_400_000);
    await expect(store.createKnock(inbound("later"))).rejects.toThrow(KnockConflictError);
    expect(await makeStore().getKnock(first.id)).toEqual(first);
    for (const [id, scope] of [
      ["alice", { kind: "account", requestedUsername: "alice" }],
      ["bob", { kind: "account", requestedUsername: "bob" }],
      ["reader", { kind: "resource", resourceId: "doc", requestedRole: "reader" }],
      ["owner", { kind: "resource", resourceId: "doc", requestedRole: "owner" }],
    ] as const) {
      expect((await store.createKnock({ ...inbound(id), scope })).status).toBe("pending");
    }
  });

  it("preserves outbound pending replies and refuses to overwrite a terminal reply", async () => {
    const store = makeStore();
    const pending = await store.createKnock({ ...inbound(), direction: "outbound" });
    expect(await store.claimDecision("knock", acceptDecision)).toBeNull();
    await expect(store.denyDecision("knock", denyDecision)).rejects.toThrow();
    expect(await store.recordDecision("knock", {
      ...acceptDecision, outcome: "pending" as never,
    })).toEqual(pending);
    expect(await store.getKnock("knock")).toEqual(pending);
    const accepted = await store.recordDecision("knock", acceptDecision);
    await expect(store.recordDecision("knock", denyDecision)).rejects.toThrow(/terminal/);
    expect(await store.getKnock("knock")).toEqual(accepted);
    await store.deleteKnock("knock");
    expect(await store.getKnock("knock")).toBeNull();
  });

  it("rejects cloning failures rather than leaving a pending successful-looking mutation", async () => {
    const store = makeStore();
    await expect(store.createKnock({
      ...inbound(), metadata: { invalid: () => undefined },
    })).rejects.toMatchObject({ name: "DataCloneError" });
    expect(await store.getKnock("knock")).toBeNull();
  });
});
