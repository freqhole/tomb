//! video API handlers

use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;
use zod_gen_derive::ZodSchema;

use crate::api_registry::{Domain, Method, RouteAuth, RouteInfo};
use crate::error::ErrorDetail;
use crate::music::crud::QueryParams;
use crate::offal::caller::Caller;
use crate::response::GrimoireResponse;
use crate::users::UserRole;
use crate::video::{
    bulk_delete_videos as grimoire_bulk_delete_videos, create_video,
    delete_video as grimoire_delete_video, get_video, get_video_with_metadata, guess_video_title,
    list_video_extras, list_videos_by_album, list_videos_by_artist, list_videos_by_season,
    list_videos_by_series, list_videos_unattached, query_videos as grimoire_query_videos,
    reprocess_video as grimoire_reprocess_video, update_videos as grimoire_update_videos,
    CreateVideoRequest, UpdateVideosRequest,
};

/// request for getting a video by id
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct GetVideoRequest {
    pub id: String,
}

/// request for listing every video attached to a series (season-grouped
/// and season-less alike)
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct ListVideosBySeriesRequest {
    pub series_id: String,
}

/// request for listing every video in a season
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct ListVideosBySeasonRequest {
    pub season_id: String,
}

/// request for listing standalone videos (no series at all)
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct ListVideosUnattachedRequest {
    pub limit: Option<u32>,
    pub offset: Option<u32>,
}

/// request for listing a movie's "extras" (see `Video::parent_video_id`)
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct ListVideoExtrasRequest {
    pub parent_video_id: String,
}

/// request for listing every video (music_video/karaoke) in an album
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct ListVideosByAlbumRequest {
    pub album_id: String,
}

/// request for listing every music_video/karaoke video of an artist
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct ListVideosByArtistRequest {
    pub artist_id: String,
}

/// request for a best-guess classification/artist from a video title
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct GuessVideoTitleRequest {
    pub title: String,
}

/// request for deleting a video
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct DeleteVideoRequest {
    pub id: String,
}

/// request for bulk-deleting videos
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct BulkDeleteVideosRequest {
    pub video_ids: Vec<String>,
}

/// request for getting a video's transcoded renditions
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct GetVideoRenditionsRequest {
    pub media_blob_id: String,
}

/// request for hard-deleting a transcoded video rendition
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct DeleteVideoRenditionRequest {
    pub blob_id: String,
}

/// request for reprocessing a video's metadata/renditions
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct ReprocessVideoRequest {
    pub id: String,
}

/// a single transcoded rendition OPTION for a video's original media
/// blob, as surfaced by the explicit `get_video_renditions` endpoint (a
/// quality-picker UI concern) - distinct from `video::VideoRendition`
/// (embedded directly on `Video::renditions` for playback resolution),
/// which only ever lists renditions that actually exist.
///
/// a "skipped" entry (`skipped: true`, `blob_id: ""`) is synthesized for
/// any still-configured rendition target the transcode job decided NOT
/// to produce because the source was already compatible
/// (`should_skip_transcode()` in `jobs::video::transcode_processor`) -
/// skipping creates no blob row at all, so without this the modal would
/// have nothing to show for that rendition slot.
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct VideoRenditionOption {
    pub blob_id: String,
    pub label: String,
    pub extension: String,
    pub mime: Option<String>,
    #[serde(default)]
    pub skipped: bool,
    /// content-addressed hash of this rendition's own bytes - lets a
    /// remote peer (e.g. a `--player`'s `freqhole-player/1` queue-push
    /// receiver) pull THIS smaller/pre-transcoded file directly by hash
    /// instead of the (possibly much larger) original. `None` for a
    /// `skipped` entry (no blob, nothing to pull).
    #[serde(default)]
    pub blake3: Option<String>,
    #[serde(default)]
    pub width: Option<i64>,
    #[serde(default)]
    pub height: Option<i64>,
}

/// request for querying videos, optionally scoped to a series/season or to
/// standalone (unattached) videos
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct QueryVideosRequest {
    pub params: QueryParams,
    /// group matching videos by series or music/karaoke album before pagination
    pub group_collections: Option<bool>,
    pub series_id: Option<String>,
    pub season_id: Option<String>,
    #[serde(default)]
    pub unassigned: bool,
}

