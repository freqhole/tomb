import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { openDB } from "idb";
import { deflateRawSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  charnel: false,
  list: vi.fn(),
  get: vi.fn(),
  getByPeerAddr: vi.fn(),
  put: vi.fn(),
  remove: vi.fn(),
  markActive: vi.fn(),
}));
vi.mock("../../charnel/mode", () => ({ isCharnelMode: () => mocks.charnel }));
vi.mock("../sqliteRemotes", () => ({
  listRemotes: mocks.list,
  getRemote: mocks.get,
  getRemoteByPeerAddr: mocks.getByPeerAddr,
  upsertRemote: mocks.put,
  removeRemote: mocks.remove,
  markRemoteActive: mocks.markActive,
}));

import { closeAppDB, initAppDB } from "../../storage/db";
import { APP_DB_NAME, STORE_APP_STATE, STORE_REMOTES } from "../../storage/types";
import { getBackend } from "./index";
import { peerAddressMatches } from "./peerAddressMatches";
import { getRemoteById } from "../remoteManager";
import { importFederationBackup } from "../../../../settings/utils/federationBackup";

const node = "a".repeat(64);
const endpoint = JSON.stringify({ id: node });
const legacyRemote = {
  remote_id: "old",
  name: "old server",
  transport_type: "wasm",
  peer_addr: endpoint,
  base_url: "",
  is_active: true,
  last_connected_at: null,
  created_at: 10,
  updated_at: 11,
  description: null,
  image_url: null,
  image_blob_id: null,
  version: null,
  last_info_check: null,
  paired_as_player: true,
};

describe("saved connection backends", () => {
  beforeEach(() => {
    closeAppDB();
    indexedDB = new IDBFactory();
    mocks.charnel = false;
    vi.clearAllMocks();
  });

  it("preserves lookup compatibility without treating it as identity proof", () => {
    expect(peerAddressMatches(node, endpoint)).toBe(true);
    expect(peerAddressMatches(endpoint, node)).toBe(true);
    expect(peerAddressMatches("peer", "peer")).toBe(true);
    expect(peerAddressMatches("peer", "other-peer")).toBe(false);
  });
  afterEach(() => closeAppDB());

  it("uses existing browser records in place, including legacy transport and app fields", async () => {
    const oldDb = await openDB(APP_DB_NAME, 13, {
      upgrade(db) {
        db.createObjectStore(STORE_APP_STATE, { keyPath: "id" });
        const store = db.createObjectStore(STORE_REMOTES, { keyPath: "remote_id" });
        store.createIndex("by_name", "name");
        store.createIndex("by_is_active", "is_active");
        store.createIndex("by_created_at", "created_at");
      },
    });
    await oldDb.put(STORE_REMOTES, { ...legacyRemote, extension_field: "kept" });
    oldDb.close();

    const backend = getBackend();
    expect(await backend.getByPeerAddr(node)).toMatchObject({
      remote_id: "old",
      transport: "wasm",
      peer_addr: endpoint,
      paired_as_player: true,
    });
    const other = {
      ...legacyRemote,
      remote_id: "new",
      name: "new server",
      transport: "http" as const,
    };
    const { transport_type: _legacy, peer_addr: _peer, ...http } = other;
    await backend.put(http);
    await backend.markActive("new");
    const raw = await (await initAppDB()).get(STORE_REMOTES, "old");
    expect(raw).toMatchObject({
      is_active: false,
      extension_field: "kept",
      paired_as_player: true,
    });
    expect(await backend.get("new")).toMatchObject({ is_active: true });
    await backend.remove("new");
    expect(await backend.list()).toHaveLength(1);
  });

  it("creates a working store on a fresh install", async () => {
    const backend = getBackend();
    expect(await backend.list()).toEqual([]);
    const db = await initAppDB();
    expect(Array.from(db.transaction(STORE_REMOTES).store.indexNames)).toEqual([
      "by_created_at",
      "by_is_active",
      "by_name",
    ]);
  });

  it("keeps charnel on SQLite and uses the same address lookup fallback", async () => {
    mocks.charnel = true;
    mocks.getByPeerAddr.mockResolvedValue(null);
    mocks.list.mockResolvedValue([{ ...legacyRemote, transport: "wasm" }]);
    const backend = getBackend();
    expect(await backend.getByPeerAddr(node)).toMatchObject({
      remote_id: "old",
      peer_addr: endpoint,
    });
    expect(mocks.getByPeerAddr).toHaveBeenCalledWith(node);
    expect(mocks.list).toHaveBeenCalledOnce();
    await backend.remove("old");
    expect(mocks.remove).toHaveBeenCalledWith("old");
  });

  it("restores browser backups into the shared store without duplicating payload entries", async () => {
    const backup = deflateRawSync(
      JSON.stringify({
        v: 1,
        r: [
          { i: "browser-restored", n: "first", t: "wasm", a: node },
          { i: "browser-restored", n: "same id", t: "wasm", a: "other" },
          { i: "different-id", n: "same address", t: "wasm", a: node },
        ],
      })
    ).toString("base64url");
    const result = await importFederationBackup(backup);
    expect(result.remotesAdded).toBe(1);
    expect(result.skippedRemotes).toEqual(["same id", "same address"]);
    expect(await getBackend().list()).toMatchObject([{ remote_id: "browser-restored" }]);
  });

  it("restores charnel backups to SQLite and invalidates cached misses", async () => {
    mocks.charnel = true;
    mocks.list.mockResolvedValue([]);
    mocks.get.mockResolvedValueOnce(null).mockResolvedValueOnce({
      ...legacyRemote,
      remote_id: "sqlite-restored",
      transport: "wasm",
    });
    expect(await getRemoteById("sqlite-restored")).toBeUndefined();
    const backup = deflateRawSync(
      JSON.stringify({
        v: 1,
        r: [{ i: "sqlite-restored", n: "restored", t: "wasm", a: node }],
      })
    ).toString("base64url");
    expect((await importFederationBackup(backup)).remotesAdded).toBe(1);
    expect(mocks.put).toHaveBeenCalledWith(
      expect.objectContaining({
        remote_id: "sqlite-restored",
        peer_addr: node,
      })
    );
    expect(await getRemoteById("sqlite-restored")).toMatchObject({ remote_id: "sqlite-restored" });
    expect(await (await initAppDB()).count(STORE_REMOTES)).toBe(0);
  });
});
