//! Unified query system with shared filters for songs, albums, artists, genres

use sea_query::{Cond, Expr, ExprTrait, Iden, Order, Query, SelectStatement, SqliteQueryBuilder};
use std::time::Instant;

use super::user_prefs;
use super::usernames;
use crate::database;

use crate::media_blobz::{BlobType, MediaBlob};
use crate::music::crud::models::{
    AlbumQueryResult, AlbumStatusCounts, ArtistQueryResult, EntityUrl, ImageMetadata, QueryParams,
    QueryResult, SongQueryResult,
};
use crate::music::entities::{albums::Album, albums::GenreRef, artists::Artist, songs::Song};
use crate::query_ordering::apply_tie_breakers;
use crate::response::GrimoireResponse;
use crate::users::favoritez::browse_filters::{browse_filter_conditions, BrowseTarget};

// Table identifiers for type-safe queries
#[derive(Iden)]
enum SongView {
    #[iden = "song_query_view"]
    Table,
    #[iden = "song_id"]
    SongId,
    #[iden = "song_title"]
    SongTitle,
    #[iden = "artist_name"]
    ArtistName,
    #[iden = "album_title"]
    AlbumTitle,
    #[iden = "album_genre_name"]
    AlbumGenreName,
    #[iden = "album_release_date"]
    AlbumReleaseDate,
    #[iden = "album_created_at"]
    AlbumCreatedAt,
    #[iden = "album_total_duration"]
    AlbumTotalDuration,
    #[iden = "album_song_count"]
    AlbumSongCount,
    #[iden = "artist_total_song_count"]
    ArtistTotalSongCount,
    #[iden = "artist_total_duration"]
    ArtistTotalDuration,
    #[iden = "song_disc_number"]
    SongDiscNumber,
    #[iden = "song_track_number"]
    SongTrackNumber,
    #[iden = "song_duration"]
    SongDuration,
    #[iden = "favorite_user_id"]
    FavoriteUserId,
    #[iden = "rating_user_id"]
    RatingUserId,
    #[iden = "user_rating"]
    UserRating,
    #[iden = "song_play_count"]
    SongPlayCount,
    #[iden = "media_blob_blake3"]
    MediaBlobBlake3,
}

#[derive(Iden)]
enum AlbumView {
    #[iden = "album_query_view"]
    Table,
    #[iden = "album_title"]
    AlbumTitle,
    #[iden = "artist_name"]
    ArtistName,
    #[iden = "album_created_at"]
    AlbumCreatedAt,
    #[iden = "album_release_date"]
    AlbumReleaseDate,
    #[iden = "album_total_duration"]
    AlbumTotalDuration,
    #[iden = "album_song_count"]
    AlbumSongCount,
    #[iden = "album_mb_lookup_status"]
    AlbumMbLookupStatus,
}

#[derive(Iden)]
enum ArtistView {
    #[iden = "artist_query_view"]
    Table,
    #[iden = "artist_id"]
    ArtistId,
    #[iden = "artist_name"]
    ArtistName,
    #[iden = "artist_bio"]
    ArtistBio,
    #[iden = "artist_created_at"]
    ArtistCreatedAt,
    #[iden = "song_count"]
    SongCount,
    #[iden = "album_count"]
    AlbumCount,
    #[iden = "total_duration"]
    TotalDuration,
}

#[derive(Iden)]
enum CommonColumns {
    #[iden = "artist_id"]
    ArtistId,
    #[iden = "artist_name"]
    ArtistName,
    #[iden = "album_id"]
    AlbumId,
    #[iden = "album_genres"]
    AlbumGenres,
    #[iden = "album_tags"]
    AlbumTags,
    #[iden = "album_taxons"]
    AlbumTaxons,
}

// Row structures
#[derive(sqlx::FromRow)]
pub struct SongViewRow {
    song_id: String,
    is_offline: bool,
    song_media_blob_id: String,
    // media blob fields for P2P verified streaming
    media_blob_blake3: Option<String>,
    media_blob_mime: Option<String>,
    // size in bytes (used by clients to render accurate download progress)
    media_blob_size: Option<i64>,
    song_images: Option<String>, // JSON array from view
    song_urls: Option<String>,   // JSON array of entity URLs from view
    song_title: String,
    song_track_number: i64,
    song_disc_number: i64,
    song_duration: Option<i64>,
    song_bpm: Option<i64>,
    song_track_artist: Option<String>,
    song_metadata: Option<String>,
    song_lyrics: Option<String>,
    song_created_at: i64,
    song_updated_at: i64,
    song_deleted_at: Option<i64>,
    song_deleted_by: Option<String>,
    song_created_by: Option<String>,
    song_updated_by: Option<String>,
    artist_id: Option<String>,
    artist_name: Option<String>,
    artist_created_at: Option<i64>,
    artist_updated_at: Option<i64>,
    artist_deleted_at: Option<i64>,
    artist_deleted_by: Option<String>,
    artist_created_by: Option<String>,
    artist_updated_by: Option<String>,
    artist_images: Option<String>, // JSON array from view
    artist_total_song_count: Option<i64>,
    artist_total_album_count: Option<i64>,
    artist_total_duration: Option<i64>,
    album_id: Option<String>,
    album_title: Option<String>,
    album_album_type: Option<String>,
    album_release_date: Option<String>,
    album_label: Option<String>,
    album_song_count: Option<i64>,
    album_total_duration: Option<i64>,
    album_created_at: Option<i64>,
    album_updated_at: Option<i64>,
    album_deleted_at: Option<i64>,
    album_deleted_by: Option<String>,
    album_created_by: Option<String>,
    album_updated_by: Option<String>,
    album_genres: Option<String>, // JSON array of {id, name} objects from view
    album_taxons: Option<String>, // JSON array of {id, kind_slug, label, ...} from view
    album_tags: Option<String>,   // JSON array of tag names from view
    album_images: Option<String>, // JSON array from album_imagez
    // User context fields from view joins
    favorite_user_id: Option<String>,
    favorited_at: Option<i64>,
    rating_user_id: Option<String>,
    user_rating: Option<i32>,
    rating_created_at: Option<i64>,
    // Album favorite fields
    album_favorite_user_id: Option<String>,
    #[allow(dead_code)] // used by sqlx for deserialization
    album_favorited_at: Option<i64>,
    // Album rating fields
    album_rating_user_id: Option<String>,
    album_user_rating: Option<i32>,
    #[allow(dead_code)] // used by sqlx for deserialization
    album_rating_created_at: Option<i64>,
    // Aggregated play count from music_play_eventz (via view)
    song_play_count: Option<i64>,
}

