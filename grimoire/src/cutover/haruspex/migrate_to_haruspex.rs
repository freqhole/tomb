//! CUTOVER: one-time import of grimoire's pre-haruspex account data
//! (`user_accountz`, `user_credentialz`, `user_peer_nodez`, `knock_requestz`,
//! `invite_codez`) into haruspex (`identityz` plus an instance role grant,
//! `api_keyz`, `credentialz`, `device_nodez`, `knockz`, `invite_codez`), then
//! rewrite every grimoire column that held a legacy account id to the
//! account's identity id. legacy WebAuthn challenges are not copied: they may
//! already have been consumed in haruspex.
//!
//! it runs from the migration runner between migration 101 and the migration
//! that drops the legacy tables, so any database that still has
//! `user_accountz` gets it no matter how many releases were skipped. every
//! step can be repeated: account writes may commit before the knock batch
//! fails because the databases are separate. knock retries accept only exact,
//! live, unjournaled target rows; other rows are conflicts. ids already
//! rewritten no longer match a legacy id. it clears `tower_sessions` when it
//! changed anything, since a session holds a legacy user id.
//!
//! legacy tables are read with runtime queries, not the compile-time macros:
//! the migration that follows drops them, and the macros check against the
//! development database.

use std::collections::HashSet;

use haruspex::acl::Role;
use haruspex::identity::sqlite::SqliteIdentityStore;
use haruspex::identity::Identity;
use haruspex::identity::IdentityStore;
use haruspex::identity::IdentityUniqueMetadataStore;
use haruspex::knock::{KnockDirection, KnockScope, KnockStatus as HaruspexKnockStatus};
use serde::Serialize;
use sqlx::SqlitePool;
use uuid::Uuid;

use super::haruspex_bridge;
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

/// node_id, direction, scope_key, scope_json, message, status, created_at, processed_at,
/// processed_by, decisions_json, metadata_json, deleted_at.
type ExistingKnockRow = (
    String,
    String,
    String,
    String,
    String,
    String,
    i64,
    Option<i64>,
    Option<String>,
    String,
    Option<String>,
    Option<i64>,
);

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
    /// instance role grants written for the accounts.
    pub roles: TableCounts,
    pub api_keys: TableCounts,
    pub credentials: TableCounts,
    pub devices: TableCounts,
    pub knocks: TableCounts,
    pub invites: TableCounts,
    pub challenges: TableCounts,
    /// migrated source rows referencing a user id with no corresponding
    /// `user_accountz` row. skipped challenges are not checked.
    pub unresolved_user_refs: Vec<UnresolvedUserRef>,
    /// reserved for reporting legacy status anomalies; unknown statuses now
    /// block the cutover instead of being imported.
    pub unexpected_knock_status: Vec<(String, String)>,
    /// legacy account ids rewritten to identity ids, as rows changed per
    /// table and column that held one.
    pub rewritten_references: Vec<RewrittenReference>,
    /// existing tower_sessions rows cleared as part of this run. every
    /// already-logged-in user is signed out and must re-authenticate once
    /// the underlying auth backend changes out from under their session -
    /// continuing to serve a session against the pre-cutover assumptions
    /// it was created under is the actual risk, not just stale bytes.
    pub flushed_sessions: i64,
}

/// rows that had a legacy account id replaced by an identity id.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct RewrittenReference {
    pub table: String,
    pub column: String,
    pub rows: u64,
}

impl MigrationReport {
    /// true when every verification count this command performs came back
    /// clean: no unresolved user references, no unexpected knock status
    /// values.
    pub fn is_clean(&self) -> bool {
        self.unresolved_user_refs.is_empty() && self.unexpected_knock_status.is_empty()
    }
}

#[derive(Debug, Clone, sqlx::FromRow)]
struct SourceUser {
    id: String,
    username: String,
    role: String,
    api_key: Option<String>,
    created_at: i64,
    deleted_at: Option<i64>,
    metadata: Option<String>,
    haruspex_user_id: Option<String>,
}

async fn fetch_source_users(pool: &SqlitePool) -> GrimoireResult<Vec<SourceUser>> {
    Ok(sqlx::query_as(
        "SELECT id, username, COALESCE(role, 'member') AS role, api_key, created_at, \
         deleted_at, metadata, haruspex_user_id FROM user_accountz ORDER BY created_at ASC",
    )
    .fetch_all(pool)
    .await?)
}

#[derive(Debug, Clone, sqlx::FromRow)]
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
    Ok(sqlx::query_as(
        "SELECT id, user_id, credential_id, credential_data, name, created_at, last_used_at, \
         deleted_at FROM user_credentialz ORDER BY created_at ASC",
    )
    .fetch_all(pool)
    .await?)
}

#[derive(Debug, Clone, sqlx::FromRow)]
struct SourceDevice {
    user_id: String,
    node_id: String,
    instance_name: Option<String>,
    created_at: i64,
    last_seen_at: Option<i64>,
    deleted_at: Option<i64>,
}

async fn fetch_source_devices(pool: &SqlitePool) -> GrimoireResult<Vec<SourceDevice>> {
    Ok(sqlx::query_as(
        "SELECT user_id, node_id, instance_name, created_at, last_seen_at, deleted_at \
         FROM user_peer_nodez ORDER BY created_at ASC",
    )
    .fetch_all(pool)
    .await?)
}

#[derive(Debug, Clone, sqlx::FromRow)]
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
    Ok(sqlx::query_as(
        "SELECT id, node_id, username, message, status, created_at, processed_at, processed_by \
         FROM knock_requestz ORDER BY created_at ASC",
    )
    .fetch_all(pool)
    .await?)
}

