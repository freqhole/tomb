//! CUTOVER(0.2.0): one-shot migration of grimoire's pre-haruspex auth data
//! (`user_accountz`, `user_credentialz`, `user_peer_nodez`,
//! `knock_requestz`, `invite_codez`) into haruspex's
//! own tables (`identityz`, `api_keyz`, `credentialz`, `device_nodez`,
//! `knockz`, `invite_codez`). legacy WebAuthn challenges are not copied:
//! they may already have been consumed in haruspex. deleted once no
//! deployment still carries pre-haruspex data in grimoire's original
//! tables.
//!
//! existing mapped identities are preserved on retry. other tables use
//! `INSERT OR IGNORE`, so a retry can reimport rows removed after an earlier
//! run. reads grimoire's own auth tables and writes into haruspex's database;
//! it also clears grimoire's own
//! `tower_sessions` table at the end of a run, signing out every
//! currently-logged-in user (see `flush_sessions`), since a session
//! established before this cutover shouldn't be trusted against the new
//! auth backend after it.

use std::collections::HashSet;

use haruspex::identity::sqlite::SqliteIdentityStore;
use haruspex::identity::Identity;
use haruspex::identity::IdentityStore;
use haruspex::identity::IdentityUniqueMetadataStore;
use haruspex::knock::{KnockDirection, KnockScope, KnockStatus as HaruspexKnockStatus};
use serde::Serialize;
use sqlx::SqlitePool;
use uuid::Uuid;

use super::haruspex_bridge;
use crate::database;
use crate::error::{GrimoireError, GrimoireResult};

/// namespace used to derive a stable haruspex knock id from a grimoire
/// `knock_requestz` row's own id. grimoire's original id is a short hex
/// string (`lower(hex(randomblob(8)))`), not a valid uuid on its own, but
/// haruspex's `knockz.id` column always round-trips through
/// `Uuid::parse_str` when a row is read back (see `SqliteKnockStore`'s row
/// conversion) - carrying the hex string over verbatim would break every
/// read (`list_pending`, `list_all`, `find_by_node_id`, `get_knock`) for a
/// migrated row. deriving a deterministic uuid here keeps reruns stable
/// while satisfying that constraint; the original id is preserved in the
/// row's `metadata_json` field so it stays traceable.
const GRIMOIRE_KNOCK_NAMESPACE: Uuid = Uuid::from_bytes([
    0x4d, 0x2e, 0x91, 0xaa, 0x1c, 0x77, 0x4f, 0x0e, 0x8b, 0x3a, 0x5d, 0x6c, 0x2f, 0x91, 0x0b, 0x77,
]);

/// namespace used to derive a stable haruspex invite id from a grimoire
/// `invite_codez` row's own id, for the same reason as
/// `GRIMOIRE_KNOCK_NAMESPACE` above - haruspex's `invite_codez.id` column
/// round-trips through `Uuid::parse_str` on every read. `invite_codez` has
/// no metadata column to stash the original id in, but the invite's `code`
/// itself (unique, preserved verbatim) is already the human-facing,
/// traceable identifier, so nothing is actually lost.
const GRIMOIRE_INVITE_NAMESPACE: Uuid = Uuid::from_bytes([
    0x7f, 0x1a, 0x63, 0xd4, 0x9e, 0x22, 0x41, 0x88, 0xb0, 0x5e, 0x3c, 0x77, 0x1a, 0x44, 0x9f, 0x02,
]);

fn knock_id_for_existing_knock(grimoire_knock_id: &str) -> Uuid {
    Uuid::new_v5(&GRIMOIRE_KNOCK_NAMESPACE, grimoire_knock_id.as_bytes())
}

fn invite_id_for_existing_invite(grimoire_invite_id: &str) -> Uuid {
    Uuid::new_v5(&GRIMOIRE_INVITE_NAMESPACE, grimoire_invite_id.as_bytes())
}

/// a source row referencing a `user_id`/`processed_by`/`used_by_id`/
/// `link_for_user_id` that has no corresponding `user_accountz` row at
/// all. grimoire's own foreign keys should make this impossible, but it's
/// counted and reported rather than assumed.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct UnresolvedUserRef {
    pub table: String,
    pub row_id: String,
    pub field: String,
    pub user_id: String,
}

/// per-table migration counts.
#[derive(Debug, Clone, Default, Serialize, PartialEq, Eq)]
pub struct TableCounts {
    /// source rows read this run.
    pub examined: i64,
    /// rows newly inserted into the haruspex target table this run.
    pub inserted: i64,
    /// rows whose target key already existed (a previous run, or a rerun
    /// of this one, already migrated them).
    pub already_existed: i64,
    /// rows deliberately not migrated (legacy WebAuthn challenges) -
    /// never a silent drop, always counted.
    pub skipped: i64,
}

/// the result of one `migrate_to_haruspex` run.
#[derive(Debug, Clone, Default, Serialize)]
pub struct MigrationReport {
    pub identities: TableCounts,
    pub api_keys: TableCounts,
    pub credentials: TableCounts,
    pub devices: TableCounts,
    pub knocks: TableCounts,
    pub invites: TableCounts,
    pub challenges: TableCounts,
    /// migrated source rows referencing a user id with no corresponding
    /// `user_accountz` row. skipped challenges are not checked.
    pub unresolved_user_refs: Vec<UnresolvedUserRef>,
    /// knock rows whose status was none of "pending"/"accepted"/
    /// "rejected" - grimoire's schema has no CHECK constraint pinning
    /// this, so it's verified rather than assumed. still migrated (see
    /// `map_knock_status`), just flagged.
    pub unexpected_knock_status: Vec<(String, String)>,
    /// existing tower_sessions rows cleared as part of this run. every
    /// already-logged-in user is signed out and must re-authenticate once
    /// the underlying auth backend changes out from under their session -
    /// continuing to serve a session against the pre-cutover assumptions
    /// it was created under is the actual risk, not just stale bytes.
    pub flushed_sessions: i64,
}

impl MigrationReport {
    /// true when every verification count this command performs came back
    /// clean: no unresolved user references, no unexpected knock status
    /// values.
    pub fn is_clean(&self) -> bool {
        self.unresolved_user_refs.is_empty() && self.unexpected_knock_status.is_empty()
    }
}

#[derive(Debug, Clone)]
struct SourceUser {
    id: String,
    username: String,
    api_key: Option<String>,
    created_at: i64,
    deleted_at: Option<i64>,
    metadata: Option<String>,
}

async fn fetch_source_users(pool: &SqlitePool) -> GrimoireResult<Vec<SourceUser>> {
    let rows = sqlx::query_as!(
        SourceUser,
        r#"SELECT
            id as "id!",
            username as "username!",
            api_key,
            created_at as "created_at!",
            deleted_at,
            metadata
         FROM user_accountz
         ORDER BY created_at ASC"#
    )
    .fetch_all(pool)
    .await?;
    Ok(rows)
}

#[derive(Debug, Clone)]
struct SourceCredential {
    id: String,
    user_id: String,
    credential_id: Vec<u8>,
    credential_data: String,
    name: Option<String>,
    created_at: i64,
    last_used_at: Option<i64>,
    deleted_at: Option<i64>,
}

async fn fetch_source_credentials(pool: &SqlitePool) -> GrimoireResult<Vec<SourceCredential>> {
    let rows = sqlx::query_as!(
        SourceCredential,
        r#"SELECT
            id as "id!",
            user_id as "user_id!",
            credential_id as "credential_id!",
            credential_data as "credential_data!",
            name,
            created_at as "created_at!",
            last_used_at,
            deleted_at
         FROM user_credentialz
         ORDER BY created_at ASC"#
    )
    .fetch_all(pool)
    .await?;
    Ok(rows)
}

