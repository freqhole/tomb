// remote data source implementation
// queries remote server for music library data via app/api/client facade
import {
  getClientForRemote,
  isAuthError,
  isNetworkError,
  isP2PTransportType,
  permissions,
  type ApiClient,
  type ApiQueryParams,
  type RemoteRef,
  type SafeParseResult,
} from "../../../app/api/client";
import type {
  AlbumSummary,
  ArtistSummary,
  FavoriteItem,
  FavoriteTarget,
  ListFavoritesParams,
  MusicDataSource,
  PaginatedResponse,
  PlaylistSummary,
  QueryParams,
  SearchField,
  SearchResponse,
  SuggestionsResponse,
} from "../types";
import type { VideoSummary, VideoSeries } from "../../../video/data/types";
import { adaptSongFromAPI, adaptApiImage, adaptApiUrls, type RemoteSong } from "./adapters";
import { setRemoteNeedsAuth } from "./authState";
import {
  markRemoteOffline,
  markRemoteOnline,
  getRemoteById,
} from "../../../app/services/remotes/remoteManager";
import { getCurrentUser } from "../currentState";
import { debug, error } from "../../../utils/logger";
import { getRemoteMediaUrl } from "../../../utils/urls";
import { readTauriPathAsFile } from "../../../utils/filePicker";
import { toast } from "../../../components/feedback/Toast";

// custom error class for remote offline errors - views can check for this type
export class RemoteOfflineError extends Error {
  readonly remoteId: string;
  readonly remoteName: string;

  constructor(remoteId: string, remoteName: string) {
    super(`${remoteName} is offline`);
    this.name = "RemoteOfflineError";
    this.remoteId = remoteId;
    this.remoteName = remoteName;
  }
}

// remote data source implementation
// uses session cookies for authentication (no api key needed)
export class RemoteMusicDataSource implements MusicDataSource {
  private remote: RemoteRef;
  private _remoteId: string; // cached non-optional remote_id
  private _client: ApiClient | null = null;
  // track if we've already shown the offline toast this session
  private hasShownOfflineToast = false;
  // track if this remote was ever marked offline (to avoid IDB checks on every request)
  private wasMarkedOffline = false;

  constructor(remote: RemoteRef) {
    if (!remote.remote_id) {
      throw new Error("remote_id required for RemoteMusicDataSource");
    }
    this.remote = remote;
    this._remoteId = remote.remote_id;
    // client is lazily initialized on first getClient() call
  }

  // lazily initialize the client (needed for app transport which requires async init)
  private async getClient(): Promise<ApiClient> {
    if (!this._client) {
      this._client = await getClientForRemote(this.remote);
    }
    return this._client;
  }

  // convenience accessors for common remote properties
  private get baseUrl(): string {
    return this.remote.base_url ?? "";
  }

  private get remoteId(): string {
    return this._remoteId;
  }

  // get HTTP URL for a blob, or undefined for Tauri-managed remotes
  // Tauri-managed remotes don't run an HTTP server - all blob access goes through IPC
  private getBlobHttpUrl(blobId: string): string | undefined {
    if (this.remote.is_charnel_managed) {
      return undefined;
    }
    return getRemoteMediaUrl(this.baseUrl, blobId);
  }

  // check a failed result for 401 auth errors and flag the remote if needed.
  // call this before throwing on any API failure.
  // NOTE: P2P remotes don't use HTTP auth, so we skip flagging them - 401-like
  // errors on P2P are likely permission/capability issues, not session expiry.
  private checkAuthError(result: SafeParseResult<unknown>): void {
    // skip for P2P remotes - they don't use HTTP session auth
    if (isP2PTransportType(this.remote)) {
      return;
    }
    if (isAuthError(result)) {
      setRemoteNeedsAuth(this.remoteId);
    }
  }

  // toast key for offline notifications (used for dismissing)
  private static OFFLINE_TOAST_KEY = "warning:remote-offline";

  // check a failed result for network errors (server unreachable).
  // marks the remote as offline and throws RemoteOfflineError.
  private async checkNetworkError(result: SafeParseResult<unknown>): Promise<void> {
    // debug: log failed results to help diagnose P2P error detection
    if (!result.success) {
      const issues = result.error.issues.map((i) => ({
        code: i.code,
        message: i.message,
        path: i.path,
      }));
      debug("remoteSource", `checkNetworkError: failed result`, { issues });
    }

    if (!isNetworkError(result)) return;

    debug("remoteSource", `detected network error for remote ${this.remoteId}`);

    // mark remote as offline in IDB
    await markRemoteOffline(this.remoteId);
    this.wasMarkedOffline = true;

    // get remote name for the error/toast
    const remote = await getRemoteById(this.remoteId);
    const remoteName = remote?.name ?? this.remoteId;

    // only show toast once per session to avoid spam
    debug(
      "remoteSource",
      `hasShownOfflineToast=${this.hasShownOfflineToast}, remoteName=${remoteName}`
    );
    if (!this.hasShownOfflineToast) {
      this.hasShownOfflineToast = true;
      debug("remoteSource", `showing offline toast for ${remoteName}`);
      // #TODO: i dunno, either improve this or actually yank it. currently: mostly annoying :/
      // toast.warning(`${remoteName} is offline`, {
      //   title: "remote-offline",
      //   persistent: true,
      //   action: {
      //     label: "switch to local",
      //     onClick: triggerSwitchToLocal,
      //   },
      // });
    }

    throw new RemoteOfflineError(this.remoteId, remoteName);
  }

  // combined check for failed requests - handles both network and auth errors.
  // call this before throwing on any API failure.
  // order: network error check first (may throw), then auth error check (just flags)
  private async handleFailedRequest(result: SafeParseResult<unknown>): Promise<void> {
    await this.checkNetworkError(result);
    this.checkAuthError(result);
  }

