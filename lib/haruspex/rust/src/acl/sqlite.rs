//! sqlite-backed `GrantStore`.
//!
//! `subject_kind`/`subject_id` and `resource_kind`/`resource_id` are plain
//! columns rather than a canonical-json dedup key (contrast
//! `knock::sqlite`'s `scope_key`) - `Subject` and `Resource` are both
//! flat enough that indexing their fields directly is simpler and lets
//! `grants_for`/`grants_on` filter in sql instead of deserializing every row.

use async_trait::async_trait;
use sqlx::{SqliteConnection, SqlitePool};
use uuid::Uuid;

use super::{
    AdmissionClaim, AdmissionEntry, AdmissionHostKey, AdmissionReceipt, GrantStore, Resource,
    ResourceHost, ResourcePolicy, Role, RoleGrant, Subject,
};
use crate::error::StoreError;
use crate::identity::{
    sqlite::{add_device_on, upsert_identity_on},
    DeviceNode, Identity, PeerKey,
};
use crate::social::{ContactProfile, REQUEST_PROFILE_KEY};

pub struct SqliteGrantStore {
    pool: SqlitePool,
}

/// host-side resource admission composed over the existing grant and knock tables.
pub struct SqliteResourceHost {
    pool: SqlitePool,
}

impl SqliteResourceHost {
    pub fn new(pool: SqlitePool) -> Self {
        Self { pool }
    }

    pub async fn set_policy(
        &self,
        resource: &Resource,
        policy: &ResourcePolicy,
    ) -> Result<(), StoreError> {
        policy.validate()?;
        sqlx::query(
            r#"INSERT INTO resource_admission_policyz (resource_kind, resource_id, policy_json)
               VALUES (?1, ?2, ?3)
               ON CONFLICT(resource_kind, resource_id) DO UPDATE SET policy_json = excluded.policy_json"#,
        )
        .bind(&resource.kind)
        .bind(&resource.id)
        .bind(serde_json::to_string(policy)?)
        .execute(&self.pool)
        .await?;
        Ok(())
    }
}

pub(crate) async fn identity_id_on(
    connection: &mut SqliteConnection,
    identity: &PeerKey,
) -> Result<Uuid, StoreError> {
    let node_id = identity
        .canonical_text()
        .map_err(|_| StoreError::NotFound)?;
    let id: Option<String> = sqlx::query_scalar(
        "SELECT d.identity_id FROM device_nodez d JOIN identityz i ON i.id = d.identity_id
         WHERE d.node_id = ?1 AND d.deleted_at IS NULL AND i.deleted_at IS NULL",
    )
    .bind(node_id)
    .fetch_optional(&mut *connection)
    .await?;
    Uuid::parse_str(&id.ok_or(StoreError::NotFound)?)
        .map_err(|error| StoreError::Conflict(format!("invalid identity id: {error}")))
}

pub(crate) async fn remember_admitted_name_on(
    connection: &mut SqliteConnection,
    identity: &str,
    profile: Option<&ContactProfile>,
    now: i64,
) -> Result<(), StoreError> {
    if let Some(profile) = profile
        .and_then(ContactProfile::for_request)
        .filter(|card| !card.name.is_empty())
    {
        sqlx::query(
            "INSERT INTO peerz (node_id, display_name, first_seen, last_seen)
             VALUES (?1, ?2, ?3, ?3)
             ON CONFLICT(node_id) DO UPDATE SET display_name = excluded.display_name
             WHERE peerz.display_name IS NULL OR peerz.display_name = ''",
        )
        .bind(identity)
        .bind(&profile.name)
        .bind(now)
        .execute(connection)
        .await?;
    }
    Ok(())
}

/// a tombstone is not an unknown key and must never be re-registered.
pub(crate) async fn app_identity_on(
    connection: &mut SqliteConnection,
    key: &PeerKey,
) -> Result<Option<Uuid>, StoreError> {
    match identity_id_on(connection, key).await {
        Ok(id) => Ok(Some(id)),
        Err(StoreError::NotFound) => {
            let text = key.canonical_text().map_err(|_| StoreError::NotFound)?;
            let known: bool =
                sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM device_nodez WHERE node_id = ?1)")
                    .bind(text)
                    .fetch_one(connection)
                    .await?;
            if known {
                return Err(StoreError::NotFound);
            }
            Ok(None)
        }
        Err(error) => Err(error),
    }
}

