// local data source implementation - queries indexeddb directly
import type { IDBPDatabase } from "idb";
import { generateUUID } from "../../../utils/uuid";
import {
  addAlbumTag,
  checkFavorite,
  countSongsByAlbum,
  countSongsByArtist,
  createTag,
  deleteAlbum,
  deleteAlbumCascade,
  deleteArtist,
  deleteArtistCascade,
  deleteSongCascade,
  deleteTag,
  findExistingSongByContentHash,
  findTagByName,
  getAlbumById,
  getAlbumTags,
  getAllTags,
  getArtistById,
  getOrCreateAlbum,
  getOrCreateArtist,
  getOrCreateGenre,
  getRating,
  getRatingsMap,
  getFavoritedTargetIds,
  listFavoritedSongAlbumArtistIds,
  getSongById,
  getSongsByIds as dbGetSongsByIds,
  initMusicDB,
  queryAlbums,
  queryArtists,
  queryGenres,
  querySongsWithDetails,
  removeAlbumTag,
  setFavorite as dbSetFavorite,
  setRating as dbSetRating,
  updateAlbum,
  updateArtist,
  updateSong,
} from "../../services/storage/db";
import { getLocalLibraryName } from "../../../app/services/storage/db";
import { deleteBlob, getBlobObjectURL, storeBlob } from "../../services/storage/blobs";
import { deleteThumbnailFromOPFS } from "../../services/opfs/helpers";
import { adaptAlbumFromIDB } from "./adapters";
import { getVideoDataSource } from "../../../video/data";
import {
  deletePlaylist as deletePlaylistFromDB,
  reorderLocalPlaylistItems,
  updatePlaylistSongs,
} from "../../services/storage/playlists";
import {
  STORE_ALBUMS,
  STORE_ARTISTS,
  STORE_PLAYLIST_ITEMS,
  STORE_PLAYLISTS,
  STORE_SONGS,
  type Playlist,
  type PlaylistItem,
  type Song,
} from "../../services/storage/types";
import type {
  AlbumSummary,
  ArtistSummary,
  FavoriteTarget,
  FavoriteItem,
  ImageMetadata,
  ListFavoritesParams,
  MusicDataSource,
  PaginatedResponse,
  PlaylistSummary,
  QueryParams,
  SearchField,
  SearchSuggestion,
  SuggestionsResponse,
} from "../types";
import { debug } from "../../../utils/logger";
import { parseAlbumMetadata, topFolksonomyTags } from "../../../library/data/albumMetadata";

// count items in a local playlist by entity type (playlist_items is shared
// across entity types - see STORE_PLAYLIST_ITEMS's doc comment)
async function countPlaylistItems(
  db: IDBPDatabase,
  playlistId: string
): Promise<{ songs: number; videos: number }> {
  const items = (await db.getAllFromIndex(
    STORE_PLAYLIST_ITEMS,
    "by_playlist_id",
    playlistId
  )) as PlaylistItem[];
  let songs = 0;
  let videos = 0;
  for (const item of items) {
    if (item.entity_type === "song") songs++;
    else if (item.entity_type === "video") videos++;
  }
  return { songs, videos };
}

async function countPlaylistSongs(db: IDBPDatabase, playlistId: string): Promise<number> {
  return (await countPlaylistItems(db, playlistId)).songs;
}

// return the song's own images (never mix in album images)
function buildSongImages(song: Song): ImageMetadata[] {
  return song.images?.length ? song.images : [];
}

// helper to construct ImageMetadata from database image records
function adaptDatabaseImages(
  dbImages?: Array<
    Omit<Partial<ImageMetadata>, "is_primary"> & {
      blob_id?: string;
      is_primary: number | boolean;
      type?: string;
    }
  >
): ImageMetadata[] {
  if (!dbImages?.length) return [];

  return dbImages.map((img) => ({
    local_blob_id: img.local_blob_id || img.blob_id || undefined,
    remote_blob_id: img.remote_blob_id,
    remote_url: img.remote_url ?? undefined,
    remote_server_id: img.remote_server_id,
    local_opfs_path: img.local_opfs_path,
    is_primary: typeof img.is_primary === "boolean" ? img.is_primary : img.is_primary === 1,
    blob_type: img.blob_type || (img.type as "thumbnail" | "waveform") || "thumbnail",
  }));
}

// enrich songs with images array (no more thumbnail_blob_id)
function enrichSongsWithImages(songs: Song[]): Song[] {
  return songs.map((song) => ({
    ...song,
    images: buildSongImages(song),
  }));
}

// local data source implementation
export class LocalMusicDataSource implements MusicDataSource {
  // songs
  async getSongs(params?: QueryParams): Promise<PaginatedResponse<Song>> {
    const limit = params?.limit ?? 50;
    const offset = params?.offset ?? 0;

    // map sort field to db format
    const sortField =
      (params?.sort_by as
        "added_at" | "title" | "artist" | "album" | "genre" | "year" | "duration") ?? "added_at";
    const sortDirection = params?.sort_direction ?? "desc";

    let results = await querySongsWithDetails({
      limit: limit + offset + 100, // fetch extra for filtering, then paginate
      offset: 0,
      artistId: params?.artist_id,
      albumId: params?.album_id,
      sortField,
      sortDirection,
    });

    // apply search filter if provided
    if (params?.search) {
      const searchLower = params.search.toLowerCase();
      results = results.filter(
        (song) =>
          song.title?.toLowerCase().includes(searchLower) ||
          song.artist_name?.toLowerCase().includes(searchLower) ||
          song.album_title?.toLowerCase().includes(searchLower)
      );
    }

    // apply tag filters if provided
    if (params?.include_tags?.length || params?.exclude_tags?.length) {
      // get all album tags to filter by
      const albumTagsMap = new Map<string, string[]>();
      for (const song of results) {
        if (!albumTagsMap.has(song.album_id)) {
          const tags = await getAlbumTags(song.album_id);
          albumTagsMap.set(
            song.album_id,
            tags.map((t) => t.name)
          );
        }
      }

      results = results.filter((song) => {
        const songTags = albumTagsMap.get(song.album_id) || [];

        // include filter: song must have at least one of the include tags
        if (params?.include_tags?.length) {
          const hasIncludeTag = params.include_tags.some((tag) => songTags.includes(tag));
          if (!hasIncludeTag) return false;
        }

        // exclude filter: song must not have any of the exclude tags
        if (params?.exclude_tags?.length) {
          const hasExcludeTag = params.exclude_tags.some((tag) => songTags.includes(tag));
          if (hasExcludeTag) return false;
        }

        return true;
      });
    }

    // paginate after filtering
    const paginatedResults = results.slice(offset, offset + limit);
    const songs = enrichSongsWithImages(paginatedResults);

    const hasMore = results.length > offset + limit;

    return {
      items: songs,
      total: results.length,
      offset,
      limit,
      has_more: hasMore,
    };
  }

