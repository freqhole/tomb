// query hooks for favorites with optimistic updates
import { createInfiniteQuery, createMutation, useQueryClient } from "@tanstack/solid-query";
import type { Accessor } from "solid-js";
import { updateSongInQueue } from "../../app/services/storage/db";
import { isCharnelMode } from "../../app/services/charnel";
import { toast } from "../../components/feedback/Toast";
import { debug, error as logError } from "../../utils/logger";
import { queryClient } from "../../queryClient";
import { getDataSource, getCurrentRemote } from "../data";
import { localDataSource } from "../data/local/localSource";
import { RemoteMusicDataSource } from "../data/remote/remoteSource";
import { findExistingSongByContentHash } from "../services/storage/db/songs";
import { getTauriManagedRemote } from "../../app/services/remotes/remoteManager";
import type { Remote } from "../../app/services/storage/schemas/remote";
import type { FavoriteTarget, ListFavoritesParams } from "../data/types";
import type { Song } from "../services/storage/types";
import {
  invalidateAlbumMediaFilterQueries,
  updateAlbumInCache,
  updateArtistInCache,
  updatePlaylistInCache,
  updateSongInCache,
} from "./cacheUpdates";
import { queryKeys } from "./queryKeys";

// re-export for convenience
export type { FavoriteTarget };

// infinite query hook for favorites list
interface UseFavoritesInfiniteQueryOptions {
  pageSize?: number;
  targetType?: Accessor<FavoriteTarget | undefined>;
}

export function useFavoritesInfiniteQuery(options?: UseFavoritesInfiniteQueryOptions) {
  const pageSize = options?.pageSize || 100;
  const targetType = options?.targetType;

  return createInfiniteQuery(() => ({
    queryKey: queryKeys.favorites.infinite({
      targetType: targetType?.(),
    }),
    queryFn: async ({ pageParam }: { pageParam: number }) => {
      debug("favoritesQuery", "fetching favorites page:", {
        pageParam,
        targetType: targetType?.(),
      });

      const dataSource = getDataSource();
      if (!dataSource.listFavorites) {
        throw new Error("favorites not supported by current data source");
      }

      const params: ListFavoritesParams = {
        target_type: targetType?.(),
        offset: pageParam,
        limit: pageSize,
      };

      const response = await dataSource.listFavorites(params);

      debug("favoritesQuery", "received favorites page:", {
        pageParam,
        count: response.items.length,
        hasMore: response.has_more,
      });

      return {
        items: response.items,
        nextOffset: response.has_more ? pageParam + pageSize : undefined,
      };
    },
    initialPageParam: 0,
    getNextPageParam: (lastPage) => lastPage.nextOffset,
    // avoid a full refetch (which resets scroll position) every time the
    // charnel window regains focus.
    refetchOnWindowFocus: false,
  }));
}

/** best-effort: find a local copy of a remote song by its blake3 content
 *  hash (the only reliable cross-remote song identifier - sha256 is
 *  deprecated) and mirror its favorite status onto it. never throws: a
 *  failure here must not fail the primary (already-succeeded) remote
 *  favorite mutation.
 *
 *  - browser mode: "local library" is the IndexedDB store, matched via
 *    its `by_blake3` index.
 *  - charnel mode: "local library" is itself reached through a
 *    `RemoteMusicDataSource` (the tauri-managed remote), matched by
 *    querying it for the same blake3. */
export async function mirrorFavoriteToLocalSong(
  blake3: string | null | undefined,
  isFavorite: boolean
): Promise<void> {
  if (!blake3) return;
  try {
    if (isCharnelMode()) {
      const tauriRemote = await getTauriManagedRemote();
      if (!tauriRemote) return;
      const localSource = new RemoteMusicDataSource(tauriRemote);
      const localSong = await localSource.getSongByBlake3(blake3);
      if (!localSong) return;
      await localSource.setFavorite({
        targetType: "song",
        targetId: localSong.id,
        isFavorite,
      });
      return;
    }

    const localSong = await findExistingSongByContentHash({ blake3 });
    if (!localSong) return;
    await localDataSource.setFavorite({
      targetType: "song",
      targetId: localSong.id,
      isFavorite,
    });
  } catch (err) {
    logError("favorites", "failed to mirror favorite to local library copy:", err);
  }
}

