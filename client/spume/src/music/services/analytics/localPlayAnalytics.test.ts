import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { openDB, type IDBPDatabase } from "idb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  charnel: false,
  appDB: vi.fn(),
  getClient: vi.fn(),
  getRemote: vi.fn(),
  localRemote: vi.fn(),
  warn: vi.fn(),
}));
vi.mock("../../../app/api/client", () => ({
  getClientForRemote: state.getClient,
  httpRemote: (base_url: string) => ({ base_url }),
}));
vi.mock("../../../app/services/charnel/mode", () => ({
  isCharnelMode: () => state.charnel,
}));
vi.mock("../../../app/services/remotes/remoteManager", () => ({
  getRemoteById: state.getRemote,
  getTauriManagedRemote: state.localRemote,
}));
vi.mock("../../../app/services/storage/db", () => ({ initAppDB: state.appDB }));
vi.mock("../queue/serverSession", () => ({ getSessionIdForRemote: () => undefined }));
vi.mock("../../../utils/logger", () => ({
  warn: state.warn,
  error: vi.fn(),
  debug: vi.fn(),
}));

import { initMusicDB, closeMusicDB } from "../storage/db/init";
import { getSongById } from "../storage/db/songs";
import { STORE_SONGS } from "../storage/types";
import { getVideoDB, closeVideoDB, STORE_VIDEOS } from "../../../video/services/storage/db/init";
import { addLocalVideo, getLocalVideoById } from "../../../video/services/storage/db/videos";
import { STORE_ANALYTICS_EVENTS, type AnalyticsEvent } from "../../../app/services/storage/types";
import { recordLocalPlay } from "./localPlayAnalytics";
import { queueAnalyticsEvent, startAnalyticsSync, stopAnalyticsSync } from "./analyticsQueue";

const source = {
  music: {
    blobMetadata: vi.fn(),
    recordPlay: vi.fn(),
    recordVideoPlay: vi.fn(),
  },
};
const local = {
  music: {
    hasBlobs: vi.fn(),
    blobMetadataByBlake3: vi.fn(),
    recordPlay: vi.fn(),
    recordVideoPlay: vi.fn(),
  },
};
let appDB: IDBPDatabase;

function play(
  type: "play_complete" | "video_play_complete",
  payload: Partial<AnalyticsEvent["payload"]> = {}
): AnalyticsEvent {
  return {
    id: crypto.randomUUID(),
    type,
    payload: {
      media_blob_id: "source-blob",
      song_id: "source-song",
      video_id: "source-video",
      blake3s: ["original-hash", "rendition-hash"],
      target_remote_id: "source",
      session_id: "source-session",
      event_data: { played_seconds: 91, duration_seconds: 100 },
      ...payload,
    },
    status: "pending",
    retry_count: 0,
    max_retries: 5,
    created_at: Date.now(),
  };
}

async function addSong(id: string, blake3: string | null) {
  const db = await initMusicDB();
  await db.put(STORE_SONGS, { id, blake3, play_count: 2 });
}

beforeEach(async () => {
  vi.resetAllMocks();
  closeMusicDB();
  closeVideoDB();
  indexedDB = new IDBFactory();
  state.charnel = false;
  state.localRemote.mockResolvedValue({ remote_id: "local" });
  state.getRemote.mockImplementation(async (remote_id: string) => ({ remote_id }));
  state.getClient.mockImplementation(async (remote: { remote_id?: string }) =>
    remote.remote_id === "local" ? local : source
  );
  source.music.blobMetadata.mockResolvedValue({ success: true, data: { blake3: "original-hash" } });
  for (const client of [local, source]) {
    client.music.recordPlay.mockResolvedValue({ success: true });
    client.music.recordVideoPlay.mockResolvedValue({ success: true });
  }
  local.music.hasBlobs.mockResolvedValue({ success: true, data: { entities: [] } });
  local.music.blobMetadataByBlake3.mockResolvedValue({
    success: true,
    data: { id: "local-blob" },
  });
  appDB = await openDB("analytics-test", 1, {
    upgrade(db) {
      db.createObjectStore(STORE_ANALYTICS_EVENTS, { keyPath: "id" });
    },
  });
  state.appDB.mockResolvedValue(appDB);
});

afterEach(() => {
  stopAnalyticsSync();
  appDB.close();
  closeMusicDB();
  closeVideoDB();
});

