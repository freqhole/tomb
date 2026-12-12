// data source abstractions for the video domain
// mirrors music/data/types.ts's MusicDataSource shape, simplified

import type {
  Video,
  VideoSeries as ApiVideoSeries,
  VideoSeason as ApiVideoSeason,
  VideoWithMetadata,
} from "@freqhole/api-client";
import type { QueuedVideo } from "../../app/services/storage/mediaItem";
import type { ImageMetadata } from "../../music/services/storage/types";
import type { MediaFilters } from "../../utils/mediaFilters";
import type { VideoSortField } from "../utils/videoSort";

// entity types the generic entity_imagez-backed image routes accept for
// the video domain (mirrors grimoire's video::crud::entity_imagez::VideoEntityType)
export type VideoImageEntityType = "video" | "video_series" | "video_season";

export type { Video, VideoWithMetadata };

/** series/season augmented with the remote they came from - lets
 * MediaImage resolve `poster_blob_id` via remoteBlobId + remoteServerId
 * for charnel (tauri)/P2P-managed remotes, which the OPFS-only `blobId`
 * path can't reach. local (browser) storage series/seasons DO also set
 * `poster_blob_id` (see localSource.ts's uploadImage, which mirrors it
 * onto the row after adding an entity image) - it just holds a local
 * reliquary blob id there instead, so callers should pass it as BOTH
 * `blobId` and `remoteBlobId` and let MediaImage's local-then-remote
 * resolution pick whichever one actually matches. */
export type VideoSeries = ApiVideoSeries & { remote_server_id?: string | null };
export type VideoSeason = ApiVideoSeason & { remote_server_id?: string | null };

/** a browsable video row — local or remote, with the same local-storage
 * bookkeeping fields a queued video carries (minus queue-only fields).
 * adds `added_at` (unix seconds — mirrors `Song.added_at`'s "when this
 * entered the local library" convention, used for sorting/display);
 * local videos have no server blob so `media_blob_id` is `""` rather
 * than absent, keeping the field's type identical to `QueuedVideo`'s
 * (required `string`, per the generated `Video` schema) so a
 * `VideoSummary` can be spread directly into a `QueuedVideo`. */
export type VideoSummary = Omit<QueuedVideo, "queue_entry_id"> & {
  added_at: number;
};

export interface PaginatedVideos {
  items: VideoSummary[];
  total_count: number;
  has_more: boolean;
  offset: number;
}

export interface PaginatedVideoSeries {
  items: VideoSeries[];
  total_count: number;
  has_more: boolean;
  offset: number;
}

export interface VideoQueryParams extends MediaFilters {
  group_collections?: boolean;
  offline_only?: boolean;
  hide_offline?: boolean;
  offset?: number;
  limit?: number;
  search?: string;
  sort_by?: VideoSortField;
  sort_direction?: "asc" | "desc";
  series_id?: string;
  season_id?: string;
  unassigned?: boolean;
  include_tags?: string[];
  exclude_tags?: string[];
  content_types?: string[];
}

export interface VideoDataSource {
  getVideos(params?: VideoQueryParams): Promise<PaginatedVideos>;
  getVideoById(id: string): Promise<VideoSummary | null>;
  getVideoWithMetadata?(id: string): Promise<VideoWithMetadata | null>;
  getVideoSeriesList(params?: {
    offline_only?: boolean;
    hide_offline?: boolean;
    offset?: number;
    limit?: number;
    search?: string;
  }): Promise<PaginatedVideoSeries>;
  getVideoSeriesById(id: string): Promise<VideoSeries | null>;
  getVideoSeasons(seriesId: string): Promise<VideoSeason[]>;
  /** every non-deleted season in the library, across every series - one
   *  call instead of one `getVideoSeasons` per series. used by graph viz
   *  to build the season tier (see docs/graph-viz-video-domain-plan.md
   *  phase 5a). */
  getAllVideoSeasons(): Promise<VideoSeason[]>;
  getVideosBySeason(seasonId: string): Promise<VideoSummary[]>;
  getVideosBySeries(seriesId: string): Promise<VideoSummary[]>;
  /** videos (music_video/karaoke) linked to an album. */
  listVideosByAlbum(albumId: string): Promise<VideoSummary[]>;
  /** music_video/karaoke videos linked to an artist. */
  listVideosByArtist(artistId: string): Promise<VideoSummary[]>;
  /** full series detail in one call: the series, every season (each with
   * its videos), and any videos attached directly to the series with no
   * season (mirrors grimoire's `get_series_detail` — this is the piece
   * `useVideoSeriesDetailQuery` was missing, which silently dropped any
   * season-less video from the series detail view). */
  getVideoSeriesDetail(id: string): Promise<{
    series: VideoSeries;
    seasons: (VideoSeason & { videos: VideoSummary[] })[];
    unassignedVideos: VideoSummary[];
  } | null>;

