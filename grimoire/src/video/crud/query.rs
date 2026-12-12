//! cross-entity video queries (composing series/season/video reads that
//! don't belong to any single entity's own repository.rs)

use sea_query::{Alias, Cond, Expr, ExprTrait, Iden, Order, Query, SqliteQueryBuilder};
use serde::{Deserialize, Serialize};
use std::time::Instant;
use zod_gen_derive::ZodSchema;

use crate::database;
use crate::error::ErrorDetail;
use crate::music::crud::QueryParams;
use crate::query_ordering::apply_clustered_order;
use crate::response::GrimoireResponse;
use crate::video::entities::seasons::{self, VideoSeason};
use crate::video::entities::series::{self, VideoSeries};
use crate::video::entities::videos::{self, Video};

/// one season plus the videos that belong to it
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema, PartialEq)]
pub struct SeasonWithVideos {
    pub season: VideoSeason,
    pub videos: Vec<Video>,
}

/// full series detail: the series itself, every season (each with its
/// videos), and any videos attached directly to the series with no season
/// (season-less docuseries episodes)
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema, PartialEq)]
pub struct SeriesDetail {
    pub series: VideoSeries,
    pub seasons: Vec<SeasonWithVideos>,
    pub unassigned_videos: Vec<Video>,
}

/// fetch a series along with every season (each populated with its videos)
/// and any season-less videos attached directly to the series - one call
/// instead of a series + N seasons + N video-list round trips.
pub async fn get_series_detail(series_id: &str) -> GrimoireResponse<SeriesDetail> {
    let series_response = series::get_video_series(series_id).await;
    if !series_response.success {
        return GrimoireResponse::failure(series_response.message, series_response.errors);
    }
    let series = series_response.data.expect("success response has data");

    let seasons_response = seasons::list_video_seasons(Some(series_id)).await;
    if !seasons_response.success {
        return GrimoireResponse::failure(seasons_response.message, seasons_response.errors);
    }
    let season_rows = seasons_response.data.expect("success response has data");

    let videos_response = videos::list_videos_by_series(series_id).await;
    if !videos_response.success {
        return GrimoireResponse::failure(videos_response.message, videos_response.errors);
    }
    let all_videos = videos_response.data.expect("success response has data");

    let mut seasons_with_videos = Vec::with_capacity(season_rows.len());
    for season in season_rows {
        let videos: Vec<Video> = all_videos
            .iter()
            .filter(|v| v.season_id.as_deref() == Some(season.id.as_str()))
            .cloned()
            .collect();
        seasons_with_videos.push(SeasonWithVideos { season, videos });
    }

    let unassigned_videos: Vec<Video> = all_videos
        .into_iter()
        .filter(|v| v.season_id.is_none())
        .collect();

    GrimoireResponse::success(
        "Series detail retrieved successfully",
        SeriesDetail {
            series,
            seasons: seasons_with_videos,
            unassigned_videos,
        },
    )
}

// ============================================================================
// query_video_seriez / query_videos - filtered/sorted/paginated listings,
// hand-rolled against `video_seriez`/`videoz` directly (not a sql view -
// favorites/ratings only ever apply to `videoz` rows, not series/seasons).
// ============================================================================

#[derive(Iden)]
enum VideoSeriezCol {
    #[iden = "video_seriez"]
    Table,
    #[iden = "title"]
    Title,
    #[iden = "description"]
    Description,
    #[iden = "created_at"]
    CreatedAt,
    #[iden = "deleted_at"]
    DeletedAt,
}

#[derive(Iden)]
enum VideozCol {
    #[iden = "videoz"]
    Table,
    #[iden = "series_id"]
    SeriesId,
    #[iden = "season_id"]
    SeasonId,
    #[iden = "title"]
    Title,
    #[iden = "description"]
    Description,
    #[iden = "content_type"]
    ContentType,
    #[iden = "deleted_at"]
    DeletedAt,
    #[iden = "media_blob_id"]
    MediaBlobId,
}