impl SongViewRow {
    #[allow(clippy::wrong_self_convention)]
    pub fn to_song_query_result(self, user_id: Option<&str>) -> SongQueryResult {
        // parse images JSON array
        let images = self
            .song_images
            .and_then(|json_str| serde_json::from_str::<Vec<ImageMetadata>>(&json_str).ok())
            .or(Some(vec![])); // default to empty vec if None or parse fails

        // parse song URLs JSON array
        let song_urls = self
            .song_urls
            .and_then(|json_str| serde_json::from_str::<Vec<EntityUrl>>(&json_str).ok())
            .map(crate::JsonVec);

        // parse album tags JSON array
        let album_tags = self
            .album_tags
            .and_then(|json_str| serde_json::from_str::<Vec<String>>(&json_str).ok())
            .or(Some(vec![])); // default to empty vec

        // parse album genres JSON array (now array of {id, name} objects)
        let album_genres = self
            .album_genres
            .and_then(|json_str| serde_json::from_str::<Vec<GenreRef>>(&json_str).ok())
            .map(crate::JsonVec);

        // parse album taxons JSON array (cross-kind labels)
        let album_taxons = self
            .album_taxons
            .and_then(|json_str| {
                serde_json::from_str::<Vec<crate::music::entities::taxonomy::TaxonRef>>(&json_str)
                    .ok()
            })
            .map(crate::JsonVec);

        // parse album images JSON array
        let album_images = self
            .album_images
            .and_then(|json_str| serde_json::from_str::<Vec<ImageMetadata>>(&json_str).ok())
            .map(crate::JsonVec);

        // parse artist images JSON array
        let artist_images = self
            .artist_images
            .and_then(|json_str| serde_json::from_str::<Vec<ImageMetadata>>(&json_str).ok())
            .map(crate::JsonVec);

        // clone media_blob_id before it's moved into song
        let media_blob_id = self.song_media_blob_id.clone();

        let song = Song {
            id: self.song_id,
            media_blob_id: self.song_media_blob_id,
            images: images.clone().map(crate::JsonVec),
            urls: song_urls,
            title: self.song_title,
            track_number: self.song_track_number,
            disc_number: self.song_disc_number,
            duration: self.song_duration,
            bpm: self.song_bpm,
            track_artist: self.song_track_artist,
            metadata: self.song_metadata,
            lyrics: self.song_lyrics,
            created_at: self.song_created_at,
            updated_at: self.song_updated_at,
            deleted_at: self.song_deleted_at,
            deleted_by: self.song_deleted_by,
            created_by: self.song_created_by,
            updated_by: self.song_updated_by,
            // resolved as a second pass by enrich_song_usernames, once the
            // caller has the full batch of rows to resolve in one query
            created_by_username: None,
            updated_by_username: None,
            play_count: self.song_play_count,
        };

        let artist = if self.artist_id.is_some() {
            Some(Artist {
                id: self.artist_id.unwrap_or_default(),
                name: self.artist_name.unwrap_or_default(),
                bio: None,
                created_at: self.artist_created_at.unwrap_or(0),
                updated_at: self.artist_updated_at.unwrap_or(0),
                deleted_at: self.artist_deleted_at,
                deleted_by: self.artist_deleted_by,
                created_by: self.artist_created_by,
                updated_by: self.artist_updated_by,
                images: artist_images,
                urls: None,
            })
        } else {
            None
        };

        let album = if self.album_id.is_some() {
            Some(Album {
                id: self.album_id.unwrap_or_default(),
                title: self.album_title.unwrap_or_default(),
                album_type: self.album_album_type.unwrap_or_else(|| "album".to_string()),
                release_date: self.album_release_date,
                label: self.album_label,
                genres: album_genres,
                taxons: album_taxons,
                images: album_images,
                urls: None,
                song_count: self.album_song_count.unwrap_or(0),
                total_duration: self.album_total_duration.unwrap_or(0),
                created_at: self.album_created_at.unwrap_or(0),
                updated_at: self.album_updated_at.unwrap_or(0),
                deleted_at: self.album_deleted_at,
                deleted_by: self.album_deleted_by,
                created_by: self.album_created_by,
                updated_by: self.album_updated_by,
                created_by_username: None,
                updated_by_username: None,
                metadata: None,
                mb_lookup_status: None,
                mb_lookup_at: None,
                mb_lookup_by: None,
            })
        } else {
            None
        };

        // Determine user context fields based on user_id match
        let (is_favorite, rating, favorited_at, rating_created_at) = if let Some(uid) = user_id {
            let is_fav = self.favorite_user_id.as_ref() == Some(&uid.to_string());
            let fav_at = if is_fav { self.favorited_at } else { None };
            let user_rating = if self.rating_user_id.as_ref() == Some(&uid.to_string()) {
                self.user_rating
            } else {
                None
            };
            let rating_at = if user_rating.is_some() {
                self.rating_created_at
            } else {
                None
            };
            (Some(is_fav), user_rating, fav_at, rating_at)
        } else {
            (None, None, None, None)
        };

        // Determine album favorite status based on user_id match
        let album_is_favorite = if let Some(uid) = user_id {
            Some(self.album_favorite_user_id.as_ref() == Some(&uid.to_string()))
        } else {
            None
        };

        // Determine album rating based on user_id match
        let album_rating = if let Some(uid) = user_id {
            if self.album_rating_user_id.as_ref() == Some(&uid.to_string()) {
                self.album_user_rating
            } else {
                None
            }
        } else {
            None
        };

        // construct media_blob from view fields (for P2P verified streaming).
        let media_blob = self.media_blob_blake3.is_some().then(|| MediaBlob {
            id: media_blob_id.clone(),
            size: self.media_blob_size,
            mime: self.media_blob_mime,
            source_client_id: None,
            local_path: None,
            filename: None,
            parent_blob_id: None,
            blob_type: BlobType::Original,
            metadata: serde_json::Value::Null,
            created_at: 0,
            updated_at: 0,
            deleted_at: None,
            deleted_by: None,
            created_by: None,
            updated_by: None,
            width: None,
            height: None,
            blake3: self.media_blob_blake3,
        });

        SongQueryResult {
            is_offline: self.is_offline,
            song,
            artist,
            album,
            genre: None,
            media_blob,
            images,
            relevance_score: None,
            snippet: None,
            is_favorite,
            rating,
            favorited_at,
            rating_created_at,
            artist_total_song_count: self.artist_total_song_count,
            artist_total_album_count: self.artist_total_album_count,
            artist_total_duration: self.artist_total_duration,
            album_is_favorite,
            album_rating,
            album_tags,
        }
    }
}

// Row structures for other views
#[derive(sqlx::FromRow)]
pub struct ArtistViewRow {
    is_offline: bool,
    artist_id: String,
    artist_name: String,
    artist_bio: Option<String>,
    artist_created_at: i64,
    artist_updated_at: i64,
    artist_deleted_at: Option<i64>,
    artist_deleted_by: Option<String>,
    artist_created_by: Option<String>,
    artist_updated_by: Option<String>,
    artist_images: Option<String>, // JSON array from view
    artist_urls: Option<String>,   // JSON array of entity URLs from view
    song_count: i64,
    album_count: i64,
    total_duration: i64,
    // User context fields from view joins
    favorite_user_id: Option<String>,
    favorited_at: Option<i64>,
    rating_user_id: Option<String>,
    user_rating: Option<i32>,
    rating_created_at: Option<i64>,
}

impl ArtistViewRow {
    #[allow(clippy::wrong_self_convention)]
    pub fn to_artist_query_result(self, user_id: Option<&str>) -> ArtistQueryResult {
        // parse images JSON array
        let images = self
            .artist_images
            .and_then(|json_str| serde_json::from_str::<Vec<ImageMetadata>>(&json_str).ok())
            .or(Some(vec![])); // default to empty vec

        // parse URLs JSON array
        let urls = self
            .artist_urls
            .and_then(|json_str| serde_json::from_str::<Vec<EntityUrl>>(&json_str).ok())
            .map(crate::JsonVec);

        let artist = Artist {
            id: self.artist_id,
            name: self.artist_name,
            bio: self.artist_bio,
            created_at: self.artist_created_at,
            updated_at: self.artist_updated_at,
            deleted_at: self.artist_deleted_at,
            deleted_by: self.artist_deleted_by,
            created_by: self.artist_created_by,
            updated_by: self.artist_updated_by,
            images: images.clone().map(crate::JsonVec),
            urls,
        };

        // Determine user context fields based on user_id match
        let (is_favorite, rating, favorited_at, rating_created_at) = if let Some(uid) = user_id {
            let is_fav = self.favorite_user_id.as_ref() == Some(&uid.to_string());
            let fav_at = if is_fav { self.favorited_at } else { None };
            let user_rating = if self.rating_user_id.as_ref() == Some(&uid.to_string()) {
                self.user_rating
            } else {
                None
            };
            let rating_at = if user_rating.is_some() {
                self.rating_created_at
            } else {
                None
            };
            (Some(is_fav), user_rating, fav_at, rating_at)
        } else {
            (None, None, None, None)
        };

        ArtistQueryResult {
            is_offline: self.is_offline,
            artist,
            images,
            song_count: self.song_count,
            album_count: self.album_count,
            total_duration: Some(self.total_duration),
            is_favorite,
            rating,
            favorited_at,
            rating_created_at,
        }
    }
}

#[derive(sqlx::FromRow)]
pub struct AlbumViewRow {
    is_offline: bool,
    album_id: String,
    album_title: String,
    album_album_type: Option<String>,
    album_release_date: Option<String>,
    album_label: Option<String>,
    album_song_count: Option<i64>,
    album_total_duration: Option<i64>,
    album_created_at: i64,
    album_updated_at: i64,
    album_deleted_at: Option<i64>,
    album_deleted_by: Option<String>,
    album_created_by: Option<String>,
    album_updated_by: Option<String>,
    album_genres: Option<String>, // JSON array of {id, name} objects from view
    album_taxons: Option<String>, // JSON array of {id, kind_slug, label, ...} from view
    album_images: Option<String>, // JSON array from view
    album_tags: Option<String>,   // JSON array of tag names from view
    album_urls: Option<String>,   // JSON array of entity URLs from view
    album_metadata: Option<String>, // raw json blob (parse via albums::metadata)
    album_mb_lookup_status: Option<String>,
    album_mb_lookup_at: Option<i64>,
    album_mb_lookup_by: Option<String>,
    artist_id: Option<String>,
    artist_name: Option<String>,
    artist_images: Option<String>, // JSON array from view
    artist_created_at: Option<i64>,
    artist_updated_at: Option<i64>,
    // User context fields from view joins
    #[allow(dead_code)]
    favorite_id: Option<String>,
    favorite_user_id: Option<String>,
    favorited_at: Option<i64>,
    rating_user_id: Option<String>,
    user_rating: Option<i32>,
    rating_created_at: Option<i64>,
}

