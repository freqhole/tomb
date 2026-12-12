// remote video data source — queries a peer/server for video library data
// via app/api/client facade. mirrors music/data/remote/remoteSource.ts's
// error-handling shape, simplified.
import {
  getClientForRemote,
  isNetworkError,
  type ApiClient,
  type RemoteRef,
  type SafeParseResult,
} from "../../../app/api/client";
import { RemoteOfflineError } from "../../../music/data/remote/remoteSource";
import { getRemoteMediaUrl } from "../../../utils/urls";
import type { ImageMetadata } from "../../../music/services/storage/types";
import type {
  PaginatedVideoSeries,
  PaginatedVideos,
  Video,
  VideoDataSource,
  VideoImageEntityType,
  VideoQueryParams,
  VideoSeason,
  VideoSeries,
  VideoSummary,
} from "../types";

export class RemoteVideoDataSource implements VideoDataSource {
  private remote: RemoteRef;
  private remoteId: string;
  private client: ApiClient | null = null;

  constructor(remote: RemoteRef) {
    if (!remote.remote_id) {
      throw new Error("remote_id required for RemoteVideoDataSource");
    }
    this.remote = remote;
    this.remoteId = remote.remote_id;
  }

  private async getClient(): Promise<ApiClient> {
    if (!this.client) {
      this.client = await getClientForRemote(this.remote);
    }
    return this.client;
  }

  private get baseUrl(): string {
    return this.remote.base_url ?? "";
  }

  // Tauri-managed remotes don't run an HTTP server — blob access goes through IPC
  private getBlobHttpUrl(blobId: string): string | undefined {
    if (this.remote.is_charnel_managed) {
      return undefined;
    }
    return getRemoteMediaUrl(this.baseUrl, blobId);
  }

  // throws RemoteOfflineError on a network error, or an error carrying
  // the real server-provided message otherwise (mirrors music's
  // remoteSource.ts's `updateSong` error-surfacing pattern) — callers
  // rely on this for control flow; always throws.
  private failRequest(result: SafeParseResult<unknown>): never {
    if (isNetworkError(result)) {
      const remoteName = this.remote.name ?? this.remote.base_url ?? this.remoteId;
      throw new RemoteOfflineError(this.remoteId, remoteName);
    }
    if (result.success) {
      // unreachable in practice — failRequest is only ever called from
      // an `if (!result.success)` guard — but keeps this function total.
      throw new Error("video request failed");
    }
    const err = result.error;
    console.error("video request failed:", err);
    const message = err?.issues?.[0]?.message || err?.message || JSON.stringify(err);
    throw new Error(message || "video request failed");
  }

  private mapVideo(video: Video): VideoSummary {
    return {
      ...video,
      added_at: video.created_at,
      source_type: "remote",
      remote_server_id: this.remoteId,
      opfs_path: null,
      poster_opfs_path: null,
    };
  }

  private buildQueryVideosParams(params?: VideoQueryParams) {
    const filters: Record<string, unknown> = {};
    if (params?.hide_offline !== undefined) filters.hide_offline = params.hide_offline;
    if (params?.offline_only !== undefined) filters.offline_only = params.offline_only;
    if (params?.beloved !== undefined) filters.beloved = params.beloved;
    if (params?.top_rated !== undefined) filters.top_rated = params.top_rated;
    if (params?.include_tags && params.include_tags.length > 0) {
      filters.include_tags = params.include_tags;
    }
    if (params?.exclude_tags && params.exclude_tags.length > 0) {
      filters.exclude_tags = params.exclude_tags;
    }
    if (params?.content_types !== undefined) {
      filters.content_types = params.content_types;
    }
    return {
      group_collections: params?.group_collections ?? false,
      params: {
        q: params?.search ?? null,
        search_fields: null,
        filters,
        sort_by: params?.sort_by ?? null,
        sort_direction: params?.sort_direction ?? null,
        limit: params?.limit ?? null,
        offset: params?.offset ?? null,
        user_id: null,
        favorites_only: null,
        min_rating: null,
        mb_lookup_status: null,
        pending_review: null,
        caller_is_admin: null,
      },
      series_id: params?.series_id ?? null,
      season_id: params?.season_id ?? null,
      unassigned: params?.unassigned ?? false,
    };
  }