describe("local play analytics", () => {
  it("matches a queue-synced song by content, not its remote id", async () => {
    await addSong("local-song", "original-hash");
    await recordLocalPlay(play("play_complete"));
    expect((await getSongById("local-song"))?.play_count).toBe(3);
    expect(source.music.blobMetadata).not.toHaveBeenCalled();
  });

  it("does not lose counts when two plays are recorded concurrently", async () => {
    await addSong("local-song", "original-hash");
    await Promise.all([
      recordLocalPlay(play("play_complete")),
      recordLocalPlay(play("play_complete")),
    ]);
    expect((await getSongById("local-song"))?.play_count).toBe(4);
  });

  it("matches a queue-synced video rendition with a different local id", async () => {
    await addLocalVideo({
      id: "local-video", title: "video", blake3: "rendition-hash",
      opfs_path: "video.mp4", file_name: "video.mp4", file_size: 100, mime_type: "video/mp4",
    });
    await recordLocalPlay(play("video_play_complete"));
    expect((await getLocalVideoById("local-video"))?.play_count).toBe(1);
  });

  it("does not create media or match an unrelated row with the source's id", async () => {
    await addSong("source-song", "different-content");
    await recordLocalPlay(play("play_complete"));
    await recordLocalPlay(play("video_play_complete"));
    expect((await getSongById("source-song"))?.play_count).toBe(2);
    expect(await (await initMusicDB()).count(STORE_SONGS)).toBe(1);
    expect(await (await getVideoDB()).count(STORE_VIDEOS)).toBe(0);
  });

  it("resolves radio events' blob ids before matching local content", async () => {
    await addSong("local-song", "original-hash");
    await recordLocalPlay(play("play_complete", { blake3s: undefined }));
    expect(source.music.blobMetadata).toHaveBeenCalledWith({ id: "source-blob" });
    expect((await getSongById("local-song"))?.play_count).toBe(3);
  });

  it.each(["play_complete", "video_play_complete"] as const)(
    "records %s in local grimoire without source sessions, stations, or feed events",
    async (type) => {
      state.charnel = true;
      local.music.hasBlobs.mockResolvedValue({
        success: true,
        data: {
          entities: [
            { blake3: "unrequested-hash", song_id: "wrong-song", video_id: "wrong-video" },
            { blake3: "rendition-hash", song_id: "local-song", video_id: "local-video" },
          ],
        },
      });
      const event = play(type, {
        event_data: { played_seconds: 91, duration_seconds: 100, radio_station_id: "source-station" },
      });
      await recordLocalPlay(event);
      expect(local.music.hasBlobs).toHaveBeenCalledWith({
        blake3s: ["original-hash", "rendition-hash"],
      });
      expect(local.music.blobMetadataByBlake3).toHaveBeenCalledWith({ blake3: "rendition-hash" });
      const record = type === "play_complete" ? local.music.recordPlay : local.music.recordVideoPlay;
      expect(record).toHaveBeenCalledWith({
        media_blob_id: "local-blob",
        ...(type === "play_complete" ? { song_id: "local-song" } : { video_id: "local-video" }),
        session_id: null,
        event_data: { played_seconds: 91, duration_seconds: 100, skip_feed_events: true },
      });
      expect(event.payload.event_data).not.toHaveProperty("skip_feed_events");
      expect(event.payload.event_data?.radio_station_id).toBe("source-station");
    }
  );

  it("skips absent local grimoire media and does not mirror an already-local target", async () => {
    state.charnel = true;
    await recordLocalPlay(play("video_play_complete"));
    expect(local.music.recordVideoPlay).not.toHaveBeenCalled();
    local.music.hasBlobs.mockClear();
    await recordLocalPlay(play("play_complete", { target_remote_id: "local" }));
    expect(local.music.hasBlobs).not.toHaveBeenCalled();
    expect(local.music.recordPlay).not.toHaveBeenCalled();
  });

  it("counts local-only video plays by local identity, excluding deleted rows", async () => {
    const video = await addLocalVideo({
      id: "local-video", title: "video", opfs_path: "video.mp4",
      file_name: "video.mp4", file_size: 100, mime_type: "video/mp4",
    });
    const event = play("video_play_complete", {
      target_remote_id: undefined, video_id: video.id, blake3s: [],
    });
    await recordLocalPlay(event);
    expect((await getLocalVideoById(video.id))?.play_count).toBe(1);
    await (await getVideoDB()).put(STORE_VIDEOS, { ...video, deleted_at: 1 });
    await recordLocalPlay(event);
    expect((await (await getVideoDB()).get(STORE_VIDEOS, video.id)).play_count).toBeUndefined();
  });

  it("rejects unqualified plays before changing local counts", async () => {
    await addSong("local-song", "original-hash");
    await expect(recordLocalPlay(play("play_complete", {
      event_data: { played_seconds: 90, duration_seconds: 100 },
    }))).rejects.toThrow("more than 90%");
    expect((await getSongById("local-song"))?.play_count).toBe(2);
  });

  it("keeps remote delivery and retries while recording the local play only once", async () => {
    await addSong("local-song", "original-hash");
    source.music.recordPlay.mockResolvedValueOnce({ success: false, error: { message: "offline" } });
    const event = play("play_complete");
    await queueAnalyticsEvent(event.type, event.payload);
    await vi.waitFor(async () => {
      expect((await appDB.getAll(STORE_ANALYTICS_EVENTS))[0].status).toBe("failed");
      expect((await getSongById("local-song"))?.play_count).toBe(3);
    });
    startAnalyticsSync();
    await vi.waitFor(async () => {
      expect((await appDB.getAll(STORE_ANALYTICS_EVENTS))[0].status).toBe("sent");
    });
    expect(source.music.recordPlay).toHaveBeenCalledTimes(2);
    expect(source.music.recordPlay).toHaveBeenLastCalledWith({
      media_blob_id: "source-blob", song_id: "source-song", session_id: "source-session",
      event_data: { played_seconds: 91, duration_seconds: 100 },
    });
    expect((await getSongById("local-song"))?.play_count).toBe(3);
  });

  it("reports a local failure without preventing the remote play", async () => {
    state.charnel = true;
    local.music.hasBlobs.mockResolvedValue({ success: false, error: { message: "local unavailable" } });
    const event = play("video_play_complete");
    await queueAnalyticsEvent(event.type, event.payload);
    await vi.waitFor(async () => {
      expect((await appDB.getAll(STORE_ANALYTICS_EVENTS))[0].status).toBe("sent");
      expect(state.warn).toHaveBeenCalledWith(
        "analytics", "failed to record play in local library:", expect.any(Error)
      );
    });
    expect(source.music.recordVideoPlay).toHaveBeenCalledTimes(1);
  });

  it("keeps ordinary local grimoire playback on the primary feed-producing request", async () => {
    state.charnel = true;
    const event = play("video_play_complete", {
      target_remote_id: "local", video_id: "local-video", session_id: "local-session",
    });
    await queueAnalyticsEvent(event.type, event.payload);
    await vi.waitFor(async () => {
      expect((await appDB.getAll(STORE_ANALYTICS_EVENTS))[0].status).toBe("sent");
    });
    expect(local.music.hasBlobs).not.toHaveBeenCalled();
    expect(local.music.recordVideoPlay).toHaveBeenCalledExactlyOnceWith({
      media_blob_id: "source-blob", video_id: "local-video", session_id: "local-session",
      event_data: { played_seconds: 91, duration_seconds: 100 },
    });
  });

  it("does not repeat the mirrored grimoire video play when remote delivery retries", async () => {
    state.charnel = true;
    local.music.hasBlobs.mockResolvedValue({
      success: true,
      data: { entities: [{ blake3: "rendition-hash", video_id: "local-video" }] },
    });
    source.music.recordVideoPlay.mockResolvedValueOnce({
      success: false, error: { message: "offline" },
    });
    const event = play("video_play_complete");
    await queueAnalyticsEvent(event.type, event.payload);
    await vi.waitFor(async () => {
      expect((await appDB.getAll(STORE_ANALYTICS_EVENTS))[0].status).toBe("failed");
      expect(local.music.recordVideoPlay).toHaveBeenCalledTimes(1);
    });
    startAnalyticsSync();
    await vi.waitFor(async () => {
      expect((await appDB.getAll(STORE_ANALYTICS_EVENTS))[0].status).toBe("sent");
    });
    expect(source.music.recordVideoPlay).toHaveBeenCalledTimes(2);
    expect(local.music.recordVideoPlay).toHaveBeenCalledTimes(1);
    expect(local.music.recordVideoPlay).toHaveBeenCalledWith(expect.objectContaining({
      event_data: { played_seconds: 91, duration_seconds: 100, skip_feed_events: true },
    }));
  });
});