// mutation hook for toggling favorite status
export function useToggleFavoriteMutation() {
  const queryClient = useQueryClient();

  return createMutation(() => ({
    mutationFn: async (params: {
      targetType: FavoriteTarget;
      targetId: string;
      sha256?: string; // for songs
      isFavorite: boolean;
      /** when set, scope the mutation to this remote instead of the
       *  globally-active data source. needed by views that browse one
       *  source while another is current (library multi-remote, graph
       *  popover, federated search). */
      remote?: Remote;
    }) => {
      const dataSource = params.remote ? new RemoteMusicDataSource(params.remote) : getDataSource();

      // check if datasource supports favorites
      if (!dataSource.setFavorite) {
        throw new Error("current data source does not support favorites");
      }

      // call datasource method - it handles local vs remote
      await dataSource.setFavorite({
        targetType: params.targetType,
        targetId: params.targetId,
        isFavorite: params.isFavorite,
      });

      // a song favorited while browsing a remote (explicit `params.remote`,
      // or the globally-active source already being a remote) should also
      // be reflected on the local copy, if one exists - otherwise the same
      // song can show as favorited on one remote and not-favorited locally,
      // with no indication they're the same content. skipped when the
      // remote IS already the local library itself (charnel mode's "local
      // library" is reached through a RemoteMusicDataSource too) - nothing
      // to mirror onto in that case.
      const sourceRemote = params.remote ?? getCurrentRemote();
      if (
        params.targetType === "song" &&
        dataSource instanceof RemoteMusicDataSource &&
        !sourceRemote?.is_charnel_managed
      ) {
        const remoteSong = await dataSource.getSongById(params.targetId);
        await mirrorFavoriteToLocalSong(remoteSong?.blake3, params.isFavorite);
      }

      return params.isFavorite;
    },

    // optimistic update - immediately update the cache before the API call
    onMutate: async (variables) => {
      debug("favorites", "onMutate called:", variables);

      // update the appropriate entity in cache immediately for instant UI feedback
      if (variables.targetType === "song") {
        debug("favorites", "optimistically updating song in cache");
        updateSongInCache(queryClient, variables.targetId, variables.sha256 || "", {
          is_favorite: variables.isFavorite,
        });

        // also update song in queue (IndexedDB) so PlayerBar and Queue show correct state
        if (variables.sha256) {
          debug("favorites", "updating song in queue (IndexedDB)");
          await updateSongInQueue(variables.targetId, variables.sha256, {
            is_favorite: variables.isFavorite,
          });
        }
      } else if (variables.targetType === "album") {
        debug("favorites", "optimistically updating album in cache");
        updateAlbumInCache(queryClient, variables.targetId, {
          is_favorite: variables.isFavorite,
        });
      } else if (variables.targetType === "artist") {
        debug("favorites", "optimistically updating artist in cache");
        updateArtistInCache(queryClient, variables.targetId, {
          is_favorite: variables.isFavorite,
        });
      } else if (variables.targetType === "playlist") {
        debug("favorites", "optimistically updating playlist in cache");
        updatePlaylistInCache(queryClient, variables.targetId, {
          is_favorite: variables.isFavorite,
        });
      }

      debug("favorites", "onMutate complete");
      return { variables };
    },

    onSuccess: (isFavorite, variables) => {
      debug("favorites", "onSuccess:", { isFavorite, variables });
      if (variables.targetType === "song" || variables.targetType === "album") {
        void invalidateAlbumMediaFilterQueries(queryClient, "beloved");
      }

      // invalidate queries to trigger refetch with updated favorite status
      const queryKeysToInvalidate = getQueryKeysToInvalidate(variables.targetType);
      debug("favorites", "invalidating queries with keys:", queryKeysToInvalidate);

      // invalidate each query key prefix
      queryKeysToInvalidate.forEach((queryKey) => {
        queryClient.invalidateQueries({
          queryKey,
          exact: false,
        });
      });

      debug("favorites", "invalidation complete");
    },

    onError: (error: Error, variables, _context) => {
      // show error toast
      logError("favorites", "onError:", error);
      logError("favorites", "variables:", variables);
      const action = variables.isFavorite ? "add to" : "remove from";
      toast.error(`failed to ${action} favorites`, {
        title: "error",
      });

      // invalidate queries to refetch and show correct state
      debug("favorites", "invalidating queries after error");
      const queryKeysToInvalidate = getQueryKeysToInvalidate(variables.targetType);
      queryKeysToInvalidate.forEach((queryKey) => {
        queryClient.invalidateQueries({
          queryKey,
          exact: false,
        });
      });
    },
  }));
}