  async getVideos(params?: VideoQueryParams): Promise<PaginatedVideos> {
    const client = await this.getClient();
    const builtParams = this.buildQueryVideosParams(params);
    const result = await client.video.queryVideos(builtParams);
    if (!result.success) this.failRequest(result);

    return {
      items: result.data.items.map((v) => this.mapVideo(v)),
      total_count: result.data.total_count,
      has_more: result.data.has_more,
      offset: result.data.offset,
    };
  }

  async getVideoById(id: string): Promise<VideoSummary | null> {
    const client = await this.getClient();
    const result = await client.video.getVideo({ id });
    if (!result.success) return null;
    return this.mapVideo(result.data);
  }

  async getVideoWithMetadata(id: string) {
    const client = await this.getClient();
    const result = await client.video.getVideoWithMetadata({ id });
    if (!result.success) {
      // this used to silently return null - see FreqholeClient's new
      // [API] ...failed console.warn for the actual server error.
      console.warn("[remoteSource.getVideoWithMetadata] failed for", id, result.error);
      return null;
    }
    return result.data;
  }

  async getVideoSeriesList(params?: {
    offline_only?: boolean;
    hide_offline?: boolean;
    offset?: number;
    limit?: number;
    search?: string;
  }): Promise<PaginatedVideoSeries> {
    const client = await this.getClient();
    const result = await client.video.queryVideoSeries({
      q: params?.search ?? null,
      search_fields: null,
      filters: {
        hide_offline: params?.hide_offline ?? false,
        offline_only: params?.offline_only ?? false,
      },
      sort_by: null,
      sort_direction: null,
      limit: params?.limit ?? null,
      offset: params?.offset ?? null,
      user_id: null,
      favorites_only: null,
      min_rating: null,
      mb_lookup_status: null,
      pending_review: null,
      caller_is_admin: null,
    });
    if (!result.success) this.failRequest(result);

    return {
      items: result.data.items.map((s) => ({ ...s, remote_server_id: this.remoteId })),
      total_count: result.data.total_count,
      has_more: result.data.has_more,
      offset: result.data.offset,
    };
  }

  async getVideoSeriesById(id: string): Promise<VideoSeries | null> {
    const client = await this.getClient();
    const result = await client.video.getVideoSeries({ id });
    if (!result.success) return null;
    return { ...result.data, remote_server_id: this.remoteId };
  }

  async getVideoSeasons(seriesId: string): Promise<VideoSeason[]> {
    const client = await this.getClient();
    const result = await client.video.listVideoSeasons({ series_id: seriesId });
    if (!result.success) this.failRequest(result);
    return result.data.map((s) => ({ ...s, remote_server_id: this.remoteId }));
  }

  async getAllVideoSeasons(): Promise<VideoSeason[]> {
    const client = await this.getClient();
    const result = await client.video.listVideoSeasons({});
    if (!result.success) this.failRequest(result);
    return result.data.map((s) => ({ ...s, remote_server_id: this.remoteId }));
  }

  async getVideosBySeason(seasonId: string): Promise<VideoSummary[]> {
    const client = await this.getClient();
    const result = await client.video.listVideosBySeason({ season_id: seasonId });
    if (!result.success) this.failRequest(result);
    return result.data.map((v) => this.mapVideo(v));
  }

  async getVideosBySeries(seriesId: string): Promise<VideoSummary[]> {
    const client = await this.getClient();
    const result = await client.video.listVideosBySeries({ series_id: seriesId });
    if (!result.success) this.failRequest(result);
    return result.data.map((v) => this.mapVideo(v));
  }

  async listVideosByAlbum(albumId: string): Promise<VideoSummary[]> {
    const client = await this.getClient();
    const result = await client.video.listVideosByAlbum({ album_id: albumId });
    if (!result.success) this.failRequest(result);
    return result.data.map((v) => this.mapVideo(v));
  }

  async listVideosByArtist(artistId: string): Promise<VideoSummary[]> {
    const client = await this.getClient();
    const result = await client.video.listVideosByArtist({ artist_id: artistId });
    if (!result.success) this.failRequest(result);
    return result.data.map((v) => this.mapVideo(v));
  }