  // handle a successful request - clears offline status if needed.
  // call this after any successful API response.
  // only checks IDB if we previously marked offline (to avoid overhead on every request)
  //
  // TODO: this is called manually from a few key methods (getSongs, getAlbums, etc.)
  // which is awkward. better approach would be to handle this at the transport layer
  // (CharnelTransport, WasmTransport, HttpTransport) so all successful requests
  // automatically clear offline status without needing per-method calls.
  private async handleSuccessfulRequest(): Promise<void> {
    // skip check if we never marked this remote offline
    if (!this.wasMarkedOffline) return;

    // check if this remote is still marked offline
    const remote = await getRemoteById(this.remoteId);
    if (remote?.is_offline) {
      debug("remoteSource", `remote ${this.remoteId} is back online`);
      await markRemoteOnline(this.remoteId);
      // dismiss the persistent offline toast
      toast.dismissByKey(RemoteMusicDataSource.OFFLINE_TOAST_KEY);
      // reset flags so we can show toast again if it goes offline
      this.hasShownOfflineToast = false;
      this.wasMarkedOffline = false;
    }
  }

  // helper to convert our QueryParams to API QueryParams
  private buildApiParams(params?: QueryParams): ApiQueryParams {
    const filters: Record<string, any> = {};
    if (params?.hide_offline !== undefined) filters.hide_offline = params.hide_offline;
    if (params?.offline_only !== undefined) filters.offline_only = params.offline_only;
    if (params?.beloved !== undefined) filters.beloved = params.beloved;
    if (params?.top_rated !== undefined) filters.top_rated = params.top_rated;

    // map our individual filter fields to the filters object
    if (params?.artist_id) filters.artist_id = params.artist_id;
    if (params?.album_id) filters.album_id = params.album_id;
    if (params?.genre_id) filters.genre_id = params.genre_id;

    // map tag filters
    if (params?.include_tags && params.include_tags.length > 0) {
      filters.include_tags = params.include_tags;
    }
    if (params?.exclude_tags && params.exclude_tags.length > 0) {
      filters.exclude_tags = params.exclude_tags;
    }

    return {
      q: params?.search || null,
      search_fields: null,
      filters,
      sort_by: params?.sort_by || null,
      sort_direction: params?.sort_direction || null,
      limit: params?.limit || null,
      offset: params?.offset || null,
      user_id: null,
      favorites_only: null,
      min_rating: null,
      own_or_collaborative_only: params?.own_or_collaborative_only ?? null,
    };
  }

  // songs
  async getSongs(params?: QueryParams): Promise<PaginatedResponse<RemoteSong>> {
    const apiParams = this.buildApiParams(params);
    const result = await (await this.getClient()).music.querySongs(apiParams);

    if (!result.success) {
      await this.handleFailedRequest(result);
      throw new Error("failed to query songs");
    }

    // clear offline status on successful request
    await this.handleSuccessfulRequest();

    // adapt API response to our interface
    return {
      items: result.data.items.map((item) => adaptSongFromAPI(item, this.baseUrl, this.remoteId)),
      total: result.data.total_count,
      offset: result.data.offset,
      limit: result.data.limit,
      has_more: result.data.has_more,
    };
  }

  // shared by getSongById/getSongByBlake3 below - there's no dedicated
  // single-song endpoint, just the generic query filtered down to 1.
  private async getSingleSongByFilter(filters: Record<string, any>): Promise<RemoteSong | null> {
    const result = await (
      await this.getClient()
    ).music.querySongs({
      q: null,
      search_fields: null,
      filters,
      sort_by: null,
      sort_direction: null,
      limit: 1,
      offset: null,
      user_id: null,
      favorites_only: null,
      min_rating: null,
    });

    if (!result.success || result.data.items.length === 0) {
      if (!result.success) await this.handleFailedRequest(result);
      return null;
    }

    return adaptSongFromAPI(result.data.items[0], this.baseUrl, this.remoteId);
  }

  async getSongById(id: string): Promise<RemoteSong | null> {
    return this.getSingleSongByFilter({ song_ids: [id] });
  }

  /** find a song on this remote by its content-addressed blake3 hash - the
   *  only reliable cross-remote song identifier (sha256 is deprecated).
   *  used to mirror a favorite onto a matching local-library copy, see
   *  favorites.ts's mirrorFavoriteToLocalSong. */
  async getSongByBlake3(blake3: string): Promise<RemoteSong | null> {
    // server expects an array here (same shape as song_ids above) - a bare
    // string silently fails `.as_array()` server-side and the filter gets
    // dropped entirely, turning this into an unfiltered "first song" query.
    return this.getSingleSongByFilter({ media_blob_blake3: [blake3] });
  }

  async getSongsByIds(ids: string[]): Promise<RemoteSong[]> {
    if (ids.length === 0) return [];

    // batch fetch all songs in a single request using song_ids filter
    const filters: Record<string, any> = { song_ids: ids };
    const result = await (
      await this.getClient()
    ).music.querySongs({
      q: null,
      search_fields: null,
      filters,
      sort_by: null,
      sort_direction: null,
      limit: ids.length,
      offset: null,
      user_id: null,
      favorites_only: null,
      min_rating: null,
    });

    if (!result.success) {
      await this.handleFailedRequest(result);
      return [];
    }

    // build a map for fast lookup and preserve original order
    const songMap = new Map<string, RemoteSong>();
    for (const item of result.data.items) {
      const song = adaptSongFromAPI(item, this.baseUrl, this.remoteId);
      songMap.set(song.id, song);
    }

    // return songs in the same order as the input IDs, filtering out any not found
    return ids.map((id) => songMap.get(id)).filter((s): s is RemoteSong => s != null);
  }

