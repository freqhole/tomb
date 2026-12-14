//! host integration for the shared pending-remote registry.

pub mod models {
    pub use haruspex::pending_remote::*;
}

pub use models::{CreatePendingRemoteRequest, PendingRemote, UpsertPendingRemoteRequest};

/// open the shared store using the host's existing remote database.
pub async fn open_store(
) -> crate::error::GrimoireResult<haruspex::pending_remote::sqlite::SqlitePendingRemoteStore> {
    let pool = crate::database::connect().await?;
    Ok(haruspex::pending_remote::sqlite::SqlitePendingRemoteStore::new(pool))
}

/// allow callbacks from peers with an in-progress connection.
pub async fn is_pending_remote_peer(node_id: &str) -> bool {
    let result = async {
        open_store()
            .await
            .map_err(|error| error.to_string())?
            .get_by_peer_addr(node_id)
            .await
            .map_err(|error| error.to_string())
    }
    .await;
    match result {
        Ok(remote) => remote.is_some(),
        Err(error) => {
            tracing::warn!("failed to check pending remote peer: {error}");
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use haruspex::pending_remote::sqlite::SqlitePendingRemoteStore;
    use haruspex::pending_remote::{
        CreatePendingRemoteRequest, PendingRemoteStage, UpsertPendingRemoteRequest,
    };
    use sqlx::SqlitePool;

    async fn pool() -> SqlitePool {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        sqlx::raw_sql(include_str!("../../../migrations/021_remotez.sql"))
            .execute(&pool)
            .await
            .unwrap();
        sqlx::raw_sql(include_str!("../../../migrations/097_pending_remotez.sql"))
            .execute(&pool)
            .await
            .unwrap();
        pool
    }

    fn request(name: Option<&str>) -> CreatePendingRemoteRequest {
        CreatePendingRemoteRequest {
            peer_addr: "same-peer".into(),
            transport: "app".into(),
            stage: PendingRemoteStage::Testing,
            server_name: name.map(str::to_owned),
            server_description: None,
            server_version: None,
            server_image_data: None,
            server_image_type: None,
            knock_username: None,
            knock_message: None,
            error_message: None,
        }
    }

    #[tokio::test]
    async fn import_retry_preserves_existing_rows_and_same_address_records() {
        let pool = pool().await;
        let store = SqlitePendingRemoteStore::new(pool.clone());
        let first = store.create_with_id("first", &request(None)).await.unwrap();
        assert_eq!(first.server_name, None);
        sqlx::raw_sql(
            "CREATE TRIGGER reject_update BEFORE UPDATE ON remotez \
                 BEGIN SELECT RAISE(FAIL, 'unexpected update'); END;",
        )
        .execute(&pool)
        .await
        .unwrap();
        let retry = store
            .create_with_id("first", &request(Some("changed")))
            .await
            .unwrap();
        assert_eq!(retry.server_name, None);
        let second = store
            .create_with_id("second", &request(Some("")))
            .await
            .unwrap();
        assert_eq!(second.server_name.as_deref(), Some(""));
        assert_eq!(
            store
                .get("second")
                .await
                .unwrap()
                .unwrap()
                .server_name
                .as_deref(),
            Some("")
        );
    }

    #[tokio::test]
    async fn pending_names_and_metadata_survive_updates() {
        let pool = pool().await;
        let store = SqlitePendingRemoteStore::new(pool.clone());
        store
            .create_with_id("pending", &request(None))
            .await
            .unwrap();
        let updated = store
            .update(
                "pending",
                &UpsertPendingRemoteRequest {
                    server_name: Some("named".into()),
                    ..Default::default()
                },
            )
            .await
            .unwrap()
            .unwrap();
        assert_eq!(updated.server_name.as_deref(), Some("named"));
        sqlx::query("UPDATE remotez SET metadata = 'not json' WHERE remote_id = ?")
            .bind("pending")
            .execute(&pool)
            .await
            .unwrap();
        let updated = store
            .update(
                "pending",
                &UpsertPendingRemoteRequest {
                    server_name: Some("renamed".into()),
                    ..Default::default()
                },
            )
            .await
            .unwrap()
            .unwrap();
        assert_eq!(updated.server_name.as_deref(), Some("renamed"));
        assert_eq!(
            store
                .get("pending")
                .await
                .unwrap()
                .unwrap()
                .server_name
                .as_deref(),
            Some("renamed")
        );
    }

    #[tokio::test]
    async fn import_rejects_established_id_collision() {
        let pool = pool().await;
        let store = SqlitePendingRemoteStore::new(pool.clone());
        sqlx::query("INSERT INTO remotez (remote_id, name, transport) VALUES (?, ?, ?)")
            .bind("existing")
            .bind("established")
            .bind("app")
            .execute(&pool)
            .await
            .unwrap();
        assert!(store
            .create_with_id("existing", &request(None))
            .await
            .is_err());
        let name: String = sqlx::query_scalar("SELECT name FROM remotez WHERE remote_id = ?")
            .bind("existing")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(name, "established");
    }

    #[tokio::test]
    async fn shared_store_handles_pending_and_established_rows() {
        let pool = pool().await;
        let store = SqlitePendingRemoteStore::new(pool.clone());
        sqlx::query(
            "INSERT INTO remotez (remote_id, name, transport, peer_addr) VALUES (?, ?, ?, ?)",
        )
        .bind("established")
        .bind("server")
        .bind("app")
        .bind("same-peer")
        .execute(&pool)
        .await
        .unwrap();
        let created = store.create(&request(None)).await.unwrap();
        assert_eq!(store.list().await.unwrap().len(), 1);
        assert_eq!(
            store
                .get_by_peer_addr("same-peer")
                .await
                .unwrap()
                .unwrap()
                .id,
            created.id
        );
        let updated = store
            .update(
                &created.id,
                &UpsertPendingRemoteRequest {
                    stage: Some(PendingRemoteStage::KnockAccepted),
                    ..Default::default()
                },
            )
            .await
            .unwrap()
            .unwrap();
        assert_eq!(updated.stage, PendingRemoteStage::KnockAccepted);
        assert!(store
            .update("established", &UpsertPendingRemoteRequest::default())
            .await
            .unwrap()
            .is_none());
        assert!(!store.remove("established").await.unwrap());
        assert!(store.remove_by_peer_addr("same-peer").await.unwrap());
        assert!(store.get(&created.id).await.unwrap().is_none());
        assert_eq!(
            sqlx::query_scalar::<_, i64>(
                "SELECT COUNT(*) FROM remotez WHERE remote_id = 'established'"
            )
            .fetch_one(&pool)
            .await
            .unwrap(),
            1
        );
        store
            .create_with_id("remove-me", &request(None))
            .await
            .unwrap();
        assert!(store.remove("remove-me").await.unwrap());
        assert!(!store.remove("remove-me").await.unwrap());
        assert!(store.create_with_id("", &request(None)).await.is_err());
    }

    #[tokio::test]
    async fn shared_store_round_trips_connection_details() {
        let store = SqlitePendingRemoteStore::new(pool().await);
        let mut input = request(Some("server"));
        input.server_description = Some("description".into());
        input.server_version = Some("version".into());
        input.server_image_data = Some("image".into());
        input.server_image_type = Some("image/png".into());
        input.knock_username = Some("alice".into());
        input.knock_message = Some("hello".into());
        input.error_message = Some("error".into());
        let created = store.create_with_id("details", &input).await.unwrap();
        assert_eq!(created.server_description.as_deref(), Some("description"));
        assert_eq!(created.server_version.as_deref(), Some("version"));
        assert_eq!(created.server_image_data.as_deref(), Some("image"));
        assert_eq!(created.server_image_type.as_deref(), Some("image/png"));
        assert_eq!(created.knock_username.as_deref(), Some("alice"));
        assert_eq!(created.knock_message.as_deref(), Some("hello"));
        assert_eq!(created.error_message.as_deref(), Some("error"));
        let updated = store
            .update(
                "details",
                &UpsertPendingRemoteRequest {
                    peer_addr: Some("new-peer".into()),
                    transport: Some("http".into()),
                    server_description: Some("new description".into()),
                    server_version: Some("new version".into()),
                    server_image_data: Some("new image".into()),
                    server_image_type: Some("image/jpeg".into()),
                    knock_username: Some("bob".into()),
                    knock_message: Some("hi".into()),
                    error_message: Some("new error".into()),
                    ..Default::default()
                },
            )
            .await
            .unwrap()
            .unwrap();
        assert_eq!(updated.peer_addr, "new-peer");
        assert_eq!(updated.transport, "http");
        assert_eq!(updated.server_name.as_deref(), Some("server"));
        assert_eq!(
            updated.server_description.as_deref(),
            Some("new description")
        );
        assert_eq!(updated.server_version.as_deref(), Some("new version"));
        assert_eq!(updated.server_image_data.as_deref(), Some("new image"));
        assert_eq!(updated.server_image_type.as_deref(), Some("image/jpeg"));
        assert_eq!(updated.knock_username.as_deref(), Some("bob"));
        assert_eq!(updated.knock_message.as_deref(), Some("hi"));
        assert_eq!(updated.error_message.as_deref(), Some("new error"));
    }
}