impl AlbumViewRow {
    pub fn to_album_query_result(self, user_id: Option<&str>) -> AlbumQueryResult {
        // parse images JSON array
        let images = self
            .album_images
            .and_then(|json_str| {
                tracing::debug!("parsing album images JSON: {}", json_str);
                match serde_json::from_str::<Vec<ImageMetadata>>(&json_str) {
                    Ok(imgs) => {
                        tracing::debug!("successfully parsed {} images", imgs.len());
                        Some(imgs)
                    }
                    Err(e) => {
                        tracing::warn!(
                            "failed to parse album images JSON: {} - error: {}",
                            json_str,
                            e
                        );
                        None
                    }
                }
            })
            .or(Some(vec![])); // default to empty vec

        // parse album_tags JSON array
        let album_tags = self
            .album_tags
            .and_then(
                |json_str| match serde_json::from_str::<Vec<String>>(&json_str) {
                    Ok(tags) => Some(tags),
                    Err(e) => {
                        tracing::warn!(
                            "failed to parse album tags JSON: {} - error: {}",
                            json_str,
                            e
                        );
                        None
                    }
                },
            )
            .or(Some(vec![])); // default to empty vec

        // parse album genres JSON array (now array of {id, name} objects)
        let album_genres = self.album_genres.and_then(|json_str| {
            match serde_json::from_str::<Vec<GenreRef>>(&json_str) {
                Ok(genres) => Some(crate::JsonVec(genres)),
                Err(e) => {
                    tracing::warn!(
                        "failed to parse album genres JSON: {} - error: {}",
                        json_str,
                        e
                    );
                    None
                }
            }
        });

        // parse album taxons JSON array (cross-kind labels)
        let album_taxons = self.album_taxons.and_then(|json_str| {
            match serde_json::from_str::<Vec<crate::music::entities::taxonomy::TaxonRef>>(&json_str)
            {
                Ok(taxons) => Some(crate::JsonVec(taxons)),
                Err(e) => {
                    tracing::warn!(
                        "failed to parse album taxons JSON: {} - error: {}",
                        json_str,
                        e
                    );
                    None
                }
            }
        });

        // parse artist images JSON array
        let artist_images = self
            .artist_images
            .and_then(|json_str| serde_json::from_str::<Vec<ImageMetadata>>(&json_str).ok())
            .map(crate::JsonVec);

        // parse album URLs JSON array
        let album_urls = self
            .album_urls
            .and_then(|json_str| serde_json::from_str::<Vec<EntityUrl>>(&json_str).ok())
            .map(crate::JsonVec);

        let album = Album {
            id: self.album_id,
            title: self.album_title,
            album_type: self.album_album_type.unwrap_or_default(),
            release_date: self.album_release_date,
            label: self.album_label,
            genres: album_genres,
            taxons: album_taxons,
            images: images.clone().map(crate::JsonVec),
            urls: album_urls,
            song_count: self.album_song_count.unwrap_or(0),
            total_duration: self.album_total_duration.unwrap_or(0),
            created_at: self.album_created_at,
            updated_at: self.album_updated_at,
            deleted_at: self.album_deleted_at,
            deleted_by: self.album_deleted_by,
            created_by: self.album_created_by,
            updated_by: self.album_updated_by,
            // resolved as a second pass by enrich_album_usernames, once the
            // caller has the full batch of rows to resolve in one query
            created_by_username: None,
            updated_by_username: None,
            metadata: self.album_metadata,
            mb_lookup_status: self.album_mb_lookup_status,
            mb_lookup_at: self.album_mb_lookup_at,
            mb_lookup_by: self.album_mb_lookup_by,
        };

        let artist = if self.artist_id.is_some() {
            Some(Artist {
                id: self.artist_id.unwrap_or_default(),
                name: self.artist_name.unwrap_or_default(),
                bio: None,
                created_at: self.artist_created_at.unwrap_or(0),
                updated_at: self.artist_updated_at.unwrap_or(0),
                deleted_at: None,
                deleted_by: None,
                created_by: None,
                updated_by: None,
                images: artist_images,
                urls: None,
            })
        } else {
            None
        };

        // Determine user context fields based on user_id match
        let (is_favorite, rating, favorited_at, rating_created_at) = if let Some(uid) = user_id {
            let is_fav = self.favorite_user_id.as_ref() == Some(&uid.to_string());
            let fav_at = if is_fav { self.favorited_at } else { None };
            let user_rating = if self.rating_user_id.as_ref() == Some(&uid.to_string()) {
                self.user_rating
            } else {
                None
            };
            let rating_at = if user_rating.is_some() {
                self.rating_created_at
            } else {
                None
            };
            (Some(is_fav), user_rating, fav_at, rating_at)
        } else {
            (None, None, None, None)
        };

        AlbumQueryResult {
            is_offline: self.is_offline,
            album,
            artist,
            genre: None,
            images,
            album_tags,
            is_favorite,
            rating,
            favorited_at,
            rating_created_at,
        }
    }
}