/// route metadata for videos
pub const ROUTES: &[RouteInfo] = &[
    RouteInfo {
        name: "query_videos",
        path: "/api/video/videos/query",
        method: Method::POST,
        domain: Domain::Video,
        request_type: "QueryVideosRequest",
        response_type: "VideosQueryResult",
        auth: RouteAuth::Authenticated,
    },
    RouteInfo {
        name: "create_video",
        path: "/api/video/videos",
        method: Method::POST,
        domain: Domain::Video,
        request_type: "CreateVideoRequest",
        response_type: "Video",
        auth: RouteAuth::Role(UserRole::Admin),
    },
    RouteInfo {
        name: "get_video",
        path: "/api/video/videos/get",
        method: Method::POST,
        domain: Domain::Video,
        request_type: "GetVideoRequest",
        response_type: "Video",
        auth: RouteAuth::Authenticated,
    },
    RouteInfo {
        name: "get_video_with_metadata",
        path: "/api/video/videos/get-with-metadata",
        method: Method::POST,
        domain: Domain::Video,
        request_type: "GetVideoRequest",
        response_type: "VideoWithMetadata",
        auth: RouteAuth::Authenticated,
    },
    RouteInfo {
        name: "list_videos_by_series",
        path: "/api/video/videos/list-by-series",
        method: Method::POST,
        domain: Domain::Video,
        request_type: "ListVideosBySeriesRequest",
        response_type: "Vec<Video>",
        auth: RouteAuth::Authenticated,
    },
    RouteInfo {
        name: "list_videos_by_season",
        path: "/api/video/videos/list-by-season",
        method: Method::POST,
        domain: Domain::Video,
        request_type: "ListVideosBySeasonRequest",
        response_type: "Vec<Video>",
        auth: RouteAuth::Authenticated,
    },
    RouteInfo {
        name: "list_videos_unattached",
        path: "/api/video/videos/list-unattached",
        method: Method::POST,
        domain: Domain::Video,
        request_type: "ListVideosUnattachedRequest",
        response_type: "Vec<Video>",
        auth: RouteAuth::Authenticated,
    },
    RouteInfo {
        name: "list_video_extras",
        path: "/api/video/videos/list-extras",
        method: Method::POST,
        domain: Domain::Video,
        request_type: "ListVideoExtrasRequest",
        response_type: "Vec<Video>",
        auth: RouteAuth::Authenticated,
    },
    RouteInfo {
        name: "list_videos_by_album",
        path: "/api/video/videos/list-by-album",
        method: Method::POST,
        domain: Domain::Video,
        request_type: "ListVideosByAlbumRequest",
        response_type: "Vec<Video>",
        auth: RouteAuth::Authenticated,
    },
    RouteInfo {
        name: "list_videos_by_artist",
        path: "/api/video/videos/list-by-artist",
        method: Method::POST,
        domain: Domain::Video,
        request_type: "ListVideosByArtistRequest",
        response_type: "Vec<Video>",
        auth: RouteAuth::Authenticated,
    },
    RouteInfo {
        name: "guess_video_title",
        path: "/api/video/videos/guess-title",
        method: Method::POST,
        domain: Domain::Video,
        request_type: "GuessVideoTitleRequest",
        response_type: "VideoTitleGuess",
        auth: RouteAuth::Authenticated,
    },
    RouteInfo {
        name: "update_videos",
        path: "/api/video/videos/update",
        method: Method::POST,
        domain: Domain::Video,
        request_type: "UpdateVideosRequest",
        response_type: "UpdateVideosResult",
        auth: RouteAuth::Role(UserRole::Admin),
    },
    RouteInfo {
        name: "delete_video",
        path: "/api/video/videos/delete",
        method: Method::POST,
        domain: Domain::Video,
        request_type: "DeleteVideoRequest",
        response_type: "EmptyResponse",
        auth: RouteAuth::Role(UserRole::Admin),
    },
    RouteInfo {
        name: "bulk_delete_videos",
        path: "/api/video/videos/bulk-delete",
        method: Method::POST,
        domain: Domain::Video,
        request_type: "BulkDeleteVideosRequest",
        response_type: "BulkDeleteVideosResponse",
        auth: RouteAuth::Role(UserRole::Admin),
    },
    RouteInfo {
        name: "get_video_renditions",
        path: "/api/video/videos/renditions",
        method: Method::POST,
        domain: Domain::Video,
        request_type: "GetVideoRenditionsRequest",
        response_type: "Vec<VideoRenditionOption>",
        auth: RouteAuth::Authenticated,
    },
    RouteInfo {
        name: "delete_video_rendition",
        path: "/api/video/videos/renditions/delete",
        method: Method::POST,
        domain: Domain::Video,
        request_type: "DeleteVideoRenditionRequest",
        response_type: "EmptyResponse",
        auth: RouteAuth::Role(UserRole::Admin),
    },
    RouteInfo {
        name: "reprocess_video",
        path: "/api/video/videos/reprocess",
        method: Method::POST,
        domain: Domain::Video,
        request_type: "ReprocessVideoRequest",
        response_type: "ReprocessVideoResult",
        auth: RouteAuth::Role(UserRole::Admin),
    },
];

