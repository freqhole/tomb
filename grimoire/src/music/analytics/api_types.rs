//! api request types for analytics endpoints

use super::FeedItemType;
use serde::{Deserialize, Serialize};
use zod_gen_derive::ZodSchema;

/// request to record a play event
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct RecordPlayRequest {
    /// media blob id being played
    pub media_blob_id: String,
    /// song id being played
    pub song_id: String,
    /// session id for grouping plays
    pub session_id: Option<String>,
    /// requires played_seconds and duration_seconds; plays require a ratio >0.9.
    /// optional radio_station_id attributes a qualified radio listen.
    pub event_data: Option<serde_json::Value>,
}

/// request to record a video play event - mirrors `RecordPlayRequest`, kept
/// as its own named type per the "keep differences between listening and
/// watching" convention.
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct RecordVideoPlayRequest {
    /// media blob id being played
    pub media_blob_id: String,
    /// video id being played
    pub video_id: String,
    /// session id for grouping plays
    pub session_id: Option<String>,
    /// requires played_seconds and duration_seconds; plays require a ratio >0.9.
    /// resume position is tracked independently and never qualifies a play.
    /// set skip_feed_events to true only for mirrored remote plays.
    pub event_data: Option<serde_json::Value>,
}

/// request to get listening history
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct ListeningHistoryRequest {
    /// user id (optional, defaults to authenticated user)
    pub user_id: Option<String>,
    /// number of items to return
    pub limit: Option<i64>,
    /// offset for pagination
    pub offset: Option<i64>,
}

/// response with listening history and total count
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct ListeningHistoryResponse {
    /// history items
    pub items: Vec<super::ListeningHistoryItem>,
    /// total count for pagination
    pub total: i64,
}

/// request to get song play analytics
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct SongAnalyticsRequest {
    /// song id to get analytics for
    pub song_id: String,
}

/// request to get top songs
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct TopSongsRequest {
    /// number of songs to return
    pub limit: Option<i64>,
    /// optional time window in days
    pub days: Option<i64>,
}

/// request to get top albums
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct TopAlbumsRequest {
    /// number of albums to return
    pub limit: Option<i64>,
    /// optional time window in days
    pub days: Option<i64>,
}

/// request to get top artists
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct TopArtistsRequest {
    /// number of artists to return
    pub limit: Option<i64>,
    /// optional time window in days
    pub days: Option<i64>,
}

/// request to get activity feed
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct FeedRequest {
    /// number of items to return
    pub limit: Option<i64>,
    /// offset for pagination
    pub offset: Option<i64>,
    /// optional list of feed types to include (e.g. ["recent_favorite", "listen_session"])
    /// when empty or None, all types are returned
    pub feed_types: Option<Vec<FeedItemType>>,
    /// optional user id to filter by (only show this user's activity)
    pub user_id: Option<String>,
}

/// response with feed items and total count
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct FeedResponse {
    /// feed items
    pub items: Vec<super::FeedItem>,
    /// total count for pagination
    pub total: i64,
}