  async getSongById(id: string): Promise<Song | null> {
    // `id` is sometimes actually a content hash, not the row's real local
    // id - e.g. `current_item_key`/`songIdentityKey()` prefer `sha256`
    // over `id` (see types.ts's own doc comment), and a synced song's
    // local `id` is a generated uuid decoupled from its sha256 (session
    // B, see syncSongToLocal.ts) - a plain primary-key lookup alone
    // would miss these. falls back to a content-hash lookup rather than
    // changing every caller that passes a sha256-shaped key.
    const song = (await getSongById(id)) ?? (await findExistingSongByContentHash({ sha256: id }));
    if (!song) return null;

    return {
      ...song,
      images: buildSongImages(song),
    };
  }

  async getSongsByIds(ids: string[]): Promise<Song[]> {
    const songs = await dbGetSongsByIds(ids);
    return songs.map((song) => ({
      ...song,
      images: buildSongImages(song),
    }));
  }

  // albums (optional - aggregate from songs)
  async getAlbums(params?: QueryParams): Promise<PaginatedResponse<AlbumSummary>> {
    const limit = params?.limit ?? 50;
    const offset = params?.offset ?? 0;
    const albumId = params?.album_id;

    const results = await queryAlbums({
      albumId,
    });

    // use adapter to convert IDB results to AlbumSummary with images array
    const albumPromises = results.map(async (result) => {
      try {
        const album = adaptAlbumFromIDB(result);
        if (!album.album_id) {
          console.warn("skipping album with missing id:", result);
          return null;
        }
        return {
          ...album,
          images: result.album?.images || [], // images are already ImageMetadata[] from IDB
        };
      } catch (error) {
        console.error("failed to process album:", result, error);
        return null;
      }
    });

    const albumResults = await Promise.all(albumPromises);
    let albums: AlbumSummary[] = albumResults.filter((a) => a !== null);
    if (params?.search) {
      const search = params.search.toLowerCase();
      albums = albums.filter((album) =>
        `${album.title} ${album.artist_name}`.toLowerCase().includes(search)
      );
    }
    if (params?.beloved !== undefined) {
      const [direct, derived] = await Promise.all([
        getFavoritedTargetIds("album"),
        listFavoritedSongAlbumArtistIds(),
      ]);
      const ids = new Set([...direct, ...derived.album_ids]);
      albums = albums.filter((album) => ids.has(album.album_id) === params.beloved);
    }
    if (params?.top_rated !== undefined) {
      const ratings = await getRatingsMap("album");
      albums = albums.filter(
        (album) => (ratings.get(album.album_id) ?? 0) >= 4 === params.top_rated
      );
    }
    if (params?.include_tags?.length || params?.exclude_tags?.length) {
      const included = new Set(params.include_tags);
      const excluded = new Set(params.exclude_tags);
      albums = await Promise.all(
        albums.map(async (album) => ({
          ...album,
          tags: (await getAlbumTags(album.album_id)).map((tag) => tag.name),
        }))
      );
      albums = albums.filter(
        (album) =>
          (included.size === 0 || album.tags?.some((tag) => included.has(tag))) &&
          !album.tags?.some((tag) => excluded.has(tag))
      );
    }
    const sortValue = (album: AlbumSummary): string | number => {
      switch (params?.sort_by) {
        case "title":
          return album.title;
        case "artist":
          return album.artist_name;
        case "year":
        case "release_date":
          return album.release_date ?? String(album.year ?? "");
        case "song_count":
          return album.song_count;
        case "duration":
          return album.total_duration;
        case "genres":
          return (album.genres ?? [])
            .map((genre) => genre.name)
            .sort()
            .join(", ");
        case "folksonomy":
          return topFolksonomyTags(parseAlbumMetadata(album.metadata))
            .map((tag) => tag.name)
            .join(", ");
        case "mb_lookup_status":
          return album.mb_lookup_status ?? "";
        case "mb_lookup_at":
          return album.mb_lookup_at ?? 0;
        default:
          return album.created_at ?? 0;
      }
    };
    albums.sort((a, b) => {
      const aValue = sortValue(a);
      const bValue = sortValue(b);
      const comparison =
        typeof aValue === "number" && typeof bValue === "number"
          ? aValue - bValue
          : String(aValue).localeCompare(String(bValue));
      return (
        comparison * (params?.sort_direction === "asc" ? 1 : -1) ||
        a.album_id.localeCompare(b.album_id)
      );
    });
    const total = albums.length;
    const items = albums.slice(offset, offset + limit);

    return {
      items,
      total,
      offset,
      limit,
      has_more: offset + items.length < total,
    };
  }

  async getAlbumSongs(albumId: string, params?: QueryParams): Promise<PaginatedResponse<Song>> {
    const limit = params?.limit ?? 50;
    const offset = params?.offset ?? 0;

    const results = await querySongsWithDetails({
      limit,
      offset,
      albumId,
    });

    const songsWithImages = enrichSongsWithImages(results);

    // TODO: get total count properly from database
    const hasMore = songsWithImages.length === limit;

    return {
      items: songsWithImages,
      total: songsWithImages.length,
      offset,
      limit,
      has_more: hasMore,
    };
  }
  // artists (optional - aggregate from songs)
  async getArtists(params?: QueryParams): Promise<PaginatedResponse<ArtistSummary>> {
    debug("localSource", `[LocalMusicDataSource.getArtists] called with params:`, params);
    try {
      const limit = params?.limit ?? 50;
      const offset = params?.offset ?? 0;

      debug("localSource", `[LocalMusicDataSource.getArtists] calling queryArtists...`);
      // query artists with aggregated stats
      const results = await queryArtists({
        limit,
        offset,
        artistId: params?.artist_id,
      });

      debug(
        "localSource",
        `[localSource.getArtists] queryArtists returned ${results.length} results`
      );

      // map to ArtistSummary format with images array
      const artistPromises = results.map(async (result) => {
        try {
          // validate required fields
          if (!result.artist || !result.artist.artist_id) {
            console.warn("skipping artist with missing id:", result);
            return null;
          }
          if (!result.artist.name) {
            console.warn("artist missing name, using fallback:", result.artist.artist_id);
          }

          return {
            artist_id: result.artist.artist_id,
            name: result.artist.name || "Unknown Artist",
            album_count: result.album_count,
            song_count: result.song_count,
            total_duration: result.total_duration,
            images: result.artist.images || [], // images are already ImageMetadata[] from IDB
            is_favorite: result.artist.is_favorite,
            user_rating: result.artist.user_rating,
          };
        } catch (error) {
          console.error("failed to process artist:", result.artist?.artist_id, error);
          return null;
        }
      });

      const artistResults = await Promise.all(artistPromises);
      // filter out null entries (failed artists)
      const artists = artistResults.filter((a) => a !== null) as ArtistSummary[];

      debug(
        "localSource",
        `[localSource.getArtists] returning ${artists.length} artists after filtering`
      );

      // TODO: get total count properly from database
      // for now, assume has_more if we got a full page
      const hasMore = artists.length === limit;

      return {
        items: artists,
        total: artists.length,
        offset,
        limit,
        has_more: hasMore,
      };
    } catch (error) {
      console.error(`[LocalMusicDataSource.getArtists] ERROR:`, error);
      throw error;
    }
  }