// plain (non-hook) song favorite toggle, for callers outside a solid-query
// reactive/component context (e.g. the media session bridge, which lives as
// a module-level singleton and can't call `useQueryClient()`). mirrors the
// "song" branch of `useToggleFavoriteMutation` above - optimistic cache +
// queue update, call the data source, then invalidate on success/error -
// just using the module-level `queryClient` singleton directly instead of
// the hook.
export async function toggleSongFavoriteDirect(song: Song): Promise<boolean> {
  const nextFavorite = !(song.is_favorite ?? false);
  const dataSource = getDataSource();
  if (!dataSource.setFavorite) {
    throw new Error("current data source does not support favorites");
  }

  debug("favorites", "toggleSongFavoriteDirect:", {
    songId: song.id,
    sha256: song.sha256,
    nextFavorite,
  });

  // optimistic update - cache + queue (indexeddb), same as onMutate above
  updateSongInCache(queryClient, song.id, song.sha256, {
    is_favorite: nextFavorite,
  });
  await updateSongInQueue(song.id, song.sha256, {
    is_favorite: nextFavorite,
  });

  try {
    await dataSource.setFavorite({
      targetType: "song",
      targetId: song.id,
      isFavorite: nextFavorite,
    });

    getQueryKeysToInvalidate("song").forEach((queryKey) => {
      queryClient.invalidateQueries({ queryKey, exact: false });
    });

    return nextFavorite;
  } catch (err) {
    logError("favorites", "toggleSongFavoriteDirect failed:", err);
    const action = nextFavorite ? "add to" : "remove from";
    toast.error(`failed to ${action} favorites`, { title: "error" });

    getQueryKeysToInvalidate("song").forEach((queryKey) => {
      queryClient.invalidateQueries({ queryKey, exact: false });
    });

    throw err;
  }
}

// helper to invalidate queries for a target type
// returns array of query keys to invalidate
function getQueryKeysToInvalidate(targetType: FavoriteTarget): Array<readonly unknown[]> {
  switch (targetType) {
    case "song":
      // invalidate all queries that might contain songs
      return [
        queryKeys.songs.all(),
        queryKeys.favorites.all(), // favorites list
        queryKeys.playlists.all(), // playlist songs
        ["album", "songs"], // album songs (prefix match all album detail views)
        ["artist", "songs"], // artist songs
        ["genre", "songs"], // genre songs
      ];
    case "album":
      // note: we don't invalidate queryKeys.albums.all() here because the optimistic
      // update (updateAlbumInCache) already modifies the cache directly. invalidating
      // would cause unnecessary refetch and UI flickering.
      return [
        queryKeys.favorites.all(), // favorites list
        ["artist", "songs"], // artist songs contain album_is_favorite
        ["album", "songs"], // album detail views show album favorite status
        ["genre", "songs"], // genre songs contain album_is_favorite
      ];
    case "artist":
      return [
        queryKeys.artists.all(), // artist lists and detail views (all nested queries)
        queryKeys.favorites.all(), // favorites list
        ["artist", "songs"], // artist songs contain artist data with is_favorite
      ];
    case "playlist":
      return [
        queryKeys.playlists.all(), // playlist lists and detail views
        queryKeys.favorites.all(), // favorites list
      ];
    case "video":
      // "videos" matches video/queries/queryKeys.ts's videoQueryKeys prefix
      // (video domain owns its own query-key factory, not imported here to
      // keep music/queries free of a cross-domain dependency).
      return [queryKeys.favorites.all(), ["videos"]];
    case "video_series":
      // "video-series" matches video/queries/queryKeys.ts's
      // videoQueryKeys.series prefix - same cross-domain rationale as above.
      return [queryKeys.favorites.all(), ["video-series"]];
  }
}