// Shared filter logic
fn add_global_filters(
    query: &mut SelectStatement,
    params: &QueryParams,
    song_col: impl Iden + 'static,
    artist_col: impl Iden + 'static,
    album_col: impl Iden + 'static,
) {
    if params.filters.get("hide_offline").and_then(|v| v.as_bool()) == Some(true) {
        query.and_where(Expr::cust("is_offline = 0"));
    }
    if params.filters.get("offline_only").and_then(|v| v.as_bool()) == Some(true) {
        query.and_where(Expr::cust("is_offline = 1"));
    }
    // Search across multiple fields
    if let Some(search_term) = params.q.as_ref().filter(|s| !s.trim().is_empty()) {
        let pattern = format!("%{}%", search_term);
        query.cond_where(
            Cond::any()
                .add(Expr::col(song_col).like(pattern.clone()))
                .add(Expr::col(artist_col).like(pattern.clone()))
                .add(Expr::col(album_col).like(pattern)),
        );
    }

    // Handle ID filters (using proper column names from the view)
    if let Some(artist_id) = params.filters.get("artist_id").and_then(|v| v.as_str()) {
        query.and_where(Expr::col(CommonColumns::ArtistId).eq(artist_id));
    }

    // Batch variant of artist_id: artist_ids = [..]. used by the graph
    // viz artist-walk expansion to fetch albums for many related artists
    // in one request rather than N (phase 3, 2026-05-26). silently
    // ignores non-string entries; empty array is a no-op (no filter
    // added, matches existing artist_id behaviour when absent).
    if let Some(artist_ids) = params.filters.get("artist_ids").and_then(|v| v.as_array()) {
        let ids: Vec<String> = artist_ids
            .iter()
            .filter_map(|v| v.as_str().map(|s| s.to_string()))
            .collect();
        if !ids.is_empty() {
            query.and_where(Expr::col(CommonColumns::ArtistId).is_in(ids));
        }
    }

    // Name-based batch filter for cross-remote lookups, where artist_ids
    // are remote-local and not shared. matches `artist_name` from the
    // album view case-insensitively (SQLite `COLLATE NOCASE`) so the
    // same artist with different capitalization across remotes still
    // matches. silently ignores non-string entries; empty array is a
    // no-op.
    if let Some(artist_names) = params
        .filters
        .get("artist_names")
        .and_then(|v| v.as_array())
    {
        let names: Vec<String> = artist_names
            .iter()
            .filter_map(|v| v.as_str().map(|s| s.to_string()))
            .collect();
        if !names.is_empty() {
            // build a quoted, escaped list for `IN (...) COLLATE NOCASE`.
            // SQLite single-quote escaping is just doubling them.
            let in_list = names
                .iter()
                .map(|s| format!("'{}'", s.replace('\'', "''")))
                .collect::<Vec<_>>()
                .join(", ");
            let sql = format!(
                "{} COLLATE NOCASE IN ({})",
                CommonColumns::ArtistName.to_string(),
                in_list
            );
            query.and_where(Expr::cust(sql));
        }
    }

    if let Some(album_id) = params.filters.get("album_id").and_then(|v| v.as_str()) {
        query.and_where(Expr::col(CommonColumns::AlbumId).eq(album_id));
    }

    if let Some(genre_name) = params.filters.get("genre").and_then(|v| v.as_str()) {
        // filter by genre name in the JSON array
        let json_pattern = format!("%\"{}\"%", genre_name);
        query.and_where(
            Expr::col(CommonColumns::AlbumGenres)
                .is_not_null()
                .and(Expr::col(CommonColumns::AlbumGenres).like(json_pattern)),
        );
    }

    if let Some(genre_id) = params.filters.get("genre_id").and_then(|v| v.as_str()) {
        // filter by genre ID in the album_genres JSON array of {id, name} objects
        // search for "id":"<genre_id>" pattern within the JSON
        let json_pattern = format!("%\"id\":\"{}\"%", genre_id);
        query.and_where(
            Expr::col(CommonColumns::AlbumGenres)
                .is_not_null()
                .and(Expr::col(CommonColumns::AlbumGenres).like(json_pattern)),
        );
    }

    // taxon_id: singular convenience — delegates to the array path.
    if let Some(tid) = params.filters.get("taxon_id").and_then(|v| v.as_str()) {
        let json_pattern = format!("%\"id\":\"{}\"%", tid);
        query.and_where(
            Expr::col(CommonColumns::AlbumTaxons)
                .is_not_null()
                .and(Expr::col(CommonColumns::AlbumTaxons).like(json_pattern)),
        );
    }

    // taxon_ids: album must have at least one matching taxon (OR logic).
    if let Some(taxon_ids) = params.filters.get("taxon_ids").and_then(|v| v.as_array()) {
        let ids: Vec<String> = taxon_ids
            .iter()
            .filter_map(|v| v.as_str().map(|s| s.to_string()))
            .collect();
        if !ids.is_empty() {
            let mut cond = Cond::any();
            for id in ids {
                let json_pattern = format!("%\"id\":\"{}\"%", id);
                cond = cond.add(
                    Expr::col(CommonColumns::AlbumTaxons)
                        .is_not_null()
                        .and(Expr::col(CommonColumns::AlbumTaxons).like(json_pattern)),
                );
            }
            query.cond_where(cond);
        }
    }

    // unassigned_for_kind: keep only albums that have no album_taxonz row
    // pointing at a taxon of the given kind. when the value is an empty
    // string (or `*`), match albums with no taxons at all (any kind).
    // slug input is validated to a-z0-9_- to keep the inlined sql safe.
    if let Some(raw) = params
        .filters
        .get("unassigned_for_kind")
        .and_then(|v| v.as_str())
    {
        let trimmed = raw.trim();
        let is_safe = |s: &str| {
            !s.is_empty()
                && s.chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        };
        if trimmed.is_empty() || trimmed == "*" {
            query.and_where(Expr::cust(
                "NOT EXISTS (SELECT 1 FROM album_taxonz at_unassigned \
                 JOIN taxonz t_unassigned ON t_unassigned.id = at_unassigned.taxon_id \
                 WHERE at_unassigned.album_id = album_query_view.album_id \
                 AND t_unassigned.deleted_at IS NULL)",
            ));
        } else if is_safe(trimmed) {
            let sql = format!(
                "NOT EXISTS (SELECT 1 FROM album_taxonz at_unassigned \
                 JOIN taxonz t_unassigned ON t_unassigned.id = at_unassigned.taxon_id \
                 JOIN taxon_kindz k_unassigned ON k_unassigned.id = t_unassigned.kind_id \
                 WHERE at_unassigned.album_id = album_query_view.album_id \
                 AND t_unassigned.deleted_at IS NULL \
                 AND k_unassigned.slug = '{}')",
                trimmed
            );
            query.and_where(Expr::cust(sql));
        }
    }

    // Handle tag filters (include_tags and exclude_tags)
    // include_tags: show only items that have ANY of these tags (OR logic)
    if let Some(include_tags) = params
        .filters
        .get("include_tags")
        .and_then(|v| v.as_array())
    {
        let tag_names: Vec<String> = include_tags
            .iter()
            .filter_map(|v| v.as_str().map(|s| s.to_string()))
            .collect();

        if !tag_names.is_empty() {
            // build OR condition - match if ANY tag is present
            let mut or_conditions = Vec::new();
            for tag_name in tag_names {
                let json_pattern = format!("%\"{}\"%", tag_name);
                or_conditions.push(
                    Expr::col(CommonColumns::AlbumTags)
                        .is_not_null()
                        .and(Expr::col(CommonColumns::AlbumTags).like(json_pattern)),
                );
            }
            if !or_conditions.is_empty() {
                let mut cond = Cond::any();
                for condition in or_conditions {
                    cond = cond.add(condition);
                }
                query.cond_where(cond);
            }
        }
    }

    // exclude_tags: show only items that have NONE of these tags (OR logic)
    if let Some(exclude_tags) = params
        .filters
        .get("exclude_tags")
        .and_then(|v| v.as_array())
    {
        let tag_names: Vec<String> = exclude_tags
            .iter()
            .filter_map(|v| v.as_str().map(|s| s.to_string()))
            .collect();

        if !tag_names.is_empty() {
            // build condition to exclude items with ANY of these tags
            let mut or_conditions = Vec::new();
            for tag_name in tag_names {
                let json_pattern = format!("%\"{}\"%", tag_name);
                or_conditions.push(Expr::col(CommonColumns::AlbumTags).like(json_pattern));
            }
            if !or_conditions.is_empty() {
                let mut has_any_tag = Cond::any();
                for condition in or_conditions {
                    has_any_tag = has_any_tag.add(condition);
                }
                // exclude items that have ANY of the tags: either no tags OR NOT (tagA OR tagB OR ...)
                query.cond_where(
                    Cond::any()
                        .add(Expr::col(CommonColumns::AlbumTags).is_null())
                        .add(Cond::all().add(has_any_tag).not()),
                );
            }
        }
    }
}

// Main query functions
pub async fn query_songs(params: QueryParams) -> GrimoireResponse<QueryResult<SongQueryResult>> {
    let pool = match database::connect().await {
        Ok(pool) => pool,
        Err(err) => {
            return GrimoireResponse::failure("Failed to connect to database", vec![err.into()])
        }
    };
    query_songs_with_pool(pool, params).await
}