#[derive(Debug, Clone, sqlx::FromRow)]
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
    Ok(sqlx::query_as(
        "SELECT id, code, code_type, grants_role, link_for_user_id, link_expires_at, \
         created_at, used_at, used_by_id, is_active FROM invite_codez ORDER BY created_at ASC",
    )
    .fetch_all(pool)
    .await?)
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

/// grimoire's knock status uses "rejected" where haruspex uses "denied".
/// unknown values must fail rather than being made actionable as pending.
fn map_knock_status(status: &str) -> Option<&'static str> {
    match status {
        "pending" => Some(HaruspexKnockStatus::Pending.as_str()),
        "accepted" => Some(HaruspexKnockStatus::Accepted.as_str()),
        "rejected" => Some(HaruspexKnockStatus::Denied.as_str()),
        _ => None,
    }
}

fn knock_cutover_blocked(message: impl Into<String>) -> GrimoireError {
    GrimoireError::KnockCutoverBlocked {
        message: message.into(),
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

/// copy missing identities from legacy accounts and bring existing mapped
/// identities in line with them: until this cutover the legacy account is
/// authoritative for username, creation time, deletion and metadata. an
/// identity that does not record the expected account mapping is a conflict.
/// returns the source rows too, since every later table's migration needs
/// to know which grimoire user ids exist.
async fn migrate_identities(
    grimoire_pool: &SqlitePool,
    haruspex_pool: &SqlitePool,
    identities: &SqliteIdentityStore,
) -> GrimoireResult<(TableCounts, Vec<SourceUser>)> {
    let users = fetch_source_users(grimoire_pool).await?;
    let mut counts = TableCounts::default();

    for user in &users {
        counts.examined += 1;
        let identity_id = haruspex_bridge::identity_id_for_existing_user(&user.id);
        let mut legacy_metadata = merge_identity_metadata(user.metadata.as_deref(), &user.id)?;
        if let Some(haruspex_user_id) = &user.haruspex_user_id {
            legacy_metadata["haruspex_user_id"] =
                serde_json::Value::String(haruspex_user_id.clone());
        }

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
                let mut desired = existing.clone();
                desired.username = Some(user.username.clone());
                // never revive an identity that was deleted on its own.
                if desired.deleted_at.is_none() {
                    desired.deleted_at = user.deleted_at;
                }
                desired.metadata = Some(fill_missing_keys(
                    existing.metadata.clone().unwrap_or(serde_json::json!({})),
                    legacy_metadata,
                ));
                if !identities
                    .compare_and_set_with_unique_metadata(
                        Some(&existing),
                        desired,
                        "grimoire_user_id",
                    )
                    .await
                    .map_err(store_error("failed to update identity"))?
                {
                    return Err(GrimoireError::ProcessingFailed {
                        message: format!("identity {identity_id} changed during migration; retry"),
                    });
                }
                // identity creation time is write-once through the store; the
                // account's own creation time is the right one to keep.
                sqlx::query(
                    "UPDATE identityz SET created_at = ?1 WHERE id = ?2 AND created_at != ?1",
                )
                .bind(user.created_at)
                .bind(identity_id.to_string())
                .execute(haruspex_pool)
                .await?;
                counts.already_existed += 1;
            }
            None => {
                let identity = Identity {
                    id: identity_id,
                    username: Some(user.username.clone()),
                    created_at: user.created_at,
                    metadata: Some(legacy_metadata),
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

/// keys of `extra` that `base` does not have yet.
fn fill_missing_keys(mut base: serde_json::Value, extra: serde_json::Value) -> serde_json::Value {
    if let (Some(base), serde_json::Value::Object(extra)) = (base.as_object_mut(), extra) {
        for (key, value) in extra {
            base.entry(key).or_insert(value);
        }
    }
    base
}

/// give every legacy account its role as an instance grant. the legacy role
/// is authoritative until now, so an earlier backfill (which stored root as
/// admin) is overwritten; root keeps the root role.
async fn migrate_roles(
    haruspex_pool: &SqlitePool,
    users: &[SourceUser],
    now: i64,
) -> GrimoireResult<TableCounts> {
    use haruspex::account::AccountStore;
    let accounts = haruspex::account::sqlite::SqliteAccountStore::new(haruspex_pool.clone());
    let mut counts = TableCounts::default();
    for user in users {
        counts.examined += 1;
        let role = Role::parse(&user.role.to_lowercase()).ok_or_else(|| {
            GrimoireError::ProcessingFailed {
                message: format!("invalid role for legacy account {}", user.id),
            }
        })?;
        let identity_id = haruspex_bridge::identity_id_for_existing_user(&user.id);
        accounts
            .set_role(identity_id, role, "root", now)
            .await
            .map_err(store_error("failed to write instance role"))?;
        counts.inserted += 1;
    }
    Ok(counts)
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
    let direction = KnockDirection::Inbound.as_str();
    let mut tx = haruspex_pool.begin_with("BEGIN IMMEDIATE").await?;

    for row in &rows {
        counts.examined += 1;

        let processed_by = match &row.processed_by {
            Some(user_id) if known_user_ids.contains(user_id) => {
                Some(haruspex_bridge::identity_id_for_existing_user(user_id).to_string())
            }
            Some(user_id) => {
                return Err(knock_cutover_blocked(format!(
                    "legacy knock {} references missing actor {}",
                    row.id, user_id
                )))
            }
            None => None,
        };

        let status = map_knock_status(&row.status).ok_or_else(|| {
            knock_cutover_blocked(format!(
                "legacy knock {} has unknown status {:?}",
                row.id, row.status
            ))
        })?;

        let scope = KnockScope::Account {
            requested_username: Some(row.username.clone()),
        };
        let scope_json = serde_json::to_string(&scope)?;
        let metadata_json =
            serde_json::to_string(&serde_json::json!({ "grimoire_knock_id": row.id }))?;
        let knock_id = knock_id_for_existing_knock(&row.id);

        let existing: Option<ExistingKnockRow> = sqlx::query_as(
            "SELECT node_id, direction, scope_key, scope_json, message, status, created_at, \
             processed_at, processed_by, decisions_json, metadata_json, deleted_at \
             FROM knockz WHERE id = ?1",
        )
        .bind(knock_id.to_string())
        .fetch_optional(&mut *tx)
        .await?;
        let journal_exists: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM knock_decision_journalz WHERE knock_id = ?1)",
        )
        .bind(knock_id.to_string())
        .fetch_one(&mut *tx)
        .await?;
        if journal_exists {
            return Err(knock_cutover_blocked(format!(
                "legacy knock {} conflicts with an existing decision journal",
                row.id
            )));
        }
        let conflicting_id: Option<String> = sqlx::query_scalar(
            "SELECT id FROM knockz WHERE node_id = ?1 AND scope_key = ?2 \
             AND deleted_at IS NULL AND id != ?3 LIMIT 1",
        )
        .bind(&row.node_id)
        .bind(&scope_json)
        .bind(knock_id.to_string())
        .fetch_optional(&mut *tx)
        .await?;
        if let Some(conflicting_id) = conflicting_id {
            return Err(knock_cutover_blocked(format!(
                "legacy knock {} conflicts with active node/scope request {}",
                row.id, conflicting_id
            )));
        }

        if let Some(existing) = existing {
            let matches_import = existing.0 == row.node_id
                && existing.1 == direction
                && existing.2 == scope_json
                && existing.3 == scope_json
                && existing.4 == row.message
                && existing.5 == status
                && existing.6 == row.created_at
                && existing.7 == row.processed_at
                && existing.8 == processed_by
                && existing.9 == "[]"
                && existing.10.as_deref() == Some(metadata_json.as_str())
                && existing.11.is_none();
            if !matches_import {
                return Err(knock_cutover_blocked(format!(
                    "legacy knock {} collides with a non-matching target id",
                    row.id
                )));
            }
            counts.already_existed += 1;
        } else {
            sqlx::query(
                r#"
                INSERT INTO knockz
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
            .execute(&mut *tx)
            .await?;
            counts.inserted += 1;
        }
    }

    tx.commit().await?;
    Ok((counts, Vec::new(), Vec::new()))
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
    let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM webauthn_challenges")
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
    // the session store creates its table when a server first starts.
    let exists: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'tower_sessions')",
    )
    .fetch_one(pool)
    .await?;
    if !exists {
        return Ok(0);
    }
    let result = sqlx::query("DELETE FROM tower_sessions")
        .execute(pool)
        .await?;
    Ok(result.rows_affected() as i64)
}

/// whether the grimoire database still has legacy accounts to carry over. a
/// fresh install, or one that was already cut over, has none.
pub async fn has_legacy_accounts(grimoire_pool: &SqlitePool) -> GrimoireResult<bool> {
    let table_exists: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'user_accountz')",
    )
    .fetch_one(grimoire_pool)
    .await?;
    if !table_exists {
        return Ok(false);
    }
    Ok(
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM user_accountz)")
            .fetch_one(grimoire_pool)
            .await?,
    )
}

