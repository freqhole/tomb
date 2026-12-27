use super::*;
use crate::sqlite::test_pool;

pub(super) async fn store() -> SqliteIdentityStore {
    SqliteIdentityStore::new(test_pool().await)
}

pub(super) fn new_identity(username: Option<&str>) -> Identity {
    Identity {
        id: Uuid::new_v4(),
        username: username.map(str::to_string),
        created_at: 1_700_000_000,
        metadata: None,
        deleted_at: None,
    }
}

#[tokio::test]
async fn metadata_lookup_is_identity_scoped_and_fails_closed_on_duplicates() {
    let store = store().await;
    let mut alice = new_identity(None);
    alice.metadata = Some(serde_json::json!({"peer_key": "alice"}));
    store
        .compare_and_set_with_unique_metadata(None, alice.clone(), "peer_key")
        .await
        .unwrap();
    assert_eq!(
        store
            .find_by_metadata_text("peer_key", "alice")
            .await
            .unwrap(),
        Some(alice.clone())
    );
    assert!(store
        .find_by_metadata_text("peer_key", "missing")
        .await
        .unwrap()
        .is_none());
    let mut duplicate = new_identity(None);
    duplicate.metadata = alice.metadata;
    store.upsert_identity(duplicate).await.unwrap();
    assert!(matches!(
        store.find_by_metadata_text("peer_key", "alice").await,
        Err(StoreError::Conflict(_))
    ));
}

#[tokio::test]
async fn hard_delete_cleans_only_identity_auth_state() {
    let pool = test_pool().await;
    let store = SqliteIdentityStore::new(pool.clone());
    let alice = new_identity(Some("alice"));
    let bob = new_identity(Some("bob"));
    store.upsert_identity(alice.clone()).await.unwrap();
    store.upsert_identity(bob.clone()).await.unwrap();

    for (id, kind, subject) in [
        ("alice", "identity", alice.id),
        ("bob", "identity", bob.id),
        ("group", "group", alice.id),
    ] {
        sqlx::query("INSERT INTO role_grantz (id, subject_kind, subject_id, role, resource_kind, resource_id, granted_by, granted_at) VALUES (?1, ?2, ?3, 'admin', 'instance', 'main', 'root', 1)")
            .bind(id).bind(kind).bind(subject.to_string()).execute(&pool).await.unwrap();
    }
    for (nonce, identity_id) in [
        ("alice", Some(alice.id.to_string())),
        ("bob", Some(bob.id.to_string())),
        ("unbound", None),
    ] {
        sqlx::query("INSERT INTO webauthn_challengez (nonce, kind, challenge_json, identity_id, created_at, expires_at) VALUES (?1, 'registration', '{}', ?2, 1, 200)")
            .bind(nonce).bind(identity_id).execute(&pool).await.unwrap();
    }
    for (nonce, identity_id) in [("alice", alice.id), ("bob", bob.id)] {
        let pending = serde_json::json!({"credential": {"identity_id": identity_id}});
        sqlx::query("INSERT INTO registration_completionz (nonce, pending_json, expires_at) VALUES (?1, ?2, 200)")
            .bind(nonce).bind(pending.to_string()).execute(&pool).await.unwrap();
    }

    store.hard_delete_identity(alice.id).await.unwrap();
    assert!(store.get_identity(alice.id).await.unwrap().is_none());
    assert!(store.get_identity(bob.id).await.unwrap().is_some());
    for (query, expected) in [
        (
            "SELECT id FROM role_grantz ORDER BY id",
            vec!["bob", "group"],
        ),
        (
            "SELECT nonce FROM webauthn_challengez ORDER BY nonce",
            vec!["bob", "unbound"],
        ),
        (
            "SELECT nonce FROM registration_completionz ORDER BY nonce",
            vec!["bob"],
        ),
    ] {
        let rows: Vec<String> = sqlx::query_scalar(query).fetch_all(&pool).await.unwrap();
        assert_eq!(rows, expected);
    }

    store.upsert_identity(alice.clone()).await.unwrap();
    let inherited: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM role_grantz WHERE subject_kind = 'identity' AND subject_id = ?1",
    )
    .bind(alice.id.to_string())
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(inherited, 0);
}