pub(crate) async fn query_songs_with_pool(
    pool: sqlx::SqlitePool,
    params: QueryParams,
) -> GrimoireResponse<QueryResult<SongQueryResult>> {
    let start_time = Instant::now();
    let limit = std::cmp::min(params.limit.unwrap_or(50), 1000);
    let offset = params.offset.unwrap_or(0);

    let mut query = Query::select();
    query.from(SongView::Table);

    // All user fields are now included in the view, just select everything
    query.column(sea_query::Asterisk);

    // Apply user filters if user context provided
    if let Some(ref user_id) = params.user_id {
        if let Some(true) = params.favorites_only {
            query.and_where(Expr::col((SongView::Table, SongView::FavoriteUserId)).eq(user_id));
        }
        if let Some(min_rating) = params.min_rating {
            query
                .and_where(Expr::col((SongView::Table, SongView::RatingUserId)).eq(user_id))
                .and_where(Expr::col((SongView::Table, SongView::UserRating)).gte(min_rating));
        }
    }

    // Handle song_ids filter (song-specific, not in global filters)
    // supports array of song IDs (can be single or multiple)
    if let Some(song_ids) = params.filters.get("song_ids").and_then(|v| v.as_array()) {
        let ids: Vec<String> = song_ids
            .iter()
            .filter_map(|v| v.as_str().map(|s| s.to_string()))
            .collect();
        if !ids.is_empty() {
            query.and_where(Expr::col(SongView::SongId).is_in(ids));
        }
    }

    // Handle media_blob_blake3 filter - looks a song up by its audio
    // blob's content hash rather than its own id. the view already
    // denormalizes this column onto every song row (see
    // song_query_view.sql's `s.media_blob_blake3`), so no join is
    // needed. lets a peer holding only a blake3 hash (e.g. cenotaph's
    // `freqhole-player/1` queue-push protocol, which has no song id to
    // give - see mediaRefResolve.ts) fetch the SAME full song+artist+
    // album+images payload every other remote-browsing path gets via
    // `adaptSongFromAPI`, instead of syncing a thin placeholder record.
    if let Some(hashes) = params
        .filters
        .get("media_blob_blake3")
        .and_then(|v| v.as_array())
    {
        let hashes: Vec<String> = hashes
            .iter()
            .filter_map(|v| v.as_str().map(|s| s.to_string()))
            .collect();
        if !hashes.is_empty() {
            query.and_where(Expr::col(SongView::MediaBlobBlake3).is_in(hashes));
        }
    }

    add_global_filters(
        &mut query,
        &params,
        SongView::SongTitle,
        SongView::ArtistName,
        SongView::AlbumTitle,
    );

    let mut count_query = query.clone();
    count_query.clear_selects().expr(Expr::cust("COUNT(*)"));
    let (count_sql, count_values) = count_query.build(SqliteQueryBuilder);
    let mut count_sqlx = sqlx::query_scalar::<_, i64>(sqlx::AssertSqlSafe(count_sql));
    for value in count_values.0 {
        count_sqlx = match value {
            sea_query::Value::String(Some(s)) => count_sqlx.bind(s.to_string()),
            sea_query::Value::Int(Some(i)) => count_sqlx.bind(i),
            sea_query::Value::BigUnsigned(Some(u)) => count_sqlx.bind(u as i64),
            _ => {
                return GrimoireResponse::failure(
                    "unsupported parameter type in song count",
                    vec![crate::error::GrimoireError::Database(sqlx::Error::Protocol(
                        "unsupported parameter type in song count".into(),
                    ))
                    .into()],
                );
            }
        };
    }
    let total_count = match count_sqlx.fetch_one(&pool).await {
        Ok(count) => count,
        Err(err) => return GrimoireResponse::failure("failed to count songs", vec![err.into()]),
    };
    // song-specific ordering preserves album grouping.
    let sort_direction = match params.sort_direction.as_deref() {
        Some("desc") => Order::Desc,
        _ => Order::Asc,
    };

    match params.sort_by.as_deref() {
        Some("title") => {
            query.order_by(SongView::AlbumTitle, sort_direction);
        }
        Some("album") => {
            query.order_by(SongView::AlbumTitle, sort_direction);
        }
        Some("year") => {
            query.order_by(SongView::AlbumReleaseDate, sort_direction);
            query.order_by(SongView::AlbumTitle, Order::Asc);
        }
        Some("artist") => {
            query.order_by(SongView::ArtistName, sort_direction);
            query.order_by(SongView::AlbumTitle, Order::Asc);
        }
        Some("genre") => {
            query.order_by(SongView::AlbumGenreName, sort_direction);
            query.order_by(SongView::AlbumTitle, Order::Asc);
        }
        Some("duration") => {
            query.order_by(SongView::SongDuration, sort_direction);
            query.order_by(SongView::AlbumTitle, Order::Asc);
        }
        Some("play_count") => {
            query.order_by(SongView::SongPlayCount, sort_direction);
            query.order_by(SongView::AlbumTitle, Order::Asc);
        }
        Some("song_id") => {
            query.order_by(SongView::SongId, sort_direction);
        }
        Some("album_duration") => {
            query.order_by(SongView::AlbumTotalDuration, sort_direction);
            query.order_by(SongView::AlbumTitle, Order::Asc);
        }
        Some("album_song_count") => {
            query.order_by(SongView::AlbumSongCount, sort_direction);
            query.order_by(SongView::AlbumTitle, Order::Asc);
        }
        Some("artist_song_count") => {
            query.order_by(SongView::ArtistTotalSongCount, sort_direction);
            query.order_by(SongView::ArtistName, Order::Asc);
        }
        Some("artist_duration") => {
            query.order_by(SongView::ArtistTotalDuration, sort_direction);
            query.order_by(SongView::ArtistName, Order::Asc);
        }
        _ => {
            query.order_by(SongView::AlbumCreatedAt, Order::Desc);
            query.order_by(SongView::AlbumTitle, Order::Asc);
        }
    }

    // Always preserve track order within albums
    apply_tie_breakers(
        &mut query,
        [
            (Expr::col(SongView::SongDiscNumber), Order::Asc),
            (Expr::col(SongView::SongTrackNumber), Order::Asc),
        ],
    );

    query.limit(limit as u64).offset(offset as u64);

    let (sql, values) = query.build(SqliteQueryBuilder);
    tracing::info!("query_songs SQL: {}", sql);
    tracing::debug!("query_songs values: {:?}", values);

    let mut sqlx_query = sqlx::query_as::<_, SongViewRow>(sqlx::AssertSqlSafe(sql.as_str()));
    for value in values.0 {
        match value {
            sea_query::Value::String(Some(s)) => {
                sqlx_query = sqlx_query.bind(s.to_string());
            }
            sea_query::Value::Int(Some(i)) => {
                sqlx_query = sqlx_query.bind(i);
            }
            sea_query::Value::BigUnsigned(Some(u)) => {
                sqlx_query = sqlx_query.bind(u as i64);
            }
            _ => {
                return GrimoireResponse::failure(
                    "Unsupported parameter type in query",
                    vec![crate::error::GrimoireError::Database(sqlx::Error::Protocol(
                        "Unsupported parameter type in query".to_string(),
                    ))
                    .into()],
                );
            }
        }
    }

    let rows = match sqlx_query.fetch_all(&pool).await {
        Ok(rows) => rows,
        Err(err) => {
            tracing::error!("query_songs fetch error: {:?}", err);
            tracing::error!("query_songs SQL was: {}", sql);
            return GrimoireResponse::failure("Failed to query songs", vec![err.into()]);
        }
    };

    let user_id_ref = params.user_id.as_deref();
    let mut songs: Vec<SongQueryResult> = rows
        .into_iter()
        .map(|r| r.to_song_query_result(user_id_ref))
        .collect();

    if let Err(err) =
        usernames::enrich_song_usernames(&pool, songs.iter_mut().map(|s| &mut s.song).collect())
            .await
    {
        return GrimoireResponse::failure("Failed to resolve usernames", vec![err.into()]);
    }

    // apply user favorites and ratings if user_id provided
    if let Some(uid) = &params.user_id {
        user_prefs::apply_user_preferences_songs(&mut songs, uid).await;
    }

    let song_count = songs.len();

    GrimoireResponse::success(
        format!("Found {} song(s)", song_count),
        QueryResult {
            items: songs,
            total_count,
            has_more: (offset as i64 + song_count as i64) < total_count,
            limit: limit as i64,
            offset: offset as i64,
            query_time_ms: Some(start_time.elapsed().as_millis() as u64),
        },
    )
}

pub async fn query_albums(params: QueryParams) -> GrimoireResponse<QueryResult<AlbumQueryResult>> {
    let pool = match database::connect().await {
        Ok(pool) => pool,
        Err(err) => {
            return GrimoireResponse::failure("Failed to connect to database", vec![err.into()])
        }
    };
    query_albums_with_pool(pool, params).await
}