#[derive(Debug, Clone)]
struct SourceDevice {
    user_id: String,
    node_id: String,
    instance_name: Option<String>,
    created_at: i64,
    last_seen_at: Option<i64>,
    deleted_at: Option<i64>,
}

async fn fetch_source_devices(pool: &SqlitePool) -> GrimoireResult<Vec<SourceDevice>> {
    let rows = sqlx::query_as!(
        SourceDevice,
        r#"SELECT
            user_id as "user_id!",
            node_id as "node_id!",
            instance_name,
            created_at as "created_at!",
            last_seen_at,
            deleted_at
         FROM user_peer_nodez
         ORDER BY created_at ASC"#
    )
    .fetch_all(pool)
    .await?;
    Ok(rows)
}

#[derive(Debug, Clone)]
struct SourceKnock {
    id: String,
    node_id: String,
    username: String,
    message: String,
    status: String,
    created_at: i64,
    processed_at: Option<i64>,
    processed_by: Option<String>,
}

async fn fetch_source_knocks(pool: &SqlitePool) -> GrimoireResult<Vec<SourceKnock>> {
    let rows = sqlx::query_as!(
        SourceKnock,
        r#"SELECT
            id as "id!",
            node_id as "node_id!",
            username as "username!",
            message as "message!",
            status as "status!",
            created_at as "created_at!",
            processed_at,
            processed_by
         FROM knock_requestz
         ORDER BY created_at ASC"#
    )
    .fetch_all(pool)
    .await?;
    Ok(rows)
}

#[derive(Debug, Clone)]
struct SourceInvite {
    id: String,
    code: String,
    // grimoire's schema declares these with a SQL DEFAULT but no NOT NULL,
    // so a row could in principle have a NULL here - handled by falling
    // back to that same default when migrating (see `migrate_invites`).
    code_type: Option<String>,
    grants_role: Option<String>,
    link_for_user_id: Option<String>,
    link_expires_at: Option<i64>,
    created_at: i64,
    used_at: Option<i64>,
    used_by_id: Option<String>,
    is_active: Option<i64>,
}

async fn fetch_source_invites(pool: &SqlitePool) -> GrimoireResult<Vec<SourceInvite>> {
    let rows = sqlx::query_as!(
        SourceInvite,
        r#"SELECT
            id as "id!",
            code as "code!",
            code_type,
            grants_role,
            link_for_user_id,
            link_expires_at,
            created_at as "created_at!",
            used_at,
            used_by_id,
            is_active
         FROM invite_codez
         ORDER BY created_at ASC"#
    )
    .fetch_all(pool)
    .await?;
    Ok(rows)
}

/// merge valid grimoire user metadata with the bridge's account mapping.
fn merge_identity_metadata(
    existing_metadata: Option<&str>,
    grimoire_user_id: &str,
) -> GrimoireResult<serde_json::Value> {
    let mut metadata = match existing_metadata {
        Some(raw) => serde_json::from_str::<serde_json::Value>(raw).map_err(|error| {
            GrimoireError::ProcessingFailed {
                message: format!("invalid metadata for legacy account {grimoire_user_id}: {error}"),
            }
        })?,
        None => serde_json::json!({}),
    };
    let object = metadata
        .as_object_mut()
        .ok_or_else(|| GrimoireError::ProcessingFailed {
            message: format!("metadata for legacy account {grimoire_user_id} is not an object"),
        })?;
    if object
        .get("grimoire_user_id")
        .is_some_and(|value| value.as_str() != Some(grimoire_user_id))
    {
        return Err(GrimoireError::ProcessingFailed {
            message: format!("metadata mapping conflict for legacy account {grimoire_user_id}"),
        });
    }
    metadata["grimoire_user_id"] = serde_json::Value::String(grimoire_user_id.to_string());
    Ok(metadata)
}

/// grimoire's own knock wire type (`federation::knock::KnockStatus`) uses
/// "rejected" where haruspex's `KnockStatus` enum uses "denied" - the two
/// vocabularies differ by exactly that one label. mirrors the same
/// fallback `federation::knock::KnockStatus`'s own `From<String>` impl
/// uses: anything other than "accepted"/"rejected" becomes "pending".
fn map_knock_status(status: &str) -> &'static str {
    match status {
        "accepted" => HaruspexKnockStatus::Accepted.as_str(),
        "rejected" => HaruspexKnockStatus::Denied.as_str(),
        _ => HaruspexKnockStatus::Pending.as_str(),
    }
}

fn store_error(context: &str) -> impl Fn(haruspex::error::StoreError) -> GrimoireError + '_ {
    move |e| GrimoireError::ProcessingFailed {
        message: format!("{context}: {e}"),
    }
}

async fn check_device_owner(pool: &SqlitePool, device: &SourceDevice) -> GrimoireResult<bool> {
    let owner: Option<String> =
        sqlx::query_scalar("SELECT identity_id FROM device_nodez WHERE node_id = ?")
            .bind(&device.node_id)
            .fetch_optional(pool)
            .await?;
    let expected = haruspex_bridge::identity_id_for_existing_user(&device.user_id).to_string();
    if owner.as_ref().is_some_and(|owner| owner != &expected) {
        return Err(GrimoireError::ProcessingFailed {
            message: format!(
                "device ownership conflict for legacy account {}",
                device.user_id
            ),
        });
    }
    Ok(owner.is_some())
}

async fn check_credential_owner(
    pool: &SqlitePool,
    credential: &SourceCredential,
) -> GrimoireResult<bool> {
    let owner: Option<String> =
        sqlx::query_scalar("SELECT identity_id FROM credentialz WHERE credential_id = ?")
            .bind(&credential.credential_id)
            .fetch_optional(pool)
            .await?;
    let expected = haruspex_bridge::identity_id_for_existing_user(&credential.user_id).to_string();
    match owner {
        Some(owner) if owner != expected => Err(GrimoireError::ProcessingFailed {
            message: format!(
                "credential ownership conflict for legacy account {}",
                credential.user_id
            ),
        }),
        Some(_) => Ok(true),
        None => {
            let id_exists: bool =
                sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM credentialz WHERE id = ?)")
                    .bind(&credential.id)
                    .fetch_one(pool)
                    .await?;
            if id_exists {
                return Err(GrimoireError::ProcessingFailed {
                    message: format!(
                        "credential id conflict for legacy account {}",
                        credential.user_id
                    ),
                });
            }
            Ok(false)
        }
    }
}

async fn check_invite_owner(pool: &SqlitePool, invite: &SourceInvite) -> GrimoireResult<bool> {
    let existing: Option<(String, Option<String>)> =
        sqlx::query_as("SELECT code_type, link_for_user_id FROM invite_codez WHERE code = ?")
            .bind(&invite.code)
            .fetch_optional(pool)
            .await?;
    let code_type = invite.code_type.as_deref().unwrap_or("invite");
    let expected_owner = invite
        .link_for_user_id
        .as_ref()
        .map(|id| haruspex_bridge::identity_id_for_existing_user(id).to_string());
    match existing {
        Some((existing_type, existing_owner))
            if existing_type != code_type
                || (code_type == "account-link" && existing_owner != expected_owner) =>
        {
            Err(GrimoireError::ProcessingFailed {
                message: format!("invite ownership conflict for legacy invite {}", invite.id),
            })
        }
        Some(_) => Ok(true),
        None => {
            let id_exists: bool =
                sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM invite_codez WHERE id = ?)")
                    .bind(invite_id_for_existing_invite(&invite.id).to_string())
                    .fetch_one(pool)
                    .await?;
            if id_exists {
                return Err(GrimoireError::ProcessingFailed {
                    message: format!("invite id conflict for legacy invite {}", invite.id),
                });
            }
            Ok(false)
        }
    }
}

