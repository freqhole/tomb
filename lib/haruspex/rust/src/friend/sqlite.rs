//! sqlite-backed `FriendStore`.

use async_trait::async_trait;
use sqlx::SqlitePool;

use super::store::ensure_supported;
use super::{FriendDirection, FriendEdge, FriendStatus, FriendStore, FRIEND_EDGE_V};
use crate::error::StoreError;
use crate::identity::foundation::IrohTransport;
use crate::identity::{IrohNodeId, PeerKey, PeerKeyStatus};
use crate::record::{Ext, Extra};
use crate::social::{valid_tag_list, ContactProfile};

pub struct SqliteFriendStore {
    pool: SqlitePool,
}

impl SqliteFriendStore {
    pub fn new(pool: SqlitePool) -> Self {
        Self { pool }
    }
}

#[derive(sqlx::FromRow)]
struct FriendRow {
    record_id: String,
    peer_key: Option<String>,
    peer_key_status: String,
    iroh_node_id: Option<String>,
    status: String,
    direction: String,
    alias: Option<String>,
    tags: String,
    card: Option<String>,
    last_seen_at: Option<i64>,
    created_at: i64,
    updated_at: i64,
    rev: i64,
    deleted_at: Option<i64>,
    v: i64,
    ext: String,
    extra: String,
}

macro_rules! columns {
    () => {
        "record_id, peer_key, peer_key_status, iroh_node_id, status, direction, alias, tags, card, last_seen_at, created_at, updated_at, rev, deleted_at, v, ext, extra"
    };
}

fn checked_version(record_id: &str, raw: i64) -> Result<u32, StoreError> {
    let version = u32::try_from(raw.max(0))
        .map_err(|_| StoreError::Conflict(format!("invalid friend record version: {raw}")))?;
    if raw < 0 {
        return Ok(FRIEND_EDGE_V);
    }
    ensure_supported(record_id, version)?;
    Ok(version)
}

impl TryFrom<FriendRow> for FriendEdge {
    type Error = StoreError;

    fn try_from(row: FriendRow) -> Result<Self, Self::Error> {
        let v = checked_version(&row.record_id, row.v)?;
        let peer_key = match row.peer_key.as_deref() {
            Some(text) => Some(PeerKey::parse(text).map_err(|error| {
                StoreError::Conflict(format!("invalid persisted peer key: {error}"))
            })?),
            None => None,
        };
        let peer_key_status = match row.peer_key_status.as_str() {
            "resolved" if peer_key.is_some() => PeerKeyStatus::Resolved,
            "unresolved" if peer_key.is_none() => PeerKeyStatus::Unresolved,
            "resolved" => {
                return Err(StoreError::Conflict(
                    "resolved peer key status has no peer key".to_string(),
                ));
            }
            "unresolved" => {
                return Err(StoreError::Conflict(
                    "unresolved peer key status has a peer key".to_string(),
                ));
            }
            value => {
                return Err(StoreError::Conflict(format!(
                    "invalid friend peer key status: {value}"
                )));
            }
        };
        let iroh_node_id = row.iroh_node_id.map(|node_id| IrohNodeId {
            transport: IrohTransport::Iroh,
            node_id,
        });
        let ext = serde_json::from_str::<Ext>(&row.ext).map_err(|error| {
            StoreError::Conflict(format!("invalid persisted friend ext: {error}"))
        })?;
        if ext.was_dropped() {
            return Err(StoreError::Conflict(
                "persisted friend ext was dropped by record validation".to_string(),
            ));
        }
        let extra = serde_json::from_str::<Extra>(&row.extra).map_err(|error| {
            StoreError::Conflict(format!("invalid persisted friend extra: {error}"))
        })?;
        if extra.was_dropped() {
            return Err(StoreError::Conflict(
                "persisted friend extra was dropped by record validation".to_string(),
            ));
        }
        let tags = serde_json::from_str::<Vec<String>>(&row.tags)
            .ok()
            .filter(|tags| valid_tag_list(tags))
            .ok_or_else(|| StoreError::Conflict("invalid persisted friend tags".to_string()))?;
        let card = row
            .card
            .as_deref()
            .map(serde_json::from_str::<ContactProfile>)
            .transpose()
            .map_err(|error| {
                StoreError::Conflict(format!("invalid persisted friend card: {error}"))
            })?;
        Ok(FriendEdge {
            record_id: row.record_id,
            peer_key,
            peer_key_status,
            iroh_node_id,
            status: FriendStatus::parse(&row.status).ok_or_else(|| {
                StoreError::Conflict(format!("invalid friend status: {}", row.status))
            })?,
            direction: FriendDirection::parse(&row.direction).ok_or_else(|| {
                StoreError::Conflict(format!("invalid friend direction: {}", row.direction))
            })?,
            alias: row.alias,
            tags,
            card,
            last_seen_at: row.last_seen_at,
            created_at: row.created_at,
            updated_at: row.updated_at,
            rev: u64::try_from(row.rev).unwrap_or(0),
            deleted_at: row.deleted_at,
            v,
            ext,
            extra,
        })
    }
}