  // albums
  async getAlbums(params?: QueryParams): Promise<PaginatedResponse<AlbumSummary>> {
    const apiParams = this.buildApiParams(params);
    debug("remoteSource", "getAlbums request", { apiParams });
    const result = await (await this.getClient()).music.queryAlbums(apiParams);
    debug("remoteSource", "getAlbums response", {
      success: result.success,
      itemCount: result.success ? result.data.items.length : 0,
      total: result.success ? result.data.total_count : 0,
      firstId: result.success ? result.data.items[0]?.album.id : undefined,
      error: result.success ? undefined : result.error,
    });

    if (!result.success) {
      await this.handleFailedRequest(result);
      throw new Error("failed to query albums");
    }

    // clear offline status on successful request
    await this.handleSuccessfulRequest();

    // adapt API response to our interface
    return {
      items: result.data.items.map((item) => {
        return {
          album_id: item.album.id,
          is_offline: item.is_offline,
          title: item.album.title,
          artist_id: item.artist?.id || "",
          artist_name: item.artist?.name || "unknown artist",
          album_type: item.album.album_type,
          year: undefined, // TODO: extract year from release_date if present
          release_date: item.album.release_date ?? undefined,
          label: item.album.label ?? undefined,
          genres: item.album.genres ?? undefined,
          taxons: item.album.taxons ?? undefined,
          song_count: item.album.song_count,
          total_duration: item.album.total_duration,
          images:
            item.images && item.images.length > 0
              ? item.images.map((img) => adaptApiImage(img, this.baseUrl, this.remoteId))
              : undefined,
          urls: adaptApiUrls(item.album.urls),
          is_favorite: item.is_favorite ?? undefined,
          user_rating: item.rating ?? undefined,
          tags: item.album_tags ?? undefined,
          created_at: item.album.created_at,
          updated_at: item.album.updated_at,
          created_by_username: item.album.created_by_username ?? undefined,
          updated_by_username: item.album.updated_by_username ?? undefined,
          metadata: item.album.metadata ?? null,
          mb_lookup_status: item.album.mb_lookup_status ?? null,
          mb_lookup_at: item.album.mb_lookup_at ?? null,
          mb_lookup_by: item.album.mb_lookup_by ?? null,
        };
      }),
      total: result.data.total_count,
      offset: result.data.offset,
      limit: result.data.limit,
      has_more: result.data.has_more,
    };
  }

  async getAlbumSongs(
    albumId: string,
    params?: QueryParams
  ): Promise<PaginatedResponse<RemoteSong>> {
    const apiParams = this.buildApiParams({
      ...params,
      album_id: albumId,
    });

    const result = await (await this.getClient()).music.querySongs(apiParams);

    if (!result.success) {
      await this.handleFailedRequest(result);
      throw new Error("failed to query album songs");
    }

    // clear offline status on a successful album-songs fetch
    await this.handleSuccessfulRequest();

    return {
      items: result.data.items.map((item) => adaptSongFromAPI(item, this.baseUrl, this.remoteId)),
      total: result.data.total_count,
      offset: result.data.offset,
      limit: result.data.limit,
      has_more: result.data.has_more,
    };
  }

  // artists
  async getArtists(params?: QueryParams): Promise<PaginatedResponse<ArtistSummary>> {
    const apiParams = this.buildApiParams(params);
    const result = await (await this.getClient()).music.queryArtists(apiParams);

    if (!result.success) {
      await this.handleFailedRequest(result);
      throw new Error("failed to query artists");
    }

    // clear offline status on successful request
    await this.handleSuccessfulRequest();

    // adapt API response to our interface
    return {
      items: result.data.items.map((item) => {
        return {
          artist_id: item.artist.id,
          is_offline: item.is_offline,
          name: item.artist.name,
          bio: item.artist.bio,
          album_count: item.album_count,
          song_count: item.song_count,
          total_duration: item.total_duration ? Math.floor(item.total_duration / 1000) : 0, // convert ms to seconds
          images:
            item.images && item.images.length > 0
              ? item.images.map((img) => adaptApiImage(img, this.baseUrl, this.remoteId))
              : undefined,
          urls: adaptApiUrls(item.artist.urls),
          is_favorite: item.is_favorite ?? undefined,
          user_rating: item.rating ?? undefined,
        };
      }),
      total: result.data.total_count,
      offset: result.data.offset,
      limit: result.data.limit,
      has_more: result.data.has_more,
    };
  }

  async getArtistSongs(
    artistId: string,
    params?: QueryParams
  ): Promise<PaginatedResponse<RemoteSong>> {
    const apiParams = this.buildApiParams({
      ...params,
      artist_id: artistId,
    });

    const result = await (await this.getClient()).music.querySongs(apiParams);

    if (!result.success) {
      await this.handleFailedRequest(result);
      throw new Error("failed to query artist songs");
    }

    const mappedItems = result.data.items.map((item) =>
      adaptSongFromAPI(item, this.baseUrl, this.remoteId)
    );

    return {
      items: mappedItems,
      total: result.data.total_count,
      offset: result.data.offset,
      limit: result.data.limit,
      has_more: result.data.has_more,
    };
  }

  // genres + getGenreSongs were removed during the taxonomy refactor —
  // genres are now a kind under the unified taxonomy api. fetch via
  // queryTaxons({ kind_slug: 'genre' }) and follow the album_taxonz
  // links from there.

  // playlists
  async getPlaylists(params?: QueryParams): Promise<PaginatedResponse<PlaylistSummary>> {
    const apiParams = this.buildApiParams(params);
    const result = await (await this.getClient()).music.listPlaylists(apiParams);

    if (!result.success) {
      await this.handleFailedRequest(result);
      throw new Error("failed to query playlists");
    }

    // clear offline status on successful request
    await this.handleSuccessfulRequest();

    // adapt API response to our interface
    return {
      items: result.data.items.map((item) => ({
        playlist_id: item.playlist.id,
        title: item.playlist.title,
        description: item.playlist.description ?? null,
        is_public: item.playlist.is_public === 1,
        collaborative: item.playlist.collaborative === 1,
        private: item.playlist.private === 1,
        images:
          item.playlist.images && item.playlist.images.length > 0
            ? item.playlist.images.map((img) => adaptApiImage(img, this.baseUrl, this.remoteId))
            : undefined,
        urls: adaptApiUrls(item.playlist.urls),
        song_count: item.song_count,
        created_at: item.playlist.created_at * 1000, // convert seconds to milliseconds
        updated_at: item.playlist.updated_at * 1000, // convert seconds to milliseconds
        is_favorite: item.is_favorite ?? undefined,
        created_by_id: item.playlist.created_by_id,
        created_by_username: item.playlist.created_by_username,
        play_count: item.play_count ?? null,
      })),
      total: result.data.total_count,
      offset: result.data.offset,
      limit: result.data.limit,
      has_more: result.data.has_more,
    };
  }

