import { beforeEach, describe, expect, it, vi } from "vitest";

const sqlite = vi.hoisted(() => ({
  createPendingRemoteSqlite: vi.fn(),
  getPendingRemote: vi.fn(),
  getPendingRemoteByPeerAddrSqlite: vi.fn(),
  listPendingRemotes: vi.fn(),
  removePendingRemoteByPeerAddrSqlite: vi.fn(),
  removePendingRemoteSqlite: vi.fn(),
  updatePendingRemoteSqlite: vi.fn(),
}));

vi.mock("../charnel/mode", () => ({ isCharnelMode: () => true }));
vi.mock("../remotes/sqlitePendingRemotes", () => sqlite);

import {
  createPendingRemote,
  deletePendingRemote,
  deletePendingRemoteByPeerAddr,
  getAllPendingRemotes,
  getPendingRemoteById,
  getPendingRemoteByPeerAddr,
  updatePendingRemote,
} from "./db";
import type { PendingRemote } from "./types";

describe("pending connections in charnel", () => {
  beforeEach(() => vi.resetAllMocks());

  it("continues routing operations through SQLite", async () => {
    const record: PendingRemote = {
      id: "id", peer_addr: "peer", transport: "app", stage: "knock_pending",
      created_at: 10, updated_at: 11, server_name: null, server_description: null,
      server_version: null, server_image_data: null, server_image_type: null,
      knock_username: null, knock_message: null, error_message: null,
    };
    const { id: _id, created_at: _created, updated_at: _updated, ...input } = record;
    sqlite.createPendingRemoteSqlite.mockResolvedValue(record);
    sqlite.listPendingRemotes.mockResolvedValue([record]);
    sqlite.getPendingRemote.mockResolvedValue(record);
    sqlite.getPendingRemoteByPeerAddrSqlite.mockResolvedValue(record);
    sqlite.updatePendingRemoteSqlite.mockResolvedValue(record);
    sqlite.removePendingRemoteSqlite.mockResolvedValue(true);
    sqlite.removePendingRemoteByPeerAddrSqlite.mockResolvedValue(true);

    expect(await createPendingRemote(input)).toEqual(record);
    expect(await getAllPendingRemotes()).toEqual([record]);
    expect(await getPendingRemoteById("id")).toEqual(record);
    expect(await getPendingRemoteByPeerAddr("peer")).toEqual(record);
    expect(await updatePendingRemote("id", { stage: "knock_accepted" })).toEqual(record);
    await deletePendingRemote("id");
    await deletePendingRemoteByPeerAddr("peer");
    expect(sqlite.createPendingRemoteSqlite).toHaveBeenCalledWith(input);
    expect(sqlite.getPendingRemote).toHaveBeenCalledWith("id");
    expect(sqlite.getPendingRemoteByPeerAddrSqlite).toHaveBeenCalledWith("peer");
    expect(sqlite.updatePendingRemoteSqlite).toHaveBeenCalledWith("id", { stage: "knock_accepted" });
    expect(sqlite.removePendingRemoteSqlite).toHaveBeenCalledWith("id");
    expect(sqlite.removePendingRemoteByPeerAddrSqlite).toHaveBeenCalledWith("peer");
  });

  it("preserves missing-record and error results", async () => {
    sqlite.getPendingRemote.mockResolvedValue(null);
    sqlite.getPendingRemoteByPeerAddrSqlite.mockResolvedValue(null);
    sqlite.updatePendingRemoteSqlite.mockResolvedValue(null);
    expect(await getPendingRemoteById("missing")).toBeUndefined();
    expect(await getPendingRemoteByPeerAddr("missing")).toBeUndefined();
    expect(await updatePendingRemote("missing", { stage: "failed" })).toBeUndefined();
    sqlite.listPendingRemotes.mockRejectedValue(new Error("SQLite unavailable"));
    await expect(getAllPendingRemotes()).rejects.toThrow("SQLite unavailable");
  });
});
