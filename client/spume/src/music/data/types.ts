// data source abstractions for music library
// supports local (indexeddb/opfs) and remote (server) sources

import type { Song, ImageMetadata } from "../services/storage/types";
import type { VideoSummary, VideoSeries } from "../../video/data/types";
import type { MediaFilters } from "../../utils/mediaFilters";

// re-export for convenience
export type { Song, ImageMetadata };

/** thrown when an add-to-playlist mutation fails because the item is
 * already in the playlist - a soft/expected condition callers should
 * surface as a warning, not a hard error (shared by both the song and
 * video add-to-playlist paths - see PlaylistSelectorModal.tsx). */
export class PlaylistItemDuplicateError extends Error {}

// query parameters for listing/filtering
export interface QueryParams extends MediaFilters {
  // pagination
  limit?: number;
  offset?: number;

  // sorting
  sort_by?: string;
  sort_direction?: "asc" | "desc";

  // filtering
  hide_offline?: boolean;
  offline_only?: boolean;
  search?: string;
  artist_id?: string;
  album_id?: string;
  genre_id?: string;

  // flexible filters (for tag filtering and other dynamic filters)
  include_tags?: string[];
  exclude_tags?: string[];
  /** playlists only: restrict to the caller's own + collaborative ones.
   *  no-op for admins/root (server always shows them everything). */
  own_or_collaborative_only?: boolean;
  [key: string]: any; // allow other filters
}

// paginated response wrapper
export interface PaginatedResponse<T> {
  items: T[];
  total: number;
  offset: number;
  limit: number;
  has_more: boolean;
}

// genre reference with id and name
export interface GenreRef {
  id: string;
  name: string;
}

// taxon reference (cross-kind label: genre, label, mood, era, region, ...)
export interface TaxonRef {
  id: string;
  kind_slug: string;
  label: string;
}

// clean entity URL type for app use (adapter filters out incomplete entries)
export interface EntityUrl {
  id: string;
  name?: string;
  url: string;
}

// album summary data for grids
export interface AlbumSummary {
  is_offline?: boolean;
  album_id: string;
  title: string;
  artist_id: string;
  artist_name: string;
  album_type: string;
  year?: number;
  release_date?: string;
  label?: string;
  genres?: GenreRef[];
  /** every taxon linked to this album, across all kinds. prefer over
   *  `genres` for kind-aware rendering (chips grouped by kind). */
  taxons?: TaxonRef[];
  song_count: number;
  total_duration: number;
  images?: ImageMetadata[];
  urls?: EntityUrl[];
  is_favorite?: boolean;
  user_rating?: number;
  tags?: string[];
  created_at?: number;
  updated_at?: number;
  created_by_username?: string;
  updated_by_username?: string;
  /** raw json string from `albumz.metadata`. parse with `parseAlbumMetadata`
   *  from `library/data/albumMetadata` to get the typed shape. */
  metadata?: string | null;
  /** raw musicbrainz lookup status string. parse with `parseMbLookupStatus`. */
  mb_lookup_status?: string | null;
  mb_lookup_at?: number | null;
  mb_lookup_by?: string | null;
}

// artist summary data for lists
export interface ArtistSummary {
  is_offline?: boolean;
  artist_id: string;
  name: string;
  bio?: string | null;
  album_count: number;
  song_count: number;
  total_duration: number;
  images?: ImageMetadata[];
  urls?: EntityUrl[];
  is_favorite?: boolean;
  user_rating?: number;
}

// genre summary data for lists
export interface GenreSummary {
  genre_id: string;
  name: string;
  album_count: number;
  song_count: number;
}

// playlist summary data for lists
export interface PlaylistSummary {
  playlist_id: string;
  title: string;
  description: string | null;
  is_public: boolean;
  /** any authenticated member (not just the owner/admin) may edit membership. */
  collaborative?: boolean;
  /** only the owner or an admin can see this playlist at all. */
  private?: boolean;
  images?: ImageMetadata[];
  urls?: EntityUrl[];
  song_count: number;
  /** undefined when the source doesn't report it (older remotes). */
  video_count?: number;
  created_at: number;
  updated_at: number;
  is_favorite?: boolean;
  created_by_id?: string | null;
  created_by_username?: string | null;
}