  // mutations (optional - not all sources support all mutations)
  updateVideo?(params: {
    video_id: string;
    title?: string;
    description?: string | null;
    episode_number?: number | null;
    release_date?: string | null;
    series_id?: string | null;
    season_id?: string | null;
    content_type?: string;
    parent_video_id?: string | null;
    clear_series_id?: boolean;
    clear_season_id?: boolean;
    clear_parent_video_id?: boolean;
    /** music_video/karaoke only: an existing artist id, or `artist_name` to
     * find-or-create one by name (case-insensitive) server-side. */
    artist_id?: string | null;
    artist_name?: string | null;
    /** an existing album id, or `album_title` to find-or-create one under
     * the artist. neither -> the artist's default "music videos"/"karaoke
     * videos" album. */
    album_id?: string | null;
    album_title?: string | null;
    /** detach from artist (and album) / from album only. */
    clear_artist_id?: boolean;
    clear_album_id?: boolean;
  }): Promise<void>;
  deleteVideo?(videoId: string): Promise<void>;
  createVideoSeries?(params: { title: string; description?: string | null }): Promise<VideoSeries>;
  updateVideoSeries?(params: {
    series_id: string;
    title?: string;
    description?: string | null;
    poster_blob_id?: string | null;
  }): Promise<void>;
  deleteVideoSeries?(seriesId: string): Promise<void>;
  createVideoSeason?(params: {
    series_id: string;
    season_number: number;
    title?: string | null;
    description?: string | null;
  }): Promise<VideoSeason>;
  updateVideoSeason?(params: {
    season_id: string;
    season_number?: number;
    title?: string | null;
    description?: string | null;
    poster_blob_id?: string | null;
  }): Promise<void>;
  /** merge every video in `source_season_id` into `target_season_id`
   *  (both must belong to the same series), then clean up the now-empty
   *  source season. used by the season-title autocomplete in
   *  `EditVideoSeriesModal.tsx` - picking an EXISTING season's name for
   *  a different season means "merge into that one", not "rename". */
  mergeVideoSeason?(params: { source_season_id: string; target_season_id: string }): Promise<void>;

  // image operations — generic entity_imagez routes (mirrors
  // music/data/types.ts's MusicDataSource image methods)
  uploadImage?(params: {
    file?: File;
    filePath?: string;
    entityType: VideoImageEntityType;
    entityId: string;
    isPrimary?: boolean;
  }): Promise<{ blob_id: string; job_id: string }>;

  getEntityImages?(params: {
    entityType: VideoImageEntityType;
    entityId: string;
  }): Promise<ImageMetadata[]>;

  removeImage?(params: {
    entityType: VideoImageEntityType;
    entityId: string;
    blobId: string;
  }): Promise<void>;

  setPrimaryImage?(params: {
    entityType: VideoImageEntityType;
    entityId: string;
    blobId: string;
  }): Promise<void>;

  // tag operations — generic entity_tagz routes (mirrors the image
  // methods above; bulk-first shape so a single-entity context-menu
  // action is just a 1-element entityIds array, same as a bulk-edit
  // action bar call).
  getTags?(): Promise<{ tag_id: string; name: string; created_at: number }[]>;

  getEntitiesTags?(params: {
    entityType: VideoImageEntityType;
    entityIds: string[];
  }): Promise<{ tag_id: string; tag_name: string; tag_created_at: number; count: number }[]>;

  addEntitiesTags?(params: {
    entityType: VideoImageEntityType;
    entityIds: string[];
    tagNames: string[];
  }): Promise<void>;

  removeEntitiesTags?(params: {
    entityType: VideoImageEntityType;
    entityIds: string[];
    tagIds: string[];
  }): Promise<void>;
}
