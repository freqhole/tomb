//! migration 0016: a group name becomes one tag, and the friend edge json in the social store
//! gets the new fields.

use serde_json::{json, Value};
use sqlx::SqlitePool;

use super::super::{FriendEdge, FriendStore, SqliteFriendStore};

async fn pool_before_0016() -> SqlitePool {
    let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
    sqlx::raw_sql(
        r#"
        CREATE TABLE friendz (
          record_id TEXT PRIMARY KEY,
          peer_key TEXT,
          peer_key_status TEXT NOT NULL,
          iroh_node_id TEXT,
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
        "#,
    )
    .execute(&pool)
    .await
    .unwrap();
    sqlx::raw_sql(include_str!(
        "../../../../migrations/0014_social_records.sql"
    ))
    .execute(&pool)
    .await
    .unwrap();
    pool
}

async fn run_0016(pool: &SqlitePool) {
    let mut transaction = pool.begin().await.unwrap();
    sqlx::raw_sql(include_str!(
        "../../../../migrations/0016_friend_tags_and_contact.sql"
    ))
    .execute(&mut *transaction)
    .await
    .unwrap();
    transaction.commit().await.unwrap();
}

async fn insert_friend(pool: &SqlitePool, id: &str, group_name: Option<&str>) {
    sqlx::query(
        r#"INSERT INTO friendz
           (record_id, peer_key_status, status, direction, alias, group_name, created_at, updated_at, rev, v)
           VALUES (?1, 'unresolved', 'accepted', 'outbound', 'old alias', ?2, 11, 22, 3, 1)"#,
    )
    .bind(id)
    .bind(group_name)
    .execute(pool)
    .await
    .unwrap();
}

async fn insert_social_edge(pool: &SqlitePool, kind: &str, id: &str, record: Value) {
    sqlx::query(
        r#"INSERT INTO social_records
           (owner_peer_key, record_kind, record_id, rev, updated_at, v, record_json)
           VALUES ('owner', ?1, ?2, 3, 22, 1, ?3)"#,
    )
    .bind(kind)
    .bind(id)
    .bind(record.to_string())
    .execute(pool)
    .await
    .unwrap();
}

fn social_edge(id: &str, group_name: Value) -> Value {
    json!({
        "id": id, "rev": 3, "updated_at": 22, "deleted_at": null, "v": 1,
        "peer_key": null, "peer_key_status": "unresolved", "iroh_node_id": null,
        "status": "accepted", "direction": "outbound", "alias": "old alias",
        "group_name": group_name, "created_at": 11, "future_field": {"kept": true}
    })
}

async fn social_json(pool: &SqlitePool, id: &str) -> Value {
    let text: String =
        sqlx::query_scalar("SELECT record_json FROM social_records WHERE record_id = ?1")
            .bind(id)
            .fetch_one(pool)
            .await
            .unwrap();
    serde_json::from_str(&text).unwrap()
}

#[tokio::test]
async fn group_names_become_one_normalized_tag() {
    let pool = pool_before_0016().await;
    let long_with_space = format!("{} {}", "a".repeat(31), "b".repeat(5));
    let cases: [(&str, Option<String>, Vec<String>); 9] = [
        ("plain", Some("old group".into()), vec!["old group".into()]),
        ("padded", Some("  padded\t".into()), vec!["padded".into()]),
        ("long", Some("x".repeat(40)), vec!["x".repeat(32)]),
        ("wide", Some("é".repeat(40)), vec!["é".repeat(32)]),
        ("cut-space", Some(long_with_space), vec!["a".repeat(31)]),
        ("blank", Some("   ".into()), vec![]),
        ("empty", Some(String::new()), vec![]),
        ("control", Some("a\u{1}b".into()), vec![]),
        ("none", None, vec![]),
    ];
    for (id, group_name, _) in &cases {
        insert_friend(&pool, id, group_name.as_deref()).await;
    }

    run_0016(&pool).await;

    let store = SqliteFriendStore::new(pool.clone());
    for (id, _, expected) in &cases {
        let edge = store.get_edge(id).await.unwrap().unwrap();
        assert_eq!(&edge.tags, expected, "{id}");
        assert_eq!(edge.card, None, "{id}");
        assert_eq!(edge.last_seen_at, None, "{id}");
        assert_eq!(edge.alias.as_deref(), Some("old alias"), "{id}");
        assert_eq!((edge.created_at, edge.updated_at, edge.rev), (11, 22, 3));
    }
    assert!(sqlx::query("SELECT group_name FROM friendz")
        .fetch_all(&pool)
        .await
        .is_err());
}

#[tokio::test]
async fn stored_social_edges_are_rewritten_and_other_records_left_alone() {
    let pool = pool_before_0016().await;
    insert_social_edge(
        &pool,
        "friend_edge",
        "named",
        social_edge("named", json!("  pals ")),
    )
    .await;
    insert_social_edge(
        &pool,
        "friend_edge",
        "unnamed",
        social_edge("unnamed", Value::Null),
    )
    .await;
    insert_social_edge(&pool, "friend_edge", "odd", social_edge("odd", json!(7))).await;
    let mut migrated = social_edge("migrated", Value::Null);
    migrated.as_object_mut().unwrap().remove("group_name");
    migrated["tags"] = json!(["kept"]);
    migrated["card"] = Value::Null;
    migrated["last_seen_at"] = json!(5);
    insert_social_edge(&pool, "friend_edge", "migrated", migrated.clone()).await;
    let other = social_edge("other", json!("not an edge"));
    insert_social_edge(&pool, "pending_request", "other", other.clone()).await;

    run_0016(&pool).await;

    let named = social_json(&pool, "named").await;
    assert_eq!(named["tags"], json!(["pals"]));
    assert_eq!(named["card"], Value::Null);
    assert_eq!(named["last_seen_at"], Value::Null);
    assert!(named.get("group_name").is_none());
    assert_eq!(named["future_field"], json!({"kept": true}));
    assert_eq!(named["alias"], "old alias");
    let edge: FriendEdge = serde_json::from_value(named).unwrap();
    assert_eq!(edge.tags, ["pals"]);

    for id in ["unnamed", "odd"] {
        let record = social_json(&pool, id).await;
        assert_eq!(record["tags"], json!([]), "{id}");
        assert!(record.get("group_name").is_none(), "{id}");
        serde_json::from_value::<FriendEdge>(record).unwrap();
    }
    assert_eq!(social_json(&pool, "migrated").await, migrated);
    assert_eq!(social_json(&pool, "other").await, other);
}
