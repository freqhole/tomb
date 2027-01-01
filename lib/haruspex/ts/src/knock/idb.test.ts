import { describe, expect, it, vi } from "vitest";

import { createIdbKnockStore } from "./idb.js";
import { createMemoryKnockStore } from "./memory.js";
import { KnockConflictError, KnockMergeConflictError } from "./types.js";
import {
  acceptDecision,
  abortNextWrite,
  browseScope,
  committed,
  denyDecision,
  inbound,
  makeStore,
  mergeRecord,
  NODE_ID,
  openDatabase,
  OTHER_NODE_ID,
  rawRow,
  setupKnockStoreTestEnvironment,
} from "../testing/knock/idb.test-helpers.js";
import type { KnockRecord, KnockScope } from "./types.js";

setupKnockStoreTestEnvironment();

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

  it.each([["idb", makeStore], ["memory", createMemoryKnockStore]] as const)(
    "%s replaces a pending inbound text only until it is claimed or decided",
    async (_name, make) => {
      const store = make();
      expect(await store.replacePendingText("missing", "full", undefined)).toBe(false);
      expect(await store.mergeKnock(mergeRecord("short", { message: "cut", metadata: { app: "garden", card: 1 } })))
        .toBe(true);
      expect(await store.replacePendingText("short", "the full text", { app: "garden" })).toBe(true);
      expect(await store.getKnock("short")).toMatchObject({ message: "the full text", metadata: { app: "garden" } });
      expect(await store.claimDecision("short", acceptDecision)).toEqual(expect.any(String));
      expect(await store.replacePendingText("short", "again", undefined)).toBe(false);
      expect(await store.mergeKnock(mergeRecord("denied", { scope: { kind: "resource", resourceId: "other" } })))
        .toBe(true);
      await store.denyDecision("denied", denyDecision);
      expect(await store.replacePendingText("denied", "again", undefined)).toBe(false);
      expect(await store.getKnock("short")).toMatchObject({ message: "the full text" });
    },
  );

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