/// whether legacy knock requests remain to be carried over.
pub async fn has_legacy_knocks(grimoire_pool: &SqlitePool) -> GrimoireResult<bool> {
    let table_exists: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'knock_requestz')",
            )
            .fetch_one(grimoire_pool)
            .await?;
    if !table_exists {
        return Ok(false);
    }
    Ok(
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM knock_requestz)")
            .fetch_one(grimoire_pool)
            .await?,
    )
}

/// carry grimoire's legacy accounts over to haruspex and rewrite every
/// reference to them. the sequence is the cutover: identities and roles
/// first, then each auth table, then ids rewritten across grimoire's own
/// tables, then sessions cleared. account writes can commit before the
/// separate haruspex database rejects a knock batch; source data remains
/// intact and account writes are safe to repeat on the next startup.
pub async fn run_account_cutover(
    grimoire_pool: &SqlitePool,
    haruspex_pool: &SqlitePool,
) -> GrimoireResult<MigrationReport> {
    if has_legacy_knocks(grimoire_pool).await? {
        let account_table_exists: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'user_accountz')",
        )
        .fetch_one(grimoire_pool)
        .await?;
        if !account_table_exists {
            return Err(knock_cutover_blocked(
                "legacy knock requests exist but their account source table is missing",
            ));
        }
    }
    let identities = SqliteIdentityStore::new(haruspex_pool.clone());
    check_existing_ownership(grimoire_pool, haruspex_pool, &identities).await?;
    let (identities_counts, users) =
        migrate_identities(grimoire_pool, haruspex_pool, &identities).await?;
    let known_user_ids: HashSet<String> = users.iter().map(|u| u.id.clone()).collect();
    let now = time::OffsetDateTime::now_utc().unix_timestamp();

    let roles_counts = migrate_roles(haruspex_pool, &users, now).await?;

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

    let rewritten_references = rewrite_references(grimoire_pool, &users).await?;

    let flushed_sessions = flush_sessions(grimoire_pool).await?;

    Ok(MigrationReport {
        identities: identities_counts,
        roles: roles_counts,
        api_keys: api_keys_counts,
        credentials: credentials_counts,
        devices: devices_counts,
        knocks: knocks_counts,
        invites: invites_counts,
        challenges: challenges_counts,
        unresolved_user_refs,
        unexpected_knock_status,
        rewritten_references,
        flushed_sessions,
    })
}

