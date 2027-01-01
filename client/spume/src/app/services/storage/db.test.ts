// regression test for migrateLegacyCurrentItemKey: a persisted AppState
// record from before the current_sha256 -> current_item_key rename still
// carries the old property name verbatim (indexeddb doesn't schema-check
// against the current type) - without this migration, an existing user's
// "currently playing" position would silently reset to null on their
// first load after the rename, even though the real value was sitting
// right there in the old field.

import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { openDB } from "idb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addWaveformToQueuedMedia, appState, applyHistoryArtwork, closeAppDB, createPendingRemote, deletePendingRemote, deletePendingRemoteByPeerAddr, getAllPendingRemotes, getPendingRemoteById, getPendingRemoteByPeerAddr, loadAppState, migrateLegacyCurrentItemKey, setQueue, updatePendingRemote, updateQueueAvailability } from "./db";
import { APP_DB_NAME, STORE_APP_STATE, STORE_PENDING_REMOTES, type AppState, type PendingRemote } from "./types";
import { refreshQueuedAvailability } from "../../../music/services/queue/refreshAvailability";

const api = vi.hoisted(() => ({ songs: vi.fn(), video: vi.fn() }));
vi.mock("../../api/client", () => ({
  getClientForRemote: async () => ({
    music: { querySongs: api.songs },
    video: { getVideo: api.video },
  }),
}));

function baseState(overrides: Partial<AppState> = {}): AppState {
  return {
    id: "app_state",
    current_item_key: null,
    queue: [],
    queue_open: false,
    active_remote_id: null,
    last_updated: 1000,
    ...overrides,
  };
}

describe("existing pending connections", () => {
  beforeEach(() => {
    closeAppDB();
    indexedDB = new IDBFactory();
  });

  afterEach(() => closeAppDB());

  it("keeps existing records accessible through the shared store after upgrade", async () => {
    const existing: PendingRemote = {
      id: "old", peer_addr: "peer", transport: "wasm", stage: "knock_pending",
      created_at: 10, updated_at: 11, server_name: "server", server_description: null,
      server_version: null, server_image_data: null, server_image_type: null,
      knock_username: "alice", knock_message: null, error_message: null,
    };
    const db = await openDB(APP_DB_NAME, 13, {
      upgrade(db) {
        db.createObjectStore(STORE_APP_STATE, { keyPath: "id" });
        const store = db.createObjectStore(STORE_PENDING_REMOTES, { keyPath: "id" });
        store.createIndex("by_peer_addr", "peer_addr");
      },
    });
    await db.put(STORE_PENDING_REMOTES, existing);
    db.close();

    expect(await getPendingRemoteByPeerAddr("peer")).toEqual(existing);
    expect(await updatePendingRemote("old", { stage: "knock_accepted" })).toMatchObject({
      id: existing.id, peer_addr: existing.peer_addr, created_at: existing.created_at,
      knock_username: existing.knock_username, stage: "knock_accepted",
    });
    const { id: _id, created_at: _created, updated_at: _updated, ...input } = existing;
    const created = await createPendingRemote({ ...input, peer_addr: "second" });
    expect(await getPendingRemoteById(created.id)).toEqual(created);
    expect(await getAllPendingRemotes()).toHaveLength(2);
    await deletePendingRemoteByPeerAddr("peer");
    await deletePendingRemote(created.id);
    expect(await getAllPendingRemotes()).toEqual([]);
  });

  it("creates a usable pending store for a new installation", async () => {
    const created = await createPendingRemote({
      peer_addr: "new-peer", transport: "http", stage: "connected",
      server_name: null, server_description: null, server_version: null,
      server_image_data: null, server_image_type: null, knock_username: null,
      knock_message: null, error_message: null,
    });
    expect(await getPendingRemoteByPeerAddr("new-peer")).toEqual(created);
  });
});

describe("migrateLegacyCurrentItemKey", () => {
  it("carries over a legacy current_sha256 value when current_item_key is unset", () => {
    const legacy = { ...baseState(), current_sha256: "hash-123" } as unknown as AppState;
    const migrated = migrateLegacyCurrentItemKey(legacy);
    expect(migrated.current_item_key).toBe("hash-123");
    expect(migrated).not.toHaveProperty("current_sha256");
  });

  it("is a no-op when current_item_key is already set", () => {
    const state = baseState({ current_item_key: "already-set" });
    const migrated = migrateLegacyCurrentItemKey(state);
    expect(migrated).toBe(state);
  });

  it("is a no-op when there's no legacy field at all (fresh state)", () => {
    const state = baseState();
    const migrated = migrateLegacyCurrentItemKey(state);
    expect(migrated).toBe(state);
  });

  it("leaves current_item_key null when the legacy value was itself null", () => {
    const legacy = { ...baseState(), current_sha256: null } as unknown as AppState;
    const migrated = migrateLegacyCurrentItemKey(legacy);
    expect(migrated.current_item_key).toBeNull();
  });
});