  async getArtistSongs(artistId: string, params?: QueryParams): Promise<PaginatedResponse<Song>> {
    const limit = params?.limit ?? 50;
    const offset = params?.offset ?? 0;

    const results = await querySongsWithDetails({
      limit,
      offset,
      artistId,
    });

    const songsWithImages = enrichSongsWithImages(results);

    // TODO: get total count properly from database
    const hasMore = songsWithImages.length === limit;

    return {
      items: songsWithImages,
      total: songsWithImages.length,
      offset,
      limit,
      has_more: hasMore,
    };
  }

  // genres + getGenreSongs were dropped during the taxonomy refactor —
  // genres are now stored as taxons (kind='genre'). consumers fetch
  // them via the unified taxonomy queries on the remote, or by walking
  // each cached song's `album_taxons` locally.

  // playlists
  async getPlaylists(params?: QueryParams): Promise<PaginatedResponse<PlaylistSummary>> {
    const limit = params?.limit ?? 50;
    const offset = params?.offset ?? 0;

    const db = await initMusicDB();
    const allPlaylists = await db.getAll(STORE_PLAYLISTS);
    const search = params?.search?.trim().toLowerCase();
    const matchingPlaylists = search
      ? allPlaylists.filter(
          (playlist) =>
            (playlist.title || "").toLowerCase().includes(search) ||
            playlist.description?.toLowerCase().includes(search)
        )
      : allPlaylists;

    // sort by updated_at desc
    matchingPlaylists.sort((a, b) => b.updated_at - a.updated_at);

    // get song counts and build images array for each playlist
    const playlistPromises = matchingPlaylists.map(async (playlist) => {
      try {
        if (!playlist.playlist_id) {
          console.warn("skipping playlist with missing id:", playlist);
          return null;
        }

        const counts = await countPlaylistItems(db, playlist.playlist_id);

        const summary: PlaylistSummary = {
          playlist_id: playlist.playlist_id,
          title: playlist.title || "Untitled Playlist",
          description: playlist.description,
          is_public: playlist.is_public,
          collaborative: playlist.collaborative ?? false,
          private: playlist.private ?? false,
          images: adaptDatabaseImages(playlist.images),
          urls: playlist.urls,
          song_count: counts.songs,
          video_count: counts.videos,
          created_at: playlist.created_at,
          updated_at: playlist.updated_at,
          is_favorite: playlist.is_favorite ?? false,
        };
        return summary;
      } catch (error) {
        console.error("failed to process playlist:", playlist.playlist_id, error);
        return null;
      }
    });

    const playlistResults = await Promise.all(playlistPromises);
    const playlistsWithCounts = playlistResults.filter((p) => p !== null) as PlaylistSummary[];

    // apply pagination
    const paginatedPlaylists = playlistsWithCounts.slice(offset, offset + limit);

    return {
      items: paginatedPlaylists,
      total: playlistsWithCounts.length,
      offset,
      limit,
      has_more: offset + limit < playlistsWithCounts.length,
    };
  }

  async getPlaylistSongs(
    playlistId: string,
    params?: QueryParams
  ): Promise<PaginatedResponse<Song>> {
    const limit = params?.limit ?? 50;
    const offset = params?.offset ?? 0;

    const db = await initMusicDB();

    // get playlist songs ordered by position (playlist_items is shared
    // across entity types - see STORE_PLAYLIST_ITEMS's doc comment)
    const allItems = (await db.getAllFromIndex(
      STORE_PLAYLIST_ITEMS,
      "by_playlist_id",
      playlistId
    )) as PlaylistItem[];
    const playlistSongs = allItems.filter((item) => item.entity_type === "song");

    // sort by position
    playlistSongs.sort((a, b) => a.position - b.position);

    // get song_ids for querySongsWithDetails
    const songIds = playlistSongs.map((ps) => ps.entity_id);

    // use querySongsWithDetails to get fully hydrated songs
    const results = await querySongsWithDetails({
      songIds: songIds,
    });

    const songsWithImages = enrichSongsWithImages(results);

    // maintain playlist order, attaching each song's shared playlist
    // position/added_at (see Song's playlist_item_position doc comment)
    const songMap = new Map(songsWithImages.map((song) => [song.id, song]));
    const playlistItemBySongId = new Map(playlistSongs.map((ps) => [ps.entity_id, ps]));
    const songs = songIds
      .map((id) => {
        const song = songMap.get(id);
        if (!song) return undefined;
        const item = playlistItemBySongId.get(id);
        return item
          ? {
              ...song,
              playlist_item_position: item.position,
              playlist_item_added_at: item.added_at,
            }
          : song;
      })
      .filter((s) => s !== undefined) as Song[];

    // apply pagination
    const paginatedSongs = songs.slice(offset, offset + limit);

    return {
      items: paginatedSongs,
      total: songs.length,
      offset,
      limit,
      has_more: offset + limit < songs.length,
    };
  }

  // playlist mutations
  async createPlaylist(params: {
    title: string;
    description?: string | null;
    is_public?: boolean;
  }): Promise<PlaylistSummary> {
    const db = await initMusicDB();
    const now = Date.now();

    const playlist: Playlist = {
      playlist_id: generateUUID(),
      title: params.title,
      description: params.description || null,
      is_public: params.is_public ?? false,
      created_at: now,
      updated_at: now,
    };

    await db.put(STORE_PLAYLISTS, playlist);

    return {
      playlist_id: playlist.playlist_id,
      title: playlist.title,
      description: playlist.description,
      is_public: playlist.is_public,
      collaborative: playlist.collaborative ?? false,
      private: playlist.private ?? false,
      images: [],
      song_count: 0,
      created_at: playlist.created_at,
      updated_at: playlist.updated_at,
    };
  }