#[tokio::test]
async fn hard_delete_rolls_back_auth_cleanup_on_failure() {
    let pool = test_pool().await;
    let store = SqliteIdentityStore::new(pool.clone());
    let alice = new_identity(Some("alice"));
    store.upsert_identity(alice.clone()).await.unwrap();
    sqlx::query("INSERT INTO role_grantz (id, subject_kind, subject_id, role, resource_kind, resource_id, granted_by, granted_at) VALUES ('alice', 'identity', ?1, 'admin', 'instance', 'main', 'root', 1)")
        .bind(alice.id.to_string()).execute(&pool).await.unwrap();
    sqlx::query("INSERT INTO webauthn_challengez (nonce, kind, challenge_json, identity_id, created_at, expires_at) VALUES ('alice', 'registration', '{}', ?1, 1, 200)")
        .bind(alice.id.to_string()).execute(&pool).await.unwrap();
    let pending = serde_json::json!({"credential": {"identity_id": alice.id}});
    sqlx::query("INSERT INTO registration_completionz (nonce, pending_json, expires_at) VALUES ('alice', ?1, 200)")
        .bind(pending.to_string()).execute(&pool).await.unwrap();
    sqlx::query("CREATE TRIGGER reject_identity_delete BEFORE DELETE ON identityz BEGIN SELECT RAISE(ABORT, 'rejected'); END")
        .execute(&pool).await.unwrap();

    assert!(store.hard_delete_identity(alice.id).await.is_err());
    assert!(store.get_identity(alice.id).await.unwrap().is_some());
    let counts: (i64, i64, i64) = sqlx::query_as(
        "SELECT (SELECT COUNT(*) FROM role_grantz), (SELECT COUNT(*) FROM webauthn_challengez), (SELECT COUNT(*) FROM registration_completionz)",
    ).fetch_one(&pool).await.unwrap();
    assert_eq!(counts, (1, 1, 1));
}

#[tokio::test]
async fn upsert_then_get_identity_round_trips() {
    let store = store().await;
    let identity = new_identity(Some("alice"));
    store.upsert_identity(identity.clone()).await.unwrap();

    let fetched = store.get_identity(identity.id).await.unwrap().unwrap();
    assert_eq!(fetched, identity);
}

#[tokio::test]
async fn upsert_identity_is_idempotent() {
    let store = store().await;
    let mut identity = new_identity(Some("alice"));
    store.upsert_identity(identity.clone()).await.unwrap();

    identity.username = Some("alice2".to_string());
    store.upsert_identity(identity.clone()).await.unwrap();

    let fetched = store.get_identity(identity.id).await.unwrap().unwrap();
    assert_eq!(fetched.username.as_deref(), Some("alice2"));
}

#[tokio::test]
async fn compare_and_set_rejects_stale_or_mismatched_identity_updates() {
    let store = store().await;
    let identity = new_identity(Some("alice"));
    assert!(store
        .compare_and_set_identity(None, identity.clone())
        .await
        .unwrap());
    assert!(!store
        .compare_and_set_identity(None, identity.clone())
        .await
        .unwrap());

    let mut updated = identity.clone();
    updated.metadata = Some(serde_json::json!({"retained": true}));
    store.upsert_identity(updated.clone()).await.unwrap();
    let mut stale_change = identity.clone();
    stale_change.username = Some("new-name".into());
    assert!(!store
        .compare_and_set_identity(Some(&identity), stale_change)
        .await
        .unwrap());
    assert_eq!(
        store.get_identity(identity.id).await.unwrap(),
        Some(updated.clone())
    );

    let mut wrong_time = updated.clone();
    wrong_time.created_at += 1;
    assert!(store
        .compare_and_set_identity(Some(&updated), wrong_time)
        .await
        .is_err());
    let mut wrong_id = updated.clone();
    wrong_id.id = Uuid::new_v4();
    assert!(store
        .compare_and_set_identity(Some(&updated), wrong_id)
        .await
        .is_err());
    let mut desired = updated.clone();
    desired.username = Some("new-name".into());
    assert!(store
        .compare_and_set_identity(Some(&updated), desired.clone())
        .await
        .unwrap());
    assert_eq!(
        store.get_identity(identity.id).await.unwrap(),
        Some(desired)
    );
}