  async getPlaylistSongs(
    playlistId: string,
    params?: QueryParams
  ): Promise<PaginatedResponse<RemoteSong>> {
    const result = await (
      await this.getClient()
    ).music.queryPlaylistSongs({
      playlist_id: playlistId,
      q: params?.search || null,
      sort_by: params?.sort_by || null,
      sort_direction: params?.sort_direction || null,
      limit: params?.limit || null,
      offset: params?.offset || null,
    });

    if (!result.success) {
      await this.handleFailedRequest(result);
      throw new Error("failed to query playlist songs");
    }

    // adapt API response to our interface
    // playlist songs have same structure as regular song queries, plus
    // this playlist's shared position/added_at (see Song's
    // playlist_item_position/playlist_item_added_at doc comment)
    return {
      items: result.data.items.map((item) => ({
        ...adaptSongFromAPI(item.details, this.baseUrl, this.remoteId),
        playlist_item_position: item.position,
        playlist_item_added_at: item.added_at,
      })),
      total: result.data.total_count,
      offset: result.data.offset,
      limit: result.data.limit,
      has_more: result.data.has_more,
    };
  }

  async createPlaylist(params: {
    title: string;
    description?: string | null;
    is_public?: boolean;
  }): Promise<PlaylistSummary> {
    const result = await (
      await this.getClient()
    ).music.createPlaylist({
      id: null,
      title: params.title,
      description: params.description || null,
      is_public: params.is_public ?? false,
      created_by_id: null, // server will use authenticated user
    });

    if (!result.success) {
      await this.handleFailedRequest(result);
      console.error("create playlist failed:", result);
      throw new Error("failed to create playlist - check console for details");
    }

    return {
      playlist_id: result.data.id,
      title: result.data.title,
      description: result.data.description ?? null,
      is_public: result.data.is_public === 1,
      collaborative: result.data.collaborative === 1,
      private: result.data.private === 1,
      song_count: result.data.song_count,
      created_at: result.data.created_at * 1000, // convert seconds to milliseconds
      updated_at: result.data.updated_at * 1000, // convert seconds to milliseconds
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
      entity_urls?: Array<{ id?: string | null; name?: string | null; url: string }>;
    }
  ): Promise<PlaylistSummary> {
    const result = await (
      await this.getClient()
    ).music.updatePlaylist({
      playlist_id: playlistId,
      title: params.title || null,
      description: params.description || null,
      is_public: params.is_public ?? null,
      collaborative: params.collaborative ?? null,
      private: params.private ?? null,
      entity_urls:
        params.entity_urls?.map((u) => ({ id: u.id ?? null, name: u.name ?? null, url: u.url })) ??
        null,
      updated_by: null, // server will use authenticated user
    });

    if (!result.success) {
      await this.handleFailedRequest(result);
      throw new Error("failed to update playlist");
    }

    return {
      playlist_id: result.data.id,
      title: result.data.title,
      description: result.data.description ?? null,
      is_public: result.data.is_public === 1,
      collaborative: result.data.collaborative === 1,
      private: result.data.private === 1,
      song_count: result.data.song_count,
      created_at: result.data.created_at * 1000, // convert seconds to milliseconds
      updated_at: result.data.updated_at * 1000, // convert seconds to milliseconds
    };
  }

  async deletePlaylist(playlistId: string): Promise<void> {
    const result = await (
      await this.getClient()
    ).music.deletePlaylist({
      playlist_id: playlistId,
    });

    if (!result.success) {
      await this.handleFailedRequest(result);
      throw new Error("failed to delete playlist");
    }
  }

  async deleteSong(songId: string): Promise<void> {
    const result = await (
      await this.getClient()
    ).music.deleteSong({
      id: songId,
      user_id: null,
    });

    if (!result.success) {
      await this.handleFailedRequest(result);
      throw new Error("failed to delete song");
    }
  }

  async bulkDeleteSongs(
    songIds: string[]
  ): Promise<{ deleted_count: number; failed_ids: string[] }> {
    const result = await (
      await this.getClient()
    ).music.bulkDeleteSongs({
      song_ids: songIds,
      user_id: null,
    });

    if (!result.success) {
      await this.handleFailedRequest(result);
      throw new Error("failed to bulk delete songs");
    }

    if (!result.data.success) {
      throw new Error(result.data.message || "failed to bulk delete songs");
    }

    return {
      deleted_count: result.data.deleted_count,
      failed_ids: result.data.failed_ids,
    };
  }

  async bulkClearSongArtwork(
    songIds: string[]
  ): Promise<{ cleared_count: number; failed_ids: string[] }> {
    const result = await (
      await this.getClient()
    ).music.bulkClearSongArtwork({
      song_ids: songIds,
    });

    if (!result.success) {
      await this.handleFailedRequest(result);
      throw new Error("failed to clear song artwork");
    }

    if (!result.data.success) {
      throw new Error(result.data.message || "failed to clear song artwork");
    }

    return {
      cleared_count: result.data.cleared_count,
      failed_ids: result.data.failed_ids,
    };
  }

  async deleteAlbum(albumId: string): Promise<void> {
    const result = await (
      await this.getClient()
    ).music.deleteAlbum({
      id: albumId,
      user_id: null,
    });

    if (!result.success) {
      await this.handleFailedRequest(result);
      throw new Error("failed to delete album");
    }
  }

  async deleteArtist(artistId: string): Promise<void> {
    const result = await (
      await this.getClient()
    ).music.deleteArtist({
      id: artistId,
      user_id: null,
    });

    if (!result.success) {
      await this.handleFailedRequest(result);
      throw new Error("failed to delete artist");
    }
  }

  async reorderPlaylistSongs(
    playlistId: string,
    songIds: string[],
    newPosition: number
  ): Promise<void> {
    const result = await (
      await this.getClient()
    ).music.reorderPlaylistSongs({
      playlist_id: playlistId,
      song_ids: songIds,
      new_position: newPosition,
    });

    if (!result.success) {
      await this.handleFailedRequest(result);
      throw new Error("failed to reorder playlist songs");
    }
  }

  async reorderPlaylistItems(
    playlistId: string,
    orderedItems: Array<{ entity_type: "song" | "video"; entity_id: string }>
  ): Promise<void> {
    const result = await (
      await this.getClient()
    ).entities.reorderPlaylistItems({
      playlist_id: playlistId,
      ordered_entity_refs: orderedItems,
    });

    if (!result.success) {
      await this.handleFailedRequest(result);
      throw new Error("failed to reorder playlist items");
    }
  }