/// bind a sea_query value list onto a sqlx query in declaration order
/// (mirrors the same manual binding loop used by `query_albums`/
/// `query_artists` in `music/crud/query.rs`).
fn bind_values<'q, O>(
    mut q: sqlx::query::QueryAs<'q, sqlx::Sqlite, O, sqlx::sqlite::SqliteArguments>,
    values: sea_query::Values,
) -> sqlx::query::QueryAs<'q, sqlx::Sqlite, O, sqlx::sqlite::SqliteArguments> {
    for v in values.0 {
        match v {
            sea_query::Value::String(Some(s)) => {
                q = q.bind(s.to_string());
            }
            sea_query::Value::Int(Some(i)) => {
                q = q.bind(i);
            }
            sea_query::Value::BigInt(Some(i)) => {
                q = q.bind(i);
            }
            sea_query::Value::BigUnsigned(Some(i)) => {
                q = q.bind(i as i64);
            }
            _ => {}
        }
    }
    q
}

/// paginated/filtered/sorted video series listing
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct SeriesQueryResult {
    pub items: Vec<VideoSeries>,
    pub total_count: i64,
    pub has_more: bool,
    pub offset: i64,
    pub limit: i64,
    pub query_time_ms: Option<u64>,
}

/// paginated/filtered/sorted video listing
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct VideosQueryResult {
    pub items: Vec<Video>,
    pub total_count: i64,
    pub has_more: bool,
    pub offset: i64,
    pub limit: i64,
    pub query_time_ms: Option<u64>,
}

/// query video series with search/sort/pagination
pub async fn query_video_seriez(params: QueryParams) -> GrimoireResponse<SeriesQueryResult> {
    let pool = match database::connect().await {
        Ok(p) => p,
        Err(e) => {
            return GrimoireResponse::failure(
                "Failed to connect to database",
                vec![ErrorDetail::from(e)],
            )
        }
    };
    query_video_seriez_with_pool(pool, params).await
}

pub(crate) async fn query_video_seriez_with_pool(
    pool: sqlx::SqlitePool,
    params: QueryParams,
) -> GrimoireResponse<SeriesQueryResult> {
    let start_time = Instant::now();
    let limit = std::cmp::min(params.limit.unwrap_or(50), 1000);
    let offset = params.offset.unwrap_or(0);

    let apply_filters = |q: &mut sea_query::SelectStatement| {
        if params.filters.get("offline_only").and_then(|v| v.as_bool()) == Some(true) {
            q.and_where(Expr::cust("EXISTS (SELECT 1 FROM library_offline_series_view o WHERE o.entity_type = 'video_series' AND o.entity_id = video_seriez.id)"));
        }
        if params.filters.get("hide_offline").and_then(|v| v.as_bool()) == Some(true) {
            q.and_where(Expr::cust("NOT EXISTS (SELECT 1 FROM library_offline_series_view o WHERE o.entity_type = 'video_series' AND o.entity_id = video_seriez.id)"));
        }
        q.and_where(Expr::col(VideoSeriezCol::DeletedAt).is_null());
        if let Some(search) = params.q.as_ref().filter(|s| !s.trim().is_empty()) {
            let pattern = format!("%{}%", search);
            q.cond_where(
                Cond::any()
                    .add(Expr::col(VideoSeriezCol::Title).like(pattern.clone()))
                    .add(Expr::col(VideoSeriezCol::Description).like(pattern)),
            );
        }
    };

    let mut count_q = Query::select();
    count_q
        .expr(Expr::cust("COUNT(*)"))
        .from(VideoSeriezCol::Table);
    apply_filters(&mut count_q);
    let (count_sql, count_values) = count_q.build(SqliteQueryBuilder);
    let total_count = bind_values(
        sqlx::query_as::<_, (i64,)>(sqlx::AssertSqlSafe(count_sql)),
        count_values,
    )
    .fetch_one(&pool)
    .await
    .map(|(n,)| n)
    .unwrap_or(0);

    let mut query = Query::select();
    query
        .column(sea_query::Asterisk)
        .expr_as(
            Expr::cust("EXISTS (SELECT 1 FROM library_offline_series_view o WHERE o.entity_type = 'video_series' AND o.entity_id = video_seriez.id)"),
            sea_query::Alias::new("is_offline"),
        )
        .from(VideoSeriezCol::Table);
    query.expr_as(
        Expr::cust("(SELECT COUNT(*) FROM video_seasonz WHERE series_id = video_seriez.id AND deleted_at IS NULL)"),
        Alias::new("season_count"),
    );
    query.expr_as(
        Expr::cust("(SELECT COUNT(*) FROM videoz WHERE series_id = video_seriez.id AND deleted_at IS NULL)"),
        Alias::new("episode_count"),
    );
    apply_filters(&mut query);

    let sort_direction = match params.sort_direction.as_deref() {
        Some("desc") => Order::Desc,
        _ => Order::Asc,
    };
    match params.sort_by.as_deref() {
        Some("title") => {
            query.order_by(VideoSeriezCol::Title, sort_direction);
        }
        _ => {
            let dir = match params.sort_direction.as_deref() {
                Some("asc") => Order::Asc,
                _ => Order::Desc,
            };
            query.order_by(VideoSeriezCol::CreatedAt, dir);
        }
    }
    query.limit(limit as u64).offset(offset as u64);

    let (sql, values) = query.build(SqliteQueryBuilder);
    let items = match bind_values(
        sqlx::query_as::<_, VideoSeries>(sqlx::AssertSqlSafe(sql)),
        values,
    )
    .fetch_all(&pool)
    .await
    {
        Ok(items) => items,
        Err(e) => {
            return GrimoireResponse::failure(
                "Failed to query video series",
                vec![ErrorDetail::from(e)],
            )
        }
    };

    GrimoireResponse::success(
        format!("Found {} video series", total_count),
        SeriesQueryResult {
            has_more: (offset as i64 + items.len() as i64) < total_count,
            items,
            total_count,
            limit: limit as i64,
            offset: offset as i64,
            query_time_ms: Some(start_time.elapsed().as_millis() as u64),
        },
    )
}