#[tokio::test]
async fn unique_metadata_check_rejects_other_and_deleted_identities() {
    let store = store().await;
    let mut existing = new_identity(None);
    existing.metadata = Some(serde_json::json!({"account": "a", "other": true}));
    existing.deleted_at = Some(10);
    store.upsert_identity(existing.clone()).await.unwrap();

    let mut desired = new_identity(Some("alice"));
    desired.metadata = Some(serde_json::json!({"account": "a"}));
    assert!(matches!(
        store
            .compare_and_set_with_unique_metadata(None, desired.clone(), "account")
            .await,
        Err(StoreError::Conflict(_))
    ));
    assert!(store.get_identity(desired.id).await.unwrap().is_none());
    assert_eq!(
        store.get_identity(existing.id).await.unwrap(),
        Some(existing)
    );

    desired.metadata = Some(serde_json::json!({"account": "b"}));
    assert!(store
        .compare_and_set_with_unique_metadata(None, desired.clone(), "account")
        .await
        .unwrap());
    assert!(!store
        .compare_and_set_with_unique_metadata(None, desired.clone(), "account")
        .await
        .unwrap());
    let mut invalid = desired.clone();
    invalid.metadata = Some(serde_json::json!({"account": 42}));
    assert!(matches!(
        store
            .compare_and_set_with_unique_metadata(Some(&desired), invalid, "account")
            .await,
        Err(StoreError::Conflict(_))
    ));
}

#[tokio::test]
async fn unique_metadata_check_serializes_competing_creations() {
    let directory = tempfile::tempdir().unwrap();
    let pool = crate::sqlite::open(directory.path()).await.unwrap();
    let first = SqliteIdentityStore::new(pool.clone());
    let second = SqliteIdentityStore::new(pool);
    let mut alice = new_identity(None);
    alice.metadata = Some(serde_json::json!({"account": "same"}));
    let mut bob = new_identity(None);
    bob.metadata = alice.metadata.clone();
    let (a, b) = tokio::join!(
        first.compare_and_set_with_unique_metadata(None, alice.clone(), "account"),
        second.compare_and_set_with_unique_metadata(None, bob.clone(), "account"),
    );
    assert!(matches!(
        (&a, &b),
        (Ok(true), Err(StoreError::Conflict(_))) | (Err(StoreError::Conflict(_)), Ok(true))
    ));
    assert_ne!(
        first.get_identity(alice.id).await.unwrap().is_some(),
        first.get_identity(bob.id).await.unwrap().is_some()
    );
}