pub(crate) async fn query_albums_with_pool(
    pool: sqlx::SqlitePool,
    params: QueryParams,
) -> GrimoireResponse<QueryResult<AlbumQueryResult>> {
    let start_time = Instant::now();
    let limit = std::cmp::min(params.limit.unwrap_or(50), 1000);
    let offset = params.offset.unwrap_or(0);
    let media_filters = match browse_filter_conditions(
        &pool,
        &params,
        BrowseTarget::Album,
        "album_query_view.album_id",
    )
    .await
    {
        Ok(conditions) => conditions,
        Err(err) => return GrimoireResponse::failure("failed to filter albums", vec![err.into()]),
    };

    // ── count query (same WHERE, no LIMIT/OFFSET) — gives real total_count ──
    let mut count_q = Query::select();
    count_q.expr(Expr::cust("COUNT(*)")).from(AlbumView::Table);
    add_global_filters(
        &mut count_q,
        &params,
        AlbumView::AlbumTitle,
        AlbumView::ArtistName,
        AlbumView::AlbumTitle,
    );
    for condition in &media_filters {
        count_q.and_where(condition.clone());
    }
    if let Some(ref statuses) = params.mb_lookup_status {
        if !statuses.is_empty() {
            count_q.and_where(Expr::col(AlbumView::AlbumMbLookupStatus).is_in(statuses.clone()));
        }
    }
    // pending_review: only albums with unreviewed import blobs.
    // members (user_id set, caller_is_admin=false) see only their own uploads.
    // admins see all.
    if params.pending_review == Some(true) {
        let subq = if params.caller_is_admin.unwrap_or(false) {
            "EXISTS (SELECT 1 FROM import_blobz ib \
             JOIN songz s ON s.media_blob_id = ib.media_blob_id \
             JOIN album_songz asj ON asj.song_id = s.id \
             WHERE asj.album_id = album_query_view.album_id \
               AND ib.reviewed_at IS NULL)"
                .to_string()
        } else {
            let uid = params.user_id.as_deref().unwrap_or("").replace('\'', "''");
            format!(
                "EXISTS (SELECT 1 FROM import_blobz ib \
                 JOIN media_blobz mb ON mb.id = ib.media_blob_id \
                 JOIN songz s ON s.media_blob_id = ib.media_blob_id \
                 JOIN album_songz asj ON asj.song_id = s.id \
                 WHERE asj.album_id = album_query_view.album_id \
                   AND ib.reviewed_at IS NULL \
                   AND mb.created_by = '{uid}')"
            )
        };
        count_q.and_where(Expr::cust(subq));
    }
    let (count_sql, count_values) = count_q.build(SqliteQueryBuilder);
    let mut count_sqlx = sqlx::query_scalar::<_, i64>(sqlx::AssertSqlSafe(count_sql));
    for v in count_values.0 {
        match v {
            sea_query::Value::String(Some(s)) => {
                count_sqlx = count_sqlx.bind(s.to_string());
            }
            sea_query::Value::BigInt(Some(i)) => {
                count_sqlx = count_sqlx.bind(i);
            }
            sea_query::Value::BigUnsigned(Some(i)) => {
                count_sqlx = count_sqlx.bind(i as i64);
            }
            _ => {}
        }
    }
    let total_count = match count_sqlx.fetch_one(&pool).await {
        Ok(count) => count,
        Err(err) => {
            return GrimoireResponse::failure("failed to count albums", vec![err.into()]);
        }
    };

    // ── data query ————————————————————————————————————————————
    let mut query = Query::select();
    query.column(sea_query::Asterisk).from(AlbumView::Table);

    add_global_filters(
        &mut query,
        &params,
        AlbumView::AlbumTitle,
        AlbumView::ArtistName,
        AlbumView::AlbumTitle,
    );
    for condition in &media_filters {
        query.and_where(condition.clone());
    }

    // server-side mb_lookup_status filter (replaces client-side filtering)
    if let Some(ref statuses) = params.mb_lookup_status {
        if !statuses.is_empty() {
            query.and_where(Expr::col(AlbumView::AlbumMbLookupStatus).is_in(statuses.clone()));
        }
    }
    // pending_review filter (same logic as count query above)
    if params.pending_review == Some(true) {
        let subq = if params.caller_is_admin.unwrap_or(false) {
            "EXISTS (SELECT 1 FROM import_blobz ib \
             JOIN songz s ON s.media_blob_id = ib.media_blob_id \
             JOIN album_songz asj ON asj.song_id = s.id \
             WHERE asj.album_id = album_query_view.album_id \
               AND ib.reviewed_at IS NULL)"
                .to_string()
        } else {
            let uid = params.user_id.as_deref().unwrap_or("").replace('\'', "''");
            format!(
                "EXISTS (SELECT 1 FROM import_blobz ib \
                 JOIN media_blobz mb ON mb.id = ib.media_blob_id \
                 JOIN songz s ON s.media_blob_id = ib.media_blob_id \
                 JOIN album_songz asj ON asj.song_id = s.id \
                 WHERE asj.album_id = album_query_view.album_id \
                   AND ib.reviewed_at IS NULL \
                   AND mb.created_by = '{uid}')"
            )
        };
        query.and_where(Expr::cust(subq));
    }

    let sort_direction = match params.sort_direction.as_deref() {
        Some("desc") => Order::Desc,
        _ => Order::Asc,
    };

    match params.sort_by.as_deref() {
        Some("title") => {
            query.order_by(AlbumView::AlbumTitle, sort_direction);
        }
        Some("artist") => {
            query.order_by(AlbumView::ArtistName, sort_direction);
        }
        Some("release_date") | Some("year") => {
            query.order_by(AlbumView::AlbumReleaseDate, sort_direction);
        }
        Some("duration") => {
            query.order_by(AlbumView::AlbumTotalDuration, sort_direction);
        }
        Some("song_count") => {
            query.order_by(AlbumView::AlbumSongCount, sort_direction);
        }
        Some("genres") => {
            query.order_by_expr(
                Expr::cust(
                    "(SELECT group_concat(label, ', ') FROM (
                    SELECT t.label FROM album_taxonz at
                    JOIN taxonz t ON t.id = at.taxon_id
                    JOIN taxon_kindz k ON k.id = t.kind_id
                    WHERE at.album_id = album_query_view.album_id
                      AND k.slug = 'genre' AND t.deleted_at IS NULL
                    ORDER BY t.label COLLATE NOCASE
                ))",
                ),
                sort_direction,
            );
        }
        Some("folksonomy") => {
            query.order_by_expr(Expr::cust(
                "(SELECT group_concat(name, ', ') FROM (
                    SELECT json_extract(value, '$.name') AS name,
                           SUM(COALESCE(json_extract(value, '$.count'), 0)) AS votes
                    FROM (
                        SELECT value FROM json_each(album_metadata, '$.folksonomy.musicbrainz.release_tags')
                        UNION ALL SELECT value FROM json_each(album_metadata, '$.folksonomy.musicbrainz.release_group_tags')
                        UNION ALL SELECT value FROM json_each(album_metadata, '$.folksonomy.musicbrainz.release_genres')
                        UNION ALL SELECT value FROM json_each(album_metadata, '$.folksonomy.musicbrainz.release_group_genres')
                    )
                    WHERE json_extract(value, '$.name') IS NOT NULL
                      AND json_extract(value, '$.name') != ''
                    GROUP BY name ORDER BY votes DESC, name COLLATE NOCASE LIMIT 5
                ))"
            ), sort_direction);
        }
        Some("mb_lookup_status") => {
            query.order_by(AlbumView::AlbumMbLookupStatus, sort_direction);
        }
        Some("mb_lookup_at") => {
            query.order_by_expr(Expr::cust("album_mb_lookup_at"), sort_direction);
        }
        _ => {
            // default ("added_at" or unknown) sorts by created_at and
            // honors sort_direction (defaults to desc upstream)
            let dir = match params.sort_direction.as_deref() {
                Some("asc") => Order::Asc,
                _ => Order::Desc,
            };
            query.order_by(AlbumView::AlbumCreatedAt, dir);
        }
    }

    query.order_by_expr(Expr::cust("album_id"), Order::Asc);
    query.limit(limit as u64).offset(offset as u64);

    let (sql, values) = query.build(SqliteQueryBuilder);

    let mut sqlx_query = sqlx::query_as::<_, AlbumViewRow>(sqlx::AssertSqlSafe(sql));
    for value in values.0 {
        match value {
            sea_query::Value::String(Some(s)) => {
                sqlx_query = sqlx_query.bind(s.to_string());
            }
            sea_query::Value::BigInt(Some(i)) => {
                sqlx_query = sqlx_query.bind(i);
            }
            sea_query::Value::BigUnsigned(Some(i)) => {
                sqlx_query = sqlx_query.bind(i as i64);
            }
            _ => {}
        }
    }

    let rows = match sqlx_query.fetch_all(&pool).await {
        Ok(rows) => rows,
        Err(err) => {
            tracing::error!("query_albums fetch error: {}", err);
            return GrimoireResponse::failure("Failed to query albums", vec![err.into()]);
        }
    };

    let user_id_ref = params.user_id.as_deref();
    let mut albums: Vec<AlbumQueryResult> = rows
        .into_iter()
        .map(|r| r.to_album_query_result(user_id_ref))
        .collect();

    if let Err(err) =
        usernames::enrich_album_usernames(&pool, albums.iter_mut().map(|a| &mut a.album).collect())
            .await
    {
        return GrimoireResponse::failure("Failed to resolve usernames", vec![err.into()]);
    }

    // apply user favorites and ratings if user_id provided
    if let Some(uid) = &params.user_id {
        user_prefs::apply_user_preferences_albums(&mut albums, uid).await;
    }

    let album_count = albums.len();

    GrimoireResponse::success(
        format!("Found {} album(s)", album_count),
        QueryResult {
            items: albums,
            total_count,
            has_more: (offset as i64 + album_count as i64) < total_count,
            limit: limit as i64,
            offset: offset as i64,
            query_time_ms: Some(start_time.elapsed().as_millis() as u64),
        },
    )
}

/// returns per-status album counts for the current library/filter context.
/// intentionally does NOT apply the `mb_lookup_status` filter itself —
/// the counts tell the client how many albums each filter chip would return.
pub async fn query_album_status_counts(params: QueryParams) -> GrimoireResponse<AlbumStatusCounts> {
    let pool = match database::connect().await {
        Ok(pool) => pool,
        Err(err) => {
            return GrimoireResponse::failure("Failed to connect to database", vec![err.into()])
        }
    };
    query_album_status_counts_with_pool(pool, params).await
}