/// check existing ownership before copying any auth rows.
async fn check_existing_ownership(
    grimoire_pool: &SqlitePool,
    haruspex_pool: &SqlitePool,
    identities: &SqliteIdentityStore,
) -> GrimoireResult<()> {
    let users = fetch_source_users(grimoire_pool).await?;
    let known: HashSet<_> = users.iter().map(|user| user.id.as_str()).collect();
    for user in &users {
        merge_identity_metadata(user.metadata.as_deref(), &user.id)?;
        let id = haruspex_bridge::identity_id_for_existing_user(&user.id);
        let duplicate_mapping: Option<String> = sqlx::query_scalar(
            "SELECT id FROM identityz WHERE json_extract(metadata, '$.grimoire_user_id') = ? AND id != ? LIMIT 1",
        )
        .bind(&user.id)
        .bind(id.to_string())
        .fetch_optional(haruspex_pool)
        .await?;
        if duplicate_mapping.is_some() {
            return Err(GrimoireError::ProcessingFailed {
                message: format!("duplicate identity mapping for legacy account {}", user.id),
            });
        }
        let identity = identities
            .get_identity(id)
            .await
            .map_err(store_error("failed to inspect identity"))?;
        if let Some(identity) = identity {
            if !haruspex_bridge::identity_maps_to_user(&identity, &user.id) {
                return Err(GrimoireError::ProcessingFailed {
                    message: format!("identity mapping conflict for legacy account {}", user.id),
                });
            }
        } else {
            if identities
                .find_by_username(&user.username)
                .await
                .map_err(store_error("failed to inspect identity username"))?
                .is_some()
            {
                return Err(GrimoireError::ProcessingFailed {
                    message: format!("identity username conflict for legacy account {}", user.id),
                });
            }
        }

        if let Some(key) = &user.api_key {
            if !identities
                .has_api_key(id)
                .await
                .map_err(store_error("failed to inspect api key"))?
            {
                if let Some(owner) = identities
                    .find_by_api_key(key)
                    .await
                    .map_err(store_error("failed to inspect api key owner"))?
                {
                    if owner.id != id {
                        return Err(GrimoireError::ProcessingFailed {
                            message: format!(
                                "api key ownership conflict for legacy account {}",
                                user.id
                            ),
                        });
                    }
                }
            }
        }
    }
    for device in fetch_source_devices(grimoire_pool).await? {
        if known.contains(device.user_id.as_str()) {
            check_device_owner(haruspex_pool, &device).await?;
        }
    }
    for credential in fetch_source_credentials(grimoire_pool).await? {
        if known.contains(credential.user_id.as_str()) {
            check_credential_owner(haruspex_pool, &credential).await?;
        }
    }
    for invite in fetch_source_invites(grimoire_pool).await? {
        if invite
            .link_for_user_id
            .as_deref()
            .is_none_or(|id| known.contains(id))
        {
            check_invite_owner(haruspex_pool, &invite).await?;
        }
    }
    Ok(())
}

/// copy missing identities from app accounts. keep existing identities only
/// when their recorded account mapping matches, without overwriting them.
/// returns the source rows too, since every later table's migration needs
/// to know which grimoire user ids exist.
async fn migrate_identities(
    grimoire_pool: &SqlitePool,
    identities: &SqliteIdentityStore,
) -> GrimoireResult<(TableCounts, Vec<SourceUser>)> {
    let users = fetch_source_users(grimoire_pool).await?;
    let mut counts = TableCounts::default();

    for user in &users {
        counts.examined += 1;
        let identity_id = haruspex_bridge::identity_id_for_existing_user(&user.id);

        let existing = identities
            .get_identity(identity_id)
            .await
            .map_err(store_error("failed to look up haruspex identity"))?;
        match existing {
            Some(existing) => {
                if !haruspex_bridge::identity_maps_to_user(&existing, &user.id) {
                    return Err(GrimoireError::ProcessingFailed {
                        message: format!(
                            "identity {identity_id} does not have the expected account mapping"
                        ),
                    });
                }
                if !identities
                    .compare_and_set_with_unique_metadata(
                        Some(&existing),
                        existing.clone(),
                        "grimoire_user_id",
                    )
                    .await
                    .map_err(store_error("failed to validate identity mapping"))?
                {
                    return Err(GrimoireError::ProcessingFailed {
                        message: format!("identity {identity_id} changed during migration; retry"),
                    });
                }
                counts.already_existed += 1;
            }
            None => {
                let identity = Identity {
                    id: identity_id,
                    username: Some(user.username.clone()),
                    created_at: user.created_at,
                    metadata: Some(merge_identity_metadata(user.metadata.as_deref(), &user.id)?),
                    deleted_at: user.deleted_at,
                };
                if !identities
                    .compare_and_set_with_unique_metadata(None, identity, "grimoire_user_id")
                    .await
                    .map_err(store_error("failed to migrate identity"))?
                {
                    return Err(GrimoireError::ProcessingFailed {
                        message: format!("identity {identity_id} changed during migration; retry"),
                    });
                }
                counts.inserted += 1;
            }
        }
    }

    Ok((counts, users))
}

/// migrate every `user_accountz` row with a non-null `api_key` into
/// haruspex's `api_keyz` table. no `IdentityStore` method accepts an
/// explicit historical `issued_at`, so this writes directly via
/// `sqlx::query`, `INSERT OR IGNORE` keyed on `identity_id` (the primary
/// key). `issued_at` is approximated with the account's own `created_at` -
/// grimoire never tracked a separate api-key issuance timestamp.
async fn migrate_api_keys(
    haruspex_pool: &SqlitePool,
    users: &[SourceUser],
) -> GrimoireResult<TableCounts> {
    let mut counts = TableCounts::default();

    for user in users.iter().filter(|u| u.api_key.is_some()) {
        counts.examined += 1;
        let identity_id = haruspex_bridge::identity_id_for_existing_user(&user.id);
        let api_key = user
            .api_key
            .as_deref()
            .expect("filtered to rows with a non-null api_key above");

        let result = sqlx::query(
            "INSERT OR IGNORE INTO api_keyz (identity_id, api_key, issued_at) VALUES (?1, ?2, ?3)",
        )
        .bind(identity_id.to_string())
        .bind(api_key)
        .bind(user.created_at)
        .execute(haruspex_pool)
        .await?;

        if result.rows_affected() > 0 {
            counts.inserted += 1;
        } else {
            let exists: bool =
                sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM api_keyz WHERE identity_id = ?)")
                    .bind(identity_id.to_string())
                    .fetch_one(haruspex_pool)
                    .await?;
            if !exists {
                return Err(GrimoireError::ProcessingFailed {
                    message: format!("api key ownership conflict for legacy account {}", user.id),
                });
            }
            counts.already_existed += 1;
        }
    }

    Ok(counts)
}

/// migrate every `user_credentialz` row into haruspex's `credentialz`
/// table. `credentialz.id` has no format constraint (it's a plain
/// `String`, never parsed as a uuid), so grimoire's own id is preserved
/// verbatim.
async fn migrate_credentials(
    grimoire_pool: &SqlitePool,
    haruspex_pool: &SqlitePool,
    known_user_ids: &HashSet<String>,
) -> GrimoireResult<(TableCounts, Vec<UnresolvedUserRef>)> {
    let rows = fetch_source_credentials(grimoire_pool).await?;
    let mut counts = TableCounts::default();
    let mut unresolved = Vec::new();

    for row in &rows {
        counts.examined += 1;

        if !known_user_ids.contains(&row.user_id) {
            unresolved.push(UnresolvedUserRef {
                table: "user_credentialz".to_string(),
                row_id: row.id.clone(),
                field: "user_id".to_string(),
                user_id: row.user_id.clone(),
            });
            continue;
        }

        let identity_id = haruspex_bridge::identity_id_for_existing_user(&row.user_id);
        let result = sqlx::query(
            r#"
            INSERT OR IGNORE INTO credentialz
                (id, identity_id, credential_id, credential_data, name, created_at, last_used_at, deleted_at)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
            "#,
        )
        .bind(&row.id)
        .bind(identity_id.to_string())
        .bind(&row.credential_id)
        .bind(&row.credential_data)
        .bind(&row.name)
        .bind(row.created_at)
        .bind(row.last_used_at)
        .bind(row.deleted_at)
        .execute(haruspex_pool)
        .await?;

        if result.rows_affected() > 0 {
            counts.inserted += 1;
        } else {
            if !check_credential_owner(haruspex_pool, row).await? {
                return Err(GrimoireError::ProcessingFailed {
                    message: format!(
                        "credential was not migrated for legacy account {}",
                        row.user_id
                    ),
                });
            }
            counts.already_existed += 1;
        }
    }

    Ok((counts, unresolved))
}