/// create a video
///
/// path: POST /api/video/videos
pub async fn create(caller: &Caller, body: JsonValue) -> GrimoireResponse<JsonValue> {
    if let Err(resp) = crate::acl_bridge::require_scope(caller, "create_video").await {
        return resp;
    }

    let mut req: CreateVideoRequest = match serde_json::from_value(body) {
        Ok(r) => r,
        Err(e) => {
            return GrimoireResponse::failure(
                "bad request",
                vec![ErrorDetail::new(
                    "bad_request",
                    "bad request",
                    e.to_string(),
                )],
            )
        }
    };
    req.created_by = Some(caller.user_id.clone());

    let response = create_video(req).await;
    response.map(|data| serde_json::to_value(data).unwrap())
}

/// get a video by id
///
/// path: POST /api/video/videos/get
pub async fn get(_caller: &Caller, body: JsonValue) -> GrimoireResponse<JsonValue> {
    let req: GetVideoRequest = match serde_json::from_value(body) {
        Ok(r) => r,
        Err(e) => {
            return GrimoireResponse::failure(
                "bad request",
                vec![ErrorDetail::new(
                    "bad_request",
                    "bad request",
                    e.to_string(),
                )],
            )
        }
    };

    let response = get_video(&req.id).await;
    response.map(|data| serde_json::to_value(data).unwrap())
}

/// get a video by id with enriched metadata from media blob
///
/// path: POST /api/video/videos/get-with-metadata
pub async fn get_with_metadata(_caller: &Caller, body: JsonValue) -> GrimoireResponse<JsonValue> {
    let req: GetVideoRequest = match serde_json::from_value(body) {
        Ok(r) => r,
        Err(e) => {
            return GrimoireResponse::failure(
                "bad request",
                vec![ErrorDetail::new(
                    "bad_request",
                    "bad request",
                    e.to_string(),
                )],
            )
        }
    };

    let response = get_video_with_metadata(&req.id).await;
    response.map(|data| serde_json::to_value(data).unwrap())
}

/// list every video attached to a series
///
/// path: POST /api/video/videos/list-by-series
pub async fn list_by_series(_caller: &Caller, body: JsonValue) -> GrimoireResponse<JsonValue> {
    let req: ListVideosBySeriesRequest = match serde_json::from_value(body) {
        Ok(r) => r,
        Err(e) => {
            return GrimoireResponse::failure(
                "bad request",
                vec![ErrorDetail::new(
                    "bad_request",
                    "bad request",
                    e.to_string(),
                )],
            )
        }
    };

    let response = list_videos_by_series(&req.series_id).await;
    response.map(|data| serde_json::to_value(data).unwrap())
}

