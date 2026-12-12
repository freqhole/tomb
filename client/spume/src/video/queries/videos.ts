// tanstack query hooks for browsing/playing videos — mirrors
// music/queries/songs.ts's useAlbumsQuery/useAlbumQuery shape.
import {
  createInfiniteQuery,
  createMutation,
  createQuery,
  useQueryClient,
} from "@tanstack/solid-query";
import { getVideoDataSource } from "../data";
import type { VideoQueryParams } from "../data/types";
import type { TagFilter } from "../../components/forms/TagFilterPicker";
import { videoQueryKeys } from "./queryKeys";
import { invalidateOfflineMediaQueries } from "../../music/queries/cacheUpdates";
import { getCurrentRemote } from "../../music/data";
import { getClientForRemote } from "../../app/api/client";
import type { MediaFilters } from "../../utils/mediaFilters";

interface UseVideosQueryOptions {
  mediaFilters?: () => MediaFilters;
  groupCollections?: () => boolean;
  hideOffline?: () => boolean;
  search?: () => string | undefined;
  tagFilters?: () => TagFilter[];
  sortField?: () => VideoQueryParams["sort_by"];
  sortDirection?: () => VideoQueryParams["sort_direction"];
  contentTypes?: () => string[] | undefined;
  pageSize?: number;
}

export function useVideosQuery(options?: UseVideosQueryOptions) {
  const pageSize = options?.pageSize || 100;
  const search = options?.search;
  const tagFilters = options?.tagFilters;
  const sortField = options?.sortField || (() => "added_at" as const);
  const sortDirection = options?.sortDirection || (() => "desc" as const);
  const contentTypes = options?.contentTypes;

  return createInfiniteQuery(() => ({
    queryKey: [
      ...videoQueryKeys.videos.list(
        search?.(),
        tagFilters?.(),
        sortField(),
        sortDirection(),
        undefined,
        undefined,
        contentTypes?.()
      ),
      options?.hideOffline?.() ?? false,
      options?.groupCollections?.() ?? false,
      options?.mediaFilters?.() ?? {},
    ],
    queryFn: async ({ pageParam }: { pageParam: number }) => {
      const dataSource = getVideoDataSource();
      const currentTagFilters = tagFilters?.();
      const includeTags = currentTagFilters?.filter((f) => f.mode === "include").map((f) => f.tag);
      const excludeTags = currentTagFilters?.filter((f) => f.mode === "exclude").map((f) => f.tag);
      const currentContentTypes = contentTypes?.();
      return dataSource.getVideos({
        ...options?.mediaFilters?.(),
        group_collections: options?.groupCollections?.() ?? false,
        hide_offline: options?.hideOffline?.(),
        offset: pageParam,
        limit: pageSize,
        search: search?.(),
        sort_by: sortField(),
        sort_direction: sortDirection(),
        include_tags: includeTags && includeTags.length > 0 ? includeTags : undefined,
        exclude_tags: excludeTags && excludeTags.length > 0 ? excludeTags : undefined,
        content_types: currentContentTypes,
      });
    },
    getNextPageParam: (lastPage, allPages) => {
      if (!lastPage.has_more) return undefined;
      return allPages.reduce((sum, page) => sum + page.items.length, 0);
    },
    initialPageParam: 0,
    placeholderData: (previousData) => previousData,
    staleTime: 5 * 60 * 1000,
    gcTime: 10 * 60 * 1000,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
  }));
}

export function useVideoQuery(videoId: () => string | undefined) {
  return createQuery(() => ({
    queryKey: videoQueryKeys.videos.detail(videoId() || ""),
    queryFn: async () => {
      const id = videoId();
      if (!id) return null;
      const dataSource = getVideoDataSource();
      return dataSource.getVideoById(id);
    },
    enabled: !!videoId(),
    staleTime: 5 * 60 * 1000,
    gcTime: 10 * 60 * 1000,
  }));
}

export function useVideoWithMetadataQuery(videoId: () => string | undefined) {
  return createQuery(() => ({
    queryKey: [...videoQueryKeys.videos.detail(videoId() || ""), "with-metadata"],
    queryFn: async () => {
      const id = videoId();
      if (!id) return null;
      const dataSource = getVideoDataSource();
      if (!dataSource.getVideoWithMetadata) return null;
      return dataSource.getVideoWithMetadata(id);
    },
    enabled: !!videoId(),
    staleTime: 5 * 60 * 1000,
    gcTime: 10 * 60 * 1000,
  }));
}

/** a movie's "extras" (see `Video::parent_video_id`) - grimoire-only for
 * now (no remote selected / local-only mode returns an empty list rather
 * than erroring, mirroring other remote-only lookups in this file). */