pub(crate) async fn register_app_identity_on(
    connection: &mut SqliteConnection,
    identity: &PeerKey,
    device: &PeerKey,
    now: i64,
) -> Result<Uuid, StoreError> {
    let existing = app_identity_on(connection, identity).await?;
    let linked = if identity == device {
        existing
    } else {
        app_identity_on(connection, device).await?
    };
    if linked.is_some() && linked != existing {
        return Err(StoreError::NotFound);
    }
    let id = match existing {
        Some(id) => id,
        None => {
            upsert_identity_on(
                connection,
                Identity {
                    id: Uuid::new_v4(),
                    username: None,
                    created_at: now,
                    metadata: None,
                    deleted_at: None,
                },
            )
            .await?
            .id
        }
    };
    for key in [
        existing.is_none().then_some(identity),
        (identity != device && linked.is_none()).then_some(device),
    ]
    .into_iter()
    .flatten()
    {
        add_device_on(
            connection,
            DeviceNode {
                identity_id: id,
                node_id: key.canonical_text().map_err(|_| StoreError::NotFound)?,
                instance_name: None,
                created_at: now,
                last_seen_at: now,
                deleted_at: None,
            },
        )
        .await?;
    }
    Ok(id)
}

pub(crate) async fn admin_identity_on(
    connection: &mut SqliteConnection,
    identity: &PeerKey,
    device: &PeerKey,
) -> Result<Uuid, StoreError> {
    let id = identity_id_on(connection, identity).await?;
    // a proved sibling needs no SQL row. an existing tombstone or conflicting row still vetoes it.
    if device != identity
        && app_identity_on(connection, device)
            .await?
            .is_some_and(|row| row != id)
    {
        return Err(StoreError::NotFound);
    }
    Ok(id)
}

pub(crate) async fn require_app_admin_on(
    connection: &mut SqliteConnection,
    resource: &Resource,
    (identity, device, actor): (&PeerKey, &PeerKey, Uuid),
    now: i64,
) -> Result<(), StoreError> {
    if admin_identity_on(connection, identity, device).await? != actor
        || !direct_standing_on(connection, actor, resource)
            .await?
            .is_some_and(|row| {
                row.role.is_admin()
                    && row.removed_at.is_none()
                    && row.expires_at.is_none_or(|at| at > now)
            })
    {
        return Err(StoreError::NotFound);
    }
    Ok(())
}

pub(crate) async fn direct_standing_on(
    connection: &mut SqliteConnection,
    identity_id: Uuid,
    resource: &Resource,
) -> Result<Option<RoleGrant>, StoreError> {
    let row: Option<GrantRow> = sqlx::query_as(
        r#"SELECT subject_kind, subject_id, resource_kind, resource_id, role, granted_by,
                  granted_at, expires_at, removed_at
           FROM role_grantz
           WHERE subject_kind = 'identity' AND subject_id = ?1
             AND resource_kind = ?2 AND resource_id = ?3"#,
    )
    .bind(identity_id.to_string())
    .bind(&resource.kind)
    .bind(&resource.id)
    .fetch_optional(&mut *connection)
    .await?;
    row.map(TryInto::try_into).transpose()
}

/// the registered admission policy; `NotFound` when the resource is not hosted here.
pub(crate) async fn policy_on(
    connection: &mut SqliteConnection,
    resource: &Resource,
) -> Result<ResourcePolicy, StoreError> {
    let value: Option<String> = sqlx::query_scalar(
        "SELECT policy_json FROM resource_admission_policyz WHERE resource_kind = ?1 AND resource_id = ?2",
    )
    .bind(&resource.kind)
    .bind(&resource.id)
    .fetch_optional(&mut *connection)
    .await?;
    let policy: ResourcePolicy = serde_json::from_str(&value.ok_or(StoreError::NotFound)?)?;
    policy.validate()?;
    Ok(policy)
}

/// the checked grant writer every resource admission uses (knock acceptance
/// and invite redemption): a blocked standing is refused; a fresh app request
/// explicitly approved by an admin can replace a removed standing. a live
/// standing at least as high is kept, otherwise `role` is written.
pub(crate) async fn admit_on(
    connection: &mut SqliteConnection,
    resource: &Resource,
    identity_id: Uuid,
    role: Role,
    expires_at: Option<i64>,
    (granted_by, at): (&str, i64),
    approved_knock_at: Option<i64>,
) -> Result<RoleGrant, StoreError> {
    let existing = direct_standing_on(connection, identity_id, resource).await?;
    if let Some(existing) = &existing {
        if existing.role == Role::Blocked
            || existing.removed_at.is_some_and(|removed| {
                !approved_knock_at.is_some_and(|requested| requested >= removed)
            })
        {
            return Err(StoreError::Conflict(
                "blocked or removed identity cannot be admitted".to_string(),
            ));
        }
    }
    match existing.filter(|existing| {
        existing.removed_at.is_none()
            && existing.expires_at.is_none_or(|expires| expires > at)
            && existing.role >= role
            && !(role.is_admin() && existing.expires_at.is_some())
    }) {
        Some(existing) => Ok(existing),
        None => {
            grant_on(
                connection,
                RoleGrant {
                    subject: Subject::Identity { identity_id },
                    resource: resource.clone(),
                    role,
                    granted_by: granted_by.to_string(),
                    granted_at: at,
                    expires_at,
                    removed_at: None,
                },
            )
            .await
        }
    }
}