/// list every video in a season
///
/// path: POST /api/video/videos/list-by-season
pub async fn list_by_season(_caller: &Caller, body: JsonValue) -> GrimoireResponse<JsonValue> {
    let req: ListVideosBySeasonRequest = match serde_json::from_value(body) {
        Ok(r) => r,
        Err(e) => {
            return GrimoireResponse::failure(
                "bad request",
                vec![ErrorDetail::new(
                    "bad_request",
                    "bad request",
                    e.to_string(),
                )],
            )
        }
    };

    let response = list_videos_by_season(&req.season_id).await;
    response.map(|data| serde_json::to_value(data).unwrap())
}

/// list standalone videos (movies/clips with no series at all)
///
/// path: POST /api/video/videos/list-unattached
pub async fn list_unattached(_caller: &Caller, body: JsonValue) -> GrimoireResponse<JsonValue> {
    let req: ListVideosUnattachedRequest = match serde_json::from_value(body) {
        Ok(r) => r,
        Err(e) => {
            return GrimoireResponse::failure(
                "bad request",
                vec![ErrorDetail::new(
                    "bad_request",
                    "bad request",
                    e.to_string(),
                )],
            )
        }
    };

    let response = list_videos_unattached(req.limit, req.offset).await;
    response.map(|data| serde_json::to_value(data).unwrap())
}

/// list a movie's "extras" (see `Video::parent_video_id`)
///
/// path: POST /api/video/videos/list-extras
pub async fn list_extras(_caller: &Caller, body: JsonValue) -> GrimoireResponse<JsonValue> {
    let req: ListVideoExtrasRequest = match serde_json::from_value(body) {
        Ok(r) => r,
        Err(e) => {
            return GrimoireResponse::failure(
                "bad request",
                vec![ErrorDetail::new(
                    "bad_request",
                    "bad request",
                    e.to_string(),
                )],
            )
        }
    };

    let response = list_video_extras(&req.parent_video_id).await;
    response.map(|data| serde_json::to_value(data).unwrap())
}

/// list every music_video/karaoke video in an album
///
/// path: POST /api/video/videos/list-by-album
pub async fn list_by_album(_caller: &Caller, body: JsonValue) -> GrimoireResponse<JsonValue> {
    let req: ListVideosByAlbumRequest = match serde_json::from_value(body) {
        Ok(r) => r,
        Err(e) => {
            return GrimoireResponse::failure(
                "bad request",
                vec![ErrorDetail::new(
                    "bad_request",
                    "bad request",
                    e.to_string(),
                )],
            )
        }
    };

    let response = list_videos_by_album(&req.album_id).await;
    response.map(|data| serde_json::to_value(data).unwrap())
}

/// list every music_video/karaoke video of an artist
///
/// path: POST /api/video/videos/list-by-artist
pub async fn list_by_artist(_caller: &Caller, body: JsonValue) -> GrimoireResponse<JsonValue> {
    let req: ListVideosByArtistRequest = match serde_json::from_value(body) {
        Ok(r) => r,
        Err(e) => {
            return GrimoireResponse::failure(
                "bad request",
                vec![ErrorDetail::new(
                    "bad_request",
                    "bad request",
                    e.to_string(),
                )],
            )
        }
    };

    let response = list_videos_by_artist(&req.artist_id).await;
    response.map(|data| serde_json::to_value(data).unwrap())
}

/// best-guess content type ("karaoke" when the title says so) and
/// artist/song split for a title string
///
/// path: POST /api/video/videos/guess-title
pub async fn guess_title(_caller: &Caller, body: JsonValue) -> GrimoireResponse<JsonValue> {
    let req: GuessVideoTitleRequest = match serde_json::from_value(body) {
        Ok(r) => r,
        Err(e) => {
            return GrimoireResponse::failure(
                "bad request",
                vec![ErrorDetail::new(
                    "bad_request",
                    "bad request",
                    e.to_string(),
                )],
            )
        }
    };

    GrimoireResponse::success(
        "ok",
        serde_json::to_value(guess_video_title(&req.title)).unwrap(),
    )
}

