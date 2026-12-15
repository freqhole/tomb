//! inventory account references before the 0.4.x identity cutover.

use std::collections::{HashMap, HashSet};

use serde::Serialize;
use sqlx::SqlitePool;
use uuid::Uuid;

use super::haruspex_bridge;
use crate::database;
use crate::error::{GrimoireError, GrimoireResult};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ReferenceKind {
    /// expected to contain an account ID, including soft-deleted accounts.
    AccountOnly,
    /// may also contain non-account IDs or historical, unresolved actors.
    Mixed,
}

use ReferenceKind::{AccountOnly, Mixed};

const REFERENCES: &[(&str, &str, ReferenceKind)] = &[
    ("user_favoritez", "user_id", AccountOnly),
    ("user_ratingz", "user_id", AccountOnly),
    ("listen_sessionz", "user_id", AccountOnly),
    ("music_play_eventz", "user_id", AccountOnly),
    ("play_eventz", "user_id", AccountOnly),
    ("playback_sessionz", "user_id", AccountOnly),
    ("playback_progressz", "user_id", AccountOnly),
    ("feed_eventz", "created_by_user_id", AccountOnly),
    ("feed_eventz", "updated_by_user_id", AccountOnly),
    ("media_eventz", "user_id", AccountOnly),
    ("import_blobz", "reviewed_by", AccountOnly),
    ("playlistz", "created_by_id", AccountOnly),
    ("albumz", "created_by", Mixed),
    ("albumz", "updated_by", Mixed),
    ("albumz", "deleted_by", Mixed),
    ("albumz", "mb_lookup_by", Mixed),
    ("artistz", "created_by", Mixed),
    ("artistz", "updated_by", Mixed),
    ("artistz", "deleted_by", Mixed),
    ("songz", "created_by", Mixed),
    ("songz", "updated_by", Mixed),
    ("songz", "deleted_by", Mixed),
    ("playlistz", "created_by", Mixed),
    ("playlistz", "updated_by", Mixed),
    ("playlistz", "deleted_by", Mixed),
    ("playlist_itemz", "added_by", Mixed),
    ("videoz", "created_by", Mixed),
    ("videoz", "updated_by", Mixed),
    ("videoz", "deleted_by", Mixed),
    ("video_seriez", "created_by", Mixed),
    ("video_seriez", "updated_by", Mixed),
    ("video_seriez", "deleted_by", Mixed),
    ("media_blobz", "created_by", Mixed),
    ("media_blobz", "updated_by", Mixed),
    ("media_blobz", "deleted_by", Mixed),
    ("jobz", "created_by", Mixed),
    ("job_sessionz", "created_by", Mixed),
    ("directory_tag_rules", "created_by", Mixed),
    ("scanned_directories", "created_by", Mixed),
    ("entity_imagez", "created_by", Mixed),
    ("entity_tagz", "created_by", Mixed),
    ("entity_taxonz", "created_by", Mixed),
    ("entity_urlz", "created_by", Mixed),
    ("album_taxonz", "created_by", Mixed),
    ("scalar_attributez", "created_by", Mixed),
    ("taxonz", "created_by", Mixed),
    ("taxonz", "deleted_by", Mixed),
    ("taxon_kindz", "deleted_by", Mixed),
    ("tagz", "deleted_by", Mixed),
];

#[derive(Debug, Serialize)]
pub struct AccountReferenceAudit {
    pub accounts: usize,
    pub accounts_without_identity: usize,
    pub non_derived_mappings: usize,
    pub identity_mappings_without_account: usize,
    pub references: Vec<ReferenceCounts>,
}

#[derive(Debug, Serialize)]
pub struct ReferenceCounts {
    pub table: String,
    pub column: String,
    pub kind: ReferenceKind,
    pub mapped: i64,
    pub account_without_identity: i64,
    /// values that do not match a current or soft-deleted account ID.
    pub unmatched: i64,
    /// unmatched values equal to a current username; not proof of ownership.
    pub unmatched_equal_to_username: i64,
}

/// Inspect references without changing account or media rows. Stop writers
/// for a coordinated view: the two database snapshots are not atomic.
pub async fn audit_account_references() -> GrimoireResult<AccountReferenceAudit> {
    let grimoire = database::connect().await?;
    let haruspex = database::connect_haruspex().await?;
    audit_from_pools(&grimoire, &haruspex, REFERENCES).await
}