  // search suggestions
  async searchSuggestions(params: {
    field: SearchField;
    partial: string;
    page?: number;
    page_size?: number;
  }): Promise<SuggestionsResponse> {
    const result = await (
      await this.getClient()
    ).music.suggestions({
      field: params.field,
      partial: params.partial,
      page: params.page || 1,
      page_size: params.page_size || 10,
      context: null,
    });

    if (!result.success) {
      await this.handleFailedRequest(result);
      throw new Error("failed to get search suggestions");
    }

    return result.data;
  }

  // full search
  async search(params: {
    query: string;
    field?: SearchField | null;
    page?: number;
    page_size?: number;
  }): Promise<SearchResponse> {
    const result = await (
      await this.getClient()
    ).music.search({
      query: params.query,
      field: params.field || null,
      page: params.page || null,
      page_size: params.page_size || null,
      context: null,
    });

    if (!result.success) {
      await this.handleFailedRequest(result);
      throw new Error("failed to search");
    }

    // clear offline status on successful request
    await this.handleSuccessfulRequest();

    return result.data;
  }

  // favorites
  async listFavorites(params?: ListFavoritesParams): Promise<PaginatedResponse<FavoriteItem>> {
    const result = await (
      await this.getClient()
    ).music.listFavorites({
      user_id: null, // server uses authenticated user from session
      target_type: params?.target_type || null,
      offset: params?.offset ?? null,
      limit: params?.limit ?? null,
    });

    if (!result.success || !result.data) {
      if (!result.success) await this.handleFailedRequest(result);
      const errorMsg =
        result.success === false && "error" in result
          ? JSON.stringify(result.error)
          : "unknown error";
      throw new Error(`failed to list favorites: ${errorMsg}`);
    }

    // transform API's discriminated union to app's discriminated union
    const items: FavoriteItem[] = result.data.favorites.map((apiFav) => {
      switch (apiFav.type) {
        case "song":
          return {
            type: "song" as const,
            favorited_at: apiFav.favorited_at,
            data: adaptSongFromAPI(apiFav.song, this.baseUrl, this.remoteId),
          };
        case "album":
          return {
            type: "album" as const,
            favorited_at: apiFav.favorited_at,
            data: {
              album_id: apiFav.album.album.id,
              title: apiFav.album.album.title,
              artist_id: apiFav.album.artist?.id || "",
              artist_name: apiFav.album.artist?.name || "unknown artist",
              album_type: apiFav.album.album.album_type,
              year: undefined,
              release_date: apiFav.album.album.release_date || undefined,
              label: apiFav.album.album.label || undefined,
              genres: apiFav.album.album.genres || undefined,
              taxons: apiFav.album.album.taxons || undefined,
              song_count: apiFav.album.album.song_count,
              total_duration: apiFav.album.album.total_duration,
              images:
                apiFav.album.images && apiFav.album.images.length > 0
                  ? apiFav.album.images.map((img) => ({
                      remote_blob_id: img.blob_id,
                      remote_url: this.getBlobHttpUrl(img.blob_id),
                      remote_server_id: this.remoteId,
                      is_primary: img.is_primary ? true : false,
                      blob_type: "thumbnail" as const,
                    }))
                  : undefined,
              is_favorite: apiFav.album.is_favorite,
              user_rating: apiFav.album.rating,
              tags: apiFav.album.album_tags || undefined,
              created_at: apiFav.album.album.created_at,
              updated_at: apiFav.album.album.updated_at,
              created_by_username: apiFav.album.album.created_by_username ?? undefined,
              updated_by_username: apiFav.album.album.updated_by_username ?? undefined,
            } as AlbumSummary,
          };
        case "artist":
          return {
            type: "artist" as const,
            favorited_at: apiFav.favorited_at,
            data: {
              artist_id: apiFav.artist.artist.id,
              name: apiFav.artist.artist.name,
              bio: apiFav.artist.artist.bio,
              album_count: apiFav.artist.album_count,
              song_count: apiFav.artist.song_count,
              total_duration: apiFav.artist.total_duration
                ? Math.floor(apiFav.artist.total_duration / 1000)
                : 0,
              images:
                apiFav.artist.images && apiFav.artist.images.length > 0
                  ? apiFav.artist.images.map((img) => ({
                      remote_blob_id: img.blob_id,
                      remote_url: this.getBlobHttpUrl(img.blob_id),
                      remote_server_id: this.remoteId,
                      is_primary: img.is_primary ? true : false,
                      blob_type: "thumbnail" as const,
                    }))
                  : undefined,
              is_favorite: apiFav.artist.is_favorite,
              user_rating: apiFav.artist.rating,
            } as ArtistSummary,
          };
        case "playlist":
          return {
            type: "playlist" as const,
            favorited_at: apiFav.favorited_at,
            data: {
              playlist_id: apiFav.playlist.playlist.id,
              title: apiFav.playlist.playlist.title,
              description: apiFav.playlist.playlist.description,
              is_public: apiFav.playlist.playlist.is_public === 1,
              collaborative: apiFav.playlist.playlist.collaborative === 1,
              private: apiFav.playlist.playlist.private === 1,
              images: (apiFav.playlist.playlist.images || []).map((img) => ({
                remote_blob_id: img.blob_id,
                remote_url: this.getBlobHttpUrl(img.blob_id),
                remote_server_id: this.remoteId,
                is_primary: img.is_primary === 1,
                blob_type: img.blob_type as "thumbnail" | "waveform",
              })),
              song_count: apiFav.playlist.song_count,
              created_at: apiFav.playlist.playlist.created_at * 1000,
              updated_at: apiFav.playlist.playlist.updated_at * 1000,
              is_favorite: apiFav.playlist.is_favorite,
            } as PlaylistSummary,
          };
        case "video":
          return {
            type: "video" as const,
            favorited_at: apiFav.favorited_at,
            data: {
              ...apiFav.video,
              added_at: apiFav.video.created_at,
              source_type: "remote",
              remote_server_id: this.remoteId,
              opfs_path: null,
              poster_opfs_path: null,
            } as unknown as VideoSummary,
          };
        case "video_series":
          return {
            type: "video_series" as const,
            favorited_at: apiFav.favorited_at,
            data: {
              ...apiFav.series,
              remote_server_id: this.remoteId,
            } as VideoSeries,
          };
      }
    });

    return {
      items,
      total: result.data.total_count,
      offset: result.data.offset,
      limit: result.data.limit,
      has_more: result.data.has_more,
    };
  }