  async updatePlaylist(
    playlistId: string,
    params: {
      title?: string | null;
      description?: string | null;
      is_public?: boolean | null;
      collaborative?: boolean | null;
      private?: boolean | null;
      images?: ImageMetadata[] | null;
      entity_urls?: Array<{ id?: string | null; name?: string | null; url: string }> | null;
    }
  ): Promise<PlaylistSummary> {
    const db = await initMusicDB();

    const playlist = await db.get(STORE_PLAYLISTS, playlistId);
    if (!playlist) {
      throw new Error("playlist not found");
    }

    // update fields
    if (params.title !== undefined) {
      playlist.title = params.title || "";
    }
    if (params.description !== undefined) {
      playlist.description = params.description;
    }
    if (params.is_public !== undefined) {
      playlist.is_public = params.is_public ?? false;
    }
    if (params.collaborative !== undefined) {
      playlist.collaborative = params.collaborative ?? false;
    }
    if (params.private !== undefined) {
      playlist.private = params.private ?? false;
      // making a playlist private always turns off collaborative mode
      if (playlist.private) {
        playlist.collaborative = false;
      }
    }
    if (params.images !== undefined) {
      playlist.images = params.images || undefined;
    }
    if (params.entity_urls !== undefined) {
      playlist.urls = (params.entity_urls || []).map((u) => ({
        id: u.id || generateUUID(),
        name: u.name || undefined,
        url: u.url,
      }));
    }

    playlist.updated_at = Date.now();

    await db.put(STORE_PLAYLISTS, playlist);

    // get song count
    const songCount = await countPlaylistSongs(db, playlistId);

    return {
      playlist_id: playlist.playlist_id,
      title: playlist.title,
      description: playlist.description,
      is_public: playlist.is_public,
      collaborative: playlist.collaborative ?? false,
      private: playlist.private ?? false,
      images: playlist.images,
      urls: playlist.urls,
      song_count: songCount,
      created_at: playlist.created_at,
      updated_at: playlist.updated_at,
    };
  }

  async deletePlaylist(playlistId: string): Promise<void> {
    const db = await initMusicDB();
    await deletePlaylistFromDB(db, playlistId);
  }

  async deleteSong(songId: string): Promise<void> {
    // use cascade delete to clean up blobs and check for orphaned albums/artists
    await deleteSongCascade(songId, true);
  }

  async deleteAlbum(albumId: string): Promise<void> {
    // use cascade delete to clean up songs, blobs, and check for orphaned artists
    await deleteAlbumCascade(albumId, true);
  }

  async deleteArtist(artistId: string): Promise<void> {
    // use cascade delete to clean up albums, songs, and blobs
    await deleteArtistCascade(artistId);
  }

  async reorderPlaylistSongs(
    playlistId: string,
    songIds: string[],
    newPosition: number
  ): Promise<void> {
    const db = await initMusicDB();

    // get all song-typed items in playlist (playlist_items is shared
    // across entity types - see STORE_PLAYLIST_ITEMS's doc comment)
    const allItems = (await db.getAllFromIndex(
      STORE_PLAYLIST_ITEMS,
      "by_playlist_id",
      playlistId
    )) as PlaylistItem[];
    const allSongs = allItems.filter((item) => item.entity_type === "song");

    // sort by position
    allSongs.sort((a, b) => a.position - b.position);

    // find songs to move
    const songsToMove = allSongs.filter((ps) => songIds.includes(ps.entity_id));
    const songsToKeep = allSongs.filter((ps) => !songIds.includes(ps.entity_id));

    // insert moved songs at new position (1-based index -> 0-based)
    const targetIndex = newPosition - 1;
    const reordered = [
      ...songsToKeep.slice(0, targetIndex),
      ...songsToMove,
      ...songsToKeep.slice(targetIndex),
    ];

    // update positions
    const updates = reordered.map((song, index) => ({
      song_id: song.entity_id,
      position: index + 1,
    }));

    await updatePlaylistSongs(db, playlistId, updates);

    // update playlist updated_at
    const playlist = await db.get(STORE_PLAYLISTS, playlistId);
    if (playlist) {
      playlist.updated_at = Date.now();
      await db.put(STORE_PLAYLISTS, playlist);
    }
  }

  async reorderPlaylistItems(
    playlistId: string,
    orderedItems: Array<{ entity_type: "song" | "video"; entity_id: string }>
  ): Promise<void> {
    const db = await initMusicDB();
    await reorderLocalPlaylistItems(db, playlistId, orderedItems);
  }

  // mutations
  async setFavorite(params: {
    targetType: FavoriteTarget;
    targetId: string;
    isFavorite: boolean;
  }): Promise<void> {
    const db = await initMusicDB();

    // use db helper to update favorites table
    await dbSetFavorite(params.targetType, params.targetId, params.isFavorite);

    // also update denormalized is_favorite field in the main record
    if (params.targetType === "song") {
      const song = await db.get(STORE_SONGS, params.targetId);
      if (song) {
        song.is_favorite = params.isFavorite;
        await db.put(STORE_SONGS, song);
      }
    } else if (params.targetType === "album") {
      const album = await db.get(STORE_ALBUMS, params.targetId);
      if (album) {
        album.is_favorite = params.isFavorite;
        await db.put(STORE_ALBUMS, album);
      }

      // also update album_is_favorite on all songs from this album
      const albumSongs = await db.getAllFromIndex(STORE_SONGS, "by_album_id", params.targetId);
      for (const song of albumSongs) {
        song.album_is_favorite = params.isFavorite;
        await db.put(STORE_SONGS, song);
      }
    } else if (params.targetType === "artist") {
      const artist = await db.get(STORE_ARTISTS, params.targetId);
      if (artist) {
        artist.is_favorite = params.isFavorite;
        await db.put(STORE_ARTISTS, artist);
      }
    } else if (params.targetType === "playlist") {
      const playlist = await db.get(STORE_PLAYLISTS, params.targetId);
      if (playlist) {
        playlist.is_favorite = params.isFavorite;
        await db.put(STORE_PLAYLISTS, playlist);
      }
    }
  }

  async setRating(params: {
    targetType: "song" | "album" | "artist" | "video";
    targetId: string;
    rating: number;
  }): Promise<void> {
    const db = await initMusicDB();

    // validate rating
    if (params.rating < 0 || params.rating > 5) {
      throw new Error("rating must be between 0 and 5");
    }

    // use db helper to update ratings table
    await dbSetRating(params.targetType, params.targetId, params.rating);

    // also update denormalized user_rating field in the main record
    if (params.targetType === "song") {
      const song = await db.get(STORE_SONGS, params.targetId);
      if (song) {
        song.user_rating = params.rating || undefined;
        await db.put(STORE_SONGS, song);
      }
    } else if (params.targetType === "album") {
      const album = await db.get(STORE_ALBUMS, params.targetId);
      if (album) {
        album.user_rating = params.rating || undefined;
        await db.put(STORE_ALBUMS, album);
      }
    } else if (params.targetType === "artist") {
      const artist = await db.get(STORE_ARTISTS, params.targetId);
      if (artist) {
        artist.user_rating = params.rating || undefined;
        await db.put(STORE_ARTISTS, artist);
      }
    }
  }

