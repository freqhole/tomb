import "fake-indexeddb/auto";
import { openDB, type IDBPDatabase } from "idb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PendingRemote, Remote } from "../storage/types";
import type { UpsertRemoteRequest } from "./sqliteRemotes";

const mocks = vi.hoisted(() => ({
  initAppDB: vi.fn(),
  isCharnelMode: vi.fn(() => true),
  create: vi.fn(),
  listRemotes: vi.fn(),
  upsertRemote: vi.fn(),
  error: vi.fn(),
}));

vi.mock("../charnel/mode", () => ({ isCharnelMode: mocks.isCharnelMode }));
vi.mock("../storage/db", () => ({ initAppDB: mocks.initAppDB }));
vi.mock("./sqlitePendingRemotes", () => ({ createPendingRemoteWithIdSqlite: mocks.create }));
vi.mock("./sqliteRemotes", () => ({
  listRemotes: mocks.listRemotes,
  upsertRemote: mocks.upsertRemote,
}));
vi.mock("../../../utils/logger", () => ({ debug: vi.fn(), error: mocks.error }));

import { drainIdbPendingRemotesToSqlite, drainIdbRemotesToSqlite } from "./drainIdbToSqlite";
import { STORE_APP_STATE, STORE_PENDING_REMOTES, STORE_REMOTES } from "../storage/types";

const flag = "pending_remotes_drained_to_sqlite_at";
const establishedFlag = "remotes_drained_to_sqlite_at";

function remote(id: string, peerAddr: string): Remote {
  return {
    remote_id: id,
    name: id,
    transport: "app",
    peer_addr: peerAddr,
    is_active: false,
    last_connected_at: null,
    created_at: 10,
    updated_at: 11,
    description: null,
    image_url: null,
    image_blob_id: null,
    version: null,
    last_info_check: null,
  };
}

function pending(id: string): PendingRemote {
  return {
    id,
    peer_addr: "same-peer",
    transport: "app",
    stage: "testing",
    created_at: 10,
    updated_at: 11,
    server_name: null,
    server_description: null,
    server_version: null,
    server_image_data: null,
    server_image_type: null,
    knock_username: null,
    knock_message: null,
    error_message: null,
  };
}

describe("pending IndexedDB to SQLite drain", () => {
  let db: IDBPDatabase;

  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.isCharnelMode.mockReturnValue(true);
    db = await openDB(`drain-test-${crypto.randomUUID()}`, 1, {
      upgrade(database) {
        database.createObjectStore(STORE_APP_STATE, { keyPath: "id" });
        database.createObjectStore(STORE_PENDING_REMOTES, { keyPath: "id" });
        database.createObjectStore(STORE_REMOTES, { keyPath: "remote_id" });
      },
    });
    mocks.initAppDB.mockResolvedValue(db);
  });

  afterEach(() => db.close());

  it("retries failed imports without merging records that share an address", async () => {
    await db.put(STORE_PENDING_REMOTES, pending("one"));
    await db.put(STORE_PENDING_REMOTES, pending("two"));
    const imported = new Map<string, unknown>();
    let fail = true;
    mocks.create.mockImplementation(async (id: string, value: unknown) => {
      if (id === "idb-pending:two" && fail) throw new Error("SQLite unavailable");
      if (!imported.has(id)) imported.set(id, value);
    });

    await drainIdbPendingRemotesToSqlite();
    expect(await db.get(STORE_APP_STATE, flag)).toBeUndefined();
    expect(mocks.error).toHaveBeenCalledOnce();
    expect([...imported.keys()]).toEqual(["idb-pending:one"]);

    fail = false;
    await drainIdbPendingRemotesToSqlite();
    expect([...imported.keys()]).toEqual(["idb-pending:one", "idb-pending:two"]);
    expect(await db.get(STORE_APP_STATE, flag)).toMatchObject({ id: flag });
    expect(await db.count(STORE_PENDING_REMOTES)).toBe(2);
    expect(mocks.create).toHaveBeenCalledTimes(4);
    await drainIdbPendingRemotesToSqlite();
    expect(mocks.create).toHaveBeenCalledTimes(4);
  });

  it("respects an existing completion flag and skips non-charnel mode", async () => {
    await db.put(STORE_PENDING_REMOTES, pending("one"));
    await db.put(STORE_APP_STATE, { id: flag, value: 1 });
    await drainIdbPendingRemotesToSqlite();
    expect(mocks.create).not.toHaveBeenCalled();
    await db.delete(STORE_APP_STATE, flag);
    mocks.isCharnelMode.mockReturnValue(false);
    await drainIdbPendingRemotesToSqlite();
    expect(mocks.create).not.toHaveBeenCalled();
    expect(await db.get(STORE_APP_STATE, flag)).toBeUndefined();
  });

  it("retries established imports after failure and skips already imported IDs and addresses", async () => {
    await db.put(STORE_REMOTES, remote("one", "peer-one"));
    await db.put(STORE_REMOTES, remote("two", "peer-two"));
    await db.put(STORE_REMOTES, remote("three", "peer-one"));
    const imported = new Map<string, UpsertRemoteRequest>();
    let fail = true;
    mocks.listRemotes.mockImplementation(async () => [...imported.values()]);
    mocks.upsertRemote.mockImplementation(async (request: UpsertRemoteRequest) => {
      if (request.remote_id === "two" && fail) throw new Error("SQLite unavailable");
      imported.set(request.remote_id, request);
    });

    await drainIdbRemotesToSqlite();
    expect(await db.get(STORE_APP_STATE, establishedFlag)).toBeUndefined();
    expect(mocks.error).toHaveBeenCalledOnce();
    expect([...imported.keys()]).toEqual(["one"]);
    fail = false;
    await drainIdbRemotesToSqlite();
    expect([...imported.keys()]).toEqual(["one", "two"]);
    expect(await db.get(STORE_APP_STATE, establishedFlag)).toMatchObject({ id: establishedFlag });
    expect(await db.count(STORE_REMOTES)).toBe(3);
    expect(mocks.upsertRemote).toHaveBeenCalledTimes(3);
    await drainIdbRemotesToSqlite();
    expect(mocks.upsertRemote).toHaveBeenCalledTimes(3);
  });

  it("does not mark an established import complete when a stored row is invalid", async () => {
    await db.put(STORE_REMOTES, { remote_id: "bad" });
    await drainIdbRemotesToSqlite();
    expect(await db.get(STORE_APP_STATE, establishedFlag)).toBeUndefined();
    expect(mocks.error).toHaveBeenCalledOnce();
    expect(mocks.upsertRemote).not.toHaveBeenCalled();
  });
});