  // mutations
  async setFavorite(params: {
    targetType: FavoriteTarget;
    targetId: string;
    isFavorite: boolean;
  }): Promise<void> {
    const result = await (
      await this.getClient()
    ).entities.setFavorite({
      user_id: null, // server will use authenticated user from session
      target_type: params.targetType,
      target_id: params.targetId,
      is_favorite: params.isFavorite,
    });

    if (!result.success) {
      await this.handleFailedRequest(result);
      const errorMsg = "error" in result ? JSON.stringify(result.error) : "unknown error";
      throw new Error(`failed to set favorite: ${errorMsg}`);
    }

    if (!result.data?.success) {
      throw new Error(result.data?.message || "failed to set favorite");
    }
  }

  async setRating(params: {
    targetType: "song" | "album" | "artist" | "video";
    targetId: string;
    rating: number;
  }): Promise<void> {
    // validate rating
    if (params.rating < 0 || params.rating > 5) {
      throw new Error("rating must be between 0 and 5");
    }

    const result = await (
      await this.getClient()
    ).entities.setRating({
      user_id: null, // server will use authenticated user from session
      target_type: params.targetType,
      target_id: params.targetId,
      rating: params.rating,
    });

    if (!result.success) {
      await this.handleFailedRequest(result);
      const errorMsg = "error" in result ? JSON.stringify(result.error) : "unknown error";
      throw new Error(`failed to set rating: ${errorMsg}`);
    }

    if (!result.data?.success) {
      throw new Error(result.data?.message || "failed to set rating");
    }
  }

  async updateArtist(params: {
    artist_id: string;
    name?: string;
    bio?: string;
    entity_urls?: Array<{ id?: string | null; name?: string | null; url: string }>;
  }): Promise<void> {
    const result = await (
      await this.getClient()
    ).music.updateArtist({
      artist_id: params.artist_id,
      name: params.name ?? null,
      bio: params.bio ?? null,
      entity_urls:
        params.entity_urls?.map((u) => ({ id: u.id ?? null, name: u.name ?? null, url: u.url })) ??
        null,
      updated_by: null,
    });

    if (!result.success) {
      await this.handleFailedRequest(result);
      throw new Error("failed to update artist");
    }
  }

  async updateAlbum(params: {
    album_id: string;
    title?: string;
    artist_id?: string;
    artist_name?: string;
    album_type?: string;
    release_date?: string;
    label?: string;
    // genre_ids / genres were removed from the album-update payload
    // during the taxonomy refactor — clients now manage album genres
    // (and every other taxon kind) via the dedicated taxonomy routes
    // (`add_album_taxon` / `remove_album_taxon` / `find_or_create_taxon`).
    year?: number;
    entity_urls?: Array<{ id?: string | null; name?: string | null; url: string }>;
    merge_into_album_id?: string;
  }): Promise<{ album_id: string }> {
    const result = await (
      await this.getClient()
    ).music.updateAlbum({
      album_id: params.album_id,
      title: params.title ?? null,
      artist_id: params.artist_id ?? null,
      artist_name: params.artist_name ?? null,
      album_type: params.album_type ?? null,
      release_date: params.release_date ?? null,
      label: params.label ?? null,
      entity_urls:
        params.entity_urls?.map((u) => ({ id: u.id ?? null, name: u.name ?? null, url: u.url })) ??
        null,
      updated_by: null,
      merge_into_album_id: params.merge_into_album_id ?? null,
    });

    if (!result.success) {
      await this.handleFailedRequest(result);
      throw new Error("failed to update album");
    }
    // server may rekey the album (deterministic id from title/artist),
    // so surface the canonical id from the response — falling back to the
    // input when the server didn't return a fresh row.
    return { album_id: result.data?.id ?? params.album_id };
  }

  async updateSong(params: {
    song_ids: string[];
    title?: string | null;
    artist?: string | null;
    artist_id?: string | null;
    album?: string | null;
    album_id?: string | null;
    album_type?: string | null;
    populate_track_artist?: boolean;
    aggregate_album_images?: boolean;
    genre?: string | null;
    genre_id?: string | null;
    track_number?: number | null;
    disc_number?: number | null;
    year?: number | null;
    duration?: number | null;
    bpm?: number | null;
    lyrics?: string | null;
    track_artist?: string | null;
    entity_urls?: Array<{ id?: string; name?: string | null; url: string }>;
    user_id?: string | null;
    updated_by?: string | null;
  }): Promise<void> {
    // map simpler params to API schema
    // prefer _id fields when available, fall back to string name fields
    const apiParams = {
      song_ids: params.song_ids,
      title: params.title,
      artist_id: params.artist_id, // direct ID (preferred)
      artist_name: params.artist, // name fallback
      album_id: params.album_id, // direct ID (preferred)
      album_title: params.album, // name fallback
      album_type: params.album_type,
      populate_track_artist: params.populate_track_artist,
      aggregate_album_images: params.aggregate_album_images,
      track_number: params.track_number,
      disc_number: params.disc_number,
      year: params.year,
      duration: params.duration,
      bpm: params.bpm,
      lyrics: params.lyrics,
      track_artist: params.track_artist,
      genre: params.genre,
      entity_urls: params.entity_urls,
      user_id: params.user_id,
      updated_by: params.updated_by,
    };

    const result = await (await this.getClient()).music.updateSongs(apiParams);

    if (!result.success) {
      await this.handleFailedRequest(result);
      const err = result.error;
      console.error("updateSongs failed:", err);
      throw new Error(`failed to update song: ${err?.message || JSON.stringify(err)}`);
    }
  }

  async getTags(): Promise<{ tag_id: string; name: string; created_at: number }[]> {
    const result = await (await this.getClient()).music.listTags();

    if (!result.success) {
      await this.handleFailedRequest(result);
      throw new Error("failed to get tags");
    }

    return result.data.map((tag: any) => ({
      tag_id: tag.id,
      name: tag.name,
      created_at: tag.created_at,
    }));
  }

  async addTag(_params: { name: string }): Promise<void> {
    // Note: there may not be an addTag endpoint, might need to be done via album/song tagging
    throw new Error("addTag not implemented for remote source");
  }

  async deleteTag(_params: { name: string }): Promise<void> {
    // Note: there may not be a deleteTag endpoint
    throw new Error("deleteTag not implemented for remote source");
  }

