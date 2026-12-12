use sea_query::{Expr, ExprTrait, SimpleExpr};

use super::favorites::{list_beloved_album_ids, list_beloved_video_ids};
use crate::music::crud::QueryParams;

pub(crate) enum BrowseTarget {
    Album,
    Video,
}

pub(crate) async fn browse_filter_conditions(
    pool: &sqlx::SqlitePool,
    params: &QueryParams,
    target: BrowseTarget,
    id: &str,
) -> Result<Vec<SimpleExpr>, sqlx::Error> {
    let target_type = match target {
        BrowseTarget::Album => "album",
        BrowseTarget::Video => "video",
    };
    let mut conditions = Vec::new();
    if let Some(include) = params.filters.get("beloved").and_then(|v| v.as_bool()) {
        let ids = match target {
            BrowseTarget::Album => list_beloved_album_ids(pool).await?,
            BrowseTarget::Video => list_beloved_video_ids(pool).await?,
        };
        // one JSON parameter avoids SQLite's bind limit for large beloved sets.
        let condition = Expr::cust_with_values(
            format!("{id} IN (SELECT value FROM json_each(?))"),
            [serde_json::json!(ids).to_string()],
        );
        conditions.push(if include { condition } else { condition.not() });
    }
    if let Some(include) = params.filters.get("top_rated").and_then(|v| v.as_bool()) {
        let average = Expr::cust_with_values(
            format!(
                "COALESCE((SELECT AVG(r.rating) FROM user_ratingz r \
                 WHERE r.target_type = ? AND r.target_id = {id}), 0) >= 4"
            ),
            [target_type],
        );
        let condition = match params
            .caller_user_id
            .as_deref()
            .or(params.user_id.as_deref())
            .filter(|uid| !uid.is_empty())
        {
            Some(uid) => average.or(Expr::cust_with_values(
                format!(
                    "EXISTS (SELECT 1 FROM user_ratingz r \
                     WHERE r.target_type = ? AND r.target_id = {id} \
                     AND r.user_id = ? AND r.rating >= 4)"
                ),
                [target_type, uid],
            )),
            None => average,
        };
        conditions.push(if include { condition } else { condition.not() });
    }
    Ok(conditions)
}
