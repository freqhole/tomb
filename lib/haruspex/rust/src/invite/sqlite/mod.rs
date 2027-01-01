//! sqlite-backed `InviteStore`.

use async_trait::async_trait;
use sqlx::SqlitePool;
use uuid::Uuid;

use super::store::{InviteCode, InviteCodeType, InviteManagementStore, InviteStore};
use crate::acl::{Resource, Role};
use crate::error::StoreError;
use crate::identity::DeviceNode;

mod admin;
pub(crate) mod admission;
pub(crate) mod notifications;
pub(crate) mod resource;

pub struct SqliteInviteStore {
    pub(super) pool: SqlitePool,
}

impl SqliteInviteStore {
    pub fn new(pool: SqlitePool) -> Self {
        Self { pool }
    }

    /// redeem an account-link code and link the transport-authenticated device
    /// in one transaction. callers must authenticate the node and authorize
    /// the account link before supplying it.
    pub async fn redeem_account_link_device(
        &self,
        code: &str,
        device: DeviceNode,
        now: i64,
    ) -> Result<DeviceNode, StoreError> {
        let identity_id = device.identity_id;
        self.redeem_account_link(code, identity_id, Some(device), now)
            .await?
            .ok_or_else(|| StoreError::Conflict("linked device is missing".to_string()))
    }

    /// redeem an account-link code for its active target, optionally linking
    /// a transport-authenticated device in the same transaction.
    pub async fn redeem_account_link(
        &self,
        code: &str,
        identity_id: Uuid,
        device: Option<DeviceNode>,
        now: i64,
    ) -> Result<Option<DeviceNode>, StoreError> {
        if device
            .as_ref()
            .is_some_and(|device| device.deleted_at.is_some() || device.identity_id != identity_id)
        {
            return Err(StoreError::Conflict(
                "invalid account-link device".to_string(),
            ));
        }
        let mut tx = self.pool.begin().await?;
        let invite = redeem_on(&mut tx, code, identity_id, now).await?;
        if !invite.is_account_link() || invite.link_for_user_id != Some(identity_id) {
            return Err(StoreError::Conflict(
                "invalid account-link target".to_string(),
            ));
        }
        let active: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM identityz WHERE id = ?1 AND deleted_at IS NULL)",
        )
        .bind(identity_id.to_string())
        .fetch_one(&mut *tx)
        .await?;
        if !active {
            return Err(StoreError::Conflict(
                "account-link target is inactive".to_string(),
            ));
        }
        let linked = match device {
            Some(device) => Some(crate::identity::sqlite::add_device_on(&mut tx, device).await?),
            None => None,
        };
        tx.commit().await?;
        Ok(linked)
    }
}

#[derive(sqlx::FromRow)]
struct InviteRow {
    id: String,
    code: String,
    code_type: String,
    grants_role: String,
    link_for_user_id: Option<String>,
    link_expires_at: Option<i64>,
    created_at: i64,
    used_at: Option<i64>,
    used_by: Option<String>,
    is_active: i64,
    max_uses: i64,
    use_count: i64,
    resource: Option<String>,
    recipient: Option<String>,
}

impl TryFrom<InviteRow> for InviteCode {
    type Error = StoreError;

    fn try_from(row: InviteRow) -> Result<Self, Self::Error> {
        Ok(InviteCode {
            id: Uuid::parse_str(&row.id)
                .map_err(|e| StoreError::Conflict(format!("invalid invite id: {e}")))?,
            code: row.code,
            code_type: InviteCodeType::parse(&row.code_type).ok_or_else(|| {
                StoreError::Conflict(format!("invalid invite code type: {}", row.code_type))
            })?,
            grants_role: Role::parse(&row.grants_role).ok_or_else(|| {
                StoreError::Conflict(format!("invalid grants_role: {}", row.grants_role))
            })?,
            link_for_user_id: row
                .link_for_user_id
                .map(|s| Uuid::parse_str(&s))
                .transpose()
                .map_err(|e| StoreError::Conflict(format!("invalid link_for_user_id: {e}")))?,
            link_expires_at: row.link_expires_at,
            created_at: row.created_at,
            used_at: row.used_at,
            used_by: row
                .used_by
                .map(|s| Uuid::parse_str(&s))
                .transpose()
                .map_err(|e| StoreError::Conflict(format!("invalid used_by: {e}")))?,
            is_active: row.is_active != 0,
            max_uses: row.max_uses,
            use_count: row.use_count,
            resource: row
                .resource
                .map(|text| {
                    text.split_once(':')
                        .map(|(kind, id)| Resource {
                            kind: kind.to_string(),
                            id: id.to_string(),
                        })
                        .ok_or_else(|| StoreError::Conflict("invalid invite resource".to_string()))
                })
                .transpose()?,
            recipient: row.recipient,
        })
    }
}

