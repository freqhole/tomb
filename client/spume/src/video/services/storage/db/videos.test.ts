// regression tests for the video domain's blake3 identity handling -
// companion to music's songIdentityKey/getSongBySha256 tests. videos
// never had a sha256 field; `blake3` is nullable and defaults to `null`
// (not `""`), which is what keeps the video domain from ever hitting the
// exact "every unhashed row collides" bug class songs had - these tests
// lock that assumption in so it doesn't quietly regress if the field's
// default ever changes.

import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeVideoDB, getVideoDB, STORE_VIDEOS, STORE_VIDEO_SEASONS } from "./init";
import { addLocalVideo, getLocalVideoById, getLocalVideos, getVideoByBlake3 } from "./videos";
import { createLocalVideoSeries, getLocalVideoSeriesList } from "./series";

function newVideoInput(overrides: Partial<Parameters<typeof addLocalVideo>[0]> = {}) {
  return {
    id: crypto.randomUUID(),
    title: "test video",
    opfs_path: "video/test.mp4",
    file_name: "test.mp4",
    file_size: 1234,
    mime_type: "video/mp4",
    blake3: null,
    ...overrides,
  };
}

describe("video blake3 identity", () => {
  beforeEach(() => {
    closeVideoDB();
    indexedDB = new IDBFactory();
  });

  afterEach(() => {
    closeVideoDB();
  });

  it('getVideoByBlake3("") never returns an arbitrary row', async () => {
    await addLocalVideo(newVideoInput({ blake3: "a".repeat(64) }));
    await addLocalVideo(newVideoInput({ blake3: null }));

    await expect(getVideoByBlake3("")).resolves.toBeUndefined();
  });

  it("returns series tile counts without including deleted children or dropping unassigned episodes", async () => {
    const series = await createLocalVideoSeries({ title: "series" });
    const empty = await createLocalVideoSeries({ title: "empty" });
    const db = await getVideoDB();
    for (const [id, number, deletedAt] of [
      ["season-1", 1, null],
      ["season-0", 0, null],
      ["season-x", 2, 1],
    ] as const) {
      await db.put(STORE_VIDEO_SEASONS, {
        id,
        series_id: series.id,
        season_number: number,
        deleted_at: deletedAt,
      });
    }
    for (const title of ["first episode", "unassigned episode", "deleted episode"]) {
      const video = await addLocalVideo(
        newVideoInput({
          title,
          series_id: series.id,
          season_id: title === "first episode" ? "season-1" : null,
        })
      );
      if (title === "deleted episode") await db.put(STORE_VIDEOS, { ...video, deleted_at: 1 });
    }
    await addLocalVideo(newVideoInput({ title: "standalone video" }));
    const result = await getLocalVideoSeriesList();
    expect(result.items.find((item) => item.id === series.id)).toMatchObject({
      season_count: 2,
      episode_count: 2,
    });
    expect(result.items.find((item) => item.id === empty.id)).toMatchObject({
      season_count: 0,
      episode_count: 0,
    });
  });

  it("two locally-imported videos with no blake3 (null) coexist without colliding", async () => {
    const first = await addLocalVideo(newVideoInput({ title: "first", blake3: null }));
    const second = await addLocalVideo(newVideoInput({ title: "second", blake3: null }));

    expect(first.id).not.toBe(second.id);
    // neither is reachable by blake3 (both null - sparse index skips them),
    // each is still its own distinct row keyed by id.
    await expect(getVideoByBlake3("a".repeat(64))).resolves.toBeUndefined();
  });

  it("getVideoByBlake3 finds the right video when a real hash is set", async () => {
    const target = await addLocalVideo(newVideoInput({ blake3: "b".repeat(64) }));
    await addLocalVideo(newVideoInput({ blake3: null }));

    await expect(getVideoByBlake3("b".repeat(64))).resolves.toMatchObject({ id: target.id });
  });

  it.each(["legacy", "remote"] as const)(
    "local reads do not inherit %s source-host offline state",
    async (kind) => {
      const video = await addLocalVideo(newVideoInput({ blake3: "c".repeat(64) }));
      expect(video.is_offline).toBe(false);
      const stored = { ...video, is_offline: true };
      if (kind === "legacy") Reflect.deleteProperty(stored, "is_offline");
      const db = await getVideoDB();
      await db.put(STORE_VIDEOS, stored);
      await expect(getVideoByBlake3("c".repeat(64))).resolves.toMatchObject({ is_offline: false });
      await expect(getLocalVideoById(video.id)).resolves.toMatchObject({ is_offline: false });
      const result = await getLocalVideos();
      expect(result.items).toHaveLength(1);
      expect(result.items[0].is_offline).toBe(false);
    }
  );

  it("groups filtered collections before counting and paging, while default reads stay individual", async () => {
    const db = await getVideoDB();
    for (const [id, title, seriesId, albumId, contentType] of [
      ["episode-1", "first", "collection", null, "series"],
      ["episode-2", "second", "collection", null, "series"],
      ["music-1", "music first", null, "collection", "music_video"],
      ["karaoke-1", "karaoke first", null, "collection", "karaoke"],
      ["music-2", "music second", null, "other-album", "music_video"],
      ["movie", "standalone", null, null, "movie"],
      ["deleted", "music deleted", null, "collection", "music_video"],
    ] as const) {
      const row = await addLocalVideo(
        newVideoInput({
          id,
          title,
          series_id: seriesId,
          content_type: contentType,
        })
      );
      await db.put(STORE_VIDEOS, {
        ...row,
        album_id: albumId,
        deleted_at: id === "deleted" ? 1 : null,
      });
    }
    expect((await getLocalVideos()).total_count).toBe(6);
    const first = await getLocalVideos({ group_collections: true, limit: 2 });
    const second = await getLocalVideos({ group_collections: true, limit: 2, offset: 2 });
    expect(first.total_count).toBe(4);
    expect(first.items).toHaveLength(2);
    expect(first.has_more).toBe(true);
    expect(second.total_count).toBe(4);
    expect(second.items).toHaveLength(2);
    expect(second.has_more).toBe(false);
    expect(new Set([...first.items, ...second.items].map((item) => item.id)).size).toBe(4);
    const filtered = await getLocalVideos({
      group_collections: true,
      search: "music first",
      content_types: ["music_video"],
    });
    expect(filtered.total_count).toBe(1);
    expect(filtered.items[0].id).toBe("music-1");
  });
});
