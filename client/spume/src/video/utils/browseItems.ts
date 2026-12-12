import type { VideoSeries, VideoSummary } from "../data/types";

export type VideoBrowseItem =
  | { kind: "video"; video: VideoSummary }
  | { kind: "series"; seriesId: string; series?: VideoSeries }
  | { kind: "album"; albumId: string; video: VideoSummary };

export function videoCollectionKey(video: VideoSummary): string {
  const collection =
    (video.content_type === "music_video" || video.content_type === "karaoke") && video.album_id
      ? `album:${video.album_id}`
      : video.series_id
        ? `series:${video.series_id}`
        : `video:${video.id}`;
  return `${video.remote_server_id ?? ""}::${collection}`;
}

export function videoBrowseItems(
  videos: VideoSummary[],
  series?: VideoSeries[],
  groupCollections = series !== undefined
): VideoBrowseItem[] {
  const seriesById = new Map(
    series?.map((item) => [`${item.remote_server_id ?? ""}::${item.id}`, item])
  );
  const seen = new Set<string>();
  const items: VideoBrowseItem[] = [];
  for (const video of videos) {
    if (!groupCollections) {
      items.push({ kind: "video", video });
      continue;
    }
    const key = videoCollectionKey(video);
    if (seen.has(key)) continue;
    seen.add(key);
    if (
      (video.content_type === "music_video" || video.content_type === "karaoke") &&
      video.album_id
    ) {
      items.push({ kind: "album", albumId: video.album_id, video });
    } else if (video.series_id) {
      items.push({
        kind: "series",
        seriesId: video.series_id,
        series: seriesById.get(`${video.remote_server_id ?? ""}::${video.series_id}`),
      });
    } else {
      items.push({ kind: "video", video });
    }
  }
  return items;
}