/// query videos
///
/// path: POST /api/video/videos/query
pub async fn query(caller: &Caller, body: JsonValue) -> GrimoireResponse<JsonValue> {
    let req: QueryVideosRequest = match serde_json::from_value(body) {
        Ok(r) => r,
        Err(e) => {
            return GrimoireResponse::failure(
                "bad request",
                vec![ErrorDetail::new(
                    "bad_request",
                    "bad request",
                    e.to_string(),
                )],
            )
        }
    };

    tracing::info!(
        "query_videos: filters={:?}, series_id={:?}, season_id={:?}, unassigned={:?}, group_collections={:?}",
        req.params.filters,
        req.series_id,
        req.season_id,
        req.unassigned,
        req.group_collections
    );

    let mut params = req.params;
    params.caller_user_id = Some(caller.user_id.clone());
    if params.user_id.is_none() {
        params.user_id = Some(caller.user_id.clone());
    }
    if let Some(group_collections) = req.group_collections {
        params.filters.insert(
            "group_collections".to_string(),
            serde_json::json!(group_collections),
        );
    }
    let response =
        grimoire_query_videos(params, req.series_id, req.season_id, req.unassigned).await;
    response.map(|data| serde_json::to_value(data).unwrap())
}

/// bulk-update videos (always id-list based, even for a single video -
/// mirrors music's `update_songs`)
///
/// path: POST /api/video/videos/update
pub async fn update(caller: &Caller, body: JsonValue) -> GrimoireResponse<JsonValue> {
    if let Err(resp) = crate::acl_bridge::require_scope(caller, "update_videos").await {
        return resp;
    }

    let mut req: UpdateVideosRequest = match serde_json::from_value(body) {
        Ok(r) => r,
        Err(e) => {
            return GrimoireResponse::failure(
                "bad request",
                vec![ErrorDetail::new(
                    "bad_request",
                    "bad request",
                    e.to_string(),
                )],
            )
        }
    };
    req.updated_by = Some(caller.user_id.clone());

    let response = grimoire_update_videos(req).await;
    response.map(|data| serde_json::to_value(data).unwrap())
}

/// delete a video, cleaning up entity_taxonz/playlist_itemz/
/// playback_progressz rows
///
/// path: POST /api/video/videos/delete
pub async fn delete(caller: &Caller, body: JsonValue) -> GrimoireResponse<JsonValue> {
    if let Err(resp) = crate::acl_bridge::require_scope(caller, "delete_video").await {
        return resp;
    }

    let req: DeleteVideoRequest = match serde_json::from_value(body) {
        Ok(r) => r,
        Err(e) => {
            return GrimoireResponse::failure(
                "bad request",
                vec![ErrorDetail::new(
                    "bad_request",
                    "bad request",
                    e.to_string(),
                )],
            )
        }
    };

    let response = grimoire_delete_video(&req.id, Some(caller.user_id.clone())).await;
    response.map(|_| JsonValue::Null)
}

/// bulk-delete videos, cleaning up entity_taxonz/playlist_itemz/
/// playback_progressz rows for each
///
/// path: POST /api/video/videos/bulk-delete
pub async fn bulk_delete(caller: &Caller, body: JsonValue) -> GrimoireResponse<JsonValue> {
    if let Err(resp) = crate::acl_bridge::require_scope(caller, "bulk_delete_videos").await {
        return resp;
    }

    let req: BulkDeleteVideosRequest = match serde_json::from_value(body) {
        Ok(r) => r,
        Err(e) => {
            return GrimoireResponse::failure(
                "bad request",
                vec![ErrorDetail::new(
                    "bad_request",
                    "bad request",
                    e.to_string(),
                )],
            )
        }
    };

    let response = grimoire_bulk_delete_videos(req.video_ids, Some(caller.user_id.clone())).await;
    let message = response.message.clone();
    GrimoireResponse::success(&message, serde_json::to_value(response).unwrap())
}