  async updateArtist(params: { artist_id: string; name?: string; bio?: string }): Promise<void> {
    await updateArtist(params.artist_id, {
      name: params.name,
      bio: params.bio,
    });
  }

  async updateAlbum(params: {
    album_id: string;
    title?: string;
    artist_id?: string;
    album_type?: string;
    release_date?: string;
    label?: string;
    genre_id?: string;
    genre?: string;
    year?: number;
  }): Promise<{ album_id: string }> {
    // if genre name is provided without id, create/fetch genre first
    let genreId = params.genre_id;
    if (params.genre && !genreId) {
      const genre = await getOrCreateGenre(params.genre);
      genreId = genre.genre_id;
    }

    // build updates object, skipping null/undefined values
    const updates: Record<string, any> = {};
    if (params.title != null) updates.title = params.title;
    if (params.artist_id != null) updates.artist_id = params.artist_id;
    if (params.album_type != null) updates.album_type = params.album_type;
    if (params.release_date != null) updates.release_date = params.release_date;
    if (params.label != null) updates.label = params.label;
    if (genreId != null) updates.genre_id = genreId;
    if (params.year != null) updates.year = params.year;

    await updateAlbum(params.album_id, updates);
    // local store keys by stable uuid; id never changes on edit.
    return { album_id: params.album_id };
  }

  async updateSong(params: {
    song_ids: string[];
    title?: string | null;
    artist?: string | null;
    artist_id?: string | null;
    album?: string | null;
    album_id?: string | null;
    genre?: string | null;
    genre_id?: string | null;
    track_number?: number | null;
    disc_number?: number | null;
    year?: number | null;
    duration?: number | null;
    bpm?: number | null;
    lyrics?: string | null;
    track_artist?: string | null;
    user_id?: string | null;
    updated_by?: string | null;
  }): Promise<void> {
    // get first song to check old artist/album for metadata copying
    const firstSong = await getSongById(params.song_ids[0]);
    if (!firstSong) {
      throw new Error(`song not found: ${params.song_ids[0]}`);
    }

    const oldArtistId = firstSong.artist_id;
    const oldAlbumId = firstSong.album_id;

    // resolve artist/album/genre IDs if names are provided without IDs
    let artistId = params.artist_id;
    let albumId = params.album_id;
    let genreId = params.genre_id;

    if (params.artist && !artistId) {
      // get old artist for metadata copying
      const oldArtist = oldArtistId ? await getArtistById(oldArtistId) : null;

      // create or get new artist
      const artist = await getOrCreateArtist(params.artist);
      artistId = artist.artist_id;

      // if we created a new artist and have old artist metadata, copy it
      if (oldArtist && artistId !== oldArtistId) {
        await updateArtist(artistId, {
          bio: oldArtist.bio,
          images: oldArtist.images,
        });
      }
    }

    if (params.album && !albumId && artistId) {
      // get old album for metadata copying
      const oldAlbum = oldAlbumId ? await getAlbumById(oldAlbumId) : null;

      // create or get new album
      const album = await getOrCreateAlbum(params.album, artistId);
      albumId = album.album_id;

      // if we created a new album and have old album metadata, copy it
      if (oldAlbum && albumId !== oldAlbumId) {
        await updateAlbum(albumId, {
          album_type: oldAlbum.album_type,
          release_date: oldAlbum.release_date,
          release_date_precision: oldAlbum.release_date_precision,
          label: oldAlbum.label,
          genre_id: oldAlbum.genre_id,
          year: oldAlbum.year,
          images: oldAlbum.images,
        });
      }
    }

    if (params.genre && !genreId) {
      const genre = await getOrCreateGenre(params.genre);
      genreId = genre.genre_id;
    }

    // get artist and album names for denormalized fields
    let artistName: string | undefined;
    let albumTitle: string | undefined;

    if (artistId && params.artist) {
      artistName = params.artist;
    } else if (artistId) {
      const artist = await getArtistById(artistId);
      artistName = artist?.name;
    }

    if (albumId && params.album) {
      albumTitle = params.album;
    } else if (albumId) {
      const album = await getAlbumById(albumId);
      albumTitle = album?.title;
    }

    // update each song - bulk update for local storage
    const updates = {
      title: params.title,
      artist_id: artistId,
      album_id: albumId,
      artist_name: artistName, // denormalized
      album_title: albumTitle, // denormalized
      genre_id: genreId,
      track_number: params.track_number,
      disc_number: params.disc_number,
      year: params.year,
      bpm: params.bpm,
      lyrics: params.lyrics,
      track_artist: params.track_artist,
    };

    // filter out null/undefined values
    const filteredUpdates = Object.fromEntries(
      Object.entries(updates).filter(([_, v]) => v != null)
    );

    for (const songId of params.song_ids) {
      await updateSong(songId, filteredUpdates);
    }

    // check if old artist/album are now orphaned and delete if so
    if (artistId && oldArtistId && artistId !== oldArtistId) {
      const count = await countSongsByArtist(oldArtistId);
      if (count === 0) {
        debug("localSource", `deleting orphaned artist: ${oldArtistId}`);
        await deleteArtist(oldArtistId);
      }
    }

    if (albumId && oldAlbumId && albumId !== oldAlbumId) {
      const count = await countSongsByAlbum(oldAlbumId);
      if (count === 0) {
        debug("localSource", `deleting orphaned album: ${oldAlbumId}`);
        await deleteAlbum(oldAlbumId);
      }
    }
  }

  async getTags(): Promise<{ tag_id: string; name: string; created_at: number }[]> {
    return await getAllTags();
  }

  async addTag(params: { name: string }): Promise<void> {
    await createTag(params.name);
  }

  async deleteTag(params: { name: string }): Promise<void> {
    const tag = await findTagByName(params.name);
    if (tag) {
      await deleteTag(tag.tag_id);
    }
  }

  // album tags
  async getAlbumTags(albumId: string): Promise<string[]> {
    const tags = await getAlbumTags(albumId);
    return tags.map((t) => t.name);
  }

  async addTagsToAlbum(albumId: string, tagNames: string[]): Promise<void> {
    for (const tagName of tagNames) {
      // find or create tag
      let tag = await findTagByName(tagName);
      if (!tag) {
        await createTag(tagName);
        tag = await findTagByName(tagName);
      }

      if (tag) {
        await addAlbumTag(albumId, tag.tag_id);
      }
    }
  }

  async removeTagsFromAlbum(albumId: string, tagIds: string[]): Promise<void> {
    for (const tagId of tagIds) {
      await removeAlbumTag(albumId, tagId);
    }
  }