// favorite target type for mutations
export type FavoriteTarget = "song" | "album" | "artist" | "playlist" | "video" | "video_series";

// favorite item - discriminated union of all favoritable types
export type FavoriteItem =
  | { type: "song"; favorited_at: number; data: Song }
  | { type: "album"; favorited_at: number; data: AlbumSummary }
  | { type: "artist"; favorited_at: number; data: ArtistSummary }
  | { type: "playlist"; favorited_at: number; data: PlaylistSummary }
  | { type: "video"; favorited_at: number; data: VideoSummary }
  | { type: "video_series"; favorited_at: number; data: VideoSeries };

// request params for listing favorites
export interface ListFavoritesParams {
  target_type?: FavoriteTarget;
  limit?: number;
  offset?: number;
}

// search suggestion types. `"genre"` is FEDERATION-COMPAT-LEGACY-GENRE-TYPE:
// kept as an accepted wire value so payloads from peers that haven't
// upgraded past the rename still validate. new code should emit
// `"taxon"` and switch on both when consuming.
export type SuggestionType =
  "artist" | "album" | "song" | "taxon" | "genre" | "playlist" | "video" | "video_series";

export interface SearchSuggestion {
  is_offline?: boolean;
  value: string;
  display: string;
  highlight: string;
  count: number;
  suggestion_type?: SuggestionType;
  confidence: number;
  metadata?: any;
  entity_id: string;
  is_favorite: boolean;
  /** which secondary field matched the query (e.g. "lyrics", "description").
   *  absent when the match was on the primary display field. */
  matched_field?: string | null;
  /** short context snippet from the matched secondary field, with the
   *  matching term wrapped in `<mark>...</mark>`. absent when `matched_field` is absent. */
  match_snippet?: string | null;
}

export interface SuggestionsResponse {
  suggestions: SearchSuggestion[];
  query_time_ms: number;
  total_count: number;
  page: number;
  page_size: number;
  total_pages: number;
  has_next: boolean;
  has_prev: boolean;
}

// search result types
export interface SearchSongResult {
  id: string;
  title: string;
  artist_names: string[];
  album_title?: string | null;
  album_id?: string | null;
  duration?: number | null;
  thumbnail_url?: string | null;
  user_rating?: number | null;
  is_favorite: boolean;
  search_rank: number;
  match_type: string;
  highlight?: string | null;
}

export interface SearchArtistResult {
  id: string;
  name: string;
  song_count: number;
  album_count: number;
  genres: string[];
  user_rating?: number | null;
  is_favorite: boolean;
  search_rank: number;
  highlight?: string | null;
}

export interface SearchAlbumResult {
  id: string;
  title: string;
  artist_names: string[];
  genres: string[];
  song_count: number;
  thumbnail_url?: string | null;
  user_rating?: number | null;
  is_favorite: boolean;
  search_rank: number;
  highlight?: string | null;
}

export interface SearchGenreResult {
  genre: string;
  genre_id: string;
  song_count: number;
  artist_count: number;
  representative_song_id?: string | null;
  representative_thumbnail?: string | null;
  avg_rating?: number | null;
  search_rank: number;
}

export interface SearchPlaylistResult {
  id: string;
  title: string;
  description?: string | null;
  song_count: number;
  is_public: boolean;
  created_by: string;
  thumbnail_url?: string | null;
  search_rank: number;
  highlight?: string | null;
}

export interface SearchResponse {
  songs: SearchSongResult[];
  artists?: SearchArtistResult[] | null;
  albums?: SearchAlbumResult[] | null;
  genres?: SearchGenreResult[] | null;
  playlists?: SearchPlaylistResult[] | null;
  videos?: VideoSearchResult[] | null;
  video_series?: VideoSeriesSearchResult[] | null;
  total_count: number;
  page: number;
  page_size: number;
  total_pages: number;
  has_next: boolean;
  has_prev: boolean;
  query_time_ms: number;
  applied_filters?: any | null;
  sort_applied?: string | null;
}

