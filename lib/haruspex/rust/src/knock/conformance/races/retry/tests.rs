use super::*;

async fn denial_retry_races(store: Arc<dyn KnockStore>) {
    for iteration in 0..8 {
        let node = format!("denial-create-{iteration}");
        let first = create(store.as_ref(), &node, 1_000).await;
        let first_id = first.id;
        let retry_id = Uuid::new_v4();
        let rejecting = Arc::clone(&store);
        let creating = Arc::clone(&store);
        let node_for_create = node.clone();
        let (denial, retry) = race(
            async move {
                rejecting
                    .reject_decision(first_id, decision(KnockStatus::Denied, "admin", 1_000))
                    .await
            },
            async move {
                creating
                    .create_knock_with_id(
                        retry_id,
                        &node_for_create,
                        KnockDirection::Inbound,
                        KnockScope::Browse,
                        String::new(),
                        4_600,
                        3_600,
                        None,
                    )
                    .await
            },
        )
        .await;
        let denied = denial.unwrap().unwrap();
        assert_eq!(denied.status, KnockStatus::Denied);
        assert_eq!(denied.decisions.len(), 1);
        assert_eq!(store.get_knock(first_id).await.unwrap(), Some(denied));
        match retry {
            Ok(retry) => {
                assert_eq!(retry.id, retry_id);
                assert_single_pending(store.as_ref(), &node, &retry).await;
            }
            Err(StoreError::Conflict(_)) => {
                assert!(store.get_knock(retry_id).await.unwrap().is_none());
                assert!(store
                    .list_pending()
                    .await
                    .unwrap()
                    .iter()
                    .all(|record| record.node_id != node));
            }
            result => panic!("unexpected denial/retry result: {result:?}"),
        }

        let node = format!("denial-merge-{iteration}");
        let first = create(store.as_ref(), &node, 1_000).await;
        let first_id = first.id;
        let retry_id = Uuid::new_v4();
        let imported = incoming(retry_id, &node, "retry");
        let denied_at = time::OffsetDateTime::now_utc().unix_timestamp() - 90_000;
        let rejecting = Arc::clone(&store);
        let merging = Arc::clone(&store);
        let (denial, merged) = race(
            async move {
                rejecting
                    .reject_decision(first_id, decision(KnockStatus::Denied, "admin", denied_at))
                    .await
            },
            async move { merging.merge_knock(imported).await },
        )
        .await;
        let denied = denial.unwrap().unwrap();
        assert_eq!(denied.status, KnockStatus::Denied);
        assert_eq!(denied.decisions.len(), 1);
        assert_eq!(store.get_knock(first_id).await.unwrap(), Some(denied));
        if merged.unwrap() {
            let retry = store.get_knock(retry_id).await.unwrap().unwrap();
            assert_single_pending(store.as_ref(), &node, &retry).await;
        } else {
            assert!(store.get_knock(retry_id).await.unwrap().is_none());
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn memory_denial_retry_races() {
    denial_retry_races(Arc::new(MemoryKnockStore::new())).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sqlite_denial_retry_races() {
    denial_retry_races(Arc::new(SqliteKnockStore::new(
        crate::sqlite::test_pool().await,
    )))
    .await;
}