#[async_trait]
impl FriendStore for SqliteFriendStore {
    async fn upsert_edge(&self, edge: FriendEdge) -> Result<FriendEdge, StoreError> {
        ensure_supported(&edge.record_id, edge.v)?;
        let status = edge.status.as_str();
        let direction = edge.direction.as_str();
        if !edge.ext.is_valid() {
            return Err(StoreError::Conflict(
                "friend ext was dropped or exceeds record limits".to_string(),
            ));
        }
        if edge.extra.was_dropped() {
            return Err(StoreError::Conflict(
                "friend extra was dropped by record validation".to_string(),
            ));
        }
        let peer_key = match &edge.peer_key {
            Some(peer_key) => Some(peer_key.canonical_text().map_err(|error| {
                StoreError::Conflict(format!("invalid friend peer key: {error}"))
            })?),
            None => None,
        };
        let peer_key_status = match edge.peer_key_status {
            PeerKeyStatus::Resolved => "resolved",
            PeerKeyStatus::Unresolved => "unresolved",
        };
        let iroh_node_id = edge
            .iroh_node_id
            .as_ref()
            .map(|node_id| node_id.node_id.as_str());
        let ext = serde_json::to_string(&edge.ext)
            .map_err(|error| StoreError::Conflict(format!("invalid friend ext: {error}")))?;
        let extra = serde_json::to_string(&edge.extra)
            .map_err(|error| StoreError::Conflict(format!("invalid friend extra: {error}")))?;
        if serde_json::from_str::<Extra>(&extra)
            .map(|extra| extra.was_dropped())
            .unwrap_or(true)
        {
            return Err(StoreError::Conflict(
                "friend extra exceeds record limits".to_string(),
            ));
        }

        let tags = if valid_tag_list(&edge.tags) {
            serde_json::to_string(&edge.tags)
                .map_err(|error| StoreError::Conflict(format!("invalid friend tags: {error}")))?
        } else {
            return Err(StoreError::Conflict("invalid friend tags".to_string()));
        };
        let card = edge
            .card
            .as_ref()
            .map(serde_json::to_string)
            .transpose()
            .map_err(|error| StoreError::Conflict(format!("invalid friend card: {error}")))?;

        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        if let Some(version) = sqlx::query_scalar("SELECT v FROM friendz WHERE record_id = ?1")
            .bind(&edge.record_id)
            .fetch_optional(&mut *tx)
            .await?
        {
            checked_version(&edge.record_id, version)?;
        }
        let row = sqlx::query_as::<_, FriendRow>(concat!(
            "INSERT INTO friendz (",
            columns!(),
            ") VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17) ",
            r#"
            ON CONFLICT(record_id) DO UPDATE SET
                peer_key = excluded.peer_key,
                peer_key_status = excluded.peer_key_status,
                iroh_node_id = excluded.iroh_node_id,
                status = excluded.status,
                direction = excluded.direction,
                alias = excluded.alias,
                tags = excluded.tags,
                card = excluded.card,
                last_seen_at = excluded.last_seen_at,
                updated_at = excluded.updated_at,
                rev = excluded.rev,
                deleted_at = excluded.deleted_at,
                v = excluded.v,
                ext = excluded.ext,
                extra = excluded.extra
            RETURNING "#,
            columns!()
        ))
        .bind(&edge.record_id)
        .bind(peer_key)
        .bind(peer_key_status)
        .bind(iroh_node_id)
        .bind(status)
        .bind(direction)
        .bind(&edge.alias)
        .bind(tags)
        .bind(card)
        .bind(edge.last_seen_at)
        .bind(edge.created_at)
        .bind(edge.updated_at)
        .bind(i64::try_from(edge.rev).unwrap_or(i64::MAX))
        .bind(edge.deleted_at)
        .bind(i64::from(edge.v))
        .bind(ext)
        .bind(extra)
        .fetch_one(&mut *tx)
        .await
        .map_err(friend_upsert_error)?;

        let edge = row.try_into()?;
        tx.commit().await?;
        Ok(edge)
    }