export interface VideoSearchResult {
  id: string;
  title: string;
  series_id?: string | null;
  series_name?: string | null;
  episode_number?: number | null;
  duration_seconds?: number | null;
  thumbnail_url?: string | null;
  user_rating?: number | null;
  is_favorite: boolean;
  search_rank: number;
  match_type: string;
  highlight?: string | null;
}

export interface VideoSeriesSearchResult {
  id: string;
  title: string;
  description?: string | null;
  video_count: number;
  thumbnail_url?: string | null;
  search_rank: number;
  match_type: string;
  highlight?: string | null;
}

export type SearchField =
  "all" | "artists" | "albums" | "songs" | "genres" | "playlists" | "videos" | "video_series";

// main data source interface
// both local and remote sources implement this
export interface MusicDataSource {
  // songs
  getSongs(params?: QueryParams): Promise<PaginatedResponse<Song>>;
  getSongById(id: string): Promise<Song | null>;
  getSongsByIds?(ids: string[]): Promise<Song[]>;

  // albums (optional - may aggregate from songs)
  getAlbums?(params?: QueryParams): Promise<PaginatedResponse<AlbumSummary>>;
  getAlbumSongs?(albumId: string, params?: QueryParams): Promise<PaginatedResponse<Song>>;

  // artists (optional - may aggregate from songs)
  getArtists?(params?: QueryParams): Promise<PaginatedResponse<ArtistSummary>>;
  getArtistSongs?(artistId: string, params?: QueryParams): Promise<PaginatedResponse<Song>>;

  // genres were removed during the taxonomy refactor — fetch them via
  // the unified taxonomy api (queryTaxons / getTaxon with kind='genre')
  // instead of dedicated genre routes.

  // playlists (optional)
  getPlaylists?(params?: QueryParams): Promise<PaginatedResponse<PlaylistSummary>>;
  getPlaylistSongs?(playlistId: string, params?: QueryParams): Promise<PaginatedResponse<Song>>;
  createPlaylist?(params: {
    title: string;
    description?: string | null;
    is_public?: boolean;
  }): Promise<PlaylistSummary>;
  updatePlaylist?(
    playlistId: string,
    params: {
      title?: string | null;
      description?: string | null;
      is_public?: boolean | null;
      collaborative?: boolean | null;
      private?: boolean | null;
      entity_urls?: Array<{ id?: string | null; name?: string | null; url: string }>;
    }
  ): Promise<PlaylistSummary>;
  deletePlaylist?(playlistId: string): Promise<void>;
  deleteSong?(songId: string): Promise<void>;
  bulkDeleteSongs?(songIds: string[]): Promise<{ deleted_count: number; failed_ids: string[] }>;
  bulkClearSongArtwork?(
    songIds: string[]
  ): Promise<{ cleared_count: number; failed_ids: string[] }>;
  deleteAlbum?(albumId: string): Promise<void>;
  deleteArtist?(artistId: string): Promise<void>;
  reorderPlaylistSongs?(playlistId: string, songIds: string[], newPosition: number): Promise<void>;
  // unified cross-type reorder - `orderedItems` must contain every item
  // currently in the playlist (song AND video), in the desired new order
  // (see grimoire's ReorderPlaylistItemsRequest doc comment for why a
  // full ordered list, rather than a move-to-position delta, is required)
  reorderPlaylistItems?(
    playlistId: string,
    orderedItems: Array<{ entity_type: "song" | "video"; entity_id: string }>
  ): Promise<void>;

  // search (optional - remote only initially)
  searchSuggestions?(params: {
    field: SearchField;
    partial: string;
    page?: number;
    page_size?: number;
  }): Promise<SuggestionsResponse>;

  search?(params: {
    query: string;
    field?: SearchField | null;
    page?: number;
    page_size?: number;
  }): Promise<SearchResponse>;