#[tokio::test]
async fn compare_and_set_waits_for_a_writer_and_detects_its_change() {
    let directory = tempfile::tempdir().unwrap();
    let pool = crate::sqlite::open(directory.path()).await.unwrap();
    let store = SqliteIdentityStore::new(pool.clone());
    let original = new_identity(Some("alice"));
    store.upsert_identity(original.clone()).await.unwrap();
    let mut writer = pool.begin_with("BEGIN IMMEDIATE").await.unwrap();
    sqlx::query("UPDATE identityz SET metadata = ?1 WHERE id = ?2")
        .bind(r#"{"new":true}"#)
        .bind(original.id.to_string())
        .execute(&mut *writer)
        .await
        .unwrap();
    let worker = SqliteIdentityStore::new(pool);
    let expected = original.clone();
    let mut desired = original.clone();
    desired.username = Some("new-name".into());
    let (started, ready) = tokio::sync::oneshot::channel();
    let task = tokio::spawn(async move {
        started.send(()).unwrap();
        worker
            .compare_and_set_identity(Some(&expected), desired)
            .await
    });
    ready.await.unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    writer.commit().await.unwrap();
    assert!(
        !tokio::time::timeout(std::time::Duration::from_secs(5), task)
            .await
            .expect("identity update should finish after the writer commits")
            .unwrap()
            .unwrap()
    );
    let current = store.get_identity(original.id).await.unwrap().unwrap();
    assert_eq!(current.username, original.username);
    assert_eq!(current.metadata, Some(serde_json::json!({"new": true})));
}

#[tokio::test]
async fn get_identity_missing_returns_none() {
    let store = store().await;
    assert!(store.get_identity(Uuid::new_v4()).await.unwrap().is_none());
}

#[tokio::test]
async fn usernames_for_batches_lookups() {
    let store = store().await;
    let a = new_identity(Some("alice"));
    let b = new_identity(None);
    store.upsert_identity(a.clone()).await.unwrap();
    store.upsert_identity(b.clone()).await.unwrap();

    let result = store.usernames_for(&[a.id, b.id]).await.unwrap();
    assert_eq!(result.get(&a.id).unwrap().as_deref(), Some("alice"));
    assert_eq!(result.get(&b.id).unwrap(), &None);
}

#[tokio::test]
async fn usernames_for_empty_slice_returns_empty_map() {
    let store = store().await;
    assert!(store.usernames_for(&[]).await.unwrap().is_empty());
}

#[tokio::test]
async fn add_device_then_resolve_round_trips() {
    let store = store().await;
    let identity = new_identity(Some("alice"));
    store.upsert_identity(identity.clone()).await.unwrap();

    let device = DeviceNode {
        identity_id: identity.id,
        node_id: "node-a".to_string(),
        instance_name: Some("laptop".to_string()),
        created_at: 1_700_000_000,
        last_seen_at: 1_700_000_001,
        deleted_at: None,
    };
    store.add_device(device.clone()).await.unwrap();

    let resolved = store.resolve_device("node-a").await.unwrap().unwrap();
    assert_eq!(resolved, device);
}

#[tokio::test]
async fn touch_device_updates_last_seen() {
    let store = store().await;
    let a = new_identity(None);
    store.upsert_identity(a.clone()).await.unwrap();
    store
        .add_device(DeviceNode {
            identity_id: a.id,
            node_id: "node-a".to_string(),
            instance_name: None,
            created_at: 1,
            last_seen_at: 1,
            deleted_at: None,
        })
        .await
        .unwrap();

    store.touch_device("node-a", 42).await.unwrap();
    let device = store.resolve_device("node-a").await.unwrap().unwrap();
    assert_eq!(device.last_seen_at, 42);
}

#[tokio::test]
async fn devices_for_identity_lists_all_devices() {
    let store = store().await;
    let a = new_identity(None);
    store.upsert_identity(a.clone()).await.unwrap();
    for node_id in ["node-a", "node-b"] {
        store
            .add_device(DeviceNode {
                identity_id: a.id,
                node_id: node_id.to_string(),
                instance_name: None,
                created_at: 1,
                last_seen_at: 1,
                deleted_at: None,
            })
            .await
            .unwrap();
    }

    let devices = store.devices_for_identity(a.id).await.unwrap();
    assert_eq!(devices.len(), 2);
}

#[tokio::test]
async fn identities_for_batches_node_id_lookups() {
    let store = store().await;
    let a = new_identity(Some("alice"));
    store.upsert_identity(a.clone()).await.unwrap();
    store
        .add_device(DeviceNode {
            identity_id: a.id,
            node_id: "node-a".to_string(),
            instance_name: None,
            created_at: 1,
            last_seen_at: 1,
            deleted_at: None,
        })
        .await
        .unwrap();

    let result = store
        .identities_for(&["node-a".to_string(), "node-missing".to_string()])
        .await
        .unwrap();
    assert_eq!(result.len(), 1);
    assert_eq!(result.get("node-a").unwrap().id, a.id);
}

#[tokio::test]
async fn set_api_key_then_find_by_api_key_round_trips() {
    let store = store().await;
    let a = new_identity(Some("alice"));
    store.upsert_identity(a.clone()).await.unwrap();

    store
        .set_api_key(a.id, Some("secret-key".to_string()))
        .await
        .unwrap();

    let found = store.find_by_api_key("secret-key").await.unwrap().unwrap();
    assert_eq!(found.id, a.id);
}

#[tokio::test]
async fn find_by_api_key_missing_returns_none() {
    let store = store().await;
    assert!(store.find_by_api_key("nope").await.unwrap().is_none());
}

#[tokio::test]
async fn set_api_key_replaces_a_prior_key_for_the_same_identity() {
    let store = store().await;
    let a = new_identity(None);
    store.upsert_identity(a.clone()).await.unwrap();

    store
        .set_api_key(a.id, Some("first-key".to_string()))
        .await
        .unwrap();
    store
        .set_api_key(a.id, Some("second-key".to_string()))
        .await
        .unwrap();

    assert!(store.find_by_api_key("first-key").await.unwrap().is_none());
    let found = store.find_by_api_key("second-key").await.unwrap().unwrap();
    assert_eq!(found.id, a.id);
}

#[tokio::test]
async fn set_api_key_none_revokes_it() {
    let store = store().await;
    let a = new_identity(None);
    store.upsert_identity(a.clone()).await.unwrap();
    store
        .set_api_key(a.id, Some("secret-key".to_string()))
        .await
        .unwrap();

    store.set_api_key(a.id, None).await.unwrap();

    assert!(store.find_by_api_key("secret-key").await.unwrap().is_none());
}

#[tokio::test]
async fn set_api_key_rejects_a_key_already_issued_elsewhere() {
    let store = store().await;
    let a = new_identity(None);
    let b = new_identity(None);
    store.upsert_identity(a.clone()).await.unwrap();
    store.upsert_identity(b.clone()).await.unwrap();

    store
        .set_api_key(a.id, Some("shared-key".to_string()))
        .await
        .unwrap();

    let err = store
        .set_api_key(b.id, Some("shared-key".to_string()))
        .await
        .unwrap_err();
    assert!(matches!(err, StoreError::Conflict(_)));
}