    async fn get_edge(&self, query: &str) -> Result<Option<FriendEdge>, StoreError> {
        let row: Option<FriendRow> = sqlx::query_as(concat!(
            "SELECT ",
            columns!(),
            r#"
            FROM friendz
            WHERE record_id = ?1 OR iroh_node_id = ?1
            ORDER BY CASE WHEN record_id = ?1 THEN 0 ELSE 1 END
            LIMIT 1
            "#
        ))
        .bind(query)
        .fetch_optional(&self.pool)
        .await?;

        row.map(TryInto::try_into).transpose()
    }

    async fn list_edges(
        &self,
        status: Option<FriendStatus>,
    ) -> Result<Vec<FriendEdge>, StoreError> {
        let rows: Vec<FriendRow> = match status {
            Some(status) => {
                let status = status.as_str();
                sqlx::query_as(concat!(
                    "SELECT ",
                    columns!(),
                    r#"
                    FROM friendz WHERE status = ?1
                    ORDER BY updated_at DESC
                    "#
                ))
                .bind(status)
                .fetch_all(&self.pool)
                .await?
            }
            None => {
                sqlx::query_as(concat!(
                    "SELECT ",
                    columns!(),
                    r#"
                    FROM friendz
                    ORDER BY updated_at DESC
                    "#
                ))
                .fetch_all(&self.pool)
                .await?
            }
        };

        rows.into_iter().map(TryInto::try_into).collect()
    }

    async fn remove_edge(&self, query: &str) -> Result<(), StoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let row: Option<(String, i64)> = sqlx::query_as(
            r#"
            SELECT record_id, v FROM friendz
            WHERE record_id = ?1 OR iroh_node_id = ?1
            ORDER BY CASE WHEN record_id = ?1 THEN 0 ELSE 1 END
            LIMIT 1
            "#,
        )
        .bind(query)
        .fetch_optional(&mut *tx)
        .await?;
        if let Some((id, version)) = row {
            checked_version(&id, version)?;
            sqlx::query("DELETE FROM friendz WHERE record_id = ?1")
                .bind(id)
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await?;
        Ok(())
    }
}

#[cfg(test)]
#[path = "sqlite_version_tests.rs"]
mod version_tests;

#[cfg(test)]
#[path = "tags_migration_tests.rs"]
mod tags_migration_tests;