#[async_trait]
impl ResourceHost for SqliteResourceHost {
    async fn invite_join_notifications(
        &self,
        reader: &PeerKey,
        now: i64,
    ) -> Result<Vec<crate::invite::InviteJoinNotification>, StoreError> {
        crate::invite::sqlite::resource::notifications(&self.pool, reader, now).await
    }

    async fn policy(&self, resource: &Resource) -> Result<ResourcePolicy, StoreError> {
        let mut connection = self.pool.acquire().await?;
        policy_on(&mut connection, resource).await
    }

    async fn standing(
        &self,
        resource: &Resource,
        identity: &PeerKey,
    ) -> Result<Option<RoleGrant>, StoreError> {
        let mut connection = self.pool.acquire().await?;
        let identity_id = identity_id_on(&mut connection, identity).await?;
        direct_standing_on(&mut connection, identity_id, resource).await
    }

    async fn register_app_requester(
        &self,
        resource: &Resource,
        identity: &PeerKey,
        device: &PeerKey,
        now: i64,
    ) -> Result<bool, StoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let policy = policy_on(&mut tx, resource).await?;
        if policy.knock == super::ResourceKnockPolicy::Off {
            return Ok(false);
        }
        let id = match register_app_identity_on(&mut tx, identity, device, now).await {
            Ok(id) => id,
            Err(StoreError::NotFound) => return Ok(false),
            Err(error) => return Err(error),
        };
        if direct_standing_on(&mut tx, id, resource)
            .await?
            .is_some_and(|row| row.role == Role::Blocked)
        {
            return Ok(false);
        }
        tx.commit().await?;
        Ok(true)
    }

    async fn admit(
        &self,
        resource: &Resource,
        identity: &PeerKey,
        role: Role,
        expires_at: Option<i64>,
        receipt: AdmissionReceipt,
    ) -> Result<RoleGrant, StoreError> {
        self.admit_checked(resource, identity, role, expires_at, receipt, None)
            .await
    }

    async fn admit_as_admin(
        &self,
        resource: &Resource,
        identity: &PeerKey,
        role: Role,
        expires_at: Option<i64>,
        receipt: AdmissionReceipt,
        actor: Uuid,
    ) -> Result<RoleGrant, StoreError> {
        let device = PeerKey::parse(&receipt.by_node_id).map_err(|_| StoreError::NotFound)?;
        self.admit_checked(
            resource,
            identity,
            role,
            expires_at,
            receipt,
            Some((&device, &device, actor)),
        )
        .await
    }

    async fn inspect_invite(
        &self,
        resource: &Resource,
        code: &str,
        caller: &PeerKey,
        now: i64,
    ) -> Result<crate::invite::AppInviteAnswer, StoreError> {
        crate::invite::sqlite::resource::inspect(&self.pool, resource, code, caller, now).await
    }

    async fn redeem_invite(
        &self,
        resource: &Resource,
        code: &str,
        caller: &PeerKey,
        now: i64,
    ) -> Result<crate::invite::AppInviteAnswer, StoreError> {
        self.redeem_invite_with_profile(resource, code, caller, None, None, now)
            .await
    }

    async fn redeem_invite_for_device(
        &self,
        resource: &Resource,
        code: &str,
        caller: &PeerKey,
        device: &PeerKey,
        now: i64,
    ) -> Result<crate::invite::AppInviteAnswer, StoreError> {
        self.redeem_invite_with_profile(resource, code, caller, Some(device), None, now)
            .await
    }

    async fn redeem_invite_with_profile(
        &self,
        resource: &Resource,
        code: &str,
        caller: &PeerKey,
        device: Option<&PeerKey>,
        profile: Option<&crate::social::ContactProfile>,
        now: i64,
    ) -> Result<crate::invite::AppInviteAnswer, StoreError> {
        crate::invite::sqlite::resource::redeem(
            &self.pool, resource, code, caller, device, profile, now,
        )
        .await
    }

    async fn redeem_invite_once(
        &self,
        resource: &Resource,
        code: &str,
        caller: &PeerKey,
        device: Option<&PeerKey>,
        profile: Option<&crate::social::ContactProfile>,
        claim: &AdmissionClaim,
        now: i64,
    ) -> Result<crate::invite::AppInviteAnswer, StoreError> {
        crate::invite::sqlite::resource::redeem_once(
            &self.pool, resource, code, caller, device, profile, claim, now,
        )
        .await
    }

    async fn admission_entry(
        &self,
        claim: &AdmissionClaim,
    ) -> Result<Option<AdmissionEntry>, StoreError> {
        let mut connection = self.pool.acquire().await?;
        crate::invite::sqlite::admission::entry_on(&mut connection, claim).await
    }

    async fn record_admission(
        &self,
        claim: &AdmissionClaim,
        outcome: &str,
        now_ms: i64,
    ) -> Result<(), StoreError> {
        let mut connection = self.pool.acquire().await?;
        crate::invite::sqlite::admission::record_on(&mut connection, claim, outcome, now_ms).await
    }

    async fn admission_key(&self, app: &str) -> Result<Option<AdmissionHostKey>, StoreError> {
        let mut connection = self.pool.acquire().await?;
        crate::invite::sqlite::admission::current_key_on(&mut connection, app).await
    }

    async fn rotate_admission_key(
        &self,
        key: &AdmissionHostKey,
        now_ms: i64,
    ) -> Result<(), StoreError> {
        // the retired private key is overwritten on disk, not just unlinked.
        let mut connection = self.pool.acquire().await?;
        let previous: i64 = sqlx::query_scalar("PRAGMA secure_delete")
            .fetch_one(&mut *connection)
            .await?;
        sqlx::query("PRAGMA secure_delete = ON")
            .execute(&mut *connection)
            .await?;
        let rotated = async {
            let mut tx = sqlx::Connection::begin_with(&mut *connection, "BEGIN IMMEDIATE").await?;
            crate::invite::sqlite::admission::rotate_on(&mut tx, key, now_ms).await?;
            tx.commit().await?;
            Ok::<_, StoreError>(())
        }
        .await;
        let restore = match previous {
            1 => "PRAGMA secure_delete = ON",
            2 => "PRAGMA secure_delete = FAST",
            _ => "PRAGMA secure_delete = OFF",
        };
        sqlx::query(restore).execute(&mut *connection).await?;
        rotated
    }
}

