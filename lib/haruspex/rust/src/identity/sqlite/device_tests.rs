use super::super::DeviceManagementStore;
use super::tests::{new_identity, store};
use super::*;

#[tokio::test]
async fn scoped_device_lifecycle_keeps_ownership_and_metadata() {
    let store = store().await;
    let owner = new_identity(Some("owner"));
    let other = new_identity(Some("other"));
    store.upsert_identity(owner.clone()).await.unwrap();
    store.upsert_identity(other.clone()).await.unwrap();
    for (identity_id, node_id) in [
        (owner.id, "first"),
        (owner.id, "second"),
        (other.id, "other"),
    ] {
        store
            .add_device(DeviceNode {
                identity_id,
                node_id: node_id.into(),
                instance_name: Some("laptop".into()),
                created_at: 10,
                last_seen_at: 20,
                deleted_at: None,
            })
            .await
            .unwrap();
    }

    store
        .remove_owned_device(other.id, "first", 30)
        .await
        .unwrap();
    store.restore_owned_device(other.id, "first").await.unwrap();
    store
        .hard_delete_owned_device(other.id, "first")
        .await
        .unwrap();
    assert_eq!(
        store
            .resolve_device("first")
            .await
            .unwrap()
            .unwrap()
            .deleted_at,
        None
    );

    store
        .remove_owned_device(owner.id, "first", 30)
        .await
        .unwrap();
    store.restore_owned_device(other.id, "first").await.unwrap();
    store.touch_active_device("first", 40).await.unwrap();
    let removed = store.resolve_device("first").await.unwrap().unwrap();
    assert_eq!(removed.deleted_at, Some(30));
    assert_eq!(removed.last_seen_at, 20);
    store.restore_owned_device(owner.id, "first").await.unwrap();
    let restored = store.resolve_device("first").await.unwrap().unwrap();
    assert_eq!(restored.deleted_at, None);
    assert_eq!(restored.created_at, 10);
    assert_eq!(restored.last_seen_at, 20);
    assert_eq!(restored.instance_name.as_deref(), Some("laptop"));
    store.touch_active_device("second", 45).await.unwrap();
    assert_eq!(
        store
            .resolve_device("second")
            .await
            .unwrap()
            .unwrap()
            .last_seen_at,
        45
    );

    store
        .hard_delete_owned_device(owner.id, "first")
        .await
        .unwrap();
    assert!(store.resolve_device("first").await.unwrap().is_none());
    assert_eq!(store.hard_delete_device_by_node("second").await.unwrap(), 1);
    assert_eq!(store.hard_delete_device_by_node("second").await.unwrap(), 0);
}

#[tokio::test]
async fn scoped_mutations_do_not_change_a_concurrently_reassigned_device() {
    let directory = tempfile::tempdir().unwrap();
    let pool = crate::sqlite::open(directory.path()).await.unwrap();
    let store = SqliteIdentityStore::new(pool.clone());
    let owner = new_identity(Some("owner"));
    let other = new_identity(Some("other"));
    store.upsert_identity(owner.clone()).await.unwrap();
    store.upsert_identity(other.clone()).await.unwrap();

    for action in ["remove", "restore", "delete"] {
        store
            .add_device(DeviceNode {
                identity_id: owner.id,
                node_id: action.into(),
                instance_name: None,
                created_at: 1,
                last_seen_at: 1,
                deleted_at: None,
            })
            .await
            .unwrap();
        if action == "restore" {
            store
                .remove_owned_device(owner.id, action, 10)
                .await
                .unwrap();
        }

        let mut writer = pool.begin_with("BEGIN IMMEDIATE").await.unwrap();
        sqlx::query("UPDATE device_nodez SET identity_id = ?1 WHERE node_id = ?2")
            .bind(other.id.to_string())
            .bind(action)
            .execute(&mut *writer)
            .await
            .unwrap();
        let worker = SqliteIdentityStore::new(pool.clone());
        let owner_id = owner.id;
        let (started, ready) = tokio::sync::oneshot::channel();
        let task = tokio::spawn(async move {
            started.send(()).unwrap();
            match action {
                "remove" => worker.remove_owned_device(owner_id, action, 20).await,
                "restore" => worker.restore_owned_device(owner_id, action).await,
                "delete" => worker.hard_delete_owned_device(owner_id, action).await,
                _ => unreachable!(),
            }
        });
        ready.await.unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        writer.commit().await.unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(5), task)
            .await
            .expect("scoped mutation should finish after reassignment")
            .unwrap()
            .unwrap();

        let device = store.resolve_device(action).await.unwrap().unwrap();
        assert_eq!(device.identity_id, other.id);
        assert_eq!(
            device.deleted_at,
            if action == "restore" { Some(10) } else { None }
        );
    }
}