/// migrate every `user_peer_nodez` row into haruspex's `device_nodez`
/// table, keyed on the natural `(identity_id, node_id)` primary key.
/// `last_seen_at` is `NOT NULL` on the target table but nullable on
/// grimoire's own column, so a null falls back to `created_at`.
async fn migrate_devices(
    grimoire_pool: &SqlitePool,
    haruspex_pool: &SqlitePool,
    known_user_ids: &HashSet<String>,
) -> GrimoireResult<(TableCounts, Vec<UnresolvedUserRef>)> {
    let rows = fetch_source_devices(grimoire_pool).await?;
    let mut counts = TableCounts::default();
    let mut unresolved = Vec::new();

    for row in &rows {
        counts.examined += 1;

        if !known_user_ids.contains(&row.user_id) {
            unresolved.push(UnresolvedUserRef {
                table: "user_peer_nodez".to_string(),
                row_id: row.node_id.clone(),
                field: "user_id".to_string(),
                user_id: row.user_id.clone(),
            });
            continue;
        }

        let identity_id = haruspex_bridge::identity_id_for_existing_user(&row.user_id);
        let last_seen_at = row.last_seen_at.unwrap_or(row.created_at);

        let result = sqlx::query(
            r#"
            INSERT OR IGNORE INTO device_nodez
                (identity_id, node_id, instance_name, created_at, last_seen_at, deleted_at)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6)
            "#,
        )
        .bind(identity_id.to_string())
        .bind(&row.node_id)
        .bind(&row.instance_name)
        .bind(row.created_at)
        .bind(last_seen_at)
        .bind(row.deleted_at)
        .execute(haruspex_pool)
        .await?;

        if result.rows_affected() > 0 {
            counts.inserted += 1;
        } else {
            if !check_device_owner(haruspex_pool, row).await? {
                return Err(GrimoireError::ProcessingFailed {
                    message: format!("device was not migrated for legacy account {}", row.user_id),
                });
            }
            counts.already_existed += 1;
        }
    }

    Ok((counts, unresolved))
}

/// migrate every `knock_requestz` row into haruspex's `knockz` table.
/// every row is treated as an inbound knock (the old schema never had an
/// outbound concept). `scope_key`/`scope_json` are both set to the same
/// `KnockScope::Account` json rendering `federation::knock::create_knock`
/// produces for a live equivalent knock. `decisions_json` becomes `"[]"`
/// for every row: the old schema only ever tracked one resolved status,
/// never a structured per-decision log, so an empty list honestly reflects
/// "no decision detail available" rather than fabricating one.
async fn migrate_knocks(
    grimoire_pool: &SqlitePool,
    haruspex_pool: &SqlitePool,
    known_user_ids: &HashSet<String>,
) -> GrimoireResult<(TableCounts, Vec<UnresolvedUserRef>, Vec<(String, String)>)> {
    let rows = fetch_source_knocks(grimoire_pool).await?;
    let mut counts = TableCounts::default();
    let mut unresolved = Vec::new();
    let mut unexpected_status = Vec::new();
    let direction = KnockDirection::Inbound.as_str();

    for row in &rows {
        counts.examined += 1;

        let processed_by = match &row.processed_by {
            Some(user_id) if known_user_ids.contains(user_id) => {
                Some(haruspex_bridge::identity_id_for_existing_user(user_id).to_string())
            }
            Some(user_id) => {
                unresolved.push(UnresolvedUserRef {
                    table: "knock_requestz".to_string(),
                    row_id: row.id.clone(),
                    field: "processed_by".to_string(),
                    user_id: user_id.clone(),
                });
                continue;
            }
            None => None,
        };

        if !matches!(row.status.as_str(), "pending" | "accepted" | "rejected") {
            unexpected_status.push((row.id.clone(), row.status.clone()));
        }
        let status = map_knock_status(&row.status);

        let scope = KnockScope::Account {
            requested_username: Some(row.username.clone()),
        };
        let scope_json = serde_json::to_string(&scope)?;
        let metadata_json =
            serde_json::to_string(&serde_json::json!({ "grimoire_knock_id": row.id }))?;
        let knock_id = knock_id_for_existing_knock(&row.id);

        let result = sqlx::query(
            r#"
            INSERT OR IGNORE INTO knockz
                (id, node_id, direction, scope_key, scope_json, message, status,
                 created_at, processed_at, processed_by, decisions_json, metadata_json)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
            "#,
        )
        .bind(knock_id.to_string())
        .bind(&row.node_id)
        .bind(direction)
        .bind(&scope_json)
        .bind(&scope_json)
        .bind(&row.message)
        .bind(status)
        .bind(row.created_at)
        .bind(row.processed_at)
        .bind(&processed_by)
        .bind("[]")
        .bind(&metadata_json)
        .execute(haruspex_pool)
        .await?;

        if result.rows_affected() > 0 {
            counts.inserted += 1;
        } else {
            counts.already_existed += 1;
        }
    }

    Ok((counts, unresolved, unexpected_status))
}

/// migrate every `invite_codez` row into haruspex's own `invite_codez`
/// table (same name, different database).
async fn migrate_invites(
    grimoire_pool: &SqlitePool,
    haruspex_pool: &SqlitePool,
    known_user_ids: &HashSet<String>,
) -> GrimoireResult<(TableCounts, Vec<UnresolvedUserRef>)> {
    let rows = fetch_source_invites(grimoire_pool).await?;
    let mut counts = TableCounts::default();
    let mut unresolved = Vec::new();

    for row in &rows {
        counts.examined += 1;

        let link_for_user_id = match &row.link_for_user_id {
            Some(user_id) if known_user_ids.contains(user_id) => {
                Some(haruspex_bridge::identity_id_for_existing_user(user_id).to_string())
            }
            Some(user_id) => {
                unresolved.push(UnresolvedUserRef {
                    table: "invite_codez".to_string(),
                    row_id: row.id.clone(),
                    field: "link_for_user_id".to_string(),
                    user_id: user_id.clone(),
                });
                continue;
            }
            None => None,
        };

        let used_by = match &row.used_by_id {
            Some(user_id) if known_user_ids.contains(user_id) => {
                Some(haruspex_bridge::identity_id_for_existing_user(user_id).to_string())
            }
            Some(user_id) => {
                unresolved.push(UnresolvedUserRef {
                    table: "invite_codez".to_string(),
                    row_id: row.id.clone(),
                    field: "used_by_id".to_string(),
                    user_id: user_id.clone(),
                });
                continue;
            }
            None => None,
        };

        // grimoire's schema declares these with a SQL DEFAULT but no NOT
        // NULL - fall back to that same default when a row somehow has a
        // literal NULL instead.
        let code_type = row.code_type.as_deref().unwrap_or("invite");
        let grants_role = row.grants_role.as_deref().unwrap_or("member");
        let is_active = row.is_active.unwrap_or(1);
        let invite_id = invite_id_for_existing_invite(&row.id);

        let result = sqlx::query(
            r#"
            INSERT OR IGNORE INTO invite_codez
                (id, code, code_type, grants_role, link_for_user_id, link_expires_at,
                 created_at, used_at, used_by, is_active)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
            "#,
        )
        .bind(invite_id.to_string())
        .bind(&row.code)
        .bind(code_type)
        .bind(grants_role)
        .bind(&link_for_user_id)
        .bind(row.link_expires_at)
        .bind(row.created_at)
        .bind(row.used_at)
        .bind(&used_by)
        .bind(is_active)
        .execute(haruspex_pool)
        .await?;

        if result.rows_affected() > 0 {
            counts.inserted += 1;
        } else {
            if !check_invite_owner(haruspex_pool, row).await? {
                return Err(GrimoireError::ProcessingFailed {
                    message: format!("invite {} was not migrated", row.id),
                });
            }
            counts.already_existed += 1;
        }
    }

    Ok((counts, unresolved))
}