/// get transcoded renditions for a video's original media blob
///
/// path: POST /api/video/videos/renditions
pub async fn get_renditions(_caller: &Caller, body: JsonValue) -> GrimoireResponse<JsonValue> {
    let req: GetVideoRenditionsRequest = match serde_json::from_value(body) {
        Ok(r) => r,
        Err(e) => {
            return GrimoireResponse::failure(
                "bad request",
                vec![ErrorDetail::new(
                    "bad_request",
                    "bad request",
                    e.to_string(),
                )],
            )
        }
    };

    let blobs = match crate::media_blobz::list_renditions(&req.media_blob_id).await {
        Ok(b) => b,
        Err(e) => {
            return GrimoireResponse::failure(
                "failed to list video renditions",
                vec![ErrorDetail::from(e)],
            )
        }
    };

    let mut renditions: Vec<VideoRenditionOption> = blobs
        .into_iter()
        .map(|blob| {
            let label = blob
                .metadata
                .get("rendition")
                .and_then(|v| v.as_str())
                .unwrap_or("rendition")
                .to_string();
            let extension = blob
                .filename
                .as_deref()
                .and_then(|f| f.rsplit('.').next())
                .unwrap_or("mp4")
                .to_string();
            VideoRenditionOption {
                blob_id: blob.id,
                label,
                extension,
                mime: blob.mime,
                skipped: false,
                blake3: blob.blake3,
                width: blob.width,
                height: blob.height,
            }
        })
        .collect();

    // synthesize an entry for any configured rendition that was skipped
    // because the source already matched its target codec/container (no
    // blob row exists for those - see should_skip_transcode()'s caller).
    let config = crate::config::get_config();
    if config.media.transcode_video_enabled {
        if let Ok(source_blob) = crate::media_blobz::get_media_blob(&req.media_blob_id).await {
            let existing_labels: std::collections::HashSet<String> =
                renditions.iter().map(|r| r.label.clone()).collect();
            for rendition in &config.media.video_transcode_renditions {
                if existing_labels.contains(rendition.label.as_str()) {
                    continue;
                }
                if crate::jobs::should_skip_transcode(&source_blob, rendition) {
                    renditions.push(VideoRenditionOption {
                        blob_id: String::new(),
                        label: rendition.label.clone(),
                        extension: rendition.extension.clone(),
                        mime: None,
                        skipped: true,
                        blake3: None,
                        width: None,
                        height: None,
                    });
                }
            }
        }
    }

    GrimoireResponse::success(
        "video renditions",
        serde_json::to_value(renditions).unwrap(),
    )
}

/// hard delete a transcoded video rendition (row + bytes)
///
/// path: POST /api/video/videos/renditions/delete
pub async fn delete_rendition(caller: &Caller, body: JsonValue) -> GrimoireResponse<JsonValue> {
    if let Err(resp) = crate::acl_bridge::require_scope(caller, "delete_video").await {
        return resp;
    }

    let req: DeleteVideoRenditionRequest = match serde_json::from_value(body) {
        Ok(r) => r,
        Err(e) => {
            return GrimoireResponse::failure(
                "bad request",
                vec![ErrorDetail::new(
                    "bad_request",
                    "bad request",
                    e.to_string(),
                )],
            )
        }
    };

    match crate::media_blobz::hard_delete_rendition_blob(&req.blob_id).await {
        Ok(()) => {
            let empty = crate::health::EmptyResponse::ok();
            GrimoireResponse::success("rendition deleted", serde_json::to_value(empty).unwrap())
        }
        Err(e) => GrimoireResponse::failure("failed to delete rendition", vec![e.into()]),
    }
}

/// re-run ffprobe metadata extraction + rendition (re)generation for a
/// video - manual recovery for one that got stuck with missing/incomplete
/// metadata or a missing/corrupt rendition (e.g. imported while ffmpeg was
/// unavailable). safe to call repeatedly - existing healthy renditions are
/// reused, not regenerated.
///
/// path: POST /api/video/videos/reprocess
pub async fn reprocess(caller: &Caller, body: JsonValue) -> GrimoireResponse<JsonValue> {
    if let Err(resp) = crate::acl_bridge::require_scope(caller, "reprocess_video").await {
        return resp;
    }

    let req: ReprocessVideoRequest = match serde_json::from_value(body) {
        Ok(r) => r,
        Err(e) => {
            return GrimoireResponse::failure(
                "bad request",
                vec![ErrorDetail::new(
                    "bad_request",
                    "bad request",
                    e.to_string(),
                )],
            )
        }
    };

    let response = grimoire_reprocess_video(&req.id, Some(caller.user_id.clone())).await;
    response.map(|data| serde_json::to_value(data).unwrap())
}