  // source metadata
  async getSourceInfo(): Promise<{
    type: "local" | "remote";
    name: string;
    song_count: number;
  }> {
    // use whoami to get server info
    const result = await (await this.getClient()).auth.whoami();

    if (!result.success) {
      await this.handleFailedRequest(result);
      throw new Error("failed to get source info");
    }

    return {
      type: "remote",
      name: result.data.username || this.baseUrl,
      song_count: 0, // TODO: get actual song count from API
    };
  }

  // album tags
  async getAlbumTags(albumId: string): Promise<string[]> {
    const result = await (await this.getClient()).music.getAlbumsTags({ album_ids: [albumId] });
    if (!result.success) {
      await this.handleFailedRequest(result);
      throw new Error("failed to get album tags");
    }
    return result.data.filter((t: any) => t.tag).map((t: any) => t.tag.name);
  }

  async addTagsToAlbum(albumId: string, tagNames: string[]): Promise<void> {
    const result = await (
      await this.getClient()
    ).music.addAlbumsTags({ album_ids: [albumId], tag_ids: [], tag_names: tagNames });
    if (!result.success) {
      await this.handleFailedRequest(result);
      throw new Error("failed to add tags to album");
    }
  }

  async removeTagsFromAlbum(albumId: string, tagIds: string[]): Promise<void> {
    const result = await (
      await this.getClient()
    ).music.removeAlbumsTags({ album_ids: [albumId], tag_ids: tagIds });
    if (!result.success) {
      await this.handleFailedRequest(result);
      throw new Error("failed to remove tags from album");
    }
  }

