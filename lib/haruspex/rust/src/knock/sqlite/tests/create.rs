mod tests {
    use super::super::super::*;
    use super::super::store::tests::{pending_record, resource_scope, store};
    use serde_json::json;

    #[tokio::test]
    async fn create_then_get_round_trips() {
        let store = store().await;
        let created = store
            .create_knock(
                "node-a",
                KnockDirection::Inbound,
                resource_scope("canvas-1"),
                "let me in".to_string(),
                100,
                None,
            )
            .await
            .unwrap();

        let fetched = store.get_knock(created.id).await.unwrap().unwrap();
        assert_eq!(fetched, created);
        assert_eq!(fetched.status, KnockStatus::Pending);
        assert!(fetched.decisions.is_empty());
        // absence of metadata behaves exactly as before this field existed.
        assert_eq!(fetched.metadata, None);
    }

    #[tokio::test]
    async fn create_then_get_round_trips_metadata() {
        let store = store().await;
        let metadata = json!({ "name": "alice", "avatarColor": "#ff00ff" });
        let created = store
            .create_knock(
                "node-a",
                KnockDirection::Inbound,
                resource_scope("canvas-1"),
                "let me in".to_string(),
                100,
                Some(metadata.clone()),
            )
            .await
            .unwrap();
        assert_eq!(created.metadata, Some(metadata.clone()));

        let fetched = store.get_knock(created.id).await.unwrap().unwrap();
        assert_eq!(fetched.metadata, Some(metadata));
    }

    #[tokio::test]
    async fn merge_inserts_once_and_preserves_original_record_fields() {
        let store = store().await;
        let mut record = pending_record(Uuid::new_v4(), "node-a", "canvas-1", 123);
        record.message = "original message".to_string();
        record.metadata = Some(json!({ "display_name": "alice" }));

        assert!(store.merge_knock(record.clone()).await.unwrap());
        let mut replay = record.clone();
        replay.message = "replacement message".to_string();
        replay.created_at = 456;
        replay.metadata = Some(json!({ "display_name": "changed" }));
        assert!(!store.merge_knock(replay).await.unwrap());

        assert_eq!(store.get_knock(record.id).await.unwrap(), Some(record));
        assert_eq!(store.list_all().await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn merge_rejects_reused_id_with_different_sender_or_scope() {
        let store = store().await;
        let original = pending_record(Uuid::new_v4(), "node-a", "canvas-1", 100);
        assert!(store.merge_knock(original.clone()).await.unwrap());

        let mut different_sender = original.clone();
        different_sender.node_id = "node-b".to_string();
        assert!(matches!(
            store.merge_knock(different_sender).await,
            Err(StoreError::Conflict(_))
        ));

        let mut different_direction = original.clone();
        different_direction.direction = KnockDirection::Outbound;
        assert!(matches!(
            store.merge_knock(different_direction).await,
            Err(StoreError::Conflict(_))
        ));

        let mut different_scope = original.clone();
        different_scope.scope = resource_scope("canvas-2");
        assert!(matches!(
            store.merge_knock(different_scope).await,
            Err(StoreError::Conflict(_))
        ));
    }

    #[tokio::test]
    async fn merge_deduplicates_another_pending_id_without_overwriting() {
        let store = store().await;
        let original = pending_record(Uuid::new_v4(), "node-a", "canvas-1", 100);
        assert!(store.merge_knock(original.clone()).await.unwrap());

        let mut competing = pending_record(Uuid::new_v4(), "node-a", "canvas-1", 101);
        competing.message = "competing message".to_string();
        assert!(!store.merge_knock(competing).await.unwrap());
        assert_eq!(store.get_knock(original.id).await.unwrap(), Some(original));
        assert_eq!(store.list_all().await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn merge_does_not_reopen_a_terminal_same_id_record() {
        let store = store().await;
        let original = pending_record(Uuid::new_v4(), "node-a", "canvas-1", 100);
        assert!(store.merge_knock(original.clone()).await.unwrap());
        let terminal = store
            .reject_decision(
                original.id,
                KnockDecision {
                    by_node_id: "admin".to_string(),
                    outcome: KnockStatus::Denied,
                    granted_role: None,
                    at: 101,
                },
            )
            .await
            .unwrap()
            .unwrap();

        assert!(!store.merge_knock(original.clone()).await.unwrap());
        assert_eq!(store.get_knock(original.id).await.unwrap(), Some(terminal));
    }

    #[tokio::test]
    async fn merge_rejects_deleted_ids() {
        let store = store().await;
        let record = pending_record(Uuid::new_v4(), "node-a", "canvas-1", 100);
        assert!(store.merge_knock(record.clone()).await.unwrap());
        store.delete_knock(record.id).await.unwrap();

        assert!(matches!(
            store.merge_knock(record).await,
            Err(StoreError::DeletedKnockId)
        ));
    }

    #[tokio::test]
    async fn merge_preserves_denied_retry_window() {
        let store = store().await;
        let now: i64 = sqlx::query_scalar("SELECT unixepoch()")
            .fetch_one(&store.pool)
            .await
            .unwrap();
        let denied = store
            .create_knock(
                "node-a",
                KnockDirection::Inbound,
                resource_scope("canvas-1"),
                "first".to_string(),
                now,
                None,
            )
            .await
            .unwrap();
        store
            .reject_decision(
                denied.id,
                KnockDecision {
                    by_node_id: "admin".to_string(),
                    outcome: KnockStatus::Denied,
                    granted_role: None,
                    at: now,
                },
            )
            .await
            .unwrap()
            .unwrap();

        let retry = pending_record(
            Uuid::new_v4(),
            "node-a",
            "canvas-1",
            now.saturating_add(DEFAULT_RETRY_SECONDS * 2),
        );
        assert!(matches!(
            store.merge_knock(retry).await,
            Err(StoreError::Conflict(_))
        ));
    }

    #[tokio::test]
    async fn concurrent_same_id_merges_insert_exactly_once() {
        let store = store().await;
        let record = pending_record(Uuid::new_v4(), "node-a", "canvas-1", 100);
        let (first, second) =
            tokio::join!(store.merge_knock(record.clone()), store.merge_knock(record));
        let outcomes = [first.unwrap(), second.unwrap()];
        assert_eq!(outcomes.iter().filter(|inserted| **inserted).count(), 1);
        assert_eq!(store.list_all().await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn concurrent_different_id_merges_share_one_pending_scope() {
        let store = store().await;
        let first = pending_record(Uuid::new_v4(), "node-a", "canvas-1", 100);
        let second = pending_record(Uuid::new_v4(), "node-a", "canvas-1", 101);
        let (first, second) = tokio::join!(store.merge_knock(first), store.merge_knock(second));
        let outcomes = [first.unwrap(), second.unwrap()];
        assert_eq!(outcomes.iter().filter(|inserted| **inserted).count(), 1);
        assert_eq!(store.list_all().await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn merge_creates_ready_decision_journal_for_claiming() {
        let store = store().await;
        let record = pending_record(Uuid::new_v4(), "node-a", "canvas-1", 100);
        assert!(store.merge_knock(record.clone()).await.unwrap());

        let claim = store
            .claim_decision(
                record.id,
                KnockDecision {
                    by_node_id: "admin".to_string(),
                    outcome: KnockStatus::Accepted,
                    granted_role: None,
                    at: 101,
                },
            )
            .await
            .unwrap();
        assert!(claim.is_some());
        let state: String =
            sqlx::query_scalar("SELECT state FROM knock_decision_journalz WHERE knock_id = ?1")
                .bind(record.id.to_string())
                .fetch_one(&store.pool)
                .await
                .unwrap();
        assert_eq!(state, "not_started");
    }

    #[tokio::test]
    async fn merge_rejects_non_pending_or_already_decided_records() {
        let store = store().await;
        let mut invalid = pending_record(Uuid::new_v4(), "node-a", "canvas-1", 100);
        invalid.direction = KnockDirection::Outbound;
        assert!(matches!(
            store.merge_knock(invalid).await,
            Err(StoreError::Conflict(_))
        ));

        let mut invalid = pending_record(Uuid::new_v4(), "node-a", "canvas-2", 100);
        invalid.processed_at = Some(101);
        assert!(matches!(
            store.merge_knock(invalid).await,
            Err(StoreError::Conflict(_))
        ));

        let mut invalid = pending_record(Uuid::new_v4(), "node-a", "canvas-3", 100);
        invalid.decisions.push(KnockDecision {
            by_node_id: "admin".to_string(),
            outcome: KnockStatus::Accepted,
            granted_role: None,
            at: 101,
        });
        assert!(matches!(
            store.merge_knock(invalid).await,
            Err(StoreError::Conflict(_))
        ));
    }

    #[tokio::test]
    async fn merge_rejects_empty_node_id() {
        let store = store().await;
        let mut record = pending_record(Uuid::new_v4(), "", "canvas-1", 100);

        assert!(matches!(
            store.merge_knock(record.clone()).await,
            Err(StoreError::Conflict(message)) if message == "knock merge record requires a node id"
        ));
        assert!(store.list_all().await.unwrap().is_empty());
        record.node_id = "node-a".to_string();
        assert!(store.merge_knock(record).await.unwrap());
    }

    #[tokio::test]
    async fn get_knock_missing_returns_none() {
        let store = store().await;
        assert!(store.get_knock(Uuid::new_v4()).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn dedup_rejects_a_second_active_knock_for_same_node_and_scope() {
        let store = store().await;
        store
            .create_knock(
                "node-a",
                KnockDirection::Inbound,
                resource_scope("canvas-1"),
                "first".to_string(),
                100,
                None,
            )
            .await
            .unwrap();

        let err = store
            .create_knock(
                "node-a",
                KnockDirection::Inbound,
                resource_scope("canvas-1"),
                "second".to_string(),
                101,
                None,
            )
            .await
            .unwrap_err();
        assert!(matches!(err, StoreError::Conflict(_)));
    }

    #[tokio::test]
    async fn dedup_allows_different_scopes_for_the_same_node() {
        let store = store().await;
        store
            .create_knock(
                "node-a",
                KnockDirection::Inbound,
                resource_scope("canvas-1"),
                "first".to_string(),
                100,
                None,
            )
            .await
            .unwrap();

        store
            .create_knock(
                "node-a",
                KnockDirection::Inbound,
                resource_scope("canvas-2"),
                "second".to_string(),
                101,
                None,
            )
            .await
            .unwrap();
    }
}