  async getVideoSeriesDetail(id: string) {
    const client = await this.getClient();
    const result = await client.video.getVideoSeriesDetail({ id });
    if (!result.success) return null;
    return {
      series: { ...result.data.series, remote_server_id: this.remoteId },
      seasons: result.data.seasons.map((s) => ({
        ...s.season,
        remote_server_id: this.remoteId,
        videos: s.videos.map((v) => this.mapVideo(v)),
      })),
      unassignedVideos: result.data.unassigned_videos.map((v) => this.mapVideo(v)),
    };
  }

  async updateVideo(params: {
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
  }): Promise<void> {
    const client = await this.getClient();
    const result = await client.video.updateVideos({
      video_ids: [params.video_id],
      title: params.title,
      description: params.description,
      episode_number: params.episode_number,
      release_date: params.release_date,
      series_id: params.series_id,
      season_id: params.season_id,
      content_type: params.content_type,
      parent_video_id: params.parent_video_id,
      clear_series_id: params.clear_series_id,
      clear_season_id: params.clear_season_id,
      clear_parent_video_id: params.clear_parent_video_id,
      artist_id: params.artist_id,
      artist_name: params.artist_name,
      album_id: params.album_id,
      album_title: params.album_title,
      clear_artist_id: params.clear_artist_id,
      clear_album_id: params.clear_album_id,
    });
    if (!result.success) this.failRequest(result);
    if (result.data.videos_failed.length > 0) {
      throw new Error(result.data.videos_failed[0]?.reason ?? "failed to update video");
    }
  }

  async deleteVideo(videoId: string): Promise<void> {
    const client = await this.getClient();
    const result = await client.video.deleteVideo({ id: videoId });
    if (!result.success) this.failRequest(result);
  }

  async createVideoSeries(params: {
    title: string;
    description?: string | null;
  }): Promise<VideoSeries> {
    const client = await this.getClient();
    const result = await client.video.createVideoSeries(params);
    if (!result.success) this.failRequest(result);
    return result.data;
  }

  async updateVideoSeries(params: {
    series_id: string;
    title?: string;
    description?: string | null;
    poster_blob_id?: string | null;
  }): Promise<void> {
    const client = await this.getClient();
    const result = await client.video.updateVideoSeries(params);
    if (!result.success) this.failRequest(result);
  }

  async deleteVideoSeries(seriesId: string): Promise<void> {
    const client = await this.getClient();
    const result = await client.video.deleteVideoSeries({ id: seriesId });
    if (!result.success) this.failRequest(result);
  }

  async createVideoSeason(params: {
    series_id: string;
    season_number: number;
    title?: string | null;
    description?: string | null;
  }): Promise<VideoSeason> {
    const client = await this.getClient();
    const result = await client.video.createVideoSeason({
      series_id: params.series_id,
      season_number: params.season_number,
      title: params.title ?? null,
      description: params.description ?? null,
      poster_blob_id: null,
    });
    if (!result.success) this.failRequest(result);
    return result.data;
  }

  async updateVideoSeason(params: {
    season_id: string;
    season_number?: number;
    title?: string | null;
    description?: string | null;
    poster_blob_id?: string | null;
  }): Promise<void> {
    const client = await this.getClient();
    const result = await client.video.updateVideoSeason(params);
    if (!result.success) this.failRequest(result);
  }

  async mergeVideoSeason(params: {
    source_season_id: string;
    target_season_id: string;
  }): Promise<void> {
    const client = await this.getClient();
    const result = await client.video.mergeVideoSeason(params);
    if (!result.success) this.failRequest(result);
  }

