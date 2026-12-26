use super::*;

async fn decision_races(store: Arc<dyn KnockStore>) {
    for iteration in 0..8 {
        let record = create(store.as_ref(), &format!("claim-race-{iteration}"), 100).await;
        let id = record.id;
        let left = Arc::clone(&store);
        let right = Arc::clone(&store);
        let (first, second) = race(
            async move {
                left.claim_decision(id, decision(KnockStatus::Accepted, "first", 101))
                    .await
            },
            async move {
                right
                    .claim_decision(id, decision(KnockStatus::Accepted, "second", 102))
                    .await
            },
        )
        .await;
        let (claim_id, winner) = match (first, second) {
            (Ok(Some(claim)), Err(StoreError::KnockDecisionUnavailable)) => (claim, "first"),
            (Err(StoreError::KnockDecisionUnavailable), Ok(Some(claim))) => (claim, "second"),
            result => panic!("unexpected concurrent claim result: {result:?}"),
        };
        assert_eq!(store.get_knock(id).await.unwrap(), Some(record.clone()));
        assert!(matches!(
            store.delete_knock(id).await,
            Err(StoreError::KnockDecisionUnavailable)
        ));

        let left = Arc::clone(&store);
        let right = Arc::clone(&store);
        let (first_start, second_start) = race(
            async move { left.start_accept_effect(id, claim_id).await },
            async move { right.start_accept_effect(id, claim_id).await },
        )
        .await;
        assert_ne!(first_start.unwrap(), second_start.unwrap());
        assert!(matches!(
            store.delete_knock(id).await,
            Err(StoreError::KnockDecisionUnavailable)
        ));

        let left = Arc::clone(&store);
        let right = Arc::clone(&store);
        let (first_completion, second_completion) = race(
            async move {
                left.complete_decision(id, claim_id, Some("viewer".to_string()))
                    .await
            },
            async move {
                right
                    .complete_decision(id, claim_id, Some("member".to_string()))
                    .await
            },
        )
        .await;
        let (accepted, granted_role) = match (first_completion, second_completion) {
            (Ok(accepted), Err(StoreError::Conflict(_))) => (accepted, "viewer"),
            (Err(StoreError::Conflict(_)), Ok(accepted)) => (accepted, "member"),
            result => panic!("unexpected concurrent completion result: {result:?}"),
        };
        assert_eq!(accepted.status, KnockStatus::Accepted);
        assert_eq!(accepted.processed_by.as_deref(), Some(winner));
        assert_eq!(accepted.decisions.len(), 1);
        assert_eq!(accepted.decisions[0].by_node_id, winner);
        assert_eq!(
            accepted.decisions[0].granted_role.as_deref(),
            Some(granted_role)
        );
        assert_eq!(store.get_knock(id).await.unwrap(), Some(accepted));

        let record = create(store.as_ref(), &format!("denial-race-{iteration}"), 200).await;
        let id = record.id;
        let left = Arc::clone(&store);
        let right = Arc::clone(&store);
        let (first, second) = race(
            async move {
                left.reject_decision(id, decision(KnockStatus::Denied, "first", 201))
                    .await
            },
            async move {
                right
                    .reject_decision(id, decision(KnockStatus::Denied, "second", 202))
                    .await
            },
        )
        .await;
        let (denied, winner) = match (first, second) {
            (Ok(Some(denied)), Ok(None)) => (denied, "first"),
            (Ok(None), Ok(Some(denied))) => (denied, "second"),
            result => panic!("unexpected concurrent denial result: {result:?}"),
        };
        assert_eq!(denied.status, KnockStatus::Denied);
        assert_eq!(denied.processed_by.as_deref(), Some(winner));
        assert_eq!(denied.decisions.len(), 1);
        assert_eq!(denied.decisions[0].by_node_id, winner);
        assert_eq!(store.get_knock(id).await.unwrap(), Some(denied));

        let record = create(store.as_ref(), &format!("claim-deny-{iteration}"), 300).await;
        let id = record.id;
        let left = Arc::clone(&store);
        let right = Arc::clone(&store);
        let (claim, denial) = race(
            async move {
                left.claim_decision(id, decision(KnockStatus::Accepted, "claimant", 301))
                    .await
            },
            async move {
                right
                    .reject_decision(id, decision(KnockStatus::Denied, "denier", 302))
                    .await
            },
        )
        .await;
        match (claim, denial) {
            (Ok(Some(claim_id)), Err(StoreError::KnockDecisionUnavailable)) => {
                assert_eq!(store.get_knock(id).await.unwrap(), Some(record));
                assert!(store.start_accept_effect(id, claim_id).await.unwrap());
                let accepted = store.complete_decision(id, claim_id, None).await.unwrap();
                assert_eq!(accepted.status, KnockStatus::Accepted);
                assert_eq!(accepted.decisions.len(), 1);
                assert_eq!(accepted.decisions[0].by_node_id, "claimant");
            }
            (Ok(None), Ok(Some(denied))) => {
                assert_eq!(denied.status, KnockStatus::Denied);
                assert_eq!(denied.decisions.len(), 1);
                assert_eq!(denied.decisions[0].by_node_id, "denier");
            }
            result => panic!("unexpected claim/denial result: {result:?}"),
        }

        let record = create(store.as_ref(), &format!("claim-delete-{iteration}"), 400).await;
        let id = record.id;
        let left = Arc::clone(&store);
        let right = Arc::clone(&store);
        let (claim, deletion) = race(
            async move {
                left.claim_decision(id, decision(KnockStatus::Accepted, "claimant", 401))
                    .await
            },
            async move { right.delete_knock(id).await },
        )
        .await;
        match (claim, deletion) {
            (Ok(Some(claim_id)), Err(StoreError::KnockDecisionUnavailable)) => {
                assert_eq!(store.get_knock(id).await.unwrap(), Some(record));
                assert!(store.start_accept_effect(id, claim_id).await.unwrap());
                assert!(matches!(
                    store.delete_knock(id).await,
                    Err(StoreError::KnockDecisionUnavailable)
                ));
                let accepted = store.complete_decision(id, claim_id, None).await.unwrap();
                assert_eq!(accepted.decisions.len(), 1);
                assert_eq!(accepted.decisions[0].by_node_id, "claimant");
            }
            (Err(StoreError::NotFound), Ok(())) => {
                assert!(store.get_knock(id).await.unwrap().is_none());
                assert!(matches!(
                    store
                        .create_knock_with_id(
                            id,
                            "different-peer",
                            KnockDirection::Inbound,
                            KnockScope::Browse,
                            String::new(),
                            401,
                            3_600,
                            None,
                        )
                        .await,
                    Err(StoreError::DeletedKnockId)
                ));
            }
            result => panic!("unexpected claim/delete result: {result:?}"),
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn memory_first_wins_decision_races() {
    decision_races(Arc::new(MemoryKnockStore::new())).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sqlite_first_wins_decision_races() {
    decision_races(Arc::new(SqliteKnockStore::new(
        crate::sqlite::test_pool().await,
    )))
    .await;
}