impl SqliteResourceHost {
    pub(crate) async fn admit_checked(
        &self,
        resource: &Resource,
        identity: &PeerKey,
        role: Role,
        expires_at: Option<i64>,
        receipt: AdmissionReceipt,
        actor: Option<(&PeerKey, &PeerKey, Uuid)>,
    ) -> Result<RoleGrant, StoreError> {
        if !role.is_assignable()
            || (role.is_admin() && (actor.is_none() || expires_at.is_some()))
            || expires_at.is_some_and(|expires| expires <= receipt.at)
        {
            return Err(StoreError::Conflict(
                "knock approval has an invalid role or expiry".to_string(),
            ));
        }
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        policy_on(&mut tx, resource).await?;
        let identity_id = identity_id_on(&mut tx, identity).await?;
        let request = if let Some(actor) = actor {
            require_app_admin_on(&mut tx, resource, actor, receipt.at).await?;
            let row = crate::knock::sqlite::resource_knock_on(&mut tx, receipt.knock_id).await?;
            let identity_text = identity
                .canonical_text()
                .map_err(|_| StoreError::NotFound)?;
            let row = row
                .filter(|row| {
                    row.app_request(&resource.id)
                        && row
                            .metadata
                            .as_ref()
                            .and_then(|metadata| metadata["identity"].as_str())
                            == Some(identity_text.as_str())
                })
                .ok_or(StoreError::NotFound)?;
            let requester = PeerKey::parse(&row.node_id).map_err(|_| StoreError::NotFound)?;
            if identity_id_on(&mut tx, &requester).await? != identity_id {
                return Err(StoreError::NotFound);
            }
            Some(row)
        } else {
            None
        };
        let grant = admit_on(
            &mut tx,
            resource,
            identity_id,
            role,
            expires_at,
            (&receipt.by_node_id, receipt.at),
            request.as_ref().map(|row| row.created_at),
        )
        .await?;
        if let Some(row) = request {
            let profile = row
                .metadata
                .as_ref()
                .and_then(|metadata| metadata.get(REQUEST_PROFILE_KEY))
                .and_then(ContactProfile::from_request);
            remember_admitted_name_on(&mut tx, &row.node_id, profile.as_ref(), receipt.at).await?;
        }
        crate::knock::sqlite::record_resource_receipt_on(
            &mut tx,
            receipt.knock_id,
            &crate::knock::KnockDecision {
                by_node_id: receipt.by_node_id,
                outcome: crate::knock::KnockStatus::Accepted,
                granted_role: Some(grant.role.as_str().to_string()),
                at: receipt.at,
            },
        )
        .await?;
        tx.commit().await?;
        Ok(grant)
    }
}

impl SqliteGrantStore {
    pub fn new(pool: SqlitePool) -> Self {
        Self { pool }
    }

    /// apply all grants in one transaction using the same upsert as `grant`.
    pub async fn grant_all(&self, grants: Vec<RoleGrant>) -> Result<Vec<RoleGrant>, StoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let mut written = Vec::with_capacity(grants.len());
        for grant in grants {
            written.push(grant_on(&mut tx, grant).await?);
        }
        tx.commit().await?;
        Ok(written)
    }
}