/// query videos with search/sort/pagination, optionally scoped to a
/// series/season or to standalone (unattached) videos, and optionally
/// filtered by the caller's own favorites/ratings (`target_type = 'video'`).
pub async fn query_videos(
    params: QueryParams,
    series_id: Option<String>,
    season_id: Option<String>,
    unassigned: bool,
) -> GrimoireResponse<VideosQueryResult> {
    let pool = match database::connect().await {
        Ok(p) => p,
        Err(e) => {
            return GrimoireResponse::failure(
                "Failed to connect to database",
                vec![ErrorDetail::from(e)],
            )
        }
    };
    query_videos_with_pool(pool, params, series_id, season_id, unassigned).await
}

pub(crate) async fn query_videos_with_pool(
    pool: sqlx::SqlitePool,
    params: QueryParams,
    series_id: Option<String>,
    season_id: Option<String>,
    unassigned: bool,
) -> GrimoireResponse<VideosQueryResult> {
    let start_time = Instant::now();
    let limit = std::cmp::min(params.limit.unwrap_or(50), 1000);
    let offset = params.offset.unwrap_or(0);

    let apply_filters = |q: &mut sea_query::SelectStatement| {
        if params.filters.get("offline_only").and_then(|v| v.as_bool()) == Some(true) {
            q.and_where(Expr::cust("EXISTS (SELECT 1 FROM library_offline_blob_view o WHERE o.blob_id = videoz.media_blob_id)"));
        }
        if params.filters.get("hide_offline").and_then(|v| v.as_bool()) == Some(true) {
            q.and_where(Expr::cust("NOT EXISTS (SELECT 1 FROM library_offline_blob_view o WHERE o.blob_id = videoz.media_blob_id)"));
        }
        q.and_where(Expr::col(VideozCol::DeletedAt).is_null());
        if let Some(search) = params.q.as_ref().filter(|s| !s.trim().is_empty()) {
            let pattern = format!("%{}%", search);
            q.cond_where(
                Cond::any()
                    .add(Expr::col(VideozCol::Title).like(pattern.clone()))
                    .add(Expr::col(VideozCol::Description).like(pattern)),
            );
        }
        if let Some(ref sid) = series_id {
            q.and_where(Expr::col(VideozCol::SeriesId).eq(sid.clone()));
        }
        if let Some(ref seid) = season_id {
            q.and_where(Expr::col(VideozCol::SeasonId).eq(seid.clone()));
        }
        if unassigned {
            q.and_where(Expr::col(VideozCol::SeriesId).is_null());
        }
        if params.favorites_only == Some(true) {
            if let Some(uid) = params.user_id.as_deref().filter(|s| !s.is_empty()) {
                let uid_escaped = uid.replace('\'', "''");
                q.and_where(Expr::cust(format!(
                    "EXISTS (SELECT 1 FROM user_favoritez uf WHERE uf.target_type = 'video' \
                     AND uf.target_id = videoz.id AND uf.user_id = '{uid_escaped}')"
                )));
            }
        }
        if let Some(min_rating) = params.min_rating {
            if let Some(uid) = params.user_id.as_deref().filter(|s| !s.is_empty()) {
                let uid_escaped = uid.replace('\'', "''");
                q.and_where(Expr::cust(format!(
                    "EXISTS (SELECT 1 FROM user_ratingz ur WHERE ur.target_type = 'video' \
                     AND ur.target_id = videoz.id AND ur.user_id = '{uid_escaped}' \
                     AND ur.rating >= {min_rating})"
                )));
            }
        }

        // tag filters (mirrors music's include_tags/exclude_tags in
        // grimoire/src/music/crud/query.rs, but against the generic
        // entity_tagz junction table rather than a denormalized JSON
        // column - video has no such column).
        // include_tags: show only videos that have ANY of these tags (OR logic)
        if let Some(include_tags) = params
            .filters
            .get("include_tags")
            .and_then(|v| v.as_array())
        {
            let tag_names: Vec<String> = include_tags
                .iter()
                .filter_map(|v| v.as_str().map(|s| s.replace('\'', "''")))
                .collect();
            if !tag_names.is_empty() {
                let quoted = tag_names
                    .iter()
                    .map(|n| format!("'{n}'"))
                    .collect::<Vec<_>>()
                    .join(",");
                q.and_where(Expr::cust(format!(
                    "EXISTS (SELECT 1 FROM entity_tagz et_inc \
                     JOIN tagz t_inc ON t_inc.id = et_inc.tag_id \
                     WHERE et_inc.entity_type = 'video' AND et_inc.entity_id = videoz.id \
                     AND t_inc.deleted_at IS NULL AND t_inc.name IN ({quoted}))"
                )));
            }
        }

        // exclude_tags: show only videos that have NONE of these tags
        if let Some(exclude_tags) = params
            .filters
            .get("exclude_tags")
            .and_then(|v| v.as_array())
        {
            let tag_names: Vec<String> = exclude_tags
                .iter()
                .filter_map(|v| v.as_str().map(|s| s.replace('\'', "''")))
                .collect();
            if !tag_names.is_empty() {
                let quoted = tag_names
                    .iter()
                    .map(|n| format!("'{n}'"))
                    .collect::<Vec<_>>()
                    .join(",");
                q.and_where(Expr::cust(format!(
                    "NOT EXISTS (SELECT 1 FROM entity_tagz et_exc \
                     JOIN tagz t_exc ON t_exc.id = et_exc.tag_id \
                     WHERE et_exc.entity_type = 'video' AND et_exc.entity_id = videoz.id \
                     AND t_exc.deleted_at IS NULL AND t_exc.name IN ({quoted}))"
                )));
            }
        }

        // content_types: show only videos whose content_type is one of these
        // ("series"/"movie"/"clip"/"karaoke"/"music_video") - a simple multi-select, not
        // include/exclude like the tag filters above.
        if let Some(content_types) = params
            .filters
            .get("content_types")
            .and_then(|v| v.as_array())
        {
            let types: Vec<String> = content_types
                .iter()
                .filter_map(|v| v.as_str().map(|s| s.to_string()))
                .collect();
            if !types.is_empty() {
                q.and_where(Expr::col(VideozCol::ContentType).is_in(types));
            }
        }

        // media_blob_ids: look a video up by its own media blob id rather
        // than its own row id - lets a peer holding only a blake3 hash
        // (resolved to a media_blob_id via `/api/blob_metadata_by_blake3`
        // first, since videoz has no denormalized blake3 column the way
        // song_query_view does) fetch the full video+series+season payload
        // the same way `client.video.queryVideos` always has, instead of a
        // thin placeholder record - see cenotaph's mediaRefResolve.ts.
        if let Some(ids) = params
            .filters
            .get("media_blob_ids")
            .and_then(|v| v.as_array())
        {
            let ids: Vec<String> = ids
                .iter()
                .filter_map(|v| v.as_str().map(|s| s.to_string()))
                .collect();
            if !ids.is_empty() {
                q.and_where(Expr::col(VideozCol::MediaBlobId).is_in(ids));
            }
        }
    };

    let group_collections = params
        .filters
        .get("group_collections")
        .and_then(|v| v.as_bool())
        == Some(true);
    let mut source = Query::select();
    if group_collections {
        let mut members = Query::select();
        members.column(sea_query::Asterisk).from(VideozCol::Table);
        apply_filters(&mut members);
        members.expr_as(
            Expr::cust(
                "ROW_NUMBER() OVER (
                    PARTITION BY CASE
                        WHEN videoz.content_type IN ('music_video', 'karaoke') AND videoz.album_id IS NOT NULL
                            THEN 'album:' || videoz.album_id
                        WHEN videoz.series_id IS NOT NULL THEN 'series:' || videoz.series_id
                        ELSE 'video:' || videoz.id
                    END
                    ORDER BY videoz.created_at DESC, videoz.id
                )",
            ),
            Alias::new("collection_rank"),
        );
        source
            .from_subquery(members, VideozCol::Table)
            .and_where(Expr::col(Alias::new("collection_rank")).eq(1));
    } else {
        source.from(VideozCol::Table);
        apply_filters(&mut source);
    }
    let mut count_q = source.clone();
    count_q.expr(Expr::cust("COUNT(*)"));
    let (count_sql, count_values) = count_q.build(SqliteQueryBuilder);
    let total_count = match bind_values(
        sqlx::query_as::<_, (i64,)>(sqlx::AssertSqlSafe(count_sql)),
        count_values,
    )
    .fetch_one(&pool)
    .await
    {
        Ok((count,)) => count,
        Err(e) => {
            return GrimoireResponse::failure("failed to count videos", vec![ErrorDetail::from(e)]);
        }
    };

    let mut query = source;
    query.column(sea_query::Asterisk);
    query.expr_as(
        Expr::cust(
            "(SELECT COALESCE(json_group_array(json_object('blob_id', media_blob_id, 'is_primary', is_primary, 'blob_type', blob_type)), '[]') \
             FROM (SELECT media_blob_id, is_primary, blob_type FROM entity_imagez \
                   WHERE entity_type = 'video' AND entity_id = videoz.id \
                   ORDER BY is_primary DESC, created_at DESC))",
        ),
        Alias::new("images"),
    );
    query.expr_as(
        Expr::cust(
            "(SELECT COALESCE(json_group_array(json_object( \
                        'blob_id', id, \
                        'label', COALESCE(json_extract(metadata, '$.rendition'), 'rendition'), \
                        'mime', mime, \
                        'blake3', blake3, \
                        'width', width, \
                        'height', height)), '[]') \
             FROM media_blobz \
             WHERE parent_blob_id = videoz.media_blob_id AND blob_type = 'rendition')",
        ),
        Alias::new("renditions"),
    );
    query.expr_as(
        Expr::cust(
            "(SELECT COUNT(*) FROM play_eventz WHERE entity_type = 'video' AND entity_id = videoz.id)",
        ),
        Alias::new("play_count"),
    );
    query.expr_as(Expr::cust("media_blob_blake3"), Alias::new("blake3"));
    query.expr_as(
        Expr::cust("EXISTS (SELECT 1 FROM library_offline_blob_view o WHERE o.blob_id = videoz.media_blob_id)"),
        Alias::new("is_offline"),
    );
    let sort_direction = match params.sort_direction.as_deref() {
        Some("desc") => Order::Desc,
        _ => Order::Asc,
    };
    // videos always cluster by series first (a whole series stays one
    // contiguous block, ordered by whatever the chosen sort_by means at
    // the series level), then season/episode number is the fixed
    // tie-breaker within that series - mirrors query_songs' album+disc+
    // track clustering (see grimoire::query_ordering) but without that
    // function's duration/play_count/song_id exception: every sort_by
    // option here clusters, per the video domain's own grouping rule.
    let (mut primary_key, primary_dir) = match params.sort_by.as_deref() {
        Some("release_date") | Some("year") => (
            Expr::cust(
                "COALESCE((SELECT MIN(release_date) FROM videoz v2 \
                 WHERE v2.series_id = videoz.series_id AND v2.deleted_at IS NULL), \
                 videoz.release_date)",
            ),
            sort_direction,
        ),
        Some("duration") => (
            Expr::cust(
                "COALESCE((SELECT SUM(duration_seconds) FROM videoz v2 \
                 WHERE v2.series_id = videoz.series_id AND v2.deleted_at IS NULL), \
                 videoz.duration_seconds)",
            ),
            sort_direction,
        ),
        Some("added_at") | None => (
            Expr::cust(
                "COALESCE((SELECT MAX(created_at) FROM videoz v2 \
                 WHERE v2.series_id = videoz.series_id AND v2.deleted_at IS NULL), \
                 videoz.created_at)",
            ),
            match params.sort_direction.as_deref() {
                Some("asc") => Order::Asc,
                _ => Order::Desc,
            },
        ),
        Some("title") => (
            // the video's OWN title (not the series' metadata title) - a
            // series still clusters as one block, positioned by its
            // earliest-alphabetically episode title.
            Expr::cust(
                "COALESCE((SELECT MIN(title) FROM videoz v2 \
                 WHERE v2.series_id = videoz.series_id AND v2.deleted_at IS NULL), \
                 videoz.title)",
            ),
            sort_direction,
        ),
        // "series", "episode_number", and anything else fall back to
        // clustering alphabetically by the series' own title metadata -
        // episode_number in particular is already the intra-series
        // tie-breaker below, so it has no separate series-level meaning.
        _ => (
            Expr::cust(
                "COALESCE((SELECT title FROM video_seriez WHERE id = videoz.series_id), videoz.title)",
            ),
            sort_direction,
        ),
    };
    if group_collections && matches!(params.sort_by.as_deref(), Some("title" | "series")) {
        primary_key = Expr::cust(
            "COALESCE(
                CASE WHEN videoz.content_type IN ('music_video', 'karaoke') AND videoz.album_id IS NOT NULL
                    THEN (SELECT title FROM albumz WHERE id = videoz.album_id)
                END,
                (SELECT title FROM video_seriez WHERE id = videoz.series_id),
                videoz.title
            )",
        );
    }
    apply_clustered_order(
        &mut query,
        (primary_key, primary_dir),
        [
            (
                Expr::cust("(SELECT season_number FROM video_seasonz WHERE id = videoz.season_id)"),
                Order::Asc,
            ),
            (Expr::cust("videoz.episode_number"), Order::Asc),
        ],
    );
    if group_collections {
        query.order_by_expr(Expr::cust("videoz.id"), Order::Asc);
    }
    query.limit(limit as u64).offset(offset as u64);

    let (sql, values) = query.build(SqliteQueryBuilder);
    let items = match bind_values(sqlx::query_as::<_, Video>(sqlx::AssertSqlSafe(sql)), values)
        .fetch_all(&pool)
        .await
    {
        Ok(items) => items,
        Err(e) => {
            return GrimoireResponse::failure("Failed to query videos", vec![ErrorDetail::from(e)])
        }
    };

    GrimoireResponse::success(
        format!("Found {} video(s)", total_count),
        VideosQueryResult {
            has_more: (offset as i64 + items.len() as i64) < total_count,
            items,
            total_count,
            limit: limit as i64,
            offset: offset as i64,
            query_time_ms: Some(start_time.elapsed().as_millis() as u64),
        },
    )
}