/// every grimoire column that can hold an account id. columns marked mixed
/// by the earlier audit (attribution fields) may also hold other values, so
/// only values that are exactly a legacy account id are replaced.
const REFERENCE_COLUMNS: &[(&str, &str)] = &[
    ("user_favoritez", "user_id"),
    ("user_ratingz", "user_id"),
    ("listen_sessionz", "user_id"),
    ("music_play_eventz", "user_id"),
    ("play_eventz", "user_id"),
    ("playback_sessionz", "user_id"),
    ("playback_progressz", "user_id"),
    ("feed_eventz", "created_by_user_id"),
    ("feed_eventz", "updated_by_user_id"),
    ("media_eventz", "user_id"),
    ("import_blobz", "reviewed_by"),
    ("playlistz", "created_by_id"),
    ("albumz", "created_by"),
    ("albumz", "updated_by"),
    ("albumz", "deleted_by"),
    ("albumz", "mb_lookup_by"),
    ("artistz", "created_by"),
    ("artistz", "updated_by"),
    ("artistz", "deleted_by"),
    ("songz", "created_by"),
    ("songz", "updated_by"),
    ("songz", "deleted_by"),
    ("playlistz", "created_by"),
    ("playlistz", "updated_by"),
    ("playlistz", "deleted_by"),
    ("playlist_itemz", "added_by"),
    ("videoz", "created_by"),
    ("videoz", "updated_by"),
    ("videoz", "deleted_by"),
    ("video_seriez", "created_by"),
    ("video_seriez", "updated_by"),
    ("video_seriez", "deleted_by"),
    ("media_blobz", "created_by"),
    ("media_blobz", "updated_by"),
    ("media_blobz", "deleted_by"),
    ("jobz", "created_by"),
    ("job_sessionz", "created_by"),
    ("directory_tag_rules", "created_by"),
    ("scanned_directories", "created_by"),
    ("entity_imagez", "created_by"),
    ("entity_tagz", "created_by"),
    ("entity_taxonz", "created_by"),
    ("entity_urlz", "created_by"),
    ("album_taxonz", "created_by"),
    ("scalar_attributez", "created_by"),
    ("taxonz", "created_by"),
    ("taxonz", "deleted_by"),
    ("taxon_kindz", "deleted_by"),
    ("tagz", "deleted_by"),
];

/// replace each legacy account id with the account's identity id in one
/// transaction. most of these tables keep an `updated_at` current with a
/// trigger on any update; the triggers are dropped for the rewrite and put
/// back unchanged, so an id change does not look like an edit.
async fn rewrite_references(
    grimoire_pool: &SqlitePool,
    users: &[SourceUser],
) -> GrimoireResult<Vec<RewrittenReference>> {
    let mut tx = grimoire_pool.begin_with("BEGIN IMMEDIATE").await?;

    let mut present = Vec::new();
    for &(table, column) in REFERENCE_COLUMNS {
        let has_column: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name = ?2)",
        )
        .bind(table)
        .bind(column)
        .fetch_one(&mut *tx)
        .await?;
        if has_column {
            present.push((table, column));
        }
    }

    let tables: HashSet<&str> = present.iter().map(|(table, _)| *table).collect();
    let mut triggers: Vec<(String, String)> = Vec::new();
    for table in &tables {
        let found: Vec<(String, String)> = sqlx::query_as(
            "SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = ?1",
        )
        .bind(table)
        .fetch_all(&mut *tx)
        .await?;
        triggers.extend(found);
    }
    for (name, _) in &triggers {
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "DROP TRIGGER \"{}\"",
            name.replace('"', "\"\"")
        )))
        .execute(&mut *tx)
        .await?;
    }

    sqlx::query("CREATE TEMP TABLE account_id_map (old TEXT PRIMARY KEY, new TEXT NOT NULL)")
        .execute(&mut *tx)
        .await?;
    for user in users {
        sqlx::query("INSERT INTO account_id_map (old, new) VALUES (?1, ?2)")
            .bind(&user.id)
            .bind(
                haruspex_bridge::identity_id_for_existing_user(&user.id)
                    .simple()
                    .to_string(),
            )
            .execute(&mut *tx)
            .await?;
    }

    let mut rewritten = Vec::new();
    for (table, column) in present {
        // table and column names come from the constant list above
        let table_sql = table.replace('"', "\"\"");
        let column_sql = column.replace('"', "\"\"");
        let result = sqlx::query(sqlx::AssertSqlSafe(format!(
            "UPDATE \"{table_sql}\" SET \"{column_sql}\" = \
             (SELECT new FROM account_id_map WHERE old = \"{table_sql}\".\"{column_sql}\") \
             WHERE \"{column_sql}\" IN (SELECT old FROM account_id_map)"
        )))
        .execute(&mut *tx)
        .await?;
        if result.rows_affected() > 0 {
            rewritten.push(RewrittenReference {
                table: table.to_string(),
                column: column.to_string(),
                rows: result.rows_affected(),
            });
        }
    }

    sqlx::query("DROP TABLE account_id_map")
        .execute(&mut *tx)
        .await?;
    for (_, sql) in triggers {
        sqlx::query(sqlx::AssertSqlSafe(sql))
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    Ok(rewritten)
}

#[cfg(test)]
mod tests {
    use super::run_account_cutover as migrate_from_pools;
    use super::*;
    use time::OffsetDateTime;