async fn audit_from_pools(
    grimoire: &SqlitePool,
    haruspex: &SqlitePool,
    references: &[(&'static str, &'static str, ReferenceKind)],
) -> GrimoireResult<AccountReferenceAudit> {
    let mut source = grimoire.begin().await?;
    let mut target = haruspex.begin().await?;
    let rows = sqlx::query!(r#"SELECT id as "id!", username as "username!" FROM user_accountz"#)
        .fetch_all(&mut *source)
        .await?;
    let accounts: HashSet<String> = rows.iter().map(|row| row.id.clone()).collect();
    let usernames: HashSet<String> = rows.into_iter().map(|row| row.username).collect();
    let rows: Vec<(String, String)> =
        sqlx::query_as("SELECT id, metadata FROM identityz WHERE metadata IS NOT NULL")
            .fetch_all(&mut *target)
            .await?;
    let mut identities = HashMap::new();
    for (id, metadata) in rows {
        let value: serde_json::Value = serde_json::from_str(&metadata)?;
        let Some(user_id) = value.get("grimoire_user_id").and_then(|v| v.as_str()) else {
            continue;
        };
        let identity_id =
            Uuid::parse_str(&id).map_err(|error| GrimoireError::ProcessingFailed {
                message: format!("invalid mapped identity id: {error}"),
            })?;
        if identities
            .insert(user_id.to_string(), identity_id)
            .is_some()
        {
            return Err(GrimoireError::ProcessingFailed {
                message: format!("duplicate identity mapping for legacy account {user_id}"),
            });
        }
    }

    let mut result = AccountReferenceAudit {
        accounts: accounts.len(),
        accounts_without_identity: accounts
            .iter()
            .filter(|id| !identities.contains_key(*id))
            .count(),
        non_derived_mappings: accounts
            .iter()
            .filter(|id| {
                identities.get(*id).is_some_and(|identity| {
                    *identity != haruspex_bridge::identity_id_for_existing_user(id)
                })
            })
            .count(),
        identity_mappings_without_account: identities
            .keys()
            .filter(|id| !accounts.contains(*id))
            .count(),
        references: Vec::with_capacity(references.len()),
    };
    for &(table, column, kind) in references {
        let safe_table = table.replace('"', "\"\"");
        let safe_column = column.replace('"', "\"\"");
        let sql = format!(
            "SELECT \"{safe_column}\", COUNT(*) FROM \"{safe_table}\" WHERE \"{safe_column}\" IS NOT NULL GROUP BY \"{safe_column}\""
        );
        let rows: Vec<(String, i64)> = sqlx::query_as(sqlx::AssertSqlSafe(sql))
            .fetch_all(&mut *source)
            .await?;
        let mut counts = ReferenceCounts {
            table: table.to_string(),
            column: column.to_string(),
            kind,
            mapped: 0,
            account_without_identity: 0,
            unmatched: 0,
            unmatched_equal_to_username: 0,
        };
        for (value, count) in rows {
            if accounts.contains(&value) {
                if identities.contains_key(&value) {
                    counts.mapped += count;
                } else {
                    counts.account_without_identity += count;
                }
            } else {
                counts.unmatched += count;
                if usernames.contains(&value) {
                    counts.unmatched_equal_to_username += count;
                }
            }
        }
        result.references.push(counts);
    }
    source.commit().await?;
    target.commit().await?;
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn pools() -> (SqlitePool, SqlitePool) {
        let source = SqlitePool::connect("sqlite::memory:").await.unwrap();
        let target = SqlitePool::connect("sqlite::memory:").await.unwrap();
        sqlx::query("CREATE TABLE user_accountz (id TEXT PRIMARY KEY, username TEXT)")
            .execute(&source)
            .await
            .unwrap();
        sqlx::query("CREATE TABLE media (owner TEXT, actor TEXT)")
            .execute(&source)
            .await
            .unwrap();
        sqlx::query("CREATE TABLE identityz (id TEXT PRIMARY KEY, metadata TEXT)")
            .execute(&target)
            .await
            .unwrap();
        (source, target)
    }

    #[tokio::test]
    async fn counts_mapped_missing_and_non_account_references() {
        let (source, target) = pools().await;
        sqlx::query("INSERT INTO user_accountz VALUES ('a', 'alice'), ('b', 'bob')")
            .execute(&source)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO media VALUES ('a', 'system'), ('b', 'a'), ('missing', 'alice'), (NULL, NULL)",
        )
        .execute(&source)
        .await
        .unwrap();
        let non_derived = Uuid::new_v4().to_string();
        sqlx::query("INSERT INTO identityz VALUES (?, '{\"grimoire_user_id\":\"a\"}')")
            .bind(non_derived)
            .execute(&target)
            .await
            .unwrap();
        let report = audit_from_pools(
            &source,
            &target,
            &[("media", "owner", AccountOnly), ("media", "actor", Mixed)],
        )
        .await
        .unwrap();
        assert_eq!(report.accounts, 2);
        assert_eq!(report.accounts_without_identity, 1);
        assert_eq!(report.non_derived_mappings, 1);
        assert_eq!(
            (
                report.references[0].mapped,
                report.references[0].account_without_identity,
                report.references[0].unmatched
            ),
            (1, 1, 1)
        );
        assert_eq!(
            (
                report.references[1].mapped,
                report.references[1].account_without_identity,
                report.references[1].unmatched
            ),
            (1, 0, 2)
        );
        assert_eq!(report.references[1].unmatched_equal_to_username, 1);
    }

    #[tokio::test]
    async fn duplicate_mappings_are_rejected() {
        let (source, target) = pools().await;
        sqlx::query("INSERT INTO identityz VALUES (?, '{\"grimoire_user_id\":\"a\"}'), (?, '{\"grimoire_user_id\":\"a\"}')")
            .bind(Uuid::new_v4().to_string()).bind(Uuid::new_v4().to_string())
            .execute(&target).await.unwrap();
        let result = audit_from_pools(&source, &target, &[]).await;
        assert!(result
            .unwrap_err()
            .to_string()
            .contains("duplicate identity mapping"));
    }
}