#[cfg(test)]
mod collection_tests {
    use super::*;

    async fn fixture() -> sqlx::SqlitePool {
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        crate::database::run_schema_migrations(&pool).await.unwrap();
        sqlx::query(
            "INSERT INTO artistz (id, name) VALUES ('artist-1', 'first'), ('artist-2', 'second')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO albumz (id, title) VALUES ('collection', 'album'), ('other-album', 'album')")
            .execute(&pool).await.unwrap();
        sqlx::query("INSERT INTO video_seriez (id, title) VALUES ('collection', 'series')")
            .execute(&pool)
            .await
            .unwrap();
        for (id, title, series_id, album_id, artist_id, content_type, created_at, deleted_at) in [
            (
                "episode-1",
                "first episode",
                Some("collection"),
                None,
                None,
                "series",
                1,
                None,
            ),
            (
                "episode-2",
                "matching episode",
                Some("collection"),
                None,
                None,
                "series",
                2,
                None,
            ),
            (
                "music-1",
                "music first",
                None,
                Some("collection"),
                Some("artist-1"),
                "music_video",
                3,
                None,
            ),
            (
                "karaoke-1",
                "matching karaoke",
                None,
                Some("collection"),
                Some("artist-1"),
                "karaoke",
                4,
                None,
            ),
            (
                "music-2",
                "music second",
                None,
                Some("other-album"),
                Some("artist-2"),
                "music_video",
                5,
                None,
            ),
            ("movie-1", "standalone", None, None, None, "movie", 6, None),
            (
                "deleted",
                "music deleted",
                None,
                Some("collection"),
                Some("artist-1"),
                "music_video",
                7,
                Some(1),
            ),
        ] {
            sqlx::query("INSERT INTO media_blobz (id) VALUES (?)")
                .bind(id)
                .execute(&pool)
                .await
                .unwrap();
            sqlx::query(
                "INSERT INTO videoz (id, media_blob_id, title, series_id, album_id, artist_id, content_type, created_at, deleted_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(id).bind(id).bind(title).bind(series_id).bind(album_id).bind(artist_id)
            .bind(content_type).bind(created_at).bind(deleted_at)
            .execute(&pool).await.unwrap();
        }
        pool
    }

    fn grouped_params() -> QueryParams {
        QueryParams {
            filters: [("group_collections".to_string(), serde_json::json!(true))].into(),
            sort_by: Some("title".to_string()),
            ..Default::default()
        }
    }

    #[tokio::test]
    async fn series_metadata_counts_active_seasons_and_all_active_episodes() {
        let pool = fixture().await;
        sqlx::query(
            "INSERT INTO video_seasonz (id, series_id, season_number, deleted_at)
             VALUES ('season-1', 'collection', 1, NULL),
                    ('season-0', 'collection', 0, NULL),
                    ('season-x', 'collection', 2, 1)",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO media_blobz (id) VALUES ('ep-gone')")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO videoz (id, media_blob_id, title, series_id, deleted_at)
             VALUES ('ep-gone', 'ep-gone', 'deleted episode', 'collection', 1)",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO video_seriez (id, title) VALUES ('empty-ser', 'empty')")
            .execute(&pool)
            .await
            .unwrap();

        for (search, expected) in [("series", (2, 2)), ("empty", (0, 0))] {
            let response = query_video_seriez_with_pool(
                pool.clone(),
                QueryParams {
                    q: Some(search.to_string()),
                    ..Default::default()
                },
            )
            .await;
            assert!(response.success, "{:?}", response.errors);
            let items = response.data.unwrap().items;
            assert_eq!(items.len(), 1);
            assert_eq!(items[0].season_count, Some(expected.0));
            assert_eq!(items[0].episode_count, Some(expected.1));
        }
    }