#[tokio::test]
async fn add_device_waits_for_another_writer() {
    let directory = tempfile::tempdir().unwrap();
    let pool = crate::sqlite::open(directory.path()).await.unwrap();
    let store = SqliteIdentityStore::new(pool.clone());
    let identity = new_identity(Some("alice"));
    store.upsert_identity(identity.clone()).await.unwrap();
    let mut writer = pool.begin_with("BEGIN IMMEDIATE").await.unwrap();
    sqlx::query("UPDATE identityz SET metadata = ?1 WHERE id = ?2")
        .bind(r#"{"updated":true}"#)
        .bind(identity.id.to_string())
        .execute(&mut *writer)
        .await
        .unwrap();

    let (started, ready) = tokio::sync::oneshot::channel();
    let node = DeviceNode {
        identity_id: identity.id,
        node_id: "node-wait".to_string(),
        instance_name: None,
        created_at: 1,
        last_seen_at: 1,
        deleted_at: None,
    };
    let task = tokio::spawn(async move {
        started.send(()).unwrap();
        store.add_device(node).await
    });
    ready.await.unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    writer.commit().await.unwrap();

    let result = tokio::time::timeout(std::time::Duration::from_secs(5), task)
        .await
        .expect("device link should finish after the writer commits")
        .unwrap();
    assert!(result.is_ok(), "{result:?}");
}

#[tokio::test]
async fn add_device_rejects_reregistration_to_a_different_identity() {
    let store = store().await;
    let a = new_identity(Some("alice"));
    let b = new_identity(Some("bob"));
    store.upsert_identity(a.clone()).await.unwrap();
    store.upsert_identity(b.clone()).await.unwrap();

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

    let err = store
        .add_device(DeviceNode {
            identity_id: b.id,
            node_id: "node-a".to_string(),
            instance_name: None,
            created_at: 2,
            last_seen_at: 2,
            deleted_at: None,
        })
        .await
        .unwrap_err();
    assert!(matches!(err, StoreError::Conflict(_)));
}

#[tokio::test]
async fn add_device_rejects_reregistration_even_after_soft_delete() {
    let store = store().await;
    let a = new_identity(Some("alice"));
    let b = new_identity(Some("bob"));
    store.upsert_identity(a.clone()).await.unwrap();
    store.upsert_identity(b.clone()).await.unwrap();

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
    store.remove_device("node-a").await.unwrap();

    // node-a is soft-deleted but still globally reserved to identity a.
    let err = store
        .add_device(DeviceNode {
            identity_id: b.id,
            node_id: "node-a".to_string(),
            instance_name: None,
            created_at: 2,
            last_seen_at: 2,
            deleted_at: None,
        })
        .await
        .unwrap_err();
    assert!(matches!(err, StoreError::Conflict(_)));
}

#[tokio::test]
async fn add_device_same_identity_restores_a_soft_deleted_row() {
    let store = store().await;
    let a = new_identity(Some("alice"));
    store.upsert_identity(a.clone()).await.unwrap();

    store
        .add_device(DeviceNode {
            identity_id: a.id,
            node_id: "node-a".to_string(),
            instance_name: Some("laptop".to_string()),
            created_at: 1,
            last_seen_at: 1,
            deleted_at: None,
        })
        .await
        .unwrap();
    store.remove_device("node-a").await.unwrap();
    assert!(store
        .resolve_device("node-a")
        .await
        .unwrap()
        .unwrap()
        .deleted_at
        .is_some());

    let restored = store
        .add_device(DeviceNode {
            identity_id: a.id,
            node_id: "node-a".to_string(),
            instance_name: Some("laptop-renamed".to_string()),
            created_at: 1,
            last_seen_at: 5,
            deleted_at: None,
        })
        .await
        .unwrap();

    assert!(restored.deleted_at.is_none());
    assert_eq!(restored.instance_name.as_deref(), Some("laptop-renamed"));
    assert_eq!(restored.last_seen_at, 5);
}