/// `subject_id` is `""` for `Subject::Everyone` (see migration 0002's doc
/// comment on `role_grantz` for why - not `NULL`).
fn subject_columns(subject: &Subject) -> (&'static str, String) {
    match subject {
        Subject::Identity { identity_id } => ("identity", identity_id.to_string()),
        Subject::Group { group_id } => ("group", group_id.to_string()),
        Subject::Everyone => ("everyone", String::new()),
    }
}

fn subject_from_columns(kind: &str, id: &str) -> Result<Subject, StoreError> {
    match kind {
        "identity" => Ok(Subject::Identity {
            identity_id: Uuid::parse_str(id)
                .map_err(|e| StoreError::Conflict(format!("invalid identity id: {e}")))?,
        }),
        "group" => Ok(Subject::Group {
            group_id: Uuid::parse_str(id)
                .map_err(|e| StoreError::Conflict(format!("invalid group id: {e}")))?,
        }),
        "everyone" => Ok(Subject::Everyone),
        other => Err(StoreError::Conflict(format!(
            "invalid subject kind: {other}"
        ))),
    }
}

#[derive(sqlx::FromRow)]
struct GrantRow {
    subject_kind: String,
    subject_id: String,
    resource_kind: String,
    resource_id: String,
    role: String,
    granted_by: String,
    granted_at: i64,
    expires_at: Option<i64>,
    removed_at: Option<i64>,
}

impl TryFrom<GrantRow> for RoleGrant {
    type Error = StoreError;

    fn try_from(row: GrantRow) -> Result<Self, Self::Error> {
        Ok(RoleGrant {
            subject: subject_from_columns(&row.subject_kind, &row.subject_id)?,
            resource: Resource {
                kind: row.resource_kind,
                id: row.resource_id,
            },
            role: Role::parse(&row.role)
                .ok_or_else(|| StoreError::Conflict(format!("invalid role: {}", row.role)))?,
            granted_by: row.granted_by,
            granted_at: row.granted_at,
            expires_at: row.expires_at,
            removed_at: row.removed_at,
        })
    }
}

/// a block or a removal is a standing of one identity on one resource: only a
/// durable direct identity row carries it. a group subject must be an existing
/// group kind, never a resource's access group.
async fn check_grant(
    connection: &mut SqliteConnection,
    grant: &RoleGrant,
) -> Result<(), StoreError> {
    let identity = matches!(grant.subject, Subject::Identity { .. });
    if grant.role == Role::Blocked && (!identity || grant.expires_at.is_some()) {
        return Err(StoreError::Conflict(
            "only a non-expiring identity grant can be blocked".to_string(),
        ));
    }
    if grant.removed_at.is_some() && !identity {
        return Err(StoreError::Conflict(
            "only an identity grant can be removed".to_string(),
        ));
    }
    if let Subject::Group { group_id } = grant.subject {
        let access_group: Option<i64> =
            sqlx::query_scalar("SELECT 1 FROM groupz WHERE id = ?1 AND resource_kind IS NOT NULL")
                .bind(group_id.to_string())
                .fetch_optional(&mut *connection)
                .await?;
        if access_group.is_some() {
            return Err(StoreError::Conflict(
                "an access group cannot hold a role grant".to_string(),
            ));
        }
    }
    Ok(())
}

async fn grant_on(
    connection: &mut SqliteConnection,
    grant: RoleGrant,
) -> Result<RoleGrant, StoreError> {
    check_grant(connection, &grant).await?;
    let id = Uuid::new_v4().to_string();
    let (subject_kind, subject_id) = subject_columns(&grant.subject);

    let row: GrantRow = sqlx::query_as(
        r#"
            INSERT INTO role_grantz
                (id, subject_kind, subject_id, resource_kind, resource_id, role, granted_by,
                 granted_at, expires_at, removed_at)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
            ON CONFLICT(subject_kind, subject_id, resource_kind, resource_id) DO UPDATE SET
                role = excluded.role,
                granted_by = excluded.granted_by,
                granted_at = excluded.granted_at,
                expires_at = excluded.expires_at,
                removed_at = excluded.removed_at
            RETURNING subject_kind, subject_id, resource_kind, resource_id, role, granted_by,
                      granted_at, expires_at, removed_at
            "#,
    )
    .bind(&id)
    .bind(subject_kind)
    .bind(&subject_id)
    .bind(&grant.resource.kind)
    .bind(&grant.resource.id)
    .bind(grant.role.as_str())
    .bind(&grant.granted_by)
    .bind(grant.granted_at)
    .bind(grant.expires_at)
    .bind(grant.removed_at)
    .fetch_one(connection)
    .await?;

    row.try_into()
}

#[async_trait]
impl GrantStore for SqliteGrantStore {
    async fn grant(&self, grant: RoleGrant) -> Result<RoleGrant, StoreError> {
        let mut connection = self.pool.acquire().await?;
        grant_on(&mut connection, grant).await
    }

