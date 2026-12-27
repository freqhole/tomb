mod tags_migration;
mod version;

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
    sqlx::raw_sql(include_str!(
        "../../../../migrations/0012_friendz_peer_key.sql"
    ))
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
    crate::testing::conformance::friend::tombstone_keeps_the_id_and_bumps_rev(&store().await).await;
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
        // the immutable migration resolves lowercase ids only; the input parser also accepts uppercase.
        let expected = (transport == &transport.to_ascii_lowercase())
            .then(|| {
                peer_key_from_legacy_iroh_node_id(
                    &node_id,
                    &LegacyIrohMigrationFact::LegacyEd25519V1Verified,
                )
                .ok()
                .map(|key| key.canonical_text().unwrap())
            })
            .flatten();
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
    let result = sqlx::raw_sql(include_str!(
        "../../../../migrations/0012_friendz_peer_key.sql"
    ))
    .execute(&mut *transaction)
    .await;
    assert!(result.is_err());
    transaction.rollback().await.unwrap();

    type FriendRow = (
        String,
        String,
        String,
        Option<String>,
        Option<String>,
        i64,
        i64,
        i64,
        Option<i64>,
        i64,
        String,
        String,
    );
    let row: FriendRow =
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