#[async_trait]
impl InviteStore for SqliteInviteStore {
    async fn create_invite(&self, invite: InviteCode) -> Result<InviteCode, StoreError> {
        let mut connection = self.pool.acquire().await?;
        create_on(&mut connection, &invite).await
    }

    async fn find_by_code(&self, code: &str) -> Result<Option<InviteCode>, StoreError> {
        let row: Option<InviteRow> = sqlx::query_as(
            r#"
            SELECT id, code, code_type, grants_role, link_for_user_id, link_expires_at,
                   created_at, used_at, used_by, is_active, max_uses, use_count, resource, recipient
            FROM invite_codez WHERE code = ?1 AND resource IS NULL
            "#,
        )
        .bind(code)
        .fetch_optional(&self.pool)
        .await?;

        row.map(TryInto::try_into).transpose()
    }

    async fn redeem(&self, code: &str, used_by: Uuid, now: i64) -> Result<InviteCode, StoreError> {
        let mut tx = self.pool.begin().await?;
        let invite = redeem_on(&mut tx, code, used_by, now).await?;
        tx.commit().await?;
        Ok(invite)
    }

    async fn deactivate(&self, code: &str) -> Result<(), StoreError> {
        sqlx::query("UPDATE invite_codez SET is_active = 0 WHERE code = ?1 AND resource IS NULL")
            .bind(code)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    async fn list_active(&self) -> Result<Vec<InviteCode>, StoreError> {
        let rows: Vec<InviteRow> = sqlx::query_as(
            r#"
            SELECT id, code, code_type, grants_role, link_for_user_id, link_expires_at,
                   created_at, used_at, used_by, is_active, max_uses, use_count, resource, recipient
            FROM invite_codez WHERE is_active = 1 AND resource IS NULL
            ORDER BY created_at ASC
            "#,
        )
        .fetch_all(&self.pool)
        .await?;

        rows.into_iter().map(TryInto::try_into).collect()
    }

    async fn list_all(&self) -> Result<Vec<InviteCode>, StoreError> {
        let rows: Vec<InviteRow> = sqlx::query_as(
            r#"
            SELECT id, code, code_type, grants_role, link_for_user_id, link_expires_at,
                   created_at, used_at, used_by, is_active, max_uses, use_count, resource, recipient
            FROM invite_codez WHERE resource IS NULL ORDER BY created_at DESC
            "#,
        )
        .fetch_all(&self.pool)
        .await?;

        rows.into_iter().map(TryInto::try_into).collect()
    }

    async fn deactivate_all_unused(&self) -> Result<u64, StoreError> {
        let result = sqlx::query(
            "UPDATE invite_codez SET is_active = 0 WHERE is_active = 1 AND use_count = 0 AND resource IS NULL",
        )
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected())
    }

    async fn update_grants_role(&self, code: &str, role: Role) -> Result<InviteCode, StoreError> {
        sqlx::query(
            "UPDATE invite_codez SET grants_role = ?1 WHERE code = ?2 AND is_active = 1 AND use_count = 0 AND resource IS NULL",
        )
        .bind(role.as_str())
        .bind(code)
        .execute(&self.pool)
        .await?;

        self.find_by_code(code).await?.ok_or(StoreError::NotFound)
    }
}

#[async_trait]
impl InviteManagementStore for SqliteInviteStore {
    async fn list_account_links(&self, identity_id: Uuid) -> Result<Vec<InviteCode>, StoreError> {
        let rows: Vec<InviteRow> = sqlx::query_as(
            r#"
            SELECT id, code, code_type, grants_role, link_for_user_id, link_expires_at,
                   created_at, used_at, used_by, is_active, max_uses, use_count, resource, recipient
            FROM invite_codez
            WHERE link_for_user_id = ?1 AND code_type = 'account-link'
              AND is_active = 1 AND used_at IS NULL
            ORDER BY created_at DESC
            "#,
        )
        .bind(identity_id.to_string())
        .fetch_all(&self.pool)
        .await?;
        rows.into_iter().map(TryInto::try_into).collect()
    }

