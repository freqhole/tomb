import { describe, expect, it } from "vitest";
import type { VideoSeries, VideoSummary } from "../data/types";
import { videoBrowseItems } from "./browseItems";

function video(id: string, seriesId?: string, remoteId = "remote"): VideoSummary {
  return {
    id,
    title: id,
    series_id: seriesId,
    content_type: seriesId ? "series" : "movie",
    media_blob_id: id,
    created_at: 0,
    updated_at: 0,
    added_at: 0,
    is_offline: false,
    source_type: "remote",
    remote_server_id: remoteId,
  };
}

const series: VideoSeries = {
  id: "series",
  title: "series title",
  created_at: 0,
  updated_at: 0,
  is_offline: false,
  remote_server_id: "remote",
};

describe("video browse items", () => {
  it("collapses episodes across loaded pages without reordering standalone videos", () => {
    const firstPage = [video("movie"), video("episode 1", "series"), video("clip")];
    const secondPage = [video("episode 2", "series"), video("another movie")];
    expect(videoBrowseItems([...firstPage, ...secondPage], [series])).toEqual([
      { kind: "video", video: firstPage[0] },
      { kind: "series", seriesId: "series", series },
      { kind: "video", video: firstPage[2] },
      { kind: "video", video: secondPage[1] },
    ]);
  });

  it("keeps one navigable series entry while its metadata is unavailable", () => {
    expect(
      videoBrowseItems([video("episode 1", "series"), video("episode 2", "series")], [])
    ).toEqual([{ kind: "series", seriesId: "series", series: undefined }]);
  });

  it("does not merge series from different remotes or collapse episode-specific grids", () => {
    const videos = [video("episode 1", "series"), video("episode 2", "series", "other remote")];
    expect(videoBrowseItems(videos, [series])).toHaveLength(2);
    expect(videoBrowseItems(videos)).toEqual(
      videos.map((item) => ({ kind: "video", video: item }))
    );
  });

  it("groups music and karaoke by album without merging artists' albums or series ids", () => {
    const music = { ...video("music"), content_type: "music_video", album_id: "series" };
    const karaoke = { ...video("karaoke"), content_type: "karaoke", album_id: "series" };
    const other = { ...video("other music"), content_type: "music_video", album_id: "other album" };
    const episode = video("episode", "series");
    expect(videoBrowseItems([music, karaoke, other, episode], [series])).toEqual([
      { kind: "album", albumId: "series", video: music },
      { kind: "album", albumId: "other album", video: other },
      { kind: "series", seriesId: "series", series },
    ]);
    expect(videoBrowseItems([music, karaoke, episode], [series], false)).toHaveLength(3);
    expect(videoBrowseItems([music, { ...karaoke, remote_server_id: "other" }], [])).toHaveLength(
      2
    );
  });
});
