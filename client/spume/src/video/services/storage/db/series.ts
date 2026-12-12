// local read/write helpers for video series
import { getVideoDB, STORE_VIDEO_SERIES, STORE_VIDEO_SEASONS, STORE_VIDEOS } from "./init";
import { singleFlight } from "../../../../utils/singleFlight";
import type {
  PaginatedVideoSeries,
  VideoSeason,
  VideoSeries,
  VideoSummary,
} from "../../../data/types";
import type { ImageMetadata } from "../../../../music/services/storage/types";

// local-only extension of the generated VideoSeries type — the server
// schema has no `images` field (series posters are just the denormalized
// poster_blob_id column server-side), but local/no-remote storage needs
// somewhere to keep the entity_imagez-equivalent gallery the edit modal
// reads/writes via VideoDataSource.getEntityImages.
export interface LocalVideoSeriesRow extends VideoSeries {
  images?: ImageMetadata[];
}

export async function getLocalVideoSeriesById(id: string): Promise<LocalVideoSeriesRow | null> {
  const db = await getVideoDB();
  const series = await db.get(STORE_VIDEO_SERIES, id);
  return series ? { ...series, is_offline: false } : null;
}

export async function findLocalVideoSeriesByTitle(title: string): Promise<VideoSeries | undefined> {
  const db = await getVideoDB();
  const index = db.transaction(STORE_VIDEO_SERIES).store.index("by_title");
  const series = await index.get(title);
  return series ? { ...series, is_offline: false } : undefined;
}

export async function createLocalVideoSeries(input: {
  title: string;
  description?: string | null;
}): Promise<VideoSeries> {
  const db = await getVideoDB();
  const now = Date.now();
  const series: LocalVideoSeriesRow = {
    is_offline: false,
    id: crypto.randomUUID(),
    title: input.title,
    description: input.description ?? null,
    poster_blob_id: null,
    created_at: now,
    updated_at: now,
    deleted_at: null,
    created_by: null,
    updated_by: null,
    deleted_by: null,
    images: [],
  };
  await db.put(STORE_VIDEO_SERIES, series);
  return series;
}

export async function getOrCreateLocalVideoSeries(title: string): Promise<VideoSeries> {
  return singleFlight(`video-series:${title}`, async () => {
    const existing = await findLocalVideoSeriesByTitle(title);
    if (existing) return existing;
    return createLocalVideoSeries({ title });
  });
}

export async function updateLocalVideoSeries(
  seriesId: string,
  updates: {
    title?: string;
    description?: string | null;
    poster_blob_id?: string | null;
    images?: ImageMetadata[];
  }
): Promise<void> {
  const db = await getVideoDB();
  const existing = (await db.get(STORE_VIDEO_SERIES, seriesId)) as LocalVideoSeriesRow | undefined;
  if (!existing) {
    throw new Error(`video series not found: ${seriesId}`);
  }
  const updated: LocalVideoSeriesRow = {
    ...existing,
    ...updates,
    is_offline: false,
    updated_at: Date.now(),
  };
  await db.put(STORE_VIDEO_SERIES, updated);
}

/** hard-delete a series row from local storage - caller is responsible
 *  for deleting/reassigning any seasons/videos that reference it first
 *  (mirrors grimoire's `delete_video_series`, which cascades the same
 *  way server-side; see `LocalVideoDataSource.deleteVideoSeries`). */
export async function deleteLocalVideoSeries(seriesId: string): Promise<void> {
  const db = await getVideoDB();
  await db.delete(STORE_VIDEO_SERIES, seriesId);
}

export async function getLocalVideoSeriesList(params?: {
  offset?: number;
  limit?: number;
  search?: string;
}): Promise<PaginatedVideoSeries> {
  const limit = params?.limit ?? 50;
  const offset = params?.offset ?? 0;

  const db = await getVideoDB();
  let items = (await db.getAll(STORE_VIDEO_SERIES)) as LocalVideoSeriesRow[];

  if (params?.search) {
    const searchLower = params.search.toLowerCase();
    items = items.filter((series) => series.title?.toLowerCase().includes(searchLower));
  }

  const total_count = items.length;
  const paged = items.slice(offset, offset + limit);
  const counts = new Map(paged.map((series) => [series.id, { season_count: 0, episode_count: 0 }]));
  if (paged.length > 0) {
    const transaction = db.transaction([STORE_VIDEO_SEASONS, STORE_VIDEOS], "readonly");
    const [seasons, videos]: [VideoSeason[], VideoSummary[]] = await Promise.all([
      transaction.objectStore(STORE_VIDEO_SEASONS).getAll(),
      transaction.objectStore(STORE_VIDEOS).getAll(),
    ]);
    for (const season of seasons) {
      const count = counts.get(season.series_id);
      if (count && season.deleted_at == null) count.season_count++;
    }
    for (const video of videos) {
      if (video.series_id == null) continue;
      const count = counts.get(video.series_id);
      if (count && video.deleted_at == null) count.episode_count++;
    }
  }

  return {
    items: paged.map((series) => ({ ...series, ...counts.get(series.id), is_offline: false })),
    total_count,
    has_more: offset + limit < total_count,
    offset,
  };
}