    async fn source_pool() -> SqlitePool {
        let source = SqlitePool::connect("sqlite::memory:").await.unwrap();
        for statement in [
            "CREATE TABLE user_accountz (id TEXT PRIMARY KEY, username TEXT, api_key TEXT, created_at INTEGER, deleted_at INTEGER, metadata TEXT, role TEXT, haruspex_user_id TEXT)",
            "CREATE TABLE user_peer_nodez (user_id TEXT, node_id TEXT, instance_name TEXT, created_at INTEGER, last_seen_at INTEGER, deleted_at INTEGER)",
            "CREATE TABLE user_credentialz (id TEXT, user_id TEXT, credential_id BLOB, credential_data TEXT, name TEXT, created_at INTEGER, last_used_at INTEGER, deleted_at INTEGER)",
            "CREATE TABLE invite_codez (id TEXT, code TEXT, code_type TEXT, grants_role TEXT, link_for_user_id TEXT, link_expires_at INTEGER, created_at INTEGER, used_at INTEGER, used_by_id TEXT, is_active INTEGER)",
            "CREATE TABLE knock_requestz (id TEXT, node_id TEXT, username TEXT, message TEXT, status TEXT, created_at INTEGER, processed_at INTEGER, processed_by TEXT)",
            "CREATE TABLE webauthn_challenges (nonce TEXT, kind TEXT, challenge_json TEXT, user_id TEXT, username TEXT, is_account_link INTEGER, invite_code TEXT, created_at INTEGER, expires_at INTEGER)",
            "CREATE TABLE tower_sessions (id TEXT)",
            "INSERT INTO tower_sessions VALUES ('session')",
            "INSERT INTO user_accountz VALUES ('user-a', 'alice', NULL, 1, NULL, NULL, NULL, NULL)",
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
            sqlx::query(
                "INSERT INTO user_accountz VALUES ('user-b', 'bob', NULL, 2, NULL, ?, NULL, NULL)",
            )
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
        assert_eq!(map_knock_status("pending"), Some("pending"));
        assert_eq!(map_knock_status("accepted"), Some("accepted"));
        assert_eq!(map_knock_status("rejected"), Some("denied"));
        assert_eq!(map_knock_status("garbage"), None);
    }

    async fn insert_source_knock(
        source: &SqlitePool,
        id: &str,
        node_id: &str,
        status: &str,
        processed_by: Option<&str>,
    ) {
        sqlx::query(
            "INSERT INTO knock_requestz \
             (id, node_id, username, message, status, created_at, processed_at, processed_by) \
             VALUES (?1, ?2, 'legacy-name', 'legacy message', ?3, 10, NULL, ?4)",
        )
        .bind(id)
        .bind(node_id)
        .bind(status)
        .bind(processed_by)
        .execute(source)
        .await
        .unwrap();
    }

    async fn insert_target_knock(
        target: &SqlitePool,
        id: &str,
        node_id: &str,
        scope_json: &str,
        message: &str,
        created_at: i64,
        deleted_at: Option<i64>,
    ) {
        sqlx::query(
            "INSERT INTO knockz \
             (id, node_id, direction, scope_key, scope_json, message, status, created_at, \
              decisions_json, metadata_json, deleted_at) \
             VALUES (?1, ?2, 'inbound', ?3, ?3, ?4, 'pending', ?5, '[]', ?6, ?7)",
        )
        .bind(id)
        .bind(node_id)
        .bind(scope_json)
        .bind(message)
        .bind(created_at)
        .bind(serde_json::json!({"grimoire_knock_id": "legacy01"}).to_string())
        .bind(deleted_at)
        .execute(target)
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn empty_accounts_import_quarantines_pending_and_managed_new_knocks_still_work() {
        use haruspex::acl::Role;
        use haruspex::knock::{
            managed::{AcceptKnock, ManagedKnockStore},
            sqlite::SqliteKnockStore,
            KnockStore,
        };

        let source = source_pool().await;
        sqlx::query("DELETE FROM user_accountz")
            .execute(&source)
            .await
            .unwrap();
        insert_source_knock(&source, "pending01", "legacy-node", "pending", None).await;
        let target = haruspex_pool().await;

        assert!(has_legacy_knocks(&source).await.unwrap());
        let report = run_account_cutover(&source, &target).await.unwrap();
        assert_eq!(report.knocks.inserted, 1);
        assert!(report.unresolved_user_refs.is_empty());
        let imported_id = knock_id_for_existing_knock("pending01");
        let imported = SqliteKnockStore::new(target.clone());
        let record = imported.get_knock(imported_id).await.unwrap().unwrap();
        assert_eq!(record.status, HaruspexKnockStatus::Pending);
        assert_eq!(
            record.scope,
            KnockScope::Account {
                requested_username: Some("legacy-name".to_string())
            }
        );
        assert_eq!(record.message, "legacy message");
        assert_eq!(record.created_at, 10);
        assert_eq!(
            record.metadata.as_ref().unwrap()["grimoire_knock_id"],
            "pending01"
        );
        let journal_exists: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM knock_decision_journalz WHERE knock_id = ?1)",
        )
        .bind(imported_id.to_string())
        .fetch_one(&target)
        .await
        .unwrap();
        assert!(!journal_exists);
        assert!(imported
            .accept(
                imported_id,
                &AcceptKnock {
                    link_account: None,
                    username: None,
                    role: Role::Member,
                },
                "admin",
                20,
            )
            .await
            .is_err());

        let (new_record, created) = imported
            .submit("new-node", "new-name", "new message", 30)
            .await
            .unwrap();
        assert!(created);
        let accepted = imported
            .accept(
                new_record.id,
                &AcceptKnock {
                    link_account: None,
                    username: None,
                    role: Role::Member,
                },
                "admin",
                40,
            )
            .await
            .unwrap();
        assert_eq!(accepted.record.status, HaruspexKnockStatus::Accepted);
    }