async fn count_skipped_challenges(grimoire_pool: &SqlitePool) -> GrimoireResult<TableCounts> {
    let count = sqlx::query_scalar!(r#"SELECT COUNT(*) AS "count!" FROM webauthn_challenges"#)
        .fetch_one(grimoire_pool)
        .await?;
    Ok(TableCounts {
        examined: count,
        skipped: count,
        ..TableCounts::default()
    })
}

/// clear every existing tower_sessions row (grimoire's own `MAIN_POOL`,
/// same database the six auth tables above live in). called once, at the
/// end of a migration run - every session still holding a pre-cutover
/// user was established under a set of assumptions (the auth backend
/// storing/validating their identity) that no longer holds once haruspex
/// takes over, so the safe move is signing everyone out rather than
/// hoping an old session cookie still behaves correctly against the new
/// backend. returns the number of rows cleared.
async fn flush_sessions(pool: &SqlitePool) -> GrimoireResult<i64> {
    let result = sqlx::query("DELETE FROM tower_sessions")
        .execute(pool)
        .await?;
    Ok(result.rows_affected() as i64)
}

/// migrate grimoire's pre-haruspex auth data into haruspex's own database,
/// in dependency order: identities first (every other table's rows
/// reference one via the bridge), then api keys, credentials, devices,
/// knocks and invites. skips legacy webauthn challenges and finishes by flushing
/// every existing session, since this run is the one-time cutover point
/// where the auth backend itself changes.
pub async fn migrate_to_haruspex() -> GrimoireResult<MigrationReport> {
    let grimoire_pool = database::connect().await?;
    let haruspex_pool = database::connect_haruspex().await?;
    migrate_from_pools(&grimoire_pool, &haruspex_pool).await
}

async fn migrate_from_pools(
    grimoire_pool: &SqlitePool,
    haruspex_pool: &SqlitePool,
) -> GrimoireResult<MigrationReport> {
    let identities = SqliteIdentityStore::new(haruspex_pool.clone());
    check_existing_ownership(grimoire_pool, haruspex_pool, &identities).await?;
    let (identities_counts, users) = migrate_identities(grimoire_pool, &identities).await?;
    let known_user_ids: HashSet<String> = users.iter().map(|u| u.id.clone()).collect();

    let api_keys_counts = migrate_api_keys(haruspex_pool, &users).await?;

    let (credentials_counts, mut unresolved_user_refs) =
        migrate_credentials(grimoire_pool, haruspex_pool, &known_user_ids).await?;

    let (devices_counts, more_unresolved) =
        migrate_devices(grimoire_pool, haruspex_pool, &known_user_ids).await?;
    unresolved_user_refs.extend(more_unresolved);

    let (knocks_counts, more_unresolved, unexpected_knock_status) =
        migrate_knocks(grimoire_pool, haruspex_pool, &known_user_ids).await?;
    unresolved_user_refs.extend(more_unresolved);

    let (invites_counts, more_unresolved) =
        migrate_invites(grimoire_pool, haruspex_pool, &known_user_ids).await?;
    unresolved_user_refs.extend(more_unresolved);

    let challenges_counts = count_skipped_challenges(grimoire_pool).await?;

    let flushed_sessions = flush_sessions(grimoire_pool).await?;

    Ok(MigrationReport {
        identities: identities_counts,
        api_keys: api_keys_counts,
        credentials: credentials_counts,
        devices: devices_counts,
        knocks: knocks_counts,
        invites: invites_counts,
        challenges: challenges_counts,
        unresolved_user_refs,
        unexpected_knock_status,
        flushed_sessions,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use time::OffsetDateTime;

    async fn source_pool() -> SqlitePool {
        let source = SqlitePool::connect("sqlite::memory:").await.unwrap();
        for statement in [
            "CREATE TABLE user_accountz (id TEXT PRIMARY KEY, username TEXT, api_key TEXT, created_at INTEGER, deleted_at INTEGER, metadata TEXT)",
            "CREATE TABLE user_peer_nodez (user_id TEXT, node_id TEXT, instance_name TEXT, created_at INTEGER, last_seen_at INTEGER, deleted_at INTEGER)",
            "CREATE TABLE user_credentialz (id TEXT, user_id TEXT, credential_id BLOB, credential_data TEXT, name TEXT, created_at INTEGER, last_used_at INTEGER, deleted_at INTEGER)",
            "CREATE TABLE invite_codez (id TEXT, code TEXT, code_type TEXT, grants_role TEXT, link_for_user_id TEXT, link_expires_at INTEGER, created_at INTEGER, used_at INTEGER, used_by_id TEXT, is_active INTEGER)",
            "CREATE TABLE knock_requestz (id TEXT, node_id TEXT, username TEXT, message TEXT, status TEXT, created_at INTEGER, processed_at INTEGER, processed_by TEXT)",
            "CREATE TABLE webauthn_challenges (nonce TEXT, kind TEXT, challenge_json TEXT, user_id TEXT, username TEXT, is_account_link INTEGER, invite_code TEXT, created_at INTEGER, expires_at INTEGER)",
            "CREATE TABLE tower_sessions (id TEXT)",
            "INSERT INTO tower_sessions VALUES ('session')",
            "INSERT INTO user_accountz VALUES ('user-a', 'alice', NULL, 1, NULL, NULL)",
        ] {
            sqlx::query(statement).execute(&source).await.unwrap();
        }
        source
    }

    #[tokio::test]
    async fn conflicting_auth_ownership_is_detected_before_copying() {
        for conflict in [
            "identity",
            "username",
            "device",
            "credential",
            "credential_id",
            "api_key",
            "invite",
            "invite_id",
        ] {
            let source = source_pool().await;
            let target = SqlitePool::connect("sqlite::memory:").await.unwrap();
            haruspex::sqlite::migrate(&target).await.unwrap();
            let identities = SqliteIdentityStore::new(target.clone());
            let other = Uuid::new_v4();
            identities
                .upsert_identity(Identity {
                    id: other,
                    username: Some(
                        if conflict == "username" {
                            "alice"
                        } else {
                            "other"
                        }
                        .into(),
                    ),
                    created_at: 1,
                    metadata: (conflict == "identity")
                        .then(|| serde_json::json!({"grimoire_user_id": "user-a"})),
                    deleted_at: None,
                })
                .await
                .unwrap();
            match conflict {
                "device" => {
                    sqlx::query("INSERT INTO user_peer_nodez VALUES ('user-a', 'node', NULL, 1, NULL, NULL)")
                        .execute(&source).await.unwrap();
                    sqlx::query("INSERT INTO device_nodez (identity_id, node_id, created_at, last_seen_at) VALUES (?, 'node', 1, 1)")
                        .bind(other.to_string()).execute(&target).await.unwrap();
                }
                "credential" | "credential_id" => {
                    sqlx::query("INSERT INTO user_credentialz VALUES ('credential', 'user-a', X'01', '{}', NULL, 1, NULL, NULL)")
                        .execute(&source).await.unwrap();
                    let bytes: &[u8] = if conflict == "credential" {
                        b"\x01"
                    } else {
                        b"\x02"
                    };
                    sqlx::query("INSERT INTO credentialz (id, identity_id, credential_id, credential_data, created_at) VALUES ('credential', ?, ?, '{}', 1)")
                        .bind(other.to_string()).bind(bytes).execute(&target).await.unwrap();
                }
                "api_key" => {
                    sqlx::query("UPDATE user_accountz SET api_key = 'test-key'")
                        .execute(&source)
                        .await
                        .unwrap();
                    identities
                        .set_api_key(other, Some("test-key".into()))
                        .await
                        .unwrap();
                }
                "invite" | "invite_id" => {
                    sqlx::query("INSERT INTO invite_codez VALUES ('invite', 'source-code', 'account-link', 'member', 'user-a', NULL, 1, NULL, NULL, 1)")
                        .execute(&source).await.unwrap();
                    let id = if conflict == "invite_id" {
                        invite_id_for_existing_invite("invite").to_string()
                    } else {
                        Uuid::new_v4().to_string()
                    };
                    let code = if conflict == "invite_id" {
                        "other-code"
                    } else {
                        "source-code"
                    };
                    sqlx::query("INSERT INTO invite_codez (id, code, code_type, grants_role, link_for_user_id, created_at) VALUES (?, ?, 'account-link', 'member', ?, 1)")
                        .bind(id).bind(code).bind(other.to_string()).execute(&target).await.unwrap();
                }
                _ => {}
            }
            let error = migrate_from_pools(&source, &target).await.unwrap_err();
            assert!(
                error.to_string().contains("conflict") || error.to_string().contains("duplicate"),
                "{conflict}: {error}"
            );
            assert!(
                identities
                    .get_identity(haruspex_bridge::identity_id_for_existing_user("user-a"))
                    .await
                    .unwrap()
                    .is_none(),
                "{conflict}"
            );
            let sessions: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM tower_sessions")
                .fetch_one(&source)
                .await
                .unwrap();
            assert_eq!(sessions, 1, "{conflict}");
        }
    }

    #[tokio::test]
    async fn invalid_metadata_is_detected_before_any_identity_is_copied() {
        for metadata in ["not json", "[1,2,3]", r#"{"grimoire_user_id":"other"}"#] {
            let source = source_pool().await;
            sqlx::query("INSERT INTO user_accountz VALUES ('user-b', 'bob', NULL, 2, NULL, ?)")
                .bind(metadata)
                .execute(&source)
                .await
                .unwrap();
            let target = SqlitePool::connect("sqlite::memory:").await.unwrap();
            haruspex::sqlite::migrate(&target).await.unwrap();

            assert!(migrate_from_pools(&source, &target).await.is_err());
            let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM identityz")
                .fetch_one(&target)
                .await
                .unwrap();
            assert_eq!(count, 0);
            let sessions: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM tower_sessions")
                .fetch_one(&source)
                .await
                .unwrap();
            assert_eq!(sessions, 1);
        }
    }

    #[tokio::test]
    async fn invalid_legacy_metadata_is_reported_even_when_identity_already_exists() {
        let source = source_pool().await;
        sqlx::query("UPDATE user_accountz SET metadata = 'not json'")
            .execute(&source)
            .await
            .unwrap();
        let target = SqlitePool::connect("sqlite::memory:").await.unwrap();
        haruspex::sqlite::migrate(&target).await.unwrap();
        let identities = SqliteIdentityStore::new(target.clone());
        let identity = Identity {
            id: haruspex_bridge::identity_id_for_existing_user("user-a"),
            username: Some("alice".into()),
            created_at: 1,
            metadata: Some(serde_json::json!({"grimoire_user_id": "user-a"})),
            deleted_at: None,
        };
        identities.upsert_identity(identity.clone()).await.unwrap();

        assert!(migrate_from_pools(&source, &target).await.is_err());
        assert_eq!(
            identities.get_identity(identity.id).await.unwrap(),
            Some(identity)
        );
        let sessions: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM tower_sessions")
            .fetch_one(&source)
            .await
            .unwrap();
        assert_eq!(sessions, 1);
    }

    #[tokio::test]
    async fn existing_matching_auth_rows_are_checked_on_repeat() {
        let source = source_pool().await;
        for statement in [
            "INSERT INTO user_peer_nodez VALUES ('user-a', 'node', NULL, 1, NULL, NULL)",
            "INSERT INTO user_credentialz VALUES ('credential', 'user-a', X'01', '{}', NULL, 1, NULL, NULL)",
            "INSERT INTO invite_codez VALUES ('invite', 'source-code', 'account-link', 'member', 'user-a', NULL, 1, NULL, NULL, 1)",
        ] {
            sqlx::query(statement).execute(&source).await.unwrap();
        }
        let target = SqlitePool::connect("sqlite::memory:").await.unwrap();
        haruspex::sqlite::migrate(&target).await.unwrap();
        let first = migrate_from_pools(&source, &target).await.unwrap();
        assert!(first.is_clean());
        assert_eq!(first.identities.inserted, 1);
        assert_eq!(first.credentials.inserted, 1);
        assert_eq!(first.devices.inserted, 1);
        assert_eq!(first.invites.inserted, 1);
        assert_eq!(first.flushed_sessions, 1);

        let second = migrate_from_pools(&source, &target).await.unwrap();
        assert!(second.is_clean());
        assert_eq!(second.identities.already_existed, 1);
        assert_eq!(second.credentials.already_existed, 1);
        assert_eq!(second.devices.already_existed, 1);
        assert_eq!(second.invites.already_existed, 1);
        assert_eq!(second.flushed_sessions, 0);
    }

    #[tokio::test]
    async fn legacy_challenges_are_not_recreated_after_consumption() {
        use haruspex::challenge::{sqlite::SqliteChallengeStore, ChallengeKind, ChallengeStore};

        let source = source_pool().await;
        let now = OffsetDateTime::now_utc().unix_timestamp();
        sqlx::query("INSERT INTO webauthn_challenges VALUES ('nonce', 'authentication', '{}', 'user-a', NULL, 0, NULL, ?, ?), ('unmigrated', 'authentication', '{}', 'user-a', NULL, 0, NULL, ?, ?)")
            .bind(now).bind(now + 1000).bind(now).bind(now + 1000)
            .execute(&source).await.unwrap();
        let target = SqlitePool::connect("sqlite::memory:").await.unwrap();
        haruspex::sqlite::migrate(&target).await.unwrap();
        sqlx::query("INSERT INTO webauthn_challengez (nonce, kind, challenge_json, is_account_link, created_at, expires_at) VALUES ('nonce', 'authentication', '{}', 0, ?, ?)")
            .bind(now).bind(now + 1000).execute(&target).await.unwrap();

        let first = migrate_from_pools(&source, &target).await.unwrap();
        assert_eq!(first.challenges.examined, 2);
        assert_eq!(first.challenges.skipped, 2);
        assert_eq!(first.challenges.inserted, 0);

        let challenges = SqliteChallengeStore::new(target.clone());
        assert!(challenges
            .take("unmigrated", ChallengeKind::Authentication, now)
            .await
            .unwrap()
            .is_none());
        assert!(challenges
            .take("nonce", ChallengeKind::Authentication, now)
            .await
            .unwrap()
            .is_some());

        let second = migrate_from_pools(&source, &target).await.unwrap();
        assert_eq!(second.challenges.skipped, 2);
        assert!(challenges
            .take("nonce", ChallengeKind::Authentication, now)
            .await
            .unwrap()
            .is_none());
    }

    #[test]
    fn test_merge_identity_metadata_no_existing() {
        let merged = merge_identity_metadata(None, "user1").unwrap();
        assert_eq!(merged, serde_json::json!({ "grimoire_user_id": "user1" }));
    }

    #[test]
    fn test_merge_identity_metadata_preserves_existing_keys() {
        let merged = merge_identity_metadata(Some(r#"{"foo":"bar"}"#), "user1").unwrap();
        assert_eq!(
            merged,
            serde_json::json!({ "foo": "bar", "grimoire_user_id": "user1" })
        );
    }

    #[test]
    fn test_merge_identity_metadata_rejects_unpreservable_or_conflicting_values() {
        for metadata in ["not json", "[1,2,3]", r#"{"grimoire_user_id":"other"}"#] {
            assert!(merge_identity_metadata(Some(metadata), "user1").is_err());
        }
        assert_eq!(
            merge_identity_metadata(Some(r#"{"grimoire_user_id":"user1"}"#), "user1").unwrap(),
            serde_json::json!({ "grimoire_user_id": "user1" })
        );
    }

    #[test]
    fn test_map_knock_status() {
        assert_eq!(map_knock_status("pending"), "pending");
        assert_eq!(map_knock_status("accepted"), "accepted");
        assert_eq!(map_knock_status("rejected"), "denied");
        assert_eq!(map_knock_status("garbage"), "pending");
    }

    #[test]
    fn test_knock_and_invite_id_derivation_is_deterministic_and_distinct() {
        let a = knock_id_for_existing_knock("knock001");
        let b = knock_id_for_existing_knock("knock001");
        assert_eq!(a, b);

        let invite_a = invite_id_for_existing_invite("knock001");
        assert_ne!(a, invite_a, "distinct namespaces must not collide");
    }

    // full end-to-end flow against a real, self-contained tempdir database
    // (its own grimoire.db + haruspex.db, migrated fresh). marked
    // #[ignore] per this crate's existing convention for grimoire lib
    // tests that touch real db pools (the pools are process-wide
    // singletons, so this can't safely share a process with unrelated
    // tests) - run explicitly with:
    // cargo test -p grimoire --lib -- --ignored --exact cutover::haruspex::migrate_to_haruspex::tests::test_migrate_to_haruspex_full_flow_is_idempotent
    #[tokio::test]
    #[ignore = "needs its own process: touches the real db pool singletons"]
    async fn test_migrate_to_haruspex_full_flow_is_idempotent() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let data_dir = tmp.path();

        let config_toml = format!(
            r#"data_dir = "{data_dir}"

[database]
filename = "grimoire.db"

[media]
max_fs_file_size = 104857600
supported_audio_formats = ["mp3", "flac"]

[musicbrainz]
enabled = false

[logging]
level = "warn"
"#,
            data_dir = data_dir.display()
        );
        let config_path = data_dir.join("freqhole-config.toml");
        std::fs::write(&config_path, config_toml).expect("write config");
        std::fs::write(data_dir.join("grimoire.db"), b"").expect("touch grimoire.db");

        crate::config::init_config(Some(config_path)).expect("init config");
        database::run_migrations().await.expect("run migrations");

        let pool = database::connect().await.expect("connect");

        let far_future = OffsetDateTime::now_utc().unix_timestamp() + 100_000;

        // user A: active, has an api key.
        sqlx::query(
            "INSERT INTO user_accountz (id, username, api_key, created_at, deleted_at, metadata)
             VALUES ('usera01', 'alice', 'apikey-a', 1000, NULL, NULL)",
        )
        .execute(&pool)
        .await
        .expect("insert user a");

        // user B: soft-deleted, carries its own pre-existing metadata.
        sqlx::query(
            "INSERT INTO user_accountz (id, username, api_key, created_at, deleted_at, metadata)
             VALUES ('userb02', 'bob', NULL, 1100, 5000, '{\"foo\":\"bar\"}')",
        )
        .execute(&pool)
        .await
        .expect("insert user b");

        // one active credential, one soft-deleted credential.
        sqlx::query(
            "INSERT INTO user_credentialz (id, user_id, credential_id, credential_data, name, created_at, last_used_at, deleted_at)
             VALUES ('cred0001', 'usera01', ?, '{}', 'laptop', 1200, 1300, NULL)",
        )
        .bind(b"cred-a".to_vec())
        .execute(&pool)
        .await
        .expect("insert credential 1");

        sqlx::query(
            "INSERT INTO user_credentialz (id, user_id, credential_id, credential_data, name, created_at, last_used_at, deleted_at)
             VALUES ('cred0002', 'usera01', ?, '{}', NULL, 1250, NULL, 1400)",
        )
        .bind(b"cred-b".to_vec())
        .execute(&pool)
        .await
        .expect("insert credential 2");

        // one active device, one soft-deleted device with a NULL
        // last_seen_at (exercises the coalesce-to-created_at fallback).
        sqlx::query(
            "INSERT INTO user_peer_nodez (user_id, node_id, instance_name, created_at, last_seen_at, deleted_at)
             VALUES ('usera01', 'nodeaaa1', 'macbook', 1500, 1600, NULL)",
        )
        .execute(&pool)
        .await
        .expect("insert device 1");

        sqlx::query(
            "INSERT INTO user_peer_nodez (user_id, node_id, instance_name, created_at, last_seen_at, deleted_at)
             VALUES ('userb02', 'nodebbb2', NULL, 1700, NULL, 5000)",
        )
        .execute(&pool)
        .await
        .expect("insert device 2");

        // one pending knock, one already-resolved (rejected) knock.
        sqlx::query(
            "INSERT INTO knock_requestz (id, node_id, username, message, status, created_at, processed_at, processed_by)
             VALUES ('knock001', 'nodeknk1', 'carol', 'let me in', 'pending', 1800, NULL, NULL)",
        )
        .execute(&pool)
        .await
        .expect("insert knock 1");

        sqlx::query(
            "INSERT INTO knock_requestz (id, node_id, username, message, status, created_at, processed_at, processed_by)
             VALUES ('knock002', 'nodeknk2', 'dave', 'please', 'rejected', 1900, 2000, 'usera01')",
        )
        .execute(&pool)
        .await
        .expect("insert knock 2");

        // one active invite, one already-deactivated account-link invite.
        sqlx::query(
            "INSERT INTO invite_codez (id, code, code_type, grants_role, link_for_user_id, link_expires_at, created_at, used_at, used_by_id, is_active)
             VALUES ('invt0001', 'AAAA-BBBB-CCCC-DDDD', 'invite', 'member', NULL, NULL, 2100, NULL, NULL, 1)",
        )
        .execute(&pool)
        .await
        .expect("insert invite 1");

        sqlx::query(
            "INSERT INTO invite_codez (id, code, code_type, grants_role, link_for_user_id, link_expires_at, created_at, used_at, used_by_id, is_active)
             VALUES ('invt0002', 'EEEE-FFFF-GGGG-HHHH', 'account-link', 'viewer', 'usera01', 9999999999, 2200, NULL, NULL, 0)",
        )
        .execute(&pool)
        .await
        .expect("insert invite 2");

        // neither a live nor an expired legacy challenge is migrated.
        sqlx::query(
            "INSERT INTO webauthn_challenges (nonce, kind, challenge_json, user_id, username, is_account_link, invite_code, created_at, expires_at)
             VALUES ('nonce-live', 'registration', '{}', NULL, 'erin', 0, NULL, 2300, ?)",
        )
        .bind(far_future)
        .execute(&pool)
        .await
        .expect("insert challenge 1");

        sqlx::query(
            "INSERT INTO webauthn_challenges (nonce, kind, challenge_json, user_id, username, is_account_link, invite_code, created_at, expires_at)
             VALUES ('nonce-dead', 'authentication', '{}', 'usera01', NULL, 0, NULL, 100, 200)",
        )
        .execute(&pool)
        .await
        .expect("insert challenge 2");

        // a couple of pre-cutover sessions, standing in for already
        // logged-in users - these must not survive the migration.
        sqlx::query(
            "INSERT INTO tower_sessions (id, data, expiry_date) VALUES ('sess-a', X'00', 9999999999)",
        )
        .execute(&pool)
        .await
        .expect("insert session 1");
        sqlx::query(
            "INSERT INTO tower_sessions (id, data, expiry_date) VALUES ('sess-b', X'00', 9999999999)",
        )
        .execute(&pool)
        .await
        .expect("insert session 2");

        // --- first run ---
        let report1 = migrate_to_haruspex().await.expect("first migration run");

        assert_eq!(report1.identities.examined, 2);
        assert_eq!(report1.identities.inserted, 2);
        assert_eq!(report1.identities.already_existed, 0);

        assert_eq!(report1.api_keys.examined, 1);
        assert_eq!(report1.api_keys.inserted, 1);

        assert_eq!(report1.credentials.examined, 2);
        assert_eq!(report1.credentials.inserted, 2);

        assert_eq!(report1.devices.examined, 2);
        assert_eq!(report1.devices.inserted, 2);

        assert_eq!(report1.knocks.examined, 2);
        assert_eq!(report1.knocks.inserted, 2);

        assert_eq!(report1.invites.examined, 2);
        assert_eq!(report1.invites.inserted, 2);

        assert_eq!(report1.challenges.examined, 2);
        assert_eq!(report1.challenges.inserted, 0);
        assert_eq!(report1.challenges.skipped, 2);

        assert!(report1.unresolved_user_refs.is_empty());
        assert!(report1.unexpected_knock_status.is_empty());
        assert!(report1.is_clean());
        assert_eq!(report1.flushed_sessions, 2);

        let remaining_sessions: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM tower_sessions")
            .fetch_one(&pool)
            .await
            .expect("count remaining sessions");
        assert_eq!(remaining_sessions, 0);

        let haruspex_pool = database::connect_haruspex().await.expect("haruspex pool");

        // bridge check + metadata merge spot check for user B.
        let expected_identity_id = haruspex_bridge::identity_id_for_existing_user("userb02");
        let (actual_id, metadata, deleted_at): (String, Option<String>, Option<i64>) =
            sqlx::query_as("SELECT id, metadata, deleted_at FROM identityz WHERE username = 'bob'")
                .fetch_one(&haruspex_pool)
                .await
                .expect("fetch identity b");
        assert_eq!(actual_id, expected_identity_id.to_string());
        assert_eq!(deleted_at, Some(5000));
        let metadata: serde_json::Value =
            serde_json::from_str(&metadata.expect("metadata present")).expect("valid json");
        assert_eq!(metadata["grimoire_user_id"], "userb02");
        assert_eq!(metadata["foo"], "bar");

        // device_nodez coalesce spot check.
        let last_seen_at: i64 =
            sqlx::query_scalar("SELECT last_seen_at FROM device_nodez WHERE node_id = 'nodebbb2'")
                .fetch_one(&haruspex_pool)
                .await
                .expect("fetch device 2");
        assert_eq!(last_seen_at, 1700, "coalesced from created_at");

        // knockz spot check: status mapping, scope, metadata, id format.
        let (id, status, scope_key, scope_json, metadata_json): (
            String,
            String,
            String,
            String,
            Option<String>,
        ) = sqlx::query_as(
            "SELECT id, status, scope_key, scope_json, metadata_json FROM knockz WHERE node_id = 'nodeknk2'",
        )
        .fetch_one(&haruspex_pool)
        .await
        .expect("fetch knock 2");
        assert_eq!(status, "denied", "rejected maps to denied");
        assert_eq!(scope_key, scope_json);
        let scope: KnockScope = serde_json::from_str(&scope_json).expect("valid scope json");
        assert_eq!(
            scope,
            KnockScope::Account {
                requested_username: Some("dave".to_string())
            }
        );
        assert!(
            uuid::Uuid::parse_str(&id).is_ok(),
            "knockz.id must be a valid uuid"
        );
        let metadata_json: serde_json::Value =
            serde_json::from_str(&metadata_json.expect("metadata_json present"))
                .expect("valid json");
        assert_eq!(metadata_json["grimoire_knock_id"], "knock002");

        // invite_codez spot check: id format + link_for_user_id bridge
        // resolution.
        let (invite_id, link_for_user_id): (String, Option<String>) = sqlx::query_as(
            "SELECT id, link_for_user_id FROM invite_codez WHERE code = 'EEEE-FFFF-GGGG-HHHH'",
        )
        .fetch_one(&haruspex_pool)
        .await
        .expect("fetch invite 2");
        assert!(
            uuid::Uuid::parse_str(&invite_id).is_ok(),
            "invite_codez.id must be a valid uuid"
        );
        assert_eq!(
            link_for_user_id,
            Some(haruspex_bridge::identity_id_for_existing_user("usera01").to_string())
        );

        let challenge_count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM webauthn_challengez WHERE nonce IN ('nonce-live', 'nonce-dead')",
        )
        .fetch_one(&haruspex_pool)
        .await
        .expect("count legacy challenges");
        assert_eq!(challenge_count, 0);

        let identities = SqliteIdentityStore::new(haruspex_pool.clone());
        let user_a_id = haruspex_bridge::identity_id_for_existing_user("usera01");
        let mut current = identities.get_identity(user_a_id).await.unwrap().unwrap();
        current.username = Some("new-alice".to_string());
        current.metadata = Some(serde_json::json!({
            "grimoire_user_id": "usera01",
            "extra": {"keep": true}
        }));
        current.deleted_at = Some(1800);
        identities.upsert_identity(current.clone()).await.unwrap();

        // a retry must not replace more recent identity state.
        let report2 = migrate_to_haruspex().await.expect("second migration run");
        assert_eq!(
            identities.get_identity(user_a_id).await.unwrap(),
            Some(current.clone())
        );

        assert_eq!(report2.identities.inserted, 0);
        assert_eq!(report2.identities.already_existed, 2);
        assert_eq!(report2.api_keys.inserted, 0);
        assert_eq!(report2.api_keys.already_existed, 1);
        assert_eq!(report2.credentials.inserted, 0);
        assert_eq!(report2.credentials.already_existed, 2);
        assert_eq!(report2.devices.inserted, 0);
        assert_eq!(report2.devices.already_existed, 2);
        assert_eq!(report2.knocks.inserted, 0);
        assert_eq!(report2.knocks.already_existed, 2);
        assert_eq!(report2.invites.inserted, 0);
        assert_eq!(report2.invites.already_existed, 2);
        assert_eq!(report2.challenges.inserted, 0);
        assert_eq!(report2.challenges.already_existed, 0);
        assert_eq!(report2.challenges.skipped, 2);
        assert!(report2.is_clean());
        assert_eq!(
            report2.flushed_sessions, 0,
            "nothing left to flush on a rerun with no new sessions created in between"
        );

        current.metadata = Some(serde_json::json!({"grimoire_user_id": "another-user"}));
        identities.upsert_identity(current.clone()).await.unwrap();
        assert!(migrate_to_haruspex().await.is_err());
        assert_eq!(
            identities.get_identity(user_a_id).await.unwrap(),
            Some(current.clone())
        );

        current.metadata = Some(serde_json::json!({"grimoire_user_id": "usera01"}));
        identities.upsert_identity(current).await.unwrap();
        let duplicate = Identity {
            id: Uuid::new_v4(),
            username: None,
            created_at: 3000,
            metadata: Some(serde_json::json!({"grimoire_user_id": "userb02"})),
            deleted_at: Some(3001),
        };
        identities.upsert_identity(duplicate.clone()).await.unwrap();
        assert!(migrate_to_haruspex().await.is_err());
        assert_eq!(
            identities.get_identity(duplicate.id).await.unwrap(),
            Some(duplicate)
        );
    }
}