    async fn deactivate_for_identity(
        &self,
        code: &str,
        identity_id: Uuid,
    ) -> Result<bool, StoreError> {
        let result = sqlx::query(
            "UPDATE invite_codez SET is_active = 0 WHERE code = ?1 AND link_for_user_id = ?2 AND is_active = 1",
        )
        .bind(code)
        .bind(identity_id.to_string())
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected() != 0)
    }
}

/// insert one invite on an existing connection or transaction.
pub(crate) async fn create_on(
    connection: &mut sqlx::SqliteConnection,
    invite: &InviteCode,
) -> Result<InviteCode, StoreError> {
    let row: InviteRow = sqlx::query_as(
        r#"
        INSERT INTO invite_codez (id, code, code_type, grants_role, link_for_user_id, link_expires_at, created_at, is_active, max_uses, use_count, resource, recipient)
        VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 0, ?10, ?11)
        RETURNING id, code, code_type, grants_role, link_for_user_id, link_expires_at,
                  created_at, used_at, used_by, is_active, max_uses, use_count, resource, recipient
        "#,
    )
    .bind(invite.id.to_string())
    .bind(&invite.code)
    .bind(invite.code_type.as_str())
    .bind(invite.grants_role.as_str())
    .bind(invite.link_for_user_id.map(|id| id.to_string()))
    .bind(invite.link_expires_at)
    .bind(invite.created_at)
    .bind(invite.is_active as i64)
    .bind(invite.max_uses)
    .bind(invite.resource.as_ref().map(resource::resource_text))
    .bind(invite.recipient.as_deref())
    .fetch_one(connection)
    .await
    .map_err(|e| match e {
        sqlx::Error::Database(db_err) if db_err.is_unique_violation() => {
            StoreError::Conflict(format!("invite code {} already exists", invite.code))
        }
        e => e.into(),
    })?;

    row.try_into()
}

/// find an invite by its code on an existing connection or transaction.
pub(crate) async fn find_on(
    connection: &mut sqlx::SqliteConnection,
    code: &str,
) -> Result<Option<InviteCode>, StoreError> {
    let row: Option<InviteRow> = sqlx::query_as(
        r#"
        SELECT id, code, code_type, grants_role, link_for_user_id, link_expires_at,
               created_at, used_at, used_by, is_active, max_uses, use_count, resource, recipient
        FROM invite_codez WHERE code = ?1 AND resource IS NULL
        "#,
    )
    .bind(code)
    .fetch_optional(connection)
    .await?;
    row.map(TryInto::try_into).transpose()
}

pub(crate) async fn redeem_on(
    connection: &mut sqlx::SqliteConnection,
    code: &str,
    used_by: Uuid,
    now: i64,
) -> Result<InviteCode, StoreError> {
    let used_by_str = used_by.to_string();
    let row: Option<InviteRow> = sqlx::query_as(
        r#"
        UPDATE invite_codez
        SET used_at = COALESCE(used_at, ?1),
            used_by = COALESCE(used_by, ?2),
            use_count = use_count + 1
        WHERE code = ?3
          AND resource IS NULL
          AND is_active = 1
          AND (max_uses <= 0 OR use_count < max_uses)
          AND (link_expires_at IS NULL OR link_expires_at >= ?1)
        RETURNING id, code, code_type, grants_role, link_for_user_id, link_expires_at,
                  created_at, used_at, used_by, is_active, max_uses, use_count, resource, recipient
        "#,
    )
    .bind(now)
    .bind(&used_by_str)
    .bind(code)
    .fetch_optional(&mut *connection)
    .await?;
    let invite: InviteCode = row
        .ok_or_else(|| {
            StoreError::Conflict("invite code is invalid or has no uses remaining".to_string())
        })?
        .try_into()?;
    sqlx::query(
        "INSERT INTO invite_code_redemptionz (id, invite_id, used_by, used_at) VALUES (?1, ?2, ?3, ?4)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(invite.id.to_string())
    .bind(used_by_str)
    .bind(now)
    .execute(connection)
    .await?;
    Ok(invite)
}

#[cfg(test)]
mod tests;