    #[tokio::test]
    async fn groups_before_count_and_pagination_without_changing_default_reads() {
        let pool = fixture().await;
        let response =
            query_videos_with_pool(pool.clone(), QueryParams::default(), None, None, false).await;
        assert!(response.success, "{:?}", response.errors);
        let all = response.data.unwrap();
        assert_eq!(all.total_count, 6);
        assert_eq!(all.items.len(), 6);

        let mut params = grouped_params();
        params.limit = Some(2);
        let response =
            query_videos_with_pool(pool.clone(), params.clone(), None, None, false).await;
        assert!(response.success, "{:?}", response.errors);
        let first = response.data.unwrap();
        assert_eq!(first.total_count, 4);
        assert_eq!(first.items.len(), 2);
        assert!(first.has_more);
        params.offset = Some(2);
        let response = query_videos_with_pool(pool, params, None, None, false).await;
        assert!(response.success, "{:?}", response.errors);
        let second = response.data.unwrap();
        assert_eq!(second.total_count, 4);
        assert_eq!(second.items.len(), 2);
        assert!(!second.has_more);
        let ids: std::collections::HashSet<_> = first
            .items
            .iter()
            .chain(&second.items)
            .map(|v| v.id.as_str())
            .collect();
        assert_eq!(ids, ["episode-2", "karaoke-1", "music-2", "movie-1"].into());
    }

    #[tokio::test]
    async fn filters_members_before_choosing_a_collection_representative() {
        let pool = fixture().await;
        let mut params = grouped_params();
        params.q = Some("music".to_string());
        params.filters.insert(
            "content_types".to_string(),
            serde_json::json!(["music_video"]),
        );
        let response = query_videos_with_pool(pool, params, None, None, false).await;
        assert!(response.success, "{:?}", response.errors);
        let result = response.data.unwrap();
        assert_eq!(result.total_count, 2);
        let ids: std::collections::HashSet<_> =
            result.items.iter().map(|v| v.id.as_str()).collect();
        assert_eq!(ids, ["music-1", "music-2"].into());
    }
}