  // favorites (optional - remote only initially)
  listFavorites?(params?: ListFavoritesParams): Promise<PaginatedResponse<FavoriteItem>>;

  // mutations (optional - not all sources support all mutations)
  setFavorite?(params: {
    targetType: FavoriteTarget;
    targetId: string;
    isFavorite: boolean;
  }): Promise<void>;

  setRating?(params: {
    targetType: "song" | "album" | "artist" | "video";
    targetId: string;
    rating: number; // 0-5, where 0 means remove rating
  }): Promise<void>;

  updateArtist?(params: {
    artist_id: string;
    name?: string;
    bio?: string;
    entity_urls?: Array<{ id?: string | null; name?: string | null; url: string }>;
  }): Promise<void>;

  updateAlbum?(params: {
    album_id: string;
    title?: string | null;
    artist_id?: string | null;
    artist_name?: string | null;
    album_type?: string | null;
    release_date?: string | null;
    label?: string | null;
    genre_id?: string | null;
    genre_ids?: string[] | null;
    genres?: string[] | null;
    year?: number;
    entity_urls?: Array<{ id?: string | null; name?: string | null; url: string }> | null;
    merge_into_album_id?: string;
    updated_by?: string | null;
  }): Promise<{ album_id: string } | void>;

  updateSong?(params: {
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
  }): Promise<void>;

  // tags
  getTags?(): Promise<{ tag_id: string; name: string; created_at: number }[]>;
  addTag?(params: { name: string }): Promise<void>;
  deleteTag?(params: { name: string }): Promise<void>;

  // album tags
  getAlbumTags?(albumId: string): Promise<string[]>;
  addTagsToAlbum?(albumId: string, tagNames: string[]): Promise<void>;
  removeTagsFromAlbum?(albumId: string, tagIds: string[]): Promise<void>;

  // image operations
  uploadImage?(params: {
    file?: File;
    filePath?: string;
    entityType: "song" | "artist" | "album" | "playlist";
    entityId: string;
    isPrimary?: boolean;
  }): Promise<{ blob_id: string; job_id: string }>;

  getEntityImages?(params: {
    entityType: "song" | "artist" | "album" | "playlist";
    entityId: string;
  }): Promise<string[]>;

  removeImage?(params: {
    entityType: "song" | "artist" | "album" | "playlist";
    entityId: string;
    blobId: string;
  }): Promise<void>;

  setPrimaryImage?(params: {
    entityType: "song" | "artist" | "album" | "playlist";
    entityId: string;
    blobId: string;
  }): Promise<void>;

  // permission checks - check if current user can perform action
  // remote sources use API auth metadata, local sources return true
  canDeletePlaylist?(playlist: { created_by_id?: string | null }): boolean;
  canUpdatePlaylist?(playlist: { created_by_id?: string | null }): boolean;
  canDeleteSong?(): boolean;
  canDeleteAlbum?(): boolean;
  canDeleteArtist?(): boolean;

  // playback session operations (remote only — returns undefined for local)
  getPlaybackSession?(sessionId: string): Promise<PlaybackSession | null>;
  deletePlaybackSession?(sessionId: string): Promise<void>;

  // feed event deletion (admin can delete any feed event)
  deleteFeedEvent?(feedEventId: string): Promise<void>;

  // musicbrainz operations (remote only — returns undefined for local)
  searchMusicbrainzReleases?(params: {
    artist: string | null;
    release: string | null;
    limit: number | null;
    offset: number | null;
  }): Promise<MbSearchReleasesResponse | null>;
  getMusicbrainzRelease?(mbid: string): Promise<MbReleaseDetail | null>;

  // source metadata
  getSourceInfo(): Promise<{
    type: "local" | "remote";
    name: string;
    song_count: number;
  }>;
}

// feed item types — matches server's snake_case enum
export type FeedItemType =
  | "recent_listen"
  | "recent_favorite"
  | "recent_album"
  | "recent_rating"
  | "recent_playlist"
  | "recent_video"
  | "recent_video_favorite"
  | "recent_video_watch"
  | "listen_session"
  | "new_image";