pub(crate) async fn query_album_status_counts_with_pool(
    pool: sqlx::SqlitePool,
    params: QueryParams,
) -> GrimoireResponse<AlbumStatusCounts> {
    // build base WHERE (same global filters as query_albums, minus status filter)
    let mut base_q = Query::select();
    base_q
        .column(AlbumView::AlbumMbLookupStatus)
        .from(AlbumView::Table);
    add_global_filters(
        &mut base_q,
        &params,
        AlbumView::AlbumTitle,
        AlbumView::ArtistName,
        AlbumView::AlbumTitle,
    );
    let media_filters = match browse_filter_conditions(
        &pool,
        &params,
        BrowseTarget::Album,
        "album_query_view.album_id",
    )
    .await
    {
        Ok(conditions) => conditions,
        Err(err) => {
            return GrimoireResponse::failure(
                "failed to filter album status counts",
                vec![err.into()],
            )
        }
    };
    for condition in media_filters {
        base_q.and_where(condition);
    }
    let (base_sql, base_values) = base_q.build(SqliteQueryBuilder);

    // status counts: GROUP BY on the base subquery
    let counts_sql = format!(
        "SELECT COALESCE(album_mb_lookup_status, 'not_attempted') AS s, COUNT(*) AS n \
         FROM ({}) AS __t GROUP BY s",
        base_sql
    );
    let total_sql = format!("SELECT COUNT(*) FROM ({}) AS __t", base_sql);

    // helper: bind sea_query values to a generic sqlx query string
    // we need to bind the same values twice so clone the Vec
    let bind_vals: Vec<sea_query::Value> = base_values.0;

    // total count
    let mut total_q = sqlx::query_scalar::<_, i64>(sqlx::AssertSqlSafe(total_sql));
    for v in &bind_vals {
        match v {
            sea_query::Value::String(Some(s)) => {
                total_q = total_q.bind(s.to_string());
            }
            sea_query::Value::BigInt(Some(i)) => {
                total_q = total_q.bind(*i);
            }
            sea_query::Value::BigUnsigned(Some(i)) => {
                total_q = total_q.bind(*i as i64);
            }
            _ => {}
        }
    }
    let total = total_q.fetch_one(&pool).await.unwrap_or(0);

    // per-status counts
    #[derive(sqlx::FromRow)]
    struct StatusCount {
        s: String,
        n: i64,
    }
    let mut counts_q = sqlx::query_as::<_, StatusCount>(sqlx::AssertSqlSafe(counts_sql));
    for v in &bind_vals {
        match v {
            sea_query::Value::String(Some(s)) => {
                counts_q = counts_q.bind(s.to_string());
            }
            sea_query::Value::BigInt(Some(i)) => {
                counts_q = counts_q.bind(*i);
            }
            sea_query::Value::BigUnsigned(Some(i)) => {
                counts_q = counts_q.bind(*i as i64);
            }
            _ => {}
        }
    }
    let rows = counts_q.fetch_all(&pool).await.unwrap_or_default();
    let by_status: std::collections::HashMap<String, i64> =
        rows.into_iter().map(|r| (r.s, r.n)).collect();

    GrimoireResponse::success(
        "album status counts".to_string(),
        AlbumStatusCounts { total, by_status },
    )
}

pub async fn query_artists(
    params: QueryParams,
) -> GrimoireResponse<QueryResult<ArtistQueryResult>> {
    let pool = match database::connect().await {
        Ok(pool) => pool,
        Err(err) => {
            return GrimoireResponse::failure("Failed to connect to database", vec![err.into()])
        }
    };
    query_artists_with_pool(pool, params).await
}

pub(crate) async fn query_artists_with_pool(
    pool: sqlx::SqlitePool,
    params: QueryParams,
) -> GrimoireResponse<QueryResult<ArtistQueryResult>> {
    let start_time = Instant::now();
    let limit = std::cmp::min(params.limit.unwrap_or(50), 1000);
    let offset = params.offset.unwrap_or(0);

    // helper: apply all WHERE filters to a query (used for both count + data
    // queries to keep them in sync).
    let apply_filters = |q: &mut SelectStatement| {
        if params.filters.get("hide_offline").and_then(|v| v.as_bool()) == Some(true) {
            q.and_where(Expr::cust("is_offline = 0"));
        }
        if params.filters.get("offline_only").and_then(|v| v.as_bool()) == Some(true) {
            q.and_where(Expr::cust("is_offline = 1"));
        }
        if let Some(search_term) = params.q.as_ref().filter(|s| !s.trim().is_empty()) {
            let pattern = format!("%{}%", search_term);
            q.cond_where(
                Cond::any()
                    .add(Expr::col(ArtistView::ArtistName).like(pattern.clone()))
                    .add(Expr::col(ArtistView::ArtistBio).like(pattern)),
            );
        }

        if let Some(artist_id) = params.filters.get("artist_id").and_then(|v| v.as_str()) {
            q.and_where(Expr::col(ArtistView::ArtistId).eq(artist_id));
        }

        if let Some(artist_ids) = params.filters.get("artist_ids").and_then(|v| v.as_array()) {
            let ids: Vec<String> = artist_ids
                .iter()
                .filter_map(|v| v.as_str().map(|s| s.to_string()))
                .collect();
            if !ids.is_empty() {
                q.and_where(Expr::col(ArtistView::ArtistId).is_in(ids));
            }
        }

        if let Some(artist_names) = params
            .filters
            .get("artist_names")
            .and_then(|v| v.as_array())
        {
            let names: Vec<String> = artist_names
                .iter()
                .filter_map(|v| v.as_str().map(|s| s.to_string()))
                .collect();
            if !names.is_empty() {
                q.and_where(Expr::col(ArtistView::ArtistName).is_in(names));
            }
        }

        if let Some(starts_with) = params.filters.get("starts_with").and_then(|v| v.as_str()) {
            if starts_with == "#" {
                q.and_where(Expr::cust(
                    "SUBSTR(UPPER(artist_name), 1, 1) NOT BETWEEN 'A' AND 'Z'",
                ));
            } else {
                let starts_pattern = format!("{}%", starts_with.to_uppercase());
                q.and_where(Expr::col(ArtistView::ArtistName).like(starts_pattern));
            }
        }
    };

    // ── count query (same WHERE, no LIMIT/OFFSET/ORDER BY) ──────────────────
    let mut count_q = Query::select();
    count_q.expr(Expr::cust("COUNT(*)")).from(ArtistView::Table);
    apply_filters(&mut count_q);
    let (count_sql, count_values) = count_q.build(SqliteQueryBuilder);
    let mut count_sqlx = sqlx::query_scalar::<_, i64>(sqlx::AssertSqlSafe(count_sql));
    for v in count_values.0 {
        match v {
            sea_query::Value::String(Some(s)) => {
                count_sqlx = count_sqlx.bind(s.to_string());
            }
            sea_query::Value::BigInt(Some(i)) => {
                count_sqlx = count_sqlx.bind(i);
            }
            sea_query::Value::BigUnsigned(Some(i)) => {
                count_sqlx = count_sqlx.bind(i as i64);
            }
            _ => {}
        }
    }
    let total_count = count_sqlx.fetch_one(&pool).await.unwrap_or(0);

    // ── data query ───────────────────────────────────────────────────────────
    let mut query = Query::select();
    query.column(sea_query::Asterisk).from(ArtistView::Table);
    apply_filters(&mut query);

    let sort_direction = match params.sort_direction.as_deref() {
        Some("desc") => Order::Desc,
        _ => Order::Asc,
    };

    match params.sort_by.as_deref() {
        Some("name") => {
            query.order_by(ArtistView::ArtistName, sort_direction);
        }
        Some("song_count") => {
            query.order_by(ArtistView::SongCount, sort_direction);
        }
        Some("album_count") => {
            query.order_by(ArtistView::AlbumCount, sort_direction);
        }
        Some("duration") => {
            query.order_by(ArtistView::TotalDuration, sort_direction);
        }
        Some("created_at") => {
            query.order_by(ArtistView::ArtistCreatedAt, sort_direction);
        }
        _ => {
            query.order_by(ArtistView::ArtistName, Order::Asc);
        }
    }

    query.limit(limit as u64).offset(offset as u64);

    let (sql, values) = query.build(SqliteQueryBuilder);
    tracing::info!("query_artists SQL: {}", sql);
    tracing::debug!("query_artists values: {:?}", values);

    let mut sqlx_query = sqlx::query_as::<_, ArtistViewRow>(sqlx::AssertSqlSafe(sql.as_str()));
    for value in values.0 {
        match value {
            sea_query::Value::String(Some(s)) => {
                sqlx_query = sqlx_query.bind(s.to_string());
            }
            sea_query::Value::BigInt(Some(i)) => {
                sqlx_query = sqlx_query.bind(i);
            }
            sea_query::Value::BigUnsigned(Some(i)) => {
                sqlx_query = sqlx_query.bind(i as i64);
            }
            _ => {}
        }
    }

    let rows = match sqlx_query.fetch_all(&pool).await {
        Ok(rows) => rows,
        Err(err) => {
            tracing::error!("query_artists fetch error: {:?}", err);
            tracing::error!("query_artists SQL was: {}", sql);
            return GrimoireResponse::failure("Failed to query artists", vec![err.into()]);
        }
    };

    let user_id_ref = params.user_id.as_deref();
    let mut artists: Vec<ArtistQueryResult> = rows
        .into_iter()
        .map(|r| r.to_artist_query_result(user_id_ref))
        .collect();

    // apply user favorites and ratings if user_id provided
    if let Some(uid) = &params.user_id {
        user_prefs::apply_user_preferences_artists(&mut artists, uid).await;
    }

    let artist_count = artists.len();

    GrimoireResponse::success(
        format!("Found {} artist(s)", artist_count),
        QueryResult {
            items: artists,
            total_count,
            has_more: (offset as i64 + artist_count as i64) < total_count,
            limit: limit as i64,
            offset: offset as i64,
            query_time_ms: Some(start_time.elapsed().as_millis() as u64),
        },
    )
}