export function useVideoExtrasQuery(parentVideoId: () => string | undefined) {
  return createQuery(() => ({
    queryKey: videoQueryKeys.videos.extras(parentVideoId() || ""),
    queryFn: async () => {
      const id = parentVideoId();
      if (!id) return [];
      const remote = getCurrentRemote();
      if (!remote) return [];
      const client = await getClientForRemote(remote);
      const result = await client.video.listVideoExtras({ parent_video_id: id });
      return result.success ? result.data : [];
    },
    enabled: !!parentVideoId(),
    staleTime: 5 * 60 * 1000,
    gcTime: 10 * 60 * 1000,
  }));
}

/** music_video/karaoke videos linked to an album (empty in local mode). */
export function useVideosByAlbumQuery(albumId: () => string | undefined) {
  return createQuery(() => ({
    queryKey: videoQueryKeys.videos.byAlbum(albumId() || ""),
    queryFn: async () => {
      const id = albumId();
      if (!id) return [];
      return getVideoDataSource().listVideosByAlbum(id);
    },
    enabled: !!albumId(),
    staleTime: 5 * 60 * 1000,
    gcTime: 10 * 60 * 1000,
  }));
}

/** music_video/karaoke videos linked to an artist (empty in local mode). */
export function useVideosByArtistQuery(artistId: () => string | undefined) {
  return createQuery(() => ({
    queryKey: videoQueryKeys.videos.byArtist(artistId() || ""),
    queryFn: async () => {
      const id = artistId();
      if (!id) return [];
      return getVideoDataSource().listVideosByArtist(id);
    },
    enabled: !!artistId(),
    staleTime: 5 * 60 * 1000,
    gcTime: 10 * 60 * 1000,
  }));
}

export interface UpdateVideoMutationParams {
  video_id: string;
  title?: string;
  description?: string | null;
  episode_number?: number | null;
  release_date?: string | null;
  series_id?: string | null;
  season_id?: string | null;
  content_type?: string;
  /** see `Video::parent_video_id` - groups this video as an "extra" under
   * a movie. */
  parent_video_id?: string | null;
  /** force series_id (and season_id) to NULL - passing series_id: null
   * alone is NOT enough on the remote data source (COALESCE-on-write
   * can't tell "no change" from "clear"). ignored by the local data
   * source, which always applies null fields as-is. */
  clear_series_id?: boolean;
  /** force season_id to NULL. */
  clear_season_id?: boolean;
  /** force parent_video_id to NULL. */
  clear_parent_video_id?: boolean;
  /** music_video/karaoke only - an existing artist id, or `artist_name` to
   * find-or-create one by name server-side. */
  artist_id?: string | null;
  artist_name?: string | null;
  /** an existing album id, or `album_title` to find-or-create one under the
   * artist. neither -> the artist's default album ("music videos"/"karaoke
   * videos"). */
  album_id?: string | null;
  album_title?: string | null;
  /** detach from artist (and album) / from album only. */
  clear_artist_id?: boolean;
  clear_album_id?: boolean;
}

export function useUpdateVideoMutation() {
  const queryClient = useQueryClient();

  return createMutation(() => ({
    mutationFn: async (params: UpdateVideoMutationParams) => {
      const dataSource = getVideoDataSource();
      if (!dataSource.updateVideo) {
        throw new Error("current data source does not support updating videos");
      }
      await dataSource.updateVideo(params);
    },
    onSuccess: (_result, params) => {
      queryClient.invalidateQueries({ queryKey: videoQueryKeys.series.all(), refetchType: "all" });
      queryClient.invalidateQueries({ queryKey: videoQueryKeys.videos.all() });
      queryClient.invalidateQueries({
        queryKey: videoQueryKeys.videos.detail(params.video_id),
      });
      return invalidateOfflineMediaQueries(queryClient, videoQueryKeys.videos.all()[1]);
    },
  }));
}

export function useDeleteVideoMutation() {
  const queryClient = useQueryClient();

  return createMutation(() => ({
    mutationFn: async (videoId: string) => {
      const dataSource = getVideoDataSource();
      if (!dataSource.deleteVideo) {
        throw new Error("current data source does not support deleting videos");
      }
      await dataSource.deleteVideo(videoId);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: videoQueryKeys.series.all(), refetchType: "all" });
      queryClient.invalidateQueries({ queryKey: videoQueryKeys.videos.all() });
      return invalidateOfflineMediaQueries(queryClient, videoQueryKeys.videos.all()[1]);
    },
  }));
}