// a single feed event in the activity stream
export interface FeedItem {
  id: string;
  feed_type: FeedItemType;
  song_id: string | null;
  album_id: string | null;
  artist_id: string | null;
  playlist_id: string | null;
  video_id: string | null;
  video_content_type?: string | null;
  series_id?: string | null;
  season_number?: number | null;
  episode_number?: number | null;
  // generic entity id for session types with no dedicated FK column
  // above (genre, shuffle, radio) — see listen_sessionz.entity_id.
  entity_id: string | null;
  title: string;
  subtitle: string | null;
  images: ImageMetadata[] | null;
  created_at: number;
  user_id: string | null;
  username: string | null;
  play_count: number | null;
  rating: number | null;
  target_type: string | null;
  session_id: string | null;
  session_type: string | null;
  session_status: string | null;
  progress_percent: number | null;
  songs_completed: number | null;
  total_songs: number | null;
  // enrichment fields
  artist_name: string | null;
  album_title: string | null;
  genre: string | null;
  genre_id: string | null;
  year: number | null;
  song_count: number | null;
  songs_added: number | null;
  total_duration_ms: number | null;
  image_count: number | null;
  urls: EntityUrl[] | null;
  description: string | null;
  tags: string[] | null;
  is_favorite: boolean;
  is_initial_add: boolean;
  // collage images for multi-album listen sessions (up to 4 distinct album covers)
  collage_images: ImageMetadata[] | null;
  // when the entity was originally created (for playlists - to distinguish create vs update)
  entity_created_at: number | null;
  // which remote this item came from (for aggregate feed view)
  remote_id?: string | null;
  remote_name?: string | null;
}

// paginated feed response
export interface FeedResponse {
  items: FeedItem[];
  total: number;
}

// playback session data from server
export interface PlaybackSession {
  id: string;
  user_id: string;
  session_type: string;
  entity_id: string | null;
  label: string;
  status: string;
  items: { entity_type: string; entity_id: string }[];
  total_items: number;
  items_completed: number;
  current_item_index: number;
  current_item_position_ms: number | null;
  progress_percent: number | null;
  total_duration_ms: number;
  played_duration_ms: number;
  created_at: number;
  updated_at: number;
}

// musicbrainz types
export interface MbArtistCredit {
  name: string;
  joinphrase: string | null;
}

export interface MbTrack {
  position: number | null;
  title: string;
  length_ms: number | null;
  artist_credit: MbArtistCredit[];
}

export interface MbMedium {
  position: number | null;
  title: string | null;
  format: string | null;
  tracks: MbTrack[];
  track_count: number;
}

export interface MbCoverArtThumbnails {
  small: string | null;
  large: string | null;
  thumb_250: string | null;
  thumb_500: string | null;
  thumb_1200: string | null;
}

export interface MbCoverArtImage {
  id: string;
  image_url: string;
  thumbnails: MbCoverArtThumbnails | null;
  types: string[];
  front: boolean;
  back: boolean;
  comment: string | null;
}

export interface MbReleaseListItem {
  id: string;
  title: string;
  date: string | null;
  country: string | null;
  status: string | null;
  score: number | null;
  artist_credit: MbArtistCredit[];
  track_count: number;
  has_cover_art: boolean;
  cover_art_url: string | null;
  primary_type: string | null;
  secondary_types: string[];
  label: string | null;
  format: string | null;
  packaging: string | null;
}

export interface MbReleaseDetail {
  id: string;
  title: string;
  date: string | null;
  country: string | null;
  status: string | null;
  artist_credit: MbArtistCredit[];
  media: MbMedium[];
  primary_type: string | null;
  secondary_types: string[];
  has_cover_art: boolean;
  cover_art_url: string | null;
  cover_art_images: MbCoverArtImage[];
  genres: string[];
  label: string | null;
}

export interface MbSearchReleasesResponse {
  results: MbReleaseListItem[];
  count: number;
  offset: number;
}