    #[tokio::test]
    async fn invalid_knock_rows_block_and_leave_source_and_target_batch_unchanged() {
        for (status, processed_by) in [("unrecognized", None), ("pending", Some("missing-user"))] {
            let source = source_pool().await;
            insert_source_knock(&source, "invalid01", "invalid-node", status, processed_by).await;
            let target = haruspex_pool().await;
            let error = run_account_cutover(&source, &target).await.unwrap_err();
            assert!(
                matches!(error, GrimoireError::KnockCutoverBlocked { .. }),
                "{error}"
            );
            let target_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM knockz")
                .fetch_one(&target)
                .await
                .unwrap();
            assert_eq!(target_count, 0);
            let source_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM knock_requestz")
                .fetch_one(&source)
                .await
                .unwrap();
            assert_eq!(source_count, 1);
            let session_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM tower_sessions")
                .fetch_one(&source)
                .await
                .unwrap();
            assert_eq!(session_count, 1);
        }
    }

    #[tokio::test]
    async fn cutover_reruns_safely_after_committed_account_writes_and_blocked_knocks() {
        let source = source_pool().await;
        insert_source_knock(&source, "resume001", "resume-node", "unknown", None).await;
        let target = haruspex_pool().await;
        let error = run_account_cutover(&source, &target).await.unwrap_err();
        assert!(matches!(error, GrimoireError::KnockCutoverBlocked { .. }));

        let identities = SqliteIdentityStore::new(target.clone());
        let legacy_identity = haruspex_bridge::identity_id_for_existing_user("user-a");
        assert!(identities
            .get_identity(legacy_identity)
            .await
            .unwrap()
            .is_some());

        sqlx::query("UPDATE knock_requestz SET status = 'pending' WHERE id = 'resume001'")
            .execute(&source)
            .await
            .unwrap();
        let report = run_account_cutover(&source, &target).await.unwrap();
        assert_eq!(report.identities.already_existed, 1);
        assert_eq!(report.knocks.inserted, 1);
    }

    #[tokio::test]
    async fn knock_import_reruns_only_accept_exact_live_unjournaled_rows() {
        let source = source_pool().await;
        insert_source_knock(&source, "retry0001", "retry-node", "pending", None).await;
        let target = haruspex_pool().await;
        let first = run_account_cutover(&source, &target).await.unwrap();
        let second = run_account_cutover(&source, &target).await.unwrap();
        assert_eq!(first.knocks.inserted, 1);
        assert_eq!(second.knocks.already_existed, 1);

        let knock_id = knock_id_for_existing_knock("retry0001").to_string();
        sqlx::query("UPDATE knockz SET message = 'changed' WHERE id = ?1")
            .bind(&knock_id)
            .execute(&target)
            .await
            .unwrap();
        let error = run_account_cutover(&source, &target).await.unwrap_err();
        assert!(matches!(error, GrimoireError::KnockCutoverBlocked { .. }));
    }

    #[tokio::test]
    async fn knock_id_scope_node_journal_and_tombstone_collisions_block() {
        let expected_scope = serde_json::to_string(&KnockScope::Account {
            requested_username: Some("legacy-name".to_string()),
        })
        .unwrap();
        let expected_id = knock_id_for_existing_knock("legacy01").to_string();

        for conflict in ["id", "scope", "node", "journal", "tombstone"] {
            let source = source_pool().await;
            insert_source_knock(&source, "legacy01", "legacy-node", "pending", None).await;
            let target = haruspex_pool().await;
            match conflict {
                "id" => {
                    insert_target_knock(
                        &target,
                        &expected_id,
                        "legacy-node",
                        &expected_scope,
                        "different message",
                        10,
                        None,
                    )
                    .await;
                }
                "scope" => {
                    insert_target_knock(
                        &target,
                        &expected_id,
                        "legacy-node",
                        r#"{"kind":"browse"}"#,
                        "legacy message",
                        10,
                        None,
                    )
                    .await;
                }
                "node" => {
                    insert_target_knock(
                        &target,
                        &Uuid::new_v4().to_string(),
                        "legacy-node",
                        &expected_scope,
                        "other request",
                        10,
                        None,
                    )
                    .await;
                }
                "journal" => {
                    sqlx::query(
                        "INSERT INTO knock_decision_journalz (knock_id, state) \
                         VALUES (?1, 'finalized')",
                    )
                    .bind(&expected_id)
                    .execute(&target)
                    .await
                    .unwrap();
                }
                "tombstone" => {
                    insert_target_knock(
                        &target,
                        &expected_id,
                        "legacy-node",
                        &expected_scope,
                        "legacy message",
                        10,
                        Some(99),
                    )
                    .await;
                }
                _ => unreachable!(),
            }

            let error = run_account_cutover(&source, &target).await.unwrap_err();
            assert!(
                matches!(error, GrimoireError::KnockCutoverBlocked { .. }),
                "{conflict}: {error}"
            );
        }
    }