// integration tests for the actual upgrade-time migration (v13 -> v14):
// mirrors music/services/storage/db/init.migration.test.ts's house style -
// hand-seed a real pre-migration schema via the raw `idb` API, then let
// `initAppDB()`'s real `upgrade()` callback run against it, since that's
// the only way to exercise the migration code path itself rather than
// just the pure helper function above. guards against the regression this
// migration exists to prevent: moving the fixup out of every-load
// `loadAppState()` and into the versioned `upgrade()` callback (so it
// runs once ever, not on every app boot) must not silently stop running
// it at all for an existing user's data.
describe("app_state upgrade-time migration (v13 -> v14)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    closeAppDB();
    indexedDB = new IDBFactory();
  });

  afterEach(() => {
    closeAppDB();
  });

  async function seedPreMigrationDb(appState: Record<string, unknown>): Promise<void> {
    const db = await openDB(APP_DB_NAME, 13, {
      upgrade(db) {
        db.createObjectStore(STORE_APP_STATE, { keyPath: "id" });
      },
    });
    await db.put(STORE_APP_STATE, { id: "app_state", ...appState });
    db.close();
  }

  it("carries a real existing user's current_sha256 over to current_item_key", async () => {
    await seedPreMigrationDb({
      current_sha256: "legacy-hash-abc",
      queue: [],
      queue_open: false,
      active_remote_id: null,
      last_updated: 1000,
    });

    const state = await loadAppState();
    expect(state.current_item_key).toBe("legacy-hash-abc");
    expect(state).not.toHaveProperty("current_sha256");
  });

  it("backfills a legacy pre-kind-discriminant queue item (plain Song, not {kind, song})", async () => {
    const legacySong = { id: "song-1", sha256: "a".repeat(64), title: "old queue shape" };
    await seedPreMigrationDb({
      current_item_key: null,
      queue: [legacySong],
      queue_open: false,
      active_remote_id: null,
      last_updated: 1000,
    });

    const state = await loadAppState();
    expect(state.queue).toEqual([{ kind: "song", song: legacySong }]);
  });

  it("a brand-new install (no pre-existing db at all) just gets default state, no crash", async () => {
    const state = await loadAppState();
    expect(state.current_item_key).toBeNull();
    expect(state.queue).toEqual([]);
  });

  it("persists availability without removing/reordering rows or changing local copies and other remotes", async () => {
    const media = (id: string, remote: string, source_type = "remote") => ({
      id, title: id, queue_entry_id: id, source_type, remote_server_id: remote, is_offline: false,
    });
    await seedPreMigrationDb({
      ...baseState(),
      current_item_key: "first",
      queue: [
        { kind: "song", song: media("first", "one") },
        { kind: "video", video: media("film", "one") },
        { kind: "song", song: media("local", "one", "downloaded") },
        { kind: "song", song: media("first", "two") },
      ],
    });
    const original = await loadAppState();
    await updateQueueAvailability("one", new Map([
      ["song:first", true], ["video:film", true], ["song:local", true],
    ]));
    const updated = appState()!;
    expect(updated.current_item_key).toBe("first");
    expect(updated.queue).toHaveLength(4);
    expect(updated.queue[0]).toMatchObject({ song: { id: "first", is_offline: true } });
    expect(updated.queue[1]).toMatchObject({ video: { id: "film", is_offline: true } });
    expect(updated.queue[2]).toBe(original.queue[2]);
    expect(updated.queue[3]).toBe(original.queue[3]);
    expect((await loadAppState()).queue).toEqual(updated.queue);
    await updateQueueAvailability("one", new Map([["song:first", false], ["video:film", false]]));
    expect(appState()?.queue[0]).toMatchObject({ song: { id: "first", is_offline: false } });
  });

  it("refreshes only unchanged history queue entries and preserves newer queue changes", async () => {
    const oldImage = { remote_blob_id: "old", is_primary: true, blob_type: "thumbnail" as const };
    const freshImage = { remote_blob_id: "fresh", is_primary: true, blob_type: "thumbnail" as const };
    await seedPreMigrationDb({
      ...baseState(),
      current_item_key: "song",
      queue: [
        { kind: "song", song: { id: "song", queue_entry_id: "history-1", images: [oldImage] } },
        { kind: "song", song: { id: "song", queue_entry_id: "history-2", images: [oldImage] } },
      ],
    });
    const original = await loadAppState();
    const first = original.queue[0];
    const second = original.queue[1];
    if (first.kind !== "song" || second.kind !== "song") throw new Error("expected songs");
    const updates = new Map([
      ["history-1", { before: first, after: { ...first, song: { ...first.song, images: [freshImage] } } }],
      ["history-2", { before: second, after: { ...second, song: { ...second.song, images: [freshImage] } } }],
    ]);
    await setQueue([
      { ...second, song: { ...second.song, images: [{ ...oldImage, remote_blob_id: "newer" }] } },
      first,
    ]);
    await applyHistoryArtwork(updates);
    expect(appState()?.queue[0]).toMatchObject({ song: { images: [{ remote_blob_id: "newer" }] } });
    expect(appState()?.queue[1]).toMatchObject({ song: { images: [{ remote_blob_id: "fresh" }] } });
    expect(appState()?.current_item_key).toBe("song");
    expect((await loadAppState()).queue).toEqual(appState()?.queue);
    await setQueue([]);
    await applyHistoryArtwork(updates);
    expect(appState()?.queue).toEqual([]);
  });

  it("refreshes persisted mixed queues with batched songs and rejects probe failures without hiding media", async () => {
    const media = { id: "item", source_type: "remote", remote_server_id: "one", is_offline: false };
    await seedPreMigrationDb({
      ...baseState(),
      queue: [
        { kind: "song", song: media }, { kind: "song", song: media },
        { kind: "video", video: media },
      ],
    });
    await loadAppState();
    api.songs.mockResolvedValue({
      success: true, data: { items: [{ song: { id: "item" }, is_offline: true }] },
    });
    api.video.mockResolvedValue({ success: true, data: { is_offline: true } });
    await refreshQueuedAvailability({ remote_id: "one" });
    expect(api.songs).toHaveBeenCalledWith({
      filters: { song_ids: ["item"] }, limit: 1, offset: 0,
    });
    expect(api.video).toHaveBeenCalledWith({ id: "item" });
    expect(appState()?.queue[0]).toMatchObject({ song: { is_offline: true } });
    expect(appState()?.queue[2]).toMatchObject({ video: { is_offline: true } });
    const current = appState();
    api.songs.mockResolvedValue({ success: false, error: new Error("probe failed") });
    await expect(refreshQueuedAvailability({ remote_id: "one" })).rejects.toThrow("probe failed");
    expect(appState()).toBe(current);
    const cancelled = new AbortController();
    api.songs.mockImplementationOnce(async () => {
      cancelled.abort();
      return { success: true, data: { items: [{ song: { id: "item" }, is_offline: false }] } };
    });
    await expect(
      refreshQueuedAvailability({ remote_id: "one" }, cancelled.signal)
    ).rejects.toThrow();
    expect(appState()).toBe(current);
  });

  it("attaches a waveform to queued songs and videos by blake3 without touching others", async () => {
    const waveform = {
      remote_blob_id: "wf-1",
      remote_server_id: "self",
      is_primary: false,
      blob_type: "waveform" as const,
    };
    const thumb = { remote_blob_id: "t", is_primary: true, blob_type: "thumbnail" as const };
    const existingWave = { remote_blob_id: "old", is_primary: false, blob_type: "waveform" as const };
    const poster = { blob_id: "p", is_primary: 1, blob_type: "thumbnail" };
    await seedPreMigrationDb({
      ...baseState(),
      queue: [
        { kind: "song", song: { id: "a", blake3: "ABC", images: [thumb] } },
        { kind: "song", song: { id: "b", blake3: "def", images: [thumb] } },
        { kind: "song", song: { id: "c", blake3: "abc", images: [existingWave] } },
        { kind: "song", song: { id: "d", blake3: "abc" } },
        { kind: "video", video: { id: "v", blake3: "abc", images: [poster] } },
      ],
    });
    const original = await loadAppState();
    await addWaveformToQueuedMedia("song", "abc", "wf-1", "self");
    const updated = appState()!;
    expect(updated.queue[0]).toMatchObject({ song: { images: [thumb, waveform] } });
    expect(updated.queue[1]).toBe(original.queue[1]);
    expect(updated.queue[2]).toBe(original.queue[2]);
    expect(updated.queue[3]).toMatchObject({ song: { images: [waveform] } });
    expect(updated.queue[4]).toBe(original.queue[4]);
    expect((await loadAppState()).queue).toEqual(updated.queue);

    const before = appState();
    await addWaveformToQueuedMedia("song", "abc", "wf-2", "self");
    expect(appState()).toBe(before);

    await addWaveformToQueuedMedia("video", "ABC", "wf-v", "self");
    const withVideo = appState()!;
    expect(withVideo.queue[0]).toBe(before!.queue[0]);
    expect(withVideo.queue[4]).toMatchObject({
      video: {
        images: [
          poster,
          { blob_id: "wf-v", remote_server_id: "self", is_primary: 0, blob_type: "waveform" },
        ],
      },
    });
    await addWaveformToQueuedMedia("video", "abc", "wf-v2", "self");
    expect(appState()).toBe(withVideo);
  });
});