  // image operations - local storage using OPFS
  async uploadImage(params: {
    file?: File;
    filePath?: string;
    entityType: "song" | "artist" | "album" | "playlist";
    entityId: string;
    isPrimary?: boolean;
  }): Promise<{ blob_id: string; job_id: string }> {
    // localSource only supports file uploads, not filePath
    if (!params.file) {
      throw new Error("localSource.uploadImage requires a file");
    }

    // store blob in OPFS/Cache
    const blobId = await storeBlob(params.file, params.file.type);

    // update entity with new image
    const db = await initMusicDB();
    const imageMetadata: ImageMetadata = {
      local_blob_id: blobId,
      is_primary: params.isPrimary ?? false,
      blob_type: "thumbnail",
    };

    if (params.entityType === "song") {
      const song = await db.get(STORE_SONGS, params.entityId);
      if (song) {
        const images = song.images || [];
        if (params.isPrimary) {
          images.forEach((img: ImageMetadata) => (img.is_primary = false));
        }
        images.push(imageMetadata);
        song.images = images;
        song.updated_at = Date.now();
        await db.put(STORE_SONGS, song);
      }
    } else if (params.entityType === "album") {
      const album = await db.get(STORE_ALBUMS, params.entityId);
      if (album) {
        const images = album.images || [];
        // if this is primary, mark others as non-primary
        if (params.isPrimary) {
          images.forEach((img: ImageMetadata) => (img.is_primary = false));
        }
        images.push(imageMetadata);
        album.images = images;
        album.updated_at = Date.now();
        await db.put(STORE_ALBUMS, album);
      }
    } else if (params.entityType === "artist") {
      const artist = await db.get(STORE_ARTISTS, params.entityId);
      if (artist) {
        const images = artist.images || [];
        if (params.isPrimary) {
          images.forEach((img: ImageMetadata) => (img.is_primary = false));
        }
        images.push(imageMetadata);
        artist.images = images;
        artist.updated_at = Date.now();
        await db.put(STORE_ARTISTS, artist);
      }
    } else if (params.entityType === "playlist") {
      const playlist = await db.get(STORE_PLAYLISTS, params.entityId);
      if (playlist) {
        const images = playlist.images || [];
        if (params.isPrimary) {
          images.forEach((img: ImageMetadata) => (img.is_primary = false));
        }
        images.push(imageMetadata);
        playlist.images = images;
        playlist.updated_at = Date.now();
        await db.put(STORE_PLAYLISTS, playlist);
      }
    }

    // local source doesn't have async jobs, return empty job_id
    return { blob_id: blobId, job_id: "" };
  }

  async getEntityImages(params: {
    entityType: "song" | "artist" | "album" | "playlist";
    entityId: string;
  }): Promise<string[]> {
    const db = await initMusicDB();

    let images: ImageMetadata[] = [];
    if (params.entityType === "song") {
      const song = await db.get(STORE_SONGS, params.entityId);
      images = song?.images || [];
    } else if (params.entityType === "album") {
      const album = await db.get(STORE_ALBUMS, params.entityId);
      images = album?.images || [];
    } else if (params.entityType === "artist") {
      const artist = await db.get(STORE_ARTISTS, params.entityId);
      images = artist?.images || [];
    } else if (params.entityType === "playlist") {
      const playlist = await db.get(STORE_PLAYLISTS, params.entityId);
      images = playlist?.images || [];
    }

    // resolve to display URLs, matching remoteSource's string[] contract
    const urls = await Promise.all(
      images.map((img) =>
        img.local_blob_id
          ? getBlobObjectURL(img.local_blob_id)
          : Promise.resolve(img.remote_url ?? null)
      )
    );
    return urls.filter((url): url is string => !!url);
  }

  async removeImage(params: {
    entityType: "song" | "artist" | "album" | "playlist";
    entityId: string;
    blobId: string;
  }): Promise<void> {
    const db = await initMusicDB();

    const withoutRemoved = (images: ImageMetadata[]): ImageMetadata[] => {
      const remaining = images.filter((img) => img.local_blob_id !== params.blobId);
      if (remaining.length > 0 && !remaining.some((img) => img.is_primary)) {
        remaining[0].is_primary = true;
      }
      return remaining;
    };

    if (params.entityType === "song") {
      const song = await db.get(STORE_SONGS, params.entityId);
      if (song) {
        song.images = withoutRemoved(song.images || []);
        song.updated_at = Date.now();
        await db.put(STORE_SONGS, song);
      }
    } else if (params.entityType === "album") {
      const album = await db.get(STORE_ALBUMS, params.entityId);
      if (album) {
        album.images = withoutRemoved(album.images || []);
        album.updated_at = Date.now();
        await db.put(STORE_ALBUMS, album);
      }
    } else if (params.entityType === "artist") {
      const artist = await db.get(STORE_ARTISTS, params.entityId);
      if (artist) {
        artist.images = withoutRemoved(artist.images || []);
        artist.updated_at = Date.now();
        await db.put(STORE_ARTISTS, artist);
      }
    } else if (params.entityType === "playlist") {
      const playlist = await db.get(STORE_PLAYLISTS, params.entityId);
      if (playlist) {
        playlist.images = withoutRemoved(playlist.images || []);
        playlist.updated_at = Date.now();
        await db.put(STORE_PLAYLISTS, playlist);
      }
    }

    // best-effort blob cleanup - try the current blob store first, then
    // fall back to the legacy OPFS thumbnail path (mirrors cascades.ts's
    // deleteAlbumCascade/deleteArtistCascade fallback)
    try {
      await deleteBlob(params.blobId);
    } catch {
      try {
        await deleteThumbnailFromOPFS(params.blobId);
      } catch {
        // ignore - blob may not exist in either location
      }
    }
  }

  async setPrimaryImage(params: {
    entityType: "song" | "artist" | "album" | "playlist";
    entityId: string;
    blobId: string;
  }): Promise<void> {
    const db = await initMusicDB();

    const withPrimarySet = (images: ImageMetadata[]): ImageMetadata[] =>
      images.map((img) => ({ ...img, is_primary: img.local_blob_id === params.blobId }));

    if (params.entityType === "song") {
      const song = await db.get(STORE_SONGS, params.entityId);
      if (song) {
        song.images = withPrimarySet(song.images || []);
        song.updated_at = Date.now();
        await db.put(STORE_SONGS, song);
      }
    } else if (params.entityType === "album") {
      const album = await db.get(STORE_ALBUMS, params.entityId);
      if (album) {
        album.images = withPrimarySet(album.images || []);
        album.updated_at = Date.now();
        await db.put(STORE_ALBUMS, album);
      }
    } else if (params.entityType === "artist") {
      const artist = await db.get(STORE_ARTISTS, params.entityId);
      if (artist) {
        artist.images = withPrimarySet(artist.images || []);
        artist.updated_at = Date.now();
        await db.put(STORE_ARTISTS, artist);
      }
    } else if (params.entityType === "playlist") {
      const playlist = await db.get(STORE_PLAYLISTS, params.entityId);
      if (playlist) {
        playlist.images = withPrimarySet(playlist.images || []);
        playlist.updated_at = Date.now();
        await db.put(STORE_PLAYLISTS, playlist);
      }
    }
  }