// Legacy compatibility functions (temporary)
pub async fn list_recent_songs(
    limit: Option<u32>,
) -> GrimoireResponse<QueryResult<SongQueryResult>> {
    let params = QueryParams {
        q: None,
        search_fields: None,
        filters: std::collections::HashMap::new(),
        sort_by: Some("created_at".to_string()),
        sort_direction: Some("desc".to_string()),
        limit,
        offset: Some(0),
        user_id: None,
        favorites_only: None,
        min_rating: None,
        mb_lookup_status: None,
        pending_review: None,
        own_or_collaborative_only: None,
        caller_is_admin: None,
        caller_user_id: None,
    };
    query_songs(params).await
}

pub async fn search_songs(
    q: &str,
    limit: Option<u32>,
    offset: Option<u32>,
) -> GrimoireResponse<QueryResult<SongQueryResult>> {
    let params = QueryParams {
        q: Some(q.to_string()),
        search_fields: None,
        filters: std::collections::HashMap::new(),
        sort_by: Some("created_at".to_string()),
        sort_direction: Some("desc".to_string()),
        limit,
        offset,
        user_id: None,
        favorites_only: None,
        min_rating: None,
        mb_lookup_status: None,
        pending_review: None,
        own_or_collaborative_only: None,
        caller_is_admin: None,
        caller_user_id: None,
    };
    query_songs(params).await
}

pub async fn list_songs_by_artist(
    artist_id: &str,
    limit: Option<u32>,
    offset: Option<u32>,
) -> GrimoireResponse<QueryResult<SongQueryResult>> {
    let mut filters = std::collections::HashMap::new();
    filters.insert(
        "artist_id".to_string(),
        serde_json::Value::String(artist_id.to_string()),
    );

    let params = QueryParams {
        q: None,
        search_fields: None,
        filters,
        sort_by: Some("album".to_string()),
        sort_direction: Some("asc".to_string()),
        limit,
        offset,
        user_id: None,
        favorites_only: None,
        min_rating: None,
        mb_lookup_status: None,
        pending_review: None,
        own_or_collaborative_only: None,
        caller_is_admin: None,
        caller_user_id: None,
    };
    query_songs(params).await
}

pub async fn list_songs_by_album(
    album_id: &str,
    limit: Option<u32>,
    offset: Option<u32>,
) -> GrimoireResponse<QueryResult<SongQueryResult>> {
    let mut filters = std::collections::HashMap::new();
    filters.insert(
        "album_id".to_string(),
        serde_json::Value::String(album_id.to_string()),
    );

    let params = QueryParams {
        q: None,
        search_fields: None,
        filters,
        sort_by: Some("track_number".to_string()),
        sort_direction: Some("asc".to_string()),
        limit,
        offset,
        user_id: None,
        favorites_only: None,
        min_rating: None,
        mb_lookup_status: None,
        pending_review: None,
        own_or_collaborative_only: None,
        caller_is_admin: None,
        caller_user_id: None,
    };
    query_songs(params).await
}

pub async fn list_songs_by_genre(
    genre_id: &str,
    limit: Option<u32>,
    offset: Option<u32>,
) -> GrimoireResponse<QueryResult<SongQueryResult>> {
    let mut filters = std::collections::HashMap::new();
    filters.insert(
        "genre_id".to_string(),
        serde_json::Value::String(genre_id.to_string()),
    );

    let params = QueryParams {
        q: None,
        search_fields: None,
        filters,
        sort_by: Some("album".to_string()),
        sort_direction: Some("asc".to_string()),
        limit,
        offset,
        user_id: None,
        favorites_only: None,
        min_rating: None,
        mb_lookup_status: None,
        pending_review: None,
        own_or_collaborative_only: None,
        caller_is_admin: None,
        caller_user_id: None,
    };
    query_songs(params).await
}

pub async fn list_albums_by_artist(
    artist_id: &str,
    limit: Option<u32>,
    offset: Option<u32>,
) -> GrimoireResponse<QueryResult<AlbumQueryResult>> {
    let mut filters = std::collections::HashMap::new();
    filters.insert(
        "artist_id".to_string(),
        serde_json::Value::String(artist_id.to_string()),
    );

    let params = QueryParams {
        q: None,
        search_fields: None,
        filters,
        sort_by: Some("release_date".to_string()),
        sort_direction: Some("desc".to_string()),
        limit,
        offset,
        user_id: None,
        favorites_only: None,
        min_rating: None,
        mb_lookup_status: None,
        pending_review: None,
        own_or_collaborative_only: None,
        caller_is_admin: None,
        caller_user_id: None,
    };
    query_albums(params).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use sea_query::{Query, SqliteQueryBuilder};

    fn album_sql_with_filters(
        filters: std::collections::HashMap<String, serde_json::Value>,
    ) -> (String, sea_query::Values) {
        let params = crate::music::crud::models::QueryParams {
            q: None,
            search_fields: None,
            filters,
            sort_by: None,
            sort_direction: None,
            limit: None,
            offset: None,
            user_id: None,
            favorites_only: None,
            min_rating: None,
            mb_lookup_status: None,
            pending_review: None,
            own_or_collaborative_only: None,
            caller_is_admin: None,
            caller_user_id: None,
        };
        let mut q = Query::select();
        q.column(sea_query::Asterisk).from(AlbumView::Table);
        add_global_filters(
            &mut q,
            &params,
            AlbumView::AlbumTitle,
            AlbumView::ArtistName,
            AlbumView::AlbumTitle,
        );
        q.build(SqliteQueryBuilder)
    }

    #[test]
    fn taxon_id_filter_targets_album_taxons_column() {
        let mut filters = std::collections::HashMap::new();
        filters.insert("taxon_id".to_string(), serde_json::json!("taxon-abc-123"));
        let (sql, values) = album_sql_with_filters(filters);
        assert!(
            sql.contains("album_taxons"),
            "expected album_taxons in sql, got: {sql}"
        );
        assert!(sql.contains("LIKE"), "expected LIKE in sql, got: {sql}");
        let found = values
            .0
            .iter()
            .any(|v| matches!(v, sea_query::Value::String(Some(s)) if s.contains("taxon-abc-123")));
        assert!(found, "expected taxon-abc-123 in bound params");
    }

    #[test]
    fn taxon_ids_filter_uses_or_for_multiple_ids() {
        let mut filters = std::collections::HashMap::new();
        filters.insert(
            "taxon_ids".to_string(),
            serde_json::json!(["taxon-a", "taxon-b"]),
        );
        let (sql, values) = album_sql_with_filters(filters);
        assert!(
            sql.contains("album_taxons"),
            "expected album_taxons in sql, got: {sql}"
        );
        assert!(sql.contains("LIKE"), "expected LIKE in sql, got: {sql}");
        let has_a = values
            .0
            .iter()
            .any(|v| matches!(v, sea_query::Value::String(Some(s)) if s.contains("taxon-a")));
        let has_b = values
            .0
            .iter()
            .any(|v| matches!(v, sea_query::Value::String(Some(s)) if s.contains("taxon-b")));
        assert!(has_a, "expected taxon-a in bound params");
        assert!(has_b, "expected taxon-b in bound params");
    }
}
