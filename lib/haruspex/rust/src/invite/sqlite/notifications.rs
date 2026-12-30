//! notification receipts, not an activity log. admission and receipt commit together.

use sqlx::SqliteConnection;

use crate::{
    acl::{Resource, Role},
    error::StoreError,
    identity::PeerKey,
    invite::InviteJoinNotification,
    social::ContactProfile,
};

const RETENTION_SECONDS: i64 = 30 * 86_400;
const MAX_RECEIPTS: i64 = 1000;

pub(super) async fn record_on(
    connection: &mut SqliteConnection,
    resource: &Resource,
    redeemer: &str,
    role: Role,
    now: i64,
    profile: Option<&ContactProfile>,
) -> Result<(), StoreError> {
    let recipients: Vec<String> = sqlx::query_scalar(
        "SELECT g.subject_id FROM role_grantz g JOIN identityz i ON i.id = g.subject_id
         WHERE g.subject_kind = 'identity' AND g.resource_kind = 'app' AND g.resource_id = ?1
           AND g.role IN ('admin', 'root') AND g.removed_at IS NULL
           AND (g.expires_at IS NULL OR g.expires_at > ?2) AND i.deleted_at IS NULL
         ORDER BY g.subject_id",
    )
    .bind(&resource.id)
    .bind(now)
    .fetch_all(&mut *connection)
    .await?;
    if resource.kind != "app" || recipients.is_empty() {
        return Ok(());
    }
    sqlx::query(
        "INSERT INTO invite_join_notificationz (id, app, redeemer, role, created_at, recipients, profile)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(&resource.id)
    .bind(redeemer)
    .bind(role.as_str())
    .bind(now)
    .bind(serde_json::to_string(&recipients)?)
    .bind(
        profile
            .and_then(ContactProfile::for_request)
            .map(|card| serde_json::to_string(&card))
            .transpose()?,
    )
    .execute(&mut *connection)
    .await?;
    sqlx::query(
        "DELETE FROM invite_join_notificationz WHERE created_at <= ?1 OR id IN
         (SELECT id FROM invite_join_notificationz ORDER BY created_at DESC, id DESC LIMIT -1 OFFSET ?2)",
    )
    .bind(now.saturating_sub(RETENTION_SECONDS))
    .bind(MAX_RECEIPTS)
    .execute(connection)
    .await?;
    Ok(())
}

#[derive(sqlx::FromRow)]
struct Row {
    id: String,
    app: String,
    redeemer: String,
    name: String,
    role: String,
    created_at: i64,
    profile: Option<String>,
}

pub(super) async fn list_on(
    connection: &mut SqliteConnection,
    reader: &str,
    now: i64,
) -> Result<Vec<InviteJoinNotification>, StoreError> {
    let rows: Vec<Row> = sqlx::query_as(
        "SELECT n.id, n.app, n.redeemer, COALESCE(i.username, n.redeemer) AS name,
                n.role, n.created_at, n.profile
         FROM invite_join_notificationz n
         LEFT JOIN device_nodez d ON d.node_id = n.redeemer
         LEFT JOIN identityz i ON i.id = d.identity_id
         WHERE n.created_at > ?1
           AND EXISTS (SELECT 1 FROM json_each(n.recipients) WHERE value = ?2)
           AND EXISTS (SELECT 1 FROM role_grantz g
                       JOIN identityz a ON a.id = g.subject_id
                       WHERE g.subject_kind = 'identity' AND g.subject_id = ?2
                         AND g.resource_kind = 'app' AND g.resource_id = n.app
                         AND g.role IN ('admin', 'root') AND g.removed_at IS NULL
                         AND (g.expires_at IS NULL OR g.expires_at > ?3)
                         AND a.deleted_at IS NULL)
         ORDER BY n.created_at DESC, n.id DESC LIMIT ?4",
    )
    .bind(now.saturating_sub(RETENTION_SECONDS))
    .bind(reader)
    .bind(now)
    .bind(MAX_RECEIPTS)
    .fetch_all(connection)
    .await?;
    rows.into_iter()
        .map(|row| {
            let profile = row
                .profile
                .as_deref()
                .and_then(|value| serde_json::from_str(value).ok())
                .as_ref()
                .and_then(ContactProfile::from_request);
            Ok(InviteJoinNotification {
                id: row.id,
                app: row.app,
                redeemer: PeerKey::parse(&row.redeemer)
                    .map_err(|_| StoreError::Conflict("invalid notification identity".into()))?,
                name: row.name,
                profile,
                role: Role::parse(&row.role)
                    .ok_or_else(|| StoreError::Conflict("invalid notification role".into()))?,
                created_at: row.created_at,
            })
        })
        .collect()
}