  // favorites
  async listFavorites(params?: ListFavoritesParams): Promise<PaginatedResponse<FavoriteItem>> {
    const db = await initMusicDB();
    const limit = params?.limit ?? 50;
    const offset = params?.offset ?? 0;

    // get all favorites from the table
    let allFavorites = await db.getAll("favorites");

    // filter by target_type if specified
    if (params?.target_type) {
      allFavorites = allFavorites.filter((fav) => fav.target_type === params.target_type);
    }

    // sort by favorited_at descending (most recent first)
    allFavorites.sort((a, b) => b.favorited_at - a.favorited_at);

    const total = allFavorites.length;
    const paginatedFavorites = allFavorites.slice(offset, offset + limit);

    // hydrate each favorite with its data
    const items: FavoriteItem[] = [];

    for (const favorite of paginatedFavorites) {
      if (favorite.target_type === "song") {
        const song = await getSongById(favorite.target_id);
        if (song) {
          // populate album_images if missing (album.images is already ImageMetadata[])
          if (!song.album_images && song.album_id) {
            const album = await db.get(STORE_ALBUMS, song.album_id);
            if (album?.images) {
              song.album_images = album.images;
            }
          }

          // enrich with images array
          const enriched = enrichSongsWithImages([song])[0];
          items.push({
            type: "song",
            favorited_at: favorite.favorited_at,
            data: enriched,
          });
        }
      } else if (favorite.target_type === "album") {
        const album = await db.get(STORE_ALBUMS, favorite.target_id);
        if (album) {
          const isFavorite = await checkFavorite("album", album.album_id);
          const rating = await getRating("album", album.album_id);
          // count songs in this album
          const albumSongs = await db.getAllFromIndex(STORE_SONGS, "by_album_id", album.album_id);
          const totalDuration = albumSongs.reduce((sum, song) => sum + song.duration_seconds, 0);

          // album.images is already in ImageMetadata[] format, no need to adapt
          items.push({
            type: "album",
            favorited_at: favorite.favorited_at,
            data: {
              album_id: album.album_id,
              title: album.title,
              artist_name: album.artist_name,
              artist_id: album.artist_id,
              album_type: album.album_type,
              genres: album.genres || undefined,
              release_date: album.release_date || null,
              song_count: albumSongs.length,
              total_duration: totalDuration,
              is_favorite: isFavorite,
              user_rating: rating ?? undefined,
              images: album.images,
            },
          });
        }
      } else if (favorite.target_type === "artist") {
        const artist = await db.get(STORE_ARTISTS, favorite.target_id);
        if (artist) {
          const isFavorite = await checkFavorite("artist", artist.artist_id);
          const rating = await getRating("artist", artist.artist_id);
          // count songs and albums by this artist
          const artistSongs = await db.getAllFromIndex(
            STORE_SONGS,
            "by_artist_id",
            artist.artist_id
          );
          const artistAlbums = await db.getAllFromIndex(
            STORE_ALBUMS,
            "by_artist_id",
            artist.artist_id
          );
          const totalDuration = artistSongs.reduce((sum, song) => sum + song.duration_seconds, 0);

          items.push({
            type: "artist",
            favorited_at: favorite.favorited_at,
            data: {
              artist_id: artist.artist_id,
              name: artist.name,
              song_count: artistSongs.length,
              album_count: artistAlbums.length,
              total_duration: totalDuration,
              is_favorite: isFavorite,
              user_rating: rating ?? undefined,
              images: artist.images,
            },
          });
        }
      } else if (favorite.target_type === "playlist") {
        const playlist = await db.get(STORE_PLAYLISTS, favorite.target_id);
        if (playlist) {
          // count songs in playlist
          const songCount = await countPlaylistSongs(db, playlist.playlist_id);
          items.push({
            type: "playlist",
            favorited_at: favorite.favorited_at,
            data: {
              playlist_id: playlist.playlist_id,
              title: playlist.title,
              description: playlist.description || null,
              is_public: playlist.is_public,
              collaborative: playlist.collaborative ?? false,
              private: playlist.private ?? false,
              images: playlist.images,
              song_count: songCount,
              created_at: playlist.created_at,
              updated_at: playlist.updated_at,
              is_favorite: playlist.is_favorite ?? false,
            },
          });
        }
      } else if (favorite.target_type === "video") {
        const dataSource = getVideoDataSource();
        const video = await dataSource.getVideoById(favorite.target_id);
        if (video) {
          items.push({
            type: "video",
            favorited_at: favorite.favorited_at,
            data: video,
          });
        }
      } else if (favorite.target_type === "video_series") {
        const dataSource = getVideoDataSource();
        const series = await dataSource.getVideoSeriesById(favorite.target_id);
        if (series) {
          items.push({
            type: "video_series",
            favorited_at: favorite.favorited_at,
            data: series,
          });
        }
      }
    }

    return {
      items,
      total,
      offset,
      limit,
      has_more: offset + limit < total,
    };
  }