  // image operations - delegate to API client
  async uploadImage(params: {
    file?: File;
    filePath?: string;
    entityType: "song" | "artist" | "album" | "playlist";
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

    // path-based upload (client.upload.imageByPath) only works for the
    // local charnel-managed library: CharnelLocalTransport's server IS the
    // same process/filesystem, so the server can read `file_path` off its
    // own disk directly (see grimoire's offal/upload — that mode is
    // explicitly documented as a same-machine/IPC optimization). for a
    // genuine P2P remote (a different machine), CharnelTransport's
    // uploadByPath just forwards the raw local path as JSON — the remote
    // peer has no access to that path and 400s trying to read it (this was
    // the actual "p2p image upload fails" bug: the request looked
    // identical to a normal http POST since both hit the same
    // /api/upload/image route, but the body only contained an
    // unreachable file_path instead of image bytes). a plain http remote
    // can't use file_path either (transport.uploadByPath is undefined for
    // HttpTransport, so imageByPath would fail with "not supported by this
    // transport"). tauri's native file dialog only ever hands back a path
    // (never a `File`) though, so for anything other than the local
    // library we read the bytes ourselves and upload those instead.
    const canUploadByPath = !!params.filePath && !!this.remote.is_charnel_managed;

    let result;
    if (canUploadByPath) {
      result = await client.upload.imageByPath(params.filePath!, associateOpts);
    } else if (params.filePath) {
      const file = await readTauriPathAsFile(params.filePath);
      result = await client.upload.image(file, associateOpts);
    } else if (params.file) {
      result = await client.upload.image(params.file, associateOpts);
    } else {
      throw new Error("either file or filePath must be provided");
    }

    if (!result.success) {
      await this.handleFailedRequest(result);
      throw new Error("failed to upload image");
    }

    return { blob_id: result.data.blob_id, job_id: result.data.job_id };
  }

  async getEntityImages(params: {
    entityType: "song" | "artist" | "album" | "playlist";
    entityId: string;
  }): Promise<string[]> {
    // map entity type to API function
    switch (params.entityType) {
      case "artist": {
        const result = await (
          await this.getClient()
        ).music.getArtistImages({ id: params.entityId });
        if (!result.success) {
          await this.handleFailedRequest(result);
          throw new Error("failed to get artist images");
        }
        // for Tauri-managed remotes, getBlobHttpUrl returns undefined - filter those out
        return result.data
          .map((blobId: string) => this.getBlobHttpUrl(blobId))
          .filter((url): url is string => url !== undefined);
      }
      case "album":
      case "song":
      case "playlist":
        // TODO: implement album/song/playlist image APIs once available
        return [];
      default:
        throw new Error(`unsupported entity type: ${params.entityType}`);
    }
  }

  async removeImage(params: {
    entityType: "song" | "artist" | "album" | "playlist";
    entityId: string;
    blobId: string;
  }): Promise<void> {
    debug("remoteSource", "removeImage called with:", params);

    const result = await (
      await this.getClient()
    ).music.deleteImage({
      entity_type: params.entityType,
      entity_id: params.entityId,
      blob_id: params.blobId,
    });

    debug("remoteSource", "deleteImage result:", result);

    if (!result.success) {
      await this.handleFailedRequest(result);
      error("remoteSource", "deleteImage failed:", result);
      throw new Error("failed to remove image");
    }
  }

  async setPrimaryImage(params: {
    entityType: "song" | "artist" | "album" | "playlist";
    entityId: string;
    blobId: string;
  }): Promise<void> {
    const result = await (
      await this.getClient()
    ).music.setPrimaryImage({
      entity_type: params.entityType,
      entity_id: params.entityId,
      blob_id: params.blobId,
    });

    if (!result.success) {
      await this.handleFailedRequest(result);
      throw new Error("failed to set primary image");
    }
  }

  // permission checks - use api-client permission helpers with current user context
  canDeletePlaylist(playlist: { created_by_id?: string | null }): boolean {
    const user = getCurrentUser();
    if (!user) return false;
    return permissions.canDeletePlaylist(user.userId, playlist.created_by_id ?? null, user.role);
  }

  canUpdatePlaylist(playlist: { created_by_id?: string | null }): boolean {
    const user = getCurrentUser();
    if (!user) return false;
    return permissions.canUpdatePlaylist(user.userId, playlist.created_by_id ?? null, user.role);
  }

  canDeleteSong(): boolean {
    const user = getCurrentUser();
    if (!user) return false;
    return permissions.canDeleteSong(user.role);
  }

  canDeleteAlbum(): boolean {
    const user = getCurrentUser();
    if (!user) return false;
    return permissions.canDeleteAlbum(user.role);
  }

  canDeleteArtist(): boolean {
    const user = getCurrentUser();
    if (!user) return false;
    return permissions.canDeleteArtist(user.role);
  }

  // playback session operations
  async getPlaybackSession(sessionId: string): Promise<import("../types").PlaybackSession | null> {
    const result = await (await this.getClient()).music.getPlaybackSession(sessionId);
    if (!result.success) {
      await this.handleFailedRequest(result);
      return null;
    }
    const data = result.data;
    return {
      id: data.id,
      user_id: data.user_id,
      session_type: data.session_type,
      entity_id: data.entity_id ?? null,
      label: data.label,
      status: data.status,
      items: data.items,
      total_items: data.total_items,
      items_completed: data.items_completed,
      current_item_index: data.current_item_index,
      current_item_position_ms: data.current_item_position_ms ?? null,
      progress_percent: data.progress_percent ?? null,
      total_duration_ms: data.total_duration_ms,
      played_duration_ms: data.played_duration_ms,
      created_at: data.created_at,
      updated_at: data.updated_at,
    };
  }

  async deletePlaybackSession(sessionId: string): Promise<void> {
    const result = await (await this.getClient()).music.deletePlaybackSession(sessionId);
    if (!result.success) {
      await this.handleFailedRequest(result);
      throw new Error("failed to delete playback session");
    }
  }

  async deleteFeedEvent(feedEventId: string): Promise<void> {
    const result = await (await this.getClient()).music.deleteFeedEvent(feedEventId);
    if (!result.success) {
      await this.handleFailedRequest(result);
      throw new Error("failed to delete feed event");
    }
  }

  // musicbrainz operations
  async searchMusicbrainzReleases(params: {
    artist: string | null;
    release: string | null;
    limit: number | null;
    offset: number | null;
  }): Promise<import("../types").MbSearchReleasesResponse | null> {
    const result = await (await this.getClient()).music.searchMusicbrainzReleases(params);
    if (!result.success) {
      await this.handleFailedRequest(result);
      return null;
    }
    return result.data as import("../types").MbSearchReleasesResponse;
  }

  async getMusicbrainzRelease(mbid: string): Promise<import("../types").MbReleaseDetail | null> {
    const result = await (await this.getClient()).music.getMusicbrainzRelease({ mbid });
    if (!result.success) {
      await this.handleFailedRequest(result);
      return null;
    }
    return result.data as import("../types").MbReleaseDetail;
  }

  // ---------------------------------------------------------------------
  // phase 11 / phase 9 — cross-remote walk routes.
  // thin wrappers around the new offal endpoints; the graph view uses
  // these for lazy walk-expansion when the user clicks on an entity
  // or drills into a (kind, value) hub.

  // list albums belonging to a (kind, value_norm) taxon on this remote.
  // returns null on failure (caller decides whether to retry / surface).
  async albumsByValue(params: {
    kind: string;
    value_norm: string;
    limit?: number | null;
    offset?: number | null;
  }): Promise<import("@freqhole/api-client").AlbumsByValueResponse | null> {
    const result = await (
      await this.getClient()
    ).music.albumsByValue({
      kind: params.kind,
      value_norm: params.value_norm,
      limit: params.limit ?? null,
      offset: params.offset ?? null,
    });
    if (!result.success) {
      await this.handleFailedRequest(result);
      return null;
    }
    await this.handleSuccessfulRequest();
    return result.data;
  }

  // batched lookup: fetch taxons for many entities in one round trip.
  // entity_kind is "album" or "artist".
  async entityTaxonsBatch(params: {
    entity_kind: "album" | "artist";
    entity_ids: string[];
  }): Promise<import("@freqhole/api-client").EntityTaxonsBatchResponse | null> {
    if (params.entity_ids.length === 0) {
      return { entity_kind: params.entity_kind, entries: [] };
    }
    const result = await (
      await this.getClient()
    ).music.entityTaxonsBatch({
      entity_kind: params.entity_kind,
      entity_ids: params.entity_ids,
    });
    if (!result.success) {
      await this.handleFailedRequest(result);
      return null;
    }
    await this.handleSuccessfulRequest();
    return result.data;
  }

  // confirm which entities on this remote match a list of merged keys
  // (lowercased "artist::title" for albums, "artist" for artists).
  // used by popover chip rendering and cross-remote dedup confirmation.
  async findByMergedKey(params: {
    entity_kind: "album" | "artist";
    keys: string[];
  }): Promise<import("@freqhole/api-client").FindByMergedKeyResponse | null> {
    if (params.keys.length === 0) {
      return { entity_kind: params.entity_kind, matches: [] };
    }
    const result = await (
      await this.getClient()
    ).music.findByMergedKey({
      entity_kind: params.entity_kind,
      keys: params.keys,
    });
    if (!result.success) {
      await this.handleFailedRequest(result);
      return null;
    }
    await this.handleSuccessfulRequest();
    return result.data;
  }

  // ---------------------------------------------------------------------
  // phase 22 — synthesized first-order hubs.
  // these correspond to server-computed clusters that don't map to a
  // stored taxon (era bins, recently-added). currently mostly stubs
  // on the backend; client wrappers exist so hub-rendering can ship
  // and degrade gracefully when the server returns empty payloads.

  // greedy decade-aware year binning for the "era" hub. server may
  // return an empty `bins` vec while the heuristic is still pending.
  async eraBins(
    params: { target_min?: number | null; target_max?: number | null } = {}
  ): Promise<import("@freqhole/api-client").EraBinsResponse | null> {
    const result = await (
      await this.getClient()
    ).music.eraBins({
      target_min: params.target_min ?? null,
      target_max: params.target_max ?? null,
    });
    if (!result.success) {
      await this.handleFailedRequest(result);
      return null;
    }
    await this.handleSuccessfulRequest();
    return result.data;
  }

  // top-N most recently added albums (enriched: includes artist +
  // images + favorites). default 32, server-capped at 256.
  async recentlyAddedAlbums(
    params: { limit?: number | null } = {}
  ): Promise<import("@freqhole/api-client").RecentlyAddedAlbumsResponse | null> {
    const result = await (
      await this.getClient()
    ).music.recentlyAddedAlbums({
      limit: params.limit ?? null,
    });
    if (!result.success) {
      await this.handleFailedRequest(result);
      return null;
    }
    await this.handleSuccessfulRequest();
    return result.data;
  }
}