    #[tokio::test]
    async fn interrupted_knock_batch_rolls_back_every_imported_row() {
        let source = source_pool().await;
        insert_source_knock(&source, "batch001", "first-node", "pending", None).await;
        insert_source_knock(&source, "batch002", "conflict-node", "pending", None).await;
        let target = haruspex_pool().await;
        let conflict_scope = serde_json::to_string(&KnockScope::Account {
            requested_username: Some("legacy-name".to_string()),
        })
        .unwrap();
        insert_target_knock(
            &target,
            &Uuid::new_v4().to_string(),
            "conflict-node",
            &conflict_scope,
            "pre-existing",
            1,
            None,
        )
        .await;

        let error = run_account_cutover(&source, &target).await.unwrap_err();
        assert!(matches!(error, GrimoireError::KnockCutoverBlocked { .. }));
        let first_imported: bool =
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM knockz WHERE id = ?1)")
                .bind(knock_id_for_existing_knock("batch001").to_string())
                .fetch_one(&target)
                .await
                .unwrap();
        assert!(!first_imported);
        let target_rows: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM knockz")
            .fetch_one(&target)
            .await
            .unwrap();
        assert_eq!(target_rows, 1);
    }

    #[test]
    fn test_knock_and_invite_id_derivation_is_deterministic_and_distinct() {
        let a = knock_id_for_existing_knock("knock001");
        let b = knock_id_for_existing_knock("knock001");
        assert_eq!(a, b);

        let invite_a = invite_id_for_existing_invite("knock001");
        assert_ne!(a, invite_a, "distinct namespaces must not collide");
    }

    async fn grimoire_at_migration_101() -> (tempfile::TempDir, SqlitePool) {
        let dir = tempfile::tempdir().unwrap();
        let options = sqlx::sqlite::SqliteConnectOptions::new()
            .filename(dir.path().join("grimoire.db"))
            .create_if_missing(true)
            .foreign_keys(true);
        let pool = SqlitePool::connect_with(options).await.unwrap();
        crate::database::run_migrator_to(
            &pool,
            &crate::migration_state::MIGRATOR,
            crate::database::views::ALL,
            Some(101),
        )
        .await
        .unwrap();
        (dir, pool)
    }

    async fn run_remaining_migrations(pool: &SqlitePool) {
        crate::database::run_migrator_to(
            pool,
            &crate::migration_state::MIGRATOR,
            crate::database::views::ALL,
            None,
        )
        .await
        .unwrap();
    }

    async fn haruspex_pool() -> SqlitePool {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        haruspex::sqlite::migrate(&pool).await.unwrap();
        pool
    }

    #[tokio::test]
    async fn a_database_without_legacy_accounts_needs_no_cutover() {
        let (_dir, grimoire) = grimoire_at_migration_101().await;
        assert!(!has_legacy_accounts(&grimoire).await.unwrap());
        run_remaining_migrations(&grimoire).await;
        assert!(!has_legacy_accounts(&grimoire).await.unwrap());
    }

    #[tokio::test]
    async fn cutover_moves_accounts_rewrites_references_and_lets_the_tables_drop() {
        use haruspex::account::{sqlite::SqliteAccountStore, AccountStore};
        use haruspex::identity::api_key::validate_api_key;

        let (_dir, grimoire) = grimoire_at_migration_101().await;
        let haruspex_pool = haruspex_pool().await;
        for statement in [
            "INSERT INTO user_accountz (id, username, role, api_key, created_at, updated_at, deleted_at, haruspex_user_id, metadata) VALUES \
             ('root0001', 'freqroot', 'root', NULL, 100, 100, NULL, NULL, NULL), \
             ('alice002', 'alice', 'admin', 'key-alice', 200, 200, NULL, 'fed-alice', '{\"avatar_url\":\"u\"}'), \
             ('bob00003', 'bob', 'member', NULL, 300, 300, 350, NULL, NULL)",
            "INSERT INTO user_credentialz (id, user_id, credential_id, credential_data, created_at) VALUES ('cred1', 'alice002', X'01', '{}', 210)",
            "INSERT INTO user_peer_nodez (user_id, node_id, instance_name, created_at, last_seen_at) VALUES ('alice002', 'nodealice', 'laptop', 220, 230)",
            "INSERT INTO invite_codez (id, code, code_type, grants_role, link_for_user_id, created_at) VALUES ('inv1', 'AAAA-BBBB', 'account-link', 'member', 'alice002', 240)",
            "INSERT INTO user_favoritez (id, user_id, target_type, target_id, created_at) VALUES ('f1', 'alice002', 'song', 's1', 250), ('f2', 'bob00003', 'song', 's1', 251)",
            "INSERT INTO user_ratingz (id, user_id, target_type, target_id, rating, created_at, updated_at) VALUES ('r1', 'alice002', 'song', 's1', 5, 260, 1000)",
        ] {
            sqlx::query(statement).execute(&grimoire).await.unwrap();
        }
        // the account bridge made the root's identity earlier, with a stale
        // name and creation time, and an admin grant standing in for root.
        let identities = SqliteIdentityStore::new(haruspex_pool.clone());
        let root_identity = haruspex_bridge::identity_id_for_existing_user("root0001");
        identities
            .upsert_identity(Identity {
                id: root_identity,
                username: Some("stale".into()),
                created_at: 999,
                metadata: Some(serde_json::json!({"grimoire_user_id": "root0001"})),
                deleted_at: None,
            })
            .await
            .unwrap();
        let accounts = SqliteAccountStore::new(haruspex_pool.clone());
        accounts
            .set_role(root_identity, Role::Admin, "root", 999)
            .await
            .unwrap();

        assert!(has_legacy_accounts(&grimoire).await.unwrap());
        let report = run_account_cutover(&grimoire, &haruspex_pool)
            .await
            .unwrap();
        assert!(report.is_clean());
        assert_eq!(report.identities.examined, 3);
        let favorites = report
            .rewritten_references
            .iter()
            .find(|r| r.table == "user_favoritez" && r.column == "user_id")
            .unwrap();
        assert_eq!(favorites.rows, 2);

        let id_of = |legacy: &str| haruspex_bridge::identity_id_for_existing_user(legacy);
        let root = accounts.get(id_of("root0001")).await.unwrap().unwrap();
        assert_eq!(
            (root.username.as_str(), root.role, root.created_at),
            ("freqroot", Role::Root, 100)
        );
        assert_eq!(accounts.first_root().await.unwrap().unwrap().id, root.id);
        let alice = accounts.get(id_of("alice002")).await.unwrap().unwrap();
        assert_eq!(alice.role, Role::Admin);
        assert_eq!(
            accounts
                .find_by_metadata_text("haruspex_user_id", "fed-alice")
                .await
                .unwrap()
                .map(|a| a.id),
            Some(alice.id)
        );
        assert_eq!(alice.metadata.as_ref().unwrap()["avatar_url"], "u");
        let bob = accounts.get(id_of("bob00003")).await.unwrap().unwrap();
        assert_eq!((bob.role, bob.deleted_at), (Role::Member, Some(350)));

        assert_eq!(
            validate_api_key(&identities, "key-alice")
                .await
                .unwrap()
                .map(|identity| identity.id),
            Some(alice.id)
        );
        let device = identities.resolve_device("nodealice").await.unwrap();
        assert_eq!(device.map(|d| d.identity_id), Some(alice.id));
        let invite: Option<String> = sqlx::query_scalar(
            "SELECT link_for_user_id FROM invite_codez WHERE code = 'AAAA-BBBB'",
        )
        .fetch_optional(&haruspex_pool)
        .await
        .unwrap();
        assert_eq!(invite, Some(alice.id.to_string()));

        let favorite_owners: Vec<String> =
            sqlx::query_scalar("SELECT user_id FROM user_favoritez ORDER BY id")
                .fetch_all(&grimoire)
                .await
                .unwrap();
        assert_eq!(
            favorite_owners,
            [alice.id.simple().to_string(), bob.id.simple().to_string()]
        );
        // an id rewrite is not an edit: the rating keeps its updated_at, and
        // the trigger that maintains it is still there.
        let rating: (String, i64) =
            sqlx::query_as("SELECT user_id, updated_at FROM user_ratingz WHERE id = 'r1'")
                .fetch_one(&grimoire)
                .await
                .unwrap();
        assert_eq!(rating, (alice.id.simple().to_string(), 1000));
        let trigger_present: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name = 'trg_user_ratingz_updated_at')",
        )
        .fetch_one(&grimoire)
        .await
        .unwrap();
        assert!(trigger_present);

        // running it again, as after an interrupted boot, changes nothing.
        let repeat = run_account_cutover(&grimoire, &haruspex_pool)
            .await
            .unwrap();
        assert!(repeat.rewritten_references.is_empty());
        assert_eq!(accounts.list(&Default::default()).await.unwrap().len(), 2);

        run_remaining_migrations(&grimoire).await;
        let legacy_tables: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM sqlite_schema WHERE type = 'table' AND name IN \
             ('user_accountz', 'user_credentialz', 'user_peer_nodez', 'invite_codez', \
              'knock_requestz', 'webauthn_challenges')",
        )
        .fetch_one(&grimoire)
        .await
        .unwrap();
        assert_eq!(legacy_tables, 0);
        assert!(!has_legacy_accounts(&grimoire).await.unwrap());
        let favorites_kept: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM user_favoritez")
            .fetch_one(&grimoire)
            .await
            .unwrap();
        assert_eq!(favorites_kept, 2);
    }

    #[tokio::test]
    async fn blocked_knock_cutover_keeps_legacy_tables_before_migration_102() {
        let (_dir, source) = grimoire_at_migration_101().await;
        sqlx::query(
            "INSERT INTO knock_requestz (id, node_id, username, message, status, created_at) \
             VALUES ('blocked01', 'blocked-node', 'legacy-name', 'message', 'unknown', 10)",
        )
        .execute(&source)
        .await
        .unwrap();
        let target = haruspex_pool().await;

        let error = crate::database::run_schema_migrations_with_test_target(&source, &target)
            .await
            .unwrap_err();
        assert!(matches!(error, GrimoireError::KnockCutoverBlocked { .. }));
        let applied_version: i64 =
            sqlx::query_scalar("SELECT MAX(version) FROM _sqlx_migrations WHERE success = 1")
                .fetch_one(&source)
                .await
                .unwrap();
        assert_eq!(applied_version, 101);
        let source_table_exists: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'knock_requestz')",
        )
        .fetch_one(&source)
        .await
        .unwrap();
        assert!(source_table_exists);
        let target_rows: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM knockz")
            .fetch_one(&target)
            .await
            .unwrap();
        assert_eq!(target_rows, 0);
    }

    #[tokio::test]
    async fn empty_account_runner_cuts_over_knocks_before_dropping_source_tables() {
        let (_dir, source) = grimoire_at_migration_101().await;
        insert_source_knock(&source, "runner001", "runner-node", "pending", None).await;
        let target = haruspex_pool().await;

        crate::database::run_schema_migrations_with_test_target(&source, &target)
            .await
            .unwrap();
        let source_table_exists: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'knock_requestz')",
        )
        .fetch_one(&source)
        .await
        .unwrap();
        assert!(!source_table_exists);
        let imported: bool =
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM knockz WHERE id = ?1)")
                .bind(knock_id_for_existing_knock("runner001").to_string())
                .fetch_one(&target)
                .await
                .unwrap();
        assert!(imported);
        let journal_rows: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM knock_decision_journalz")
            .fetch_one(&target)
            .await
            .unwrap();
        assert_eq!(journal_rows, 0);
    }
}