  // search suggestions for local data
  async searchSuggestions(params: {
    field: SearchField;
    partial: string;
    page?: number;
    page_size?: number;
  }): Promise<SuggestionsResponse> {
    const startTime = performance.now();
    const partial = params.partial.toLowerCase();
    const page = params.page ?? 1;
    const pageSize = params.page_size ?? 10;
    const suggestions: SearchSuggestion[] = [];

    // search songs
    if (params.field === "all" || params.field === "songs") {
      const songs = await querySongsWithDetails({ limit: 1000 });
      const matchingSongs = songs
        .filter(
          (s) =>
            s.title?.toLowerCase().includes(partial) ||
            s.artist_name?.toLowerCase().includes(partial) ||
            s.album_title?.toLowerCase().includes(partial)
        )
        .slice(0, 20);

      for (const song of matchingSongs) {
        suggestions.push({
          value: song.id,
          display: song.title,
          highlight: song.title,
          count: 1,
          suggestion_type: "song",
          confidence: 1.0,
          metadata: {
            artist_name: song.artist_name,
            album_title: song.album_title,
            album_id: song.album_id,
          },
          entity_id: song.id,
          // favorites are keyed by song.id (see music/hooks/useFavoriteStatus.ts's
          // own doc example) - sha256 is "" for local-only songs, which made
          // every local song's suggestion always show is_favorite: false.
          is_favorite: await checkFavorite("song", song.id),
        });
      }
    }

    // search artists
    if (params.field === "all" || params.field === "artists") {
      const artistResults = await queryArtists({ limit: 1000 });
      const matchingArtists = artistResults
        .filter((a) => a.artist?.name?.toLowerCase().includes(partial))
        .slice(0, 10);

      for (const result of matchingArtists) {
        suggestions.push({
          value: result.artist.artist_id,
          display: result.artist.name,
          highlight: result.artist.name,
          count: result.song_count,
          suggestion_type: "artist",
          confidence: 1.0,
          metadata: { song_count: result.song_count, album_count: result.album_count },
          entity_id: result.artist.artist_id,
          is_favorite: await checkFavorite("artist", result.artist.artist_id),
        });
      }
    }

    // search albums (also match on genre names)
    if (params.field === "all" || params.field === "albums") {
      const albumResults = await queryAlbums({ limit: 1000 });
      const matchingAlbums = albumResults
        .filter((a) => {
          if (a.album?.title?.toLowerCase().includes(partial)) return true;
          // also match on genre names
          if (a.genres?.some((g) => g.name?.toLowerCase().includes(partial))) return true;
          return false;
        })
        .slice(0, 10);

      for (const result of matchingAlbums) {
        if (result.album) {
          suggestions.push({
            value: result.album.album_id,
            display: result.album.title,
            highlight: result.album.title,
            count: result.song_count,
            suggestion_type: "album",
            confidence: 1.0,
            metadata: { artist_name: result.artist_name },
            entity_id: result.album.album_id,
            is_favorite: await checkFavorite("album", result.album.album_id),
          });
        }
      }
    }

    // search genres
    if (params.field === "all" || params.field === "genres") {
      const genreResults = await queryGenres({ limit: 1000 });
      const matchingGenres = genreResults
        .filter((g) => g.genre.name?.toLowerCase().includes(partial))
        .slice(0, 10);

      for (const result of matchingGenres) {
        suggestions.push({
          value: result.genre.genre_id,
          display: result.genre.name,
          highlight: result.genre.name,
          count: result.album_count,
          suggestion_type: "taxon",
          confidence: 1.0,
          metadata: { album_count: result.album_count, song_count: result.song_count },
          entity_id: result.genre.genre_id,
          is_favorite: false,
        });
      }
    }

    // search playlists (match on title and description)
    if (params.field === "all" || params.field === "playlists") {
      const db = await initMusicDB();
      const allPlaylists = await db.getAll(STORE_PLAYLISTS);
      const matchingPlaylists = allPlaylists
        .filter(
          (p: Playlist) =>
            p.title?.toLowerCase().includes(partial) ||
            p.description?.toLowerCase().includes(partial)
        )
        .slice(0, 10);

      for (const playlist of matchingPlaylists) {
        const songCount = await countPlaylistSongs(db, playlist.playlist_id);
        suggestions.push({
          value: playlist.playlist_id,
          display: playlist.title || "untitled playlist",
          highlight: playlist.title || "untitled playlist",
          count: songCount,
          suggestion_type: "playlist",
          confidence: 1.0,
          metadata: { description: playlist.description, song_count: songCount },
          entity_id: playlist.playlist_id,
          is_favorite: await checkFavorite("playlist", playlist.playlist_id),
        });
      }
    }

    // paginate results
    const total = suggestions.length;
    const totalPages = Math.ceil(total / pageSize);
    const startIdx = (page - 1) * pageSize;
    const paginatedSuggestions = suggestions.slice(startIdx, startIdx + pageSize);

    return {
      suggestions: paginatedSuggestions,
      query_time_ms: performance.now() - startTime,
      total_count: total,
      page,
      page_size: pageSize,
      total_pages: totalPages,
      has_next: page < totalPages,
      has_prev: page > 1,
    };
  }

  // full search for local data
  async search(params: {
    query: string;
    field?: "all" | "songs" | "artists" | "albums" | "genres" | "playlists" | null;
    page?: number;
    page_size?: number;
  }): Promise<{
    songs: Array<any>;
    artists: Array<any> | null;
    albums: Array<any> | null;
    genres: Array<any> | null;
    playlists: Array<any> | null;
    total_count: number;
    page: number;
    page_size: number;
    total_pages: number;
    has_next: boolean;
    has_prev: boolean;
    query_time_ms: number;
    applied_filters: any;
    sort_applied: any;
  }> {
    const startTime = performance.now();
    const query = params.query.toLowerCase();
    const page = params.page ?? 1;
    const pageSize = params.page_size ?? 50;
    const field = params.field ?? "all";

    let songs: any[] = [];
    let artists: any[] | null = null;
    let albums: any[] | null = null;

    // search songs
    if (field === "all" || field === "songs") {
      const allSongs = await querySongsWithDetails({ limit: 10000 });
      songs = allSongs.filter(
        (s) =>
          s.title?.toLowerCase().includes(query) ||
          s.artist_name?.toLowerCase().includes(query) ||
          s.album_title?.toLowerCase().includes(query)
      );
    }

    // search artists
    if (field === "all" || field === "artists") {
      const artistResults = await queryArtists({ limit: 1000 });
      artists = artistResults.filter((a) => a.artist?.name?.toLowerCase().includes(query));
    }

    // search albums
    if (field === "all" || field === "albums") {
      const albumResults = await queryAlbums({ limit: 1000 });
      albums = albumResults
        .filter((a) => a.album?.title?.toLowerCase().includes(query))
        .map((r) => adaptAlbumFromIDB(r));
    }

    const totalCount = songs.length + (artists?.length ?? 0) + (albums?.length ?? 0);
    const totalPages = Math.ceil(songs.length / pageSize);

    // paginate songs
    const startIdx = (page - 1) * pageSize;
    const paginatedSongs = enrichSongsWithImages(songs.slice(startIdx, startIdx + pageSize));

    return {
      songs: paginatedSongs,
      artists,
      albums,
      genres: null,
      playlists: null,
      total_count: totalCount,
      page,
      page_size: pageSize,
      total_pages: totalPages,
      has_next: page < totalPages,
      has_prev: page > 1,
      query_time_ms: performance.now() - startTime,
      applied_filters: null,
      sort_applied: null,
    };
  }

  // source metadata
  async getSourceInfo(): Promise<{
    type: "local" | "remote";
    name: string;
    song_count: number;
  }> {
    const results = await querySongsWithDetails({ limit: 100000 });

    return {
      type: "local",
      name: getLocalLibraryName(),
      song_count: results.length,
    };
  }

  // permission checks - local source always permits all actions
  canDeletePlaylist(_playlist: { created_by_id?: string | null }): boolean {
    return true;
  }

  canUpdatePlaylist(_playlist: { created_by_id?: string | null }): boolean {
    return true;
  }

  canDeleteSong(): boolean {
    return true;
  }

  canDeleteAlbum(): boolean {
    return true;
  }

  canDeleteArtist(): boolean {
    return true;
  }
}

// singleton instance
export const localDataSource = new LocalMusicDataSource();