  // image operations — same generic entity_imagez routes albums use,
  // scoped to entity_type "video"/"video_series" (mirrors
  // music/data/remote/remoteSource.ts's image methods)
  async uploadImage(params: {
    file?: File;
    filePath?: string;
    entityType: VideoImageEntityType;
    entityId: string;
    isPrimary?: boolean;
  }): Promise<{ blob_id: string; job_id: string }> {
    const client = await this.getClient();
    const associateOpts = {
      associate: {
        entity_type: params.entityType,
        entity_id: params.entityId,
        is_primary: params.isPrimary ?? false,
      },
    };

    // path-based upload only works when the remote is charnel-managed
    // (same-machine IPC) — see music/data/remote/remoteSource.ts's
    // uploadImage for the full explanation of why a plain http/p2p
    // remote can't use filePath.
    const canUploadByPath = !!params.filePath && !!this.remote.is_charnel_managed;

    let result;
    if (canUploadByPath) {
      result = await client.upload.imageByPath(params.filePath!, associateOpts);
    } else if (params.file) {
      result = await client.upload.image(params.file, associateOpts);
    } else {
      throw new Error("either file or filePath must be provided");
    }

    if (!result.success) this.failRequest(result);
    return { blob_id: result.data.blob_id, job_id: result.data.job_id };
  }

  async getEntityImages(params: {
    entityType: VideoImageEntityType;
    entityId: string;
  }): Promise<ImageMetadata[]> {
    const client = await this.getClient();
    const result = await client.entities.getEntityImages({
      entity_type: params.entityType,
      entity_id: params.entityId,
    });
    if (!result.success) this.failRequest(result);
    return result.data.map((img) => ({
      remote_blob_id: img.blob_id,
      remote_url: this.getBlobHttpUrl(img.blob_id),
      remote_server_id: this.remoteId,
      is_primary: !!img.is_primary,
      blob_type: img.blob_type,
    }));
  }

  async removeImage(params: {
    entityType: VideoImageEntityType;
    entityId: string;
    blobId: string;
  }): Promise<void> {
    const client = await this.getClient();
    const result = await client.music.deleteImage({
      entity_type: params.entityType,
      entity_id: params.entityId,
      blob_id: params.blobId,
    });
    if (!result.success) this.failRequest(result);
  }

  async setPrimaryImage(params: {
    entityType: VideoImageEntityType;
    entityId: string;
    blobId: string;
  }): Promise<void> {
    const client = await this.getClient();
    const result = await client.music.setPrimaryImage({
      entity_type: params.entityType,
      entity_id: params.entityId,
      blob_id: params.blobId,
    });
    if (!result.success) this.failRequest(result);
  }

  // tag operations — video-scoped tag listing (only tags actually
  // applied to at least one video, not the whole shared tagz vocabulary -
  // reusing music's global list_tags here previously meant the video tag
  // filter picker showed every tag in the system, including ones never
  // applied to a video).
  async getTags(): Promise<{ tag_id: string; name: string; created_at: number }[]> {
    const client = await this.getClient();
    const result = await client.entities.listEntityTypeTags({ entity_type: "video" });
    if (!result.success) this.failRequest(result);
    return result.data.map((t) => ({
      tag_id: t.tag_id,
      name: t.tag_name,
      created_at: t.tag_created_at,
    }));
  }

  async getEntitiesTags(params: {
    entityType: VideoImageEntityType;
    entityIds: string[];
  }): Promise<{ tag_id: string; tag_name: string; tag_created_at: number; count: number }[]> {
    const client = await this.getClient();
    const result = await client.entities.getEntitiesTags({
      entity_type: params.entityType,
      entity_ids: params.entityIds,
    });
    if (!result.success) this.failRequest(result);
    return result.data;
  }

  async addEntitiesTags(params: {
    entityType: VideoImageEntityType;
    entityIds: string[];
    tagNames: string[];
  }): Promise<void> {
    const client = await this.getClient();
    const result = await client.entities.addEntitiesTags({
      entity_type: params.entityType,
      entity_ids: params.entityIds,
      tag_names: params.tagNames,
    });
    if (!result.success) this.failRequest(result);
  }

  async removeEntitiesTags(params: {
    entityType: VideoImageEntityType;
    entityIds: string[];
    tagIds: string[];
  }): Promise<void> {
    const client = await this.getClient();
    const result = await client.entities.removeEntitiesTags({
      entity_type: params.entityType,
      entity_ids: params.entityIds,
      tag_ids: params.tagIds,
    });
    if (!result.success) this.failRequest(result);
  }
}