fn friend_upsert_error(error: sqlx::Error) -> StoreError {
    if let Some(database_error) = error.as_database_error() {
        let code = database_error.code();
        if code.as_deref() == Some("2067")
            || database_error
                .message()
                .contains("UNIQUE constraint failed")
        {
            return StoreError::Conflict("friend key collision".to_string());
        }
    }
    StoreError::Database(error)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::identity::foundation::LegacyIrohMigrationFact;
    use crate::identity::peer_key_from_legacy_iroh_node_id;
    use crate::sqlite::test_pool;

    /// a friendz row as migration 0012 leaves it, before the tags migration drops the group name.
    #[derive(sqlx::FromRow)]
    struct Row0012 {
        record_id: String,
        peer_key: Option<String>,
        peer_key_status: String,
        iroh_node_id: Option<String>,
        status: String,
        direction: String,
        alias: Option<String>,
        group_name: Option<String>,
        created_at: i64,
        updated_at: i64,
        rev: i64,
        deleted_at: Option<i64>,
        v: i64,
        ext: String,
        extra: String,
    }

    async fn create_0010_friendz(pool: &SqlitePool) {
        sqlx::raw_sql(
            r#"
            CREATE TABLE friendz (
              node_id TEXT PRIMARY KEY,
              status TEXT NOT NULL,
              direction TEXT NOT NULL,
              alias TEXT,
              group_name TEXT,
              created_at INTEGER NOT NULL,
              updated_at INTEGER NOT NULL,
              rev INTEGER NOT NULL DEFAULT 0,
              deleted_at INTEGER,
              v INTEGER NOT NULL DEFAULT 1,
              ext TEXT NOT NULL DEFAULT '{}',
              extra TEXT NOT NULL DEFAULT '{}'
            );
            CREATE INDEX idx_friendz_status ON friendz(status);
            CREATE INDEX idx_friendz_updated_at ON friendz(updated_at);
            "#,
        )
        .execute(pool)
        .await
        .unwrap();
    }

    async fn execute_0012(pool: &SqlitePool) {
        let mut transaction = pool.begin().await.unwrap();
        sqlx::raw_sql(include_str!("../../migrations/0012_friendz_peer_key.sql"))
            .execute(&mut *transaction)
            .await
            .unwrap();
        transaction.commit().await.unwrap();
    }

    async fn store() -> SqliteFriendStore {
        SqliteFriendStore::new(test_pool().await)
    }

    #[tokio::test]
    async fn sqlite_store_conforms() {
        let store = store().await;
        crate::testing::conformance::friend::run_friend_store_suite(&store).await;
    }

    #[tokio::test]
    async fn upsert_then_get_round_trips() {
        crate::testing::conformance::friend::upsert_then_get_round_trips(&store().await).await;
    }

    #[tokio::test]
    async fn upsert_edge_updates_status_but_keeps_created_at() {
        crate::testing::conformance::friend::upsert_edge_updates_status_but_keeps_created_at(
            &store().await,
        )
        .await;
    }

    #[tokio::test]
    async fn get_edge_missing_returns_none() {
        crate::testing::conformance::friend::get_edge_missing_returns_none(&store().await).await;
    }

    #[tokio::test]
    async fn list_edges_filters_by_status() {
        crate::testing::conformance::friend::list_edges_filters_by_status(&store().await).await;
    }

    #[tokio::test]
    async fn remove_edge_deletes_it() {
        crate::testing::conformance::friend::remove_edge_deletes_it(&store().await).await;
    }

    #[tokio::test]
    async fn unknown_and_ext_data_survive_a_rewrite() {
        crate::testing::conformance::friend::unknown_and_ext_data_survive_a_rewrite(&store().await)
            .await;
    }

    #[tokio::test]
    async fn tombstone_keeps_the_id_and_bumps_rev() {
        crate::testing::conformance::friend::tombstone_keeps_the_id_and_bumps_rev(&store().await)
            .await;
    }

    #[tokio::test]
    async fn duplicate_peer_key_and_transport_are_conflicts() {
        let store = store().await;
        let key = PeerKey::parse(&format!("ed25519-v1:{}", "ab".repeat(32))).unwrap();
        let first = FriendEdge::new(
            "first",
            Some(key.clone()),
            Some(IrohNodeId {
                transport: IrohTransport::Iroh,
                node_id: "transport".to_string(),
            }),
            FriendStatus::Accepted,
            FriendDirection::Inbound,
            1,
        );
        store.upsert_edge(first.clone()).await.unwrap();

        let mut duplicate_key = first.clone();
        duplicate_key.record_id = "second".to_string();
        duplicate_key.iroh_node_id = None;
        assert!(matches!(
            store.upsert_edge(duplicate_key).await,
            Err(StoreError::Conflict(_))
        ));

        let mut duplicate_transport = first.clone();
        duplicate_transport.record_id = "second".to_string();
        duplicate_transport.peer_key = None;
        duplicate_transport.peer_key_status = PeerKeyStatus::Unresolved;
        assert!(matches!(
            store.upsert_edge(duplicate_transport).await,
            Err(StoreError::Conflict(_))
        ));
        assert_eq!(store.get_edge("first").await.unwrap(), Some(first));
    }

    #[tokio::test]
    async fn rejected_bag_upserts_leave_existing_rows_unchanged() {
        let store = store().await;
        let mut existing = FriendEdge::new(
            "bag-validation",
            None,
            None,
            FriendStatus::Accepted,
            FriendDirection::Outbound,
            1,
        );
        existing.ext.set("known", serde_json::json!({"value": 1}));
        existing
            .extra
            .insert("known", serde_json::json!({"value": 2}));
        store.upsert_edge(existing.clone()).await.unwrap();
        let baseline: (String, String) =
            sqlx::query_as("SELECT ext, extra FROM friendz WHERE record_id = ?1")
                .bind(&existing.record_id)
                .fetch_one(&store.pool)
                .await
                .unwrap();

        let oversized_json = format!(
            r#"{{"pad":"{}"}}"#,
            "x".repeat(crate::record::MAX_EXTRA_BYTES)
        );
        let dropped_ext: Ext = serde_json::from_str(&oversized_json).unwrap();
        let dropped_extra: Extra = serde_json::from_str(&oversized_json).unwrap();
        let mut oversized_ext = existing.ext.clone();
        oversized_ext.set(
            "pad",
            serde_json::Value::String("x".repeat(crate::record::MAX_EXTRA_BYTES)),
        );
        let mut oversized_extra = existing.extra.clone();
        oversized_extra.insert(
            "pad",
            serde_json::Value::String("x".repeat(crate::record::MAX_EXTRA_BYTES)),
        );

        let mut dropped_ext_edge = existing.clone();
        dropped_ext_edge.ext = dropped_ext;
        let mut dropped_extra_edge = existing.clone();
        dropped_extra_edge.extra = dropped_extra;
        let mut oversized_ext_edge = existing.clone();
        oversized_ext_edge.ext = oversized_ext;
        let mut oversized_extra_edge = existing.clone();
        oversized_extra_edge.extra = oversized_extra;

        for candidate in [
            dropped_ext_edge,
            dropped_extra_edge,
            oversized_ext_edge,
            oversized_extra_edge,
        ] {
            assert!(matches!(
                store.upsert_edge(candidate).await,
                Err(StoreError::Conflict(_))
            ));
            let persisted: (String, String) =
                sqlx::query_as("SELECT ext, extra FROM friendz WHERE record_id = ?1")
                    .bind(&existing.record_id)
                    .fetch_one(&store.pool)
                    .await
                    .unwrap();
            assert_eq!(persisted, baseline);
            assert_eq!(
                store.get_edge(&existing.record_id).await.unwrap(),
                Some(existing.clone())
            );
        }
    }

    #[tokio::test]
    async fn lookup_and_delete_prefer_record_id_before_exact_iroh_id() {
        let store = store().await;
        let mut record_match = FriendEdge::new(
            "collision",
            None,
            None,
            FriendStatus::Accepted,
            FriendDirection::Inbound,
            1,
        );
        record_match.tombstone(2);
        let transport_match = FriendEdge::new(
            "other-record",
            None,
            Some(IrohNodeId {
                transport: IrohTransport::Iroh,
                node_id: "collision".to_string(),
            }),
            FriendStatus::Blocked,
            FriendDirection::Outbound,
            3,
        );
        store.upsert_edge(record_match.clone()).await.unwrap();
        store.upsert_edge(transport_match.clone()).await.unwrap();

        assert_eq!(
            store.get_edge("collision").await.unwrap(),
            Some(record_match)
        );
        assert_eq!(store.get_edge("Collision").await.unwrap(), None);
        store.remove_edge("Collision").await.unwrap();
        assert_eq!(
            store.get_edge("other-record").await.unwrap(),
            Some(transport_match.clone())
        );
        store.remove_edge("collision").await.unwrap();
        assert_eq!(
            store.get_edge("collision").await.unwrap(),
            Some(transport_match)
        );
        store.remove_edge("collision").await.unwrap();
        assert_eq!(store.get_edge("other-record").await.unwrap(), None);
    }

    #[tokio::test]
    async fn persisted_values_are_validated_and_invalid_extensions_rejected() {
        let store = store().await;
        sqlx::query(
            r#"INSERT INTO friendz
               (record_id, peer_key, peer_key_status, status, direction, created_at, updated_at, rev, v, ext, extra)
               VALUES ('bad-key', 'bad', 'resolved', 'accepted', 'outbound', 1, 2, -1, -1, 'invalid', 'invalid')"#,
        )
        .execute(&store.pool)
        .await
        .unwrap();
        assert!(matches!(
            store.get_edge("bad-key").await,
            Err(StoreError::Conflict(_))
        ));

        sqlx::query("UPDATE friendz SET peer_key = NULL, peer_key_status = 'unresolved' WHERE record_id = 'bad-key'")
            .execute(&store.pool)
            .await
            .unwrap();
        assert!(matches!(
            store.get_edge("bad-key").await,
            Err(StoreError::Conflict(message))
                if message.starts_with("invalid persisted friend ext:")
        ));
        let raw: (String, String) =
            sqlx::query_as("SELECT ext, extra FROM friendz WHERE record_id = 'bad-key'")
                .fetch_one(&store.pool)
                .await
                .unwrap();
        assert_eq!(raw, ("invalid".to_string(), "invalid".to_string()));
        sqlx::query("UPDATE friendz SET ext = '{}' WHERE record_id = 'bad-key'")
            .execute(&store.pool)
            .await
            .unwrap();
        assert!(matches!(
            store.get_edge("bad-key").await,
            Err(StoreError::Conflict(message))
                if message.starts_with("invalid persisted friend extra:")
        ));
        sqlx::query("UPDATE friendz SET extra = '{}' WHERE record_id = 'bad-key'")
            .execute(&store.pool)
            .await
            .unwrap();
        let edge = store.get_edge("bad-key").await.unwrap().unwrap();
        assert_eq!(edge.rev, 0);
        assert_eq!(edge.v, FRIEND_EDGE_V);
        assert_eq!(edge.ext, Ext::default());
        assert_eq!(edge.extra, Extra::default());
    }

    #[tokio::test]
    async fn oversized_persisted_extensions_are_not_read_as_empty_edges() {
        let store = store().await;
        let oversized = format!(
            r#"{{"pad":"{}"}}"#,
            "x".repeat(crate::record::MAX_EXTRA_BYTES)
        );
        for (record_id, ext, extra) in [
            ("large-ext", oversized.as_str(), "{}"),
            ("large-extra", "{}", oversized.as_str()),
        ] {
            sqlx::query(
                r#"INSERT INTO friendz
                   (record_id, peer_key_status, status, direction, created_at, updated_at, ext, extra)
                   VALUES (?1, 'unresolved', 'accepted', 'outbound', 1, 2, ?2, ?3)"#,
            )
            .bind(record_id)
            .bind(ext)
            .bind(extra)
            .execute(&store.pool)
            .await
            .unwrap();

            assert!(matches!(
                store.get_edge(record_id).await,
                Err(StoreError::Conflict(_))
            ));
            let persisted: (String, String) =
                sqlx::query_as("SELECT ext, extra FROM friendz WHERE record_id = ?1")
                    .bind(record_id)
                    .fetch_one(&store.pool)
                    .await
                    .unwrap();
            assert_eq!(persisted, (ext.to_string(), extra.to_string()));
        }
    }

    #[tokio::test]
    async fn migration_matches_legacy_helper_and_preserves_every_field() {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        create_0010_friendz(&pool).await;
        let cases = [
            "0123456789abcdef".repeat(4),
            "0".repeat(64),
            "f".repeat(64),
            "A".repeat(64),
            String::new(),
            "g".repeat(64),
            "a".repeat(63),
            "a".repeat(65),
            "é".repeat(32),
            format!("{}\0{}", "a".repeat(31), "b".repeat(32)),
            format!("{}\0{}", "a".repeat(64), "b".repeat(3)),
            format!("\0{}", "a".repeat(63)),
        ];
        let statuses = ["accepted", "blocked", "pending", "allowed"];
        for (index, transport) in cases.iter().enumerate() {
            sqlx::query(
                r#"INSERT INTO friendz
                (node_id, status, direction, alias, group_name, created_at, updated_at, rev, deleted_at, v, ext, extra)
                VALUES (?1, ?2, 'outbound', 'old alias', 'old group', 11, 22, 3, 44, 7, '{"skein":{"v":1}}', '{"future":2}')"#,
            )
            .bind(transport)
            .bind(statuses[index % statuses.len()])
            .execute(&pool)
            .await
            .unwrap();
        }

        execute_0012(&pool).await;
        for (index, transport) in cases.iter().enumerate() {
            let record_id = format!("legacy:{}", hex::encode(transport.as_bytes()));
            let row: Row0012 = sqlx::query_as(
                r#"SELECT record_id, peer_key, peer_key_status, iroh_node_id, status, direction, alias, group_name, created_at, updated_at, rev, deleted_at, v, ext, extra
                   FROM friendz WHERE record_id = ?1"#,
            )
            .bind(&record_id)
            .fetch_one(&pool)
            .await
            .unwrap();
            assert_eq!(row.record_id, record_id);
            let node_id = IrohNodeId {
                transport: IrohTransport::Iroh,
                node_id: transport.clone(),
            };
            let expected = peer_key_from_legacy_iroh_node_id(
                &node_id,
                &LegacyIrohMigrationFact::LegacyEd25519V1Verified,
            )
            .ok()
            .map(|key| key.canonical_text().unwrap());
            assert_eq!(row.peer_key, expected, "transport: {transport:?}");
            assert_eq!(
                row.peer_key_status,
                if expected.is_some() {
                    "resolved"
                } else {
                    "unresolved"
                },
                "transport: {transport:?}"
            );
            assert_eq!(row.iroh_node_id.as_deref(), Some(transport.as_str()));
            assert_eq!(row.status, statuses[index % statuses.len()]);
            assert_eq!(row.direction, "outbound");
            assert_eq!(row.alias.as_deref(), Some("old alias"));
            assert_eq!(row.group_name.as_deref(), Some("old group"));
            assert_eq!((row.created_at, row.updated_at, row.rev), (11, 22, 3));
            assert_eq!((row.deleted_at, row.v), (Some(44), 7));
            assert_eq!(row.ext, r#"{"skein":{"v":1}}"#);
            assert_eq!(row.extra, r#"{"future":2}"#);
        }
        let snapshot_count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'friendz_legacy_0012'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(snapshot_count, 0);
    }

    #[tokio::test]
    async fn migration_failure_rolls_back_original_table_and_data() {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        create_0010_friendz(&pool).await;
        sqlx::query(
            r#"INSERT INTO friendz
            (node_id, status, direction, alias, group_name, created_at, updated_at, rev, deleted_at, v, ext, extra)
            VALUES ('old-node', 'accepted', 'outbound', 'alias', 'group', 11, 22, 3, 44, 7, '{"x":1}', '{"y":2}')"#,
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::raw_sql(
            "CREATE TABLE blocker (value TEXT); CREATE INDEX idx_friendz_peer_key ON blocker(value);",
        )
        .execute(&pool)
        .await
        .unwrap();

        let mut transaction = pool.begin().await.unwrap();
        let result = sqlx::raw_sql(include_str!("../../migrations/0012_friendz_peer_key.sql"))
            .execute(&mut *transaction)
            .await;
        assert!(result.is_err());
        transaction.rollback().await.unwrap();

        let row: (String, String, String, Option<String>, Option<String>, i64, i64, i64, Option<i64>, i64, String, String) =
            sqlx::query_as("SELECT node_id, status, direction, alias, group_name, created_at, updated_at, rev, deleted_at, v, ext, extra FROM friendz")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(
            row,
            (
                "old-node".into(),
                "accepted".into(),
                "outbound".into(),
                Some("alias".into()),
                Some("group".into()),
                11,
                22,
                3,
                Some(44),
                7,
                r#"{"x":1}"#.into(),
                r#"{"y":2}"#.into()
            )
        );
        let indexes: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name IN ('idx_friendz_status', 'idx_friendz_updated_at')",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(indexes, 2);
        let snapshot_count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'friendz_legacy_0012'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(snapshot_count, 0);
    }

    #[tokio::test]
    async fn repeated_migrate_does_not_promote_new_unresolved_rows() {
        let pool = test_pool().await;
        let store = SqliteFriendStore::new(pool.clone());
        let transport = "ab".repeat(32);
        let edge = FriendEdge::new(
            "future-record",
            None,
            Some(IrohNodeId {
                transport: IrohTransport::Iroh,
                node_id: transport,
            }),
            FriendStatus::Pending,
            FriendDirection::Inbound,
            1,
        );
        store.upsert_edge(edge.clone()).await.unwrap();
        crate::sqlite::migrate(&pool).await.unwrap();
        assert_eq!(store.get_edge("future-record").await.unwrap(), Some(edge));
    }
}