    async fn revoke(&self, subject: Subject, resource: Resource) -> Result<(), StoreError> {
        let (subject_kind, subject_id) = subject_columns(&subject);
        sqlx::query(
            r#"
            DELETE FROM role_grantz
            WHERE subject_kind = ?1 AND subject_id = ?2 AND resource_kind = ?3 AND resource_id = ?4
            "#,
        )
        .bind(subject_kind)
        .bind(&subject_id)
        .bind(&resource.kind)
        .bind(&resource.id)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    async fn grants_for(&self, subject: Subject) -> Result<Vec<RoleGrant>, StoreError> {
        let (subject_kind, subject_id) = subject_columns(&subject);
        let rows: Vec<GrantRow> = sqlx::query_as(
            r#"
            SELECT subject_kind, subject_id, resource_kind, resource_id, role, granted_by,
                   granted_at, expires_at, removed_at
            FROM role_grantz WHERE subject_kind = ?1 AND subject_id = ?2
            "#,
        )
        .bind(subject_kind)
        .bind(&subject_id)
        .fetch_all(&self.pool)
        .await?;

        rows.into_iter().map(TryInto::try_into).collect()
    }

    async fn grants_on(&self, resource: Resource) -> Result<Vec<RoleGrant>, StoreError> {
        let rows: Vec<GrantRow> = sqlx::query_as(
            r#"
            SELECT subject_kind, subject_id, resource_kind, resource_id, role, granted_by,
                   granted_at, expires_at, removed_at
            FROM role_grantz WHERE resource_kind = ?1 AND resource_id = ?2
            "#,
        )
        .bind(&resource.kind)
        .bind(&resource.id)
        .fetch_all(&self.pool)
        .await?;

        rows.into_iter().map(TryInto::try_into).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sqlite::test_pool;

    async fn store() -> SqliteGrantStore {
        SqliteGrantStore::new(test_pool().await)
    }

    #[cfg(test)]
    mod resource_host_tests {
        use std::sync::Arc;

        use super::*;
        use crate::{
            acl::{AclEvaluator, ResourceHost, ResourceKnockPolicy},
            group::sqlite::SqliteGroupStore,
            knock::{KnockDirection, KnockScope, KnockStore},
            sqlite::test_pool,
        };

        struct Fixture {
            pool: SqlitePool,
            host: SqliteResourceHost,
            knocks: crate::knock::sqlite::SqliteKnockStore,
            identity_id: Uuid,
            first_device: PeerKey,
            second_device: PeerKey,
            resource: Resource,
        }

        async fn fixture() -> Fixture {
            let pool = test_pool().await;
            let identity_id = Uuid::new_v4();
            let first_device = PeerKey::parse(&format!("ed25519-v1:{}", "ab".repeat(32))).unwrap();
            let second_device = PeerKey::parse(&format!("ed25519-v1:{}", "cd".repeat(32))).unwrap();
            sqlx::query("INSERT INTO identityz (id, created_at) VALUES (?1, 100)")
                .bind(identity_id.to_string())
                .execute(&pool)
                .await
                .unwrap();
            for device in [&first_device, &second_device] {
                sqlx::query(
                    "INSERT INTO device_nodez (identity_id, node_id, last_seen_at) VALUES (?1, ?2, 100)",
                )
                .bind(identity_id.to_string())
                .bind(device.canonical_text().unwrap())
                .execute(&pool)
                .await
                .unwrap();
            }
            let host = SqliteResourceHost::new(pool.clone());
            let resource = Resource::app("wall");
            host.set_policy(
                &resource,
                &ResourcePolicy {
                    knock: ResourceKnockPolicy::Anyone,
                    ..ResourcePolicy::default()
                },
            )
            .await
            .unwrap();
            Fixture {
                pool: pool.clone(),
                host,
                knocks: crate::knock::sqlite::SqliteKnockStore::new(pool),
                identity_id,
                first_device,
                second_device,
                resource,
            }
        }

        async fn pending(knocks: &impl KnockStore, device: &PeerKey, resource: &Resource) -> Uuid {
            let id = Uuid::new_v4();
            knocks
                .create_knock_with_id(
                    id,
                    &device.canonical_text().unwrap(),
                    KnockDirection::Inbound,
                    KnockScope::Resource {
                        resource_id: resource.id.clone(),
                        requested_role: Some(Role::Viewer),
                    },
                    "access request".to_owned(),
                    100,
                    0,
                    None,
                )
                .await
                .unwrap();
            id
        }

        #[tokio::test]
        async fn failed_receipt_write_rolls_back_the_admission_grant() {
            let fixture = fixture().await;
            let result = fixture
                .host
                .admit(
                    &fixture.resource,
                    &fixture.first_device,
                    Role::Viewer,
                    None,
                    AdmissionReceipt {
                        knock_id: Uuid::new_v4(),
                        by_node_id: "authority".to_owned(),
                        at: 101,
                    },
                )
                .await;

            assert!(result.is_err(), "missing receipt must fail the write");
            assert!(SqliteGrantStore::new(fixture.pool)
                .grants_on(fixture.resource)
                .await
                .unwrap()
                .is_empty());
        }

        #[tokio::test]
        async fn admitted_expiry_has_no_access_at_the_exact_boundary() {
            let fixture = fixture().await;
            let knock_id = pending(&fixture.knocks, &fixture.first_device, &fixture.resource).await;
            fixture
                .host
                .admit(
                    &fixture.resource,
                    &fixture.first_device,
                    Role::Viewer,
                    Some(500),
                    AdmissionReceipt {
                        knock_id,
                        by_node_id: "authority".to_owned(),
                        at: 100,
                    },
                )
                .await
                .unwrap();
            let grants = Arc::new(SqliteGrantStore::new(fixture.pool.clone()));
            let groups = Arc::new(SqliteGroupStore::new(fixture.pool));
            let evaluator = AclEvaluator::new(grants, groups);

            assert_eq!(
                evaluator
                    .effective_role(fixture.identity_id, &fixture.resource, &[], 499, None)
                    .await
                    .unwrap(),
                Some(Role::Viewer)
            );
            assert_eq!(
                evaluator
                    .effective_role(fixture.identity_id, &fixture.resource, &[], 500, None)
                    .await
                    .unwrap(),
                None
            );
        }

        #[tokio::test]
        async fn two_registered_devices_preserve_one_identity_role() {
            let fixture = fixture().await;
            let first_knock =
                pending(&fixture.knocks, &fixture.first_device, &fixture.resource).await;
            let second_knock =
                pending(&fixture.knocks, &fixture.second_device, &fixture.resource).await;

            let first = fixture
                .host
                .admit(
                    &fixture.resource,
                    &fixture.first_device,
                    Role::Member,
                    None,
                    AdmissionReceipt {
                        knock_id: first_knock,
                        by_node_id: "authority".to_owned(),
                        at: 101,
                    },
                )
                .await
                .unwrap();
            let second = fixture
                .host
                .admit(
                    &fixture.resource,
                    &fixture.second_device,
                    Role::Viewer,
                    None,
                    AdmissionReceipt {
                        knock_id: second_knock,
                        by_node_id: "authority".to_owned(),
                        at: 102,
                    },
                )
                .await
                .unwrap();

            assert_eq!(first.role, Role::Member);
            assert_eq!(second.role, Role::Member);
            assert_eq!(
                fixture
                    .host
                    .standing(&fixture.resource, &fixture.second_device)
                    .await
                    .unwrap(),
                Some(first.clone())
            );
            sqlx::query("UPDATE device_nodez SET deleted_at = 103 WHERE node_id = ?1")
                .bind(fixture.second_device.canonical_text().unwrap())
                .execute(&fixture.pool)
                .await
                .unwrap();
            assert!(matches!(
                fixture
                    .host
                    .standing(&fixture.resource, &fixture.second_device)
                    .await,
                Err(StoreError::NotFound)
            ));
            assert_eq!(
                fixture
                    .host
                    .standing(&fixture.resource, &fixture.first_device)
                    .await
                    .unwrap(),
                Some(first)
            );
            let grants = SqliteGrantStore::new(fixture.pool)
                .grants_on(fixture.resource)
                .await
                .unwrap();
            assert_eq!(grants.len(), 1);
            assert_eq!(grants[0].role, Role::Member);
        }
    }

    fn identity_grant(identity_id: Uuid, resource: Resource, role: Role) -> RoleGrant {
        RoleGrant {
            subject: Subject::Identity { identity_id },
            resource,
            role,
            granted_by: "admin-node".to_string(),
            granted_at: 100,
            expires_at: None,
            removed_at: None,
        }
    }

    #[tokio::test]
    async fn blocked_and_removed_rows_are_direct_identity_rows_only() {
        let store = store().await;
        let identity_id = Uuid::new_v4();
        let resource = Resource {
            kind: "app".to_string(),
            id: "wall".to_string(),
        };
        let blocked = identity_grant(identity_id, resource.clone(), Role::Blocked);
        assert_eq!(store.grant(blocked.clone()).await.unwrap(), blocked);
        let expiring = RoleGrant {
            expires_at: Some(500),
            ..blocked.clone()
        };
        assert!(store.grant(expiring).await.is_err());
        for subject in [
            Subject::Everyone,
            Subject::Group {
                group_id: Uuid::new_v4(),
            },
        ] {
            let grant = RoleGrant {
                subject,
                ..blocked.clone()
            };
            assert!(store.grant(grant.clone()).await.is_err());
            let removed = RoleGrant {
                role: Role::Viewer,
                removed_at: Some(200),
                ..grant
            };
            assert!(store.grant(removed).await.is_err());
        }

        let removed = RoleGrant {
            role: Role::Member,
            expires_at: Some(900),
            removed_at: Some(200),
            ..blocked
        };
        store.grant(removed.clone()).await.unwrap();
        assert_eq!(store.grants_on(resource).await.unwrap(), vec![removed]);
    }

    #[tokio::test]
    async fn an_access_group_cannot_hold_a_role_grant() {
        let pool = test_pool().await;
        let store = SqliteGrantStore::new(pool.clone());
        let group_id = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO groupz (id, name, created_at, resource_kind, resource_id)
             VALUES (?1, 'painters', 1, 'app', 'wall')",
        )
        .bind(group_id.to_string())
        .execute(&pool)
        .await
        .unwrap();
        let grant = RoleGrant {
            subject: Subject::Group { group_id },
            resource: Resource::doc("doc-1"),
            role: Role::Member,
            granted_by: "admin-node".to_string(),
            granted_at: 100,
            expires_at: None,
            removed_at: None,
        };
        assert!(store.grant(grant).await.is_err());
    }

    #[tokio::test]
    async fn grant_then_grants_on_round_trips() {
        let store = store().await;
        let identity_id = Uuid::new_v4();
        let grant = identity_grant(identity_id, Resource::doc("doc-1"), Role::Member);
        store.grant(grant.clone()).await.unwrap();

        let on_resource = store.grants_on(Resource::doc("doc-1")).await.unwrap();
        assert_eq!(on_resource, vec![grant.clone()]);

        let for_subject = store
            .grants_for(Subject::Identity { identity_id })
            .await
            .unwrap();
        assert_eq!(for_subject, vec![grant]);
    }

    #[tokio::test]
    async fn grant_upserts_on_same_subject_and_resource() {
        let store = store().await;
        let identity_id = Uuid::new_v4();
        store
            .grant(identity_grant(
                identity_id,
                Resource::doc("doc-1"),
                Role::Viewer,
            ))
            .await
            .unwrap();
        store
            .grant(identity_grant(
                identity_id,
                Resource::doc("doc-1"),
                Role::Admin,
            ))
            .await
            .unwrap();

        let on_resource = store.grants_on(Resource::doc("doc-1")).await.unwrap();
        assert_eq!(on_resource.len(), 1);
        assert_eq!(on_resource[0].role, Role::Admin);
    }

    #[tokio::test]
    async fn revoke_deletes_the_exact_subject_resource_pair() {
        let store = store().await;
        let identity_id = Uuid::new_v4();
        store
            .grant(identity_grant(
                identity_id,
                Resource::doc("doc-1"),
                Role::Member,
            ))
            .await
            .unwrap();
        store
            .grant(identity_grant(
                identity_id,
                Resource::doc("doc-2"),
                Role::Member,
            ))
            .await
            .unwrap();

        store
            .revoke(Subject::Identity { identity_id }, Resource::doc("doc-1"))
            .await
            .unwrap();

        assert!(store
            .grants_on(Resource::doc("doc-1"))
            .await
            .unwrap()
            .is_empty());
        assert_eq!(
            store.grants_on(Resource::doc("doc-2")).await.unwrap().len(),
            1
        );
    }

    #[tokio::test]
    async fn revoke_missing_grant_is_a_no_op() {
        let store = store().await;
        store
            .revoke(
                Subject::Identity {
                    identity_id: Uuid::new_v4(),
                },
                Resource::doc("doc-1"),
            )
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn everyone_subject_grants_round_trip_and_stay_unique() {
        let store = store().await;
        let grant = RoleGrant {
            subject: Subject::Everyone,
            resource: Resource::doc("public-doc"),
            role: Role::Viewer,
            granted_by: "admin-node".to_string(),
            granted_at: 100,
            expires_at: None,
            removed_at: None,
        };
        store.grant(grant.clone()).await.unwrap();
        store.grant(grant.clone()).await.unwrap();

        let on_resource = store.grants_on(Resource::doc("public-doc")).await.unwrap();
        assert_eq!(on_resource, vec![grant]);
    }

    #[tokio::test]
    async fn group_subject_grants_round_trip() {
        let store = store().await;
        let group_id = Uuid::new_v4();
        let grant = RoleGrant {
            subject: Subject::Group { group_id },
            resource: Resource::collection("shared"),
            role: Role::Member,
            granted_by: "admin-node".to_string(),
            granted_at: 100,
            expires_at: Some(200),
            removed_at: None,
        };
        store.grant(grant.clone()).await.unwrap();

        let for_subject = store.grants_for(Subject::Group { group_id }).await.unwrap();
        assert_eq!(for_subject, vec![grant]);
    }

    #[tokio::test]
    async fn grants_on_returns_empty_for_unknown_resource() {
        let store = store().await;
        assert!(store
            .grants_on(Resource::doc("nothing-here"))
            .await
            .unwrap()
            .is_empty());
    }
}
