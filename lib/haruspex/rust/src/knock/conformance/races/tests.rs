use std::future::Future;

use super::*;

#[path = "decisions/tests.rs"]
mod decisions;
#[path = "retry/tests.rs"]
mod retry;

async fn race<A, B, FA, FB>(left: FA, right: FB) -> (A, B)
where
    A: Send + 'static,
    B: Send + 'static,
    FA: Future<Output = A> + Send + 'static,
    FB: Future<Output = B> + Send + 'static,
{
    let barrier = Arc::new(tokio::sync::Barrier::new(3));
    let left_barrier = Arc::clone(&barrier);
    let left_task = tokio::spawn(async move {
        left_barrier.wait().await;
        left.await
    });
    let right_barrier = Arc::clone(&barrier);
    let right_task = tokio::spawn(async move {
        right_barrier.wait().await;
        right.await
    });
    barrier.wait().await;
    (left_task.await.unwrap(), right_task.await.unwrap())
}

fn incoming(id: Uuid, node: &str, message: &str) -> KnockRecord {
    KnockRecord {
        id,
        node_id: node.to_string(),
        direction: KnockDirection::Inbound,
        scope: KnockScope::Browse,
        message: message.to_string(),
        status: KnockStatus::Pending,
        created_at: 100,
        processed_at: None,
        processed_by: None,
        decisions: Vec::new(),
        metadata: None,
    }
}

async fn create_with_id(
    store: Arc<dyn KnockStore>,
    id: Uuid,
    node: String,
    message: &str,
) -> Result<KnockRecord, StoreError> {
    store
        .create_knock_with_id(
            id,
            &node,
            KnockDirection::Inbound,
            KnockScope::Browse,
            message.to_string(),
            100,
            3_600,
            None,
        )
        .await
}

async fn assert_single_pending(store: &dyn KnockStore, node: &str, expected: &KnockRecord) {
    let found: Vec<_> = store
        .list_pending()
        .await
        .unwrap()
        .into_iter()
        .filter(|record| record.node_id == node)
        .collect();
    assert_eq!(found, vec![expected.clone()]);
}

async fn creation_and_merge_races(store: Arc<dyn KnockStore>) {
    for iteration in 0..8 {
        let node = format!("same-create-{iteration}");
        let id = Uuid::new_v4();
        let (first, second) = race(
            create_with_id(Arc::clone(&store), id, node.clone(), "first"),
            create_with_id(Arc::clone(&store), id, node.clone(), "second"),
        )
        .await;
        let first = first.unwrap();
        let second = second.unwrap();
        assert_eq!(first, second);
        assert!(first.message == "first" || first.message == "second");
        assert_eq!(store.get_knock(id).await.unwrap(), Some(first.clone()));
        assert_single_pending(store.as_ref(), &node, &first).await;

        let node = format!("different-create-{iteration}");
        let first_id = Uuid::new_v4();
        let second_id = Uuid::new_v4();
        let (first, second) = race(
            create_with_id(Arc::clone(&store), first_id, node.clone(), "first"),
            create_with_id(Arc::clone(&store), second_id, node.clone(), "second"),
        )
        .await;
        let (winner, loser_id) = match (first, second) {
            (Ok(winner), Err(StoreError::Conflict(_))) => (winner, second_id),
            (Err(StoreError::Conflict(_)), Ok(winner)) => (winner, first_id),
            result => panic!("unexpected concurrent create result: {result:?}"),
        };
        assert!(store.get_knock(loser_id).await.unwrap().is_none());
        assert_single_pending(store.as_ref(), &node, &winner).await;

        let node = format!("same-merge-{iteration}");
        let id = Uuid::new_v4();
        let first = incoming(id, &node, "first");
        let second = incoming(id, &node, "second");
        let left = Arc::clone(&store);
        let right = Arc::clone(&store);
        let (first_result, second_result) =
            race(async move { left.merge_knock(first).await }, async move {
                right.merge_knock(second).await
            })
            .await;
        let first_won = first_result.unwrap();
        let second_won = second_result.unwrap();
        assert_ne!(first_won, second_won);
        let stored = store.get_knock(id).await.unwrap().unwrap();
        assert_eq!(stored.message, if first_won { "first" } else { "second" });
        assert_single_pending(store.as_ref(), &node, &stored).await;

        let node = format!("different-merge-{iteration}");
        let first_id = Uuid::new_v4();
        let second_id = Uuid::new_v4();
        let first = incoming(first_id, &node, "first");
        let second = incoming(second_id, &node, "second");
        let left = Arc::clone(&store);
        let right = Arc::clone(&store);
        let (first_result, second_result) =
            race(async move { left.merge_knock(first).await }, async move {
                right.merge_knock(second).await
            })
            .await;
        let first_won = first_result.unwrap();
        let second_won = second_result.unwrap();
        assert_ne!(first_won, second_won);
        let (winner_id, loser_id) = if first_won {
            (first_id, second_id)
        } else {
            (second_id, first_id)
        };
        let stored = store.get_knock(winner_id).await.unwrap().unwrap();
        assert!(store.get_knock(loser_id).await.unwrap().is_none());
        assert_single_pending(store.as_ref(), &node, &stored).await;

        let node = format!("same-create-merge-{iteration}");
        let id = Uuid::new_v4();
        let imported = incoming(id, &node, "merged");
        let merging = Arc::clone(&store);
        let (created, merged) = race(
            create_with_id(Arc::clone(&store), id, node.clone(), "created"),
            async move { merging.merge_knock(imported).await },
        )
        .await;
        let created = created.unwrap();
        let merged = merged.unwrap();
        assert_eq!(created.message, if merged { "merged" } else { "created" });
        assert_eq!(store.get_knock(id).await.unwrap(), Some(created.clone()));
        assert_single_pending(store.as_ref(), &node, &created).await;

        let node = format!("different-create-merge-{iteration}");
        let create_id = Uuid::new_v4();
        let merge_id = Uuid::new_v4();
        let imported = incoming(merge_id, &node, "merged");
        let merging = Arc::clone(&store);
        let (created, merged) = race(
            create_with_id(Arc::clone(&store), create_id, node.clone(), "created"),
            async move { merging.merge_knock(imported).await },
        )
        .await;
        let (winner, loser_id) = match (created, merged) {
            (Ok(created), Ok(false)) => (created, merge_id),
            (Err(StoreError::Conflict(_)), Ok(true)) => {
                (store.get_knock(merge_id).await.unwrap().unwrap(), create_id)
            }
            result => panic!("unexpected create/merge result: {result:?}"),
        };
        assert!(store.get_knock(loser_id).await.unwrap().is_none());
        assert_single_pending(store.as_ref(), &node, &winner).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn memory_concurrent_create_and_merge() {
    creation_and_merge_races(Arc::new(MemoryKnockStore::new())).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sqlite_concurrent_create_and_merge() {
    creation_and_merge_races(Arc::new(SqliteKnockStore::new(
        crate::sqlite::test_pool().await,
    )))
    .await;
}
