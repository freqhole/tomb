pub(super) mod tests {
    use super::super::super::*;
    use crate::acl::Role;
    use crate::sqlite::test_pool;

    pub(in super::super) async fn store() -> SqliteKnockStore {
        SqliteKnockStore::new(test_pool().await)
    }

    pub(in super::super) fn test_decision(outcome: KnockStatus, actor: &str) -> KnockDecision {
        KnockDecision {
            by_node_id: actor.to_string(),
            outcome,
            granted_role: None,
            at: 123,
        }
    }

    pub(in super::super) fn resource_scope(resource_id: &str) -> KnockScope {
        KnockScope::Resource {
            resource_id: resource_id.to_string(),
            requested_role: Some(Role::Member),
        }
    }

    pub(in super::super) fn pending_record(
        id: Uuid,
        node_id: &str,
        resource_id: &str,
        created_at: i64,
    ) -> KnockRecord {
        KnockRecord {
            id,
            node_id: node_id.to_string(),
            direction: KnockDirection::Inbound,
            scope: resource_scope(resource_id),
            message: "let me in".to_string(),
            status: KnockStatus::Pending,
            created_at,
            processed_at: None,
            processed_by: None,
            decisions: Vec::new(),
            metadata: None,
        }
    }

    #[tokio::test]
    async fn denied_retry_requires_the_wait() {
        let store = store().await;
        let first = store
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
            .reject_decision(
                first.id,
                KnockDecision {
                    by_node_id: "admin-1".to_string(),
                    outcome: KnockStatus::Denied,
                    granted_role: None,
                    at: 101,
                },
            )
            .await
            .unwrap()
            .unwrap();

        store
            .create_knock(
                "node-a",
                KnockDirection::Inbound,
                resource_scope("canvas-1"),
                "second attempt".to_string(),
                102,
                None,
            )
            .await
            .unwrap_err();
        let err = store
            .create_knock(
                "node-a",
                KnockDirection::Inbound,
                resource_scope("canvas-1"),
                "eligible attempt".to_string(),
                86501,
                None,
            )
            .await;
        assert!(err.is_ok());
    }

    #[tokio::test]
    async fn concurrent_denial_and_retry_creation_preserve_the_boundary() {
        let store = store().await;
        let scope = resource_scope("canvas-1");
        let first = store
            .create_knock(
                "node-a",
                KnockDirection::Inbound,
                scope.clone(),
                "first".to_string(),
                100,
                None,
            )
            .await
            .unwrap();
        let denial = KnockDecision {
            by_node_id: "admin".to_string(),
            outcome: KnockStatus::Denied,
            granted_role: None,
            at: 101,
        };
        let (denied, retry) = tokio::join!(
            store.reject_decision(first.id, denial),
            store.create_knock_with_id(
                Uuid::new_v4(),
                "node-a",
                KnockDirection::Inbound,
                scope,
                "retry".to_string(),
                86_501,
                86_400,
                None,
            )
        );
        assert_eq!(denied.unwrap().unwrap().status, KnockStatus::Denied);
        match retry {
            Ok(retry) => {
                assert_eq!(retry.status, KnockStatus::Pending);
                assert_eq!(store.list_pending().await.unwrap(), vec![retry]);
            }
            Err(StoreError::Conflict(_)) => {
                assert!(store.list_pending().await.unwrap().is_empty());
            }
            Err(error) => panic!("unexpected retry result: {error}"),
        }
    }

    #[tokio::test]
    async fn list_pending_excludes_resolved_knocks() {
        let store = store().await;
        let pending = store
            .create_knock(
                "node-a",
                KnockDirection::Inbound,
                resource_scope("canvas-1"),
                "pending".to_string(),
                100,
                None,
            )
            .await
            .unwrap();
        let resolved = store
            .create_knock(
                "node-b",
                KnockDirection::Inbound,
                resource_scope("canvas-2"),
                "resolved".to_string(),
                100,
                None,
            )
            .await
            .unwrap();
        let claim = KnockDecision {
            by_node_id: "admin-1".to_string(),
            outcome: KnockStatus::Accepted,
            granted_role: None,
            at: 101,
        };
        let claim_id = store
            .claim_decision(resolved.id, claim)
            .await
            .unwrap()
            .unwrap();
        assert!(store
            .start_accept_effect(resolved.id, claim_id)
            .await
            .unwrap());
        store
            .complete_decision(resolved.id, claim_id, Some("member".to_string()))
            .await
            .unwrap();

        let listed = store.list_pending().await.unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, pending.id);
    }

    #[tokio::test]
    async fn public_record_decision_rejects_inbound_bypass() {
        let store = store().await;
        let knock = store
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

        let error = store
            .record_decision(
                knock.id,
                KnockDecision {
                    by_node_id: "admin-1".to_string(),
                    outcome: KnockStatus::Accepted,
                    granted_role: Some("member".to_string()),
                    at: 101,
                },
            )
            .await
            .unwrap_err();
        assert!(matches!(error, StoreError::Conflict(_)));
        let unchanged = store.get_knock(knock.id).await.unwrap().unwrap();
        assert_eq!(unchanged.status, KnockStatus::Pending);
        assert!(unchanged.decisions.is_empty());
        let state: String =
            sqlx::query_scalar("SELECT state FROM knock_decision_journalz WHERE knock_id = ?1")
                .bind(knock.id.to_string())
                .fetch_one(&store.pool)
                .await
                .unwrap();
        assert_eq!(state, "ready");
    }

    #[tokio::test]
    async fn outbound_public_record_decision_keeps_first_decision_wins() {
        let store = store().await;
        let knock = store
            .create_knock(
                "node-a",
                KnockDirection::Outbound,
                resource_scope("canvas-1"),
                "let me in".to_string(),
                100,
                None,
            )
            .await
            .unwrap();

        let after_first = store
            .record_decision(
                knock.id,
                KnockDecision {
                    by_node_id: "peer".to_string(),
                    outcome: KnockStatus::Accepted,
                    granted_role: Some("member".to_string()),
                    at: 101,
                },
            )
            .await
            .unwrap();
        assert_eq!(after_first.status, KnockStatus::Accepted);
        assert_eq!(after_first.decisions.len(), 1);

        let late = store
            .record_decision(
                knock.id,
                KnockDecision {
                    by_node_id: "peer".to_string(),
                    outcome: KnockStatus::Denied,
                    granted_role: None,
                    at: 102,
                },
            )
            .await
            .unwrap_err();
        assert!(matches!(late, StoreError::Conflict(_)));
        assert_eq!(
            store.get_knock(knock.id).await.unwrap().unwrap(),
            after_first
        );
    }

    #[tokio::test]
    async fn record_decision_on_missing_knock_returns_not_found() {
        let store = store().await;
        let err = store
            .record_decision(
                Uuid::new_v4(),
                KnockDecision {
                    by_node_id: "admin-1".to_string(),
                    outcome: KnockStatus::Accepted,
                    granted_role: None,
                    at: 1,
                },
            )
            .await
            .unwrap_err();
        assert!(matches!(err, StoreError::NotFound));
    }

    #[tokio::test]
    async fn stable_id_retry_returns_the_existing_record() {
        let store = store().await;
        let id = Uuid::parse_str("00000000-0000-4000-8000-000000000001").unwrap();
        let first = store
            .create_knock_with_id(
                id,
                "node-a",
                KnockDirection::Inbound,
                resource_scope("canvas-1"),
                "first".to_string(),
                100,
                86_400,
                None,
            )
            .await
            .unwrap();
        let retry = store
            .create_knock_with_id(
                id,
                "node-a",
                KnockDirection::Inbound,
                resource_scope("canvas-1"),
                "retry".to_string(),
                101,
                86_400,
                None,
            )
            .await
            .unwrap();
        assert_eq!(retry.id, first.id);
        assert_eq!(store.list_all().await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn concurrent_same_id_creation_returns_one_record() {
        let store = store().await;
        let id = Uuid::new_v4();
        let scope = resource_scope("canvas-1");
        let (first, retry) = tokio::join!(
            store.create_knock_with_id(
                id,
                "node-a",
                KnockDirection::Inbound,
                scope.clone(),
                "first".to_string(),
                100,
                86_400,
                None,
            ),
            store.create_knock_with_id(
                id,
                "node-a",
                KnockDirection::Inbound,
                scope,
                "retry".to_string(),
                101,
                86_400,
                None,
            )
        );
        assert_eq!(first.unwrap().id, retry.unwrap().id);
        assert_eq!(store.list_all().await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn concurrent_accept_claim_and_denial_have_one_winner() {
        let store = store().await;
        let record = store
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
        let accepted = KnockDecision {
            by_node_id: "acceptor".to_string(),
            outcome: KnockStatus::Accepted,
            granted_role: None,
            at: 101,
        };
        let denied = KnockDecision {
            by_node_id: "denier".to_string(),
            outcome: KnockStatus::Denied,
            granted_role: None,
            at: 102,
        };
        let (claim_result, reject_result) = tokio::join!(
            store.claim_decision(record.id, accepted),
            store.reject_decision(record.id, denied)
        );
        let claim_won = claim_result.unwrap().is_some();
        let reject_won = matches!(&reject_result, Ok(Some(_)));
        assert_ne!(claim_won, reject_won);
        if reject_won {
            assert_eq!(
                store.get_knock(record.id).await.unwrap().unwrap().status,
                KnockStatus::Denied
            );
        } else {
            assert!(matches!(
                &reject_result,
                Ok(None) | Err(StoreError::KnockDecisionUnavailable)
            ));
            assert_eq!(
                store.get_knock(record.id).await.unwrap().unwrap().status,
                KnockStatus::Pending
            );
        }
    }

    #[tokio::test]
    async fn quarantined_and_claimed_knocks_cannot_be_recorded_or_deleted() {
        let store = store().await;
        let quarantined = store
            .create_knock(
                "node-a",
                KnockDirection::Inbound,
                resource_scope("canvas-1"),
                "legacy".to_string(),
                100,
                None,
            )
            .await
            .unwrap();
        sqlx::query("DELETE FROM knock_decision_journalz WHERE knock_id = ?1")
            .bind(quarantined.id.to_string())
            .execute(&store.pool)
            .await
            .unwrap();
        let decision = KnockDecision {
            by_node_id: "admin".to_string(),
            outcome: KnockStatus::Denied,
            granted_role: None,
            at: 101,
        };
        assert!(matches!(
            store.record_decision(quarantined.id, decision).await,
            Err(StoreError::KnockDecisionUnavailable)
        ));
        assert!(matches!(
            store.delete_knock(quarantined.id).await,
            Err(StoreError::KnockDecisionUnavailable)
        ));
        assert!(matches!(
            store
                .create_knock(
                    "node-a",
                    KnockDirection::Inbound,
                    resource_scope("canvas-1"),
                    "new".to_string(),
                    102,
                    None,
                )
                .await,
            Err(StoreError::Conflict(_))
        ));

        let held = store
            .create_knock(
                "node-b",
                KnockDirection::Inbound,
                resource_scope("canvas-2"),
                "held".to_string(),
                100,
                None,
            )
            .await
            .unwrap();
        let claim = KnockDecision {
            by_node_id: "admin".to_string(),
            outcome: KnockStatus::Accepted,
            granted_role: None,
            at: 101,
        };
        let claim_id = store.claim_decision(held.id, claim).await.unwrap().unwrap();
        assert!(matches!(
            store
                .record_decision(
                    held.id,
                    KnockDecision {
                        by_node_id: "admin".to_string(),
                        outcome: KnockStatus::Denied,
                        granted_role: None,
                        at: 102,
                    }
                )
                .await,
            Err(StoreError::KnockDecisionUnavailable)
        ));
        assert!(matches!(
            store.complete_decision(held.id, Uuid::new_v4(), None).await,
            Err(StoreError::Conflict(_))
        ));
        assert!(matches!(
            store.delete_knock(held.id).await,
            Err(StoreError::KnockDecisionUnavailable)
        ));
        assert!(store.start_accept_effect(held.id, claim_id).await.unwrap());
    }

    #[tokio::test]
    async fn legacy_pending_rows_without_journals_stay_quarantined_after_upgrade() {
        let store = store().await;
        let id = Uuid::new_v4();
        let scope = resource_scope("canvas-legacy");
        let scope_json = serde_json::to_string(&scope).unwrap();
        sqlx::query(
            r#"INSERT INTO knockz
               (id, node_id, direction, scope_key, scope_json, message, status, created_at, decisions_json)
               VALUES (?1, 'node-legacy', 'inbound', ?2, ?3, 'old', 'pending', 100, '[]')"#,
        )
        .bind(id.to_string())
        .bind(&scope_json)
        .bind(&scope_json)
        .execute(&store.pool)
        .await
        .unwrap();

        assert!(matches!(
            store
                .claim_decision(
                    id,
                    KnockDecision {
                        by_node_id: "admin".to_string(),
                        outcome: KnockStatus::Accepted,
                        granted_role: None,
                        at: 101,
                    }
                )
                .await,
            Err(StoreError::KnockDecisionUnavailable)
        ));
        assert!(matches!(
            store.delete_knock(id).await,
            Err(StoreError::KnockDecisionUnavailable)
        ));
        assert!(matches!(
            store
                .create_knock_with_id(
                    Uuid::new_v4(),
                    "node-legacy",
                    KnockDirection::Inbound,
                    scope,
                    "new".to_string(),
                    102,
                    86_400,
                    None,
                )
                .await,
            Err(StoreError::Conflict(_))
        ));
    }

    #[tokio::test]
    async fn deletion_retains_record_and_journal_but_filters_normal_reads() {
        let store = store().await;
        let record = store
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
        let claim = KnockDecision {
            by_node_id: "sensitive-admin".to_string(),
            outcome: KnockStatus::Accepted,
            granted_role: None,
            at: 101,
        };
        let claim_id = store
            .claim_decision(record.id, claim)
            .await
            .unwrap()
            .unwrap();
        store
            .start_accept_effect(record.id, claim_id)
            .await
            .unwrap();
        let accepted = store
            .complete_decision(record.id, claim_id, Some("admin".to_string()))
            .await
            .unwrap();
        store.delete_knock(record.id).await.unwrap();
        assert!(store.get_knock(record.id).await.unwrap().is_none());
        assert!(matches!(
            store
                .create_knock_with_id(
                    record.id,
                    "node-a",
                    KnockDirection::Inbound,
                    resource_scope("canvas-1"),
                    "reused".to_string(),
                    200,
                    86_400,
                    None,
                )
                .await,
            Err(StoreError::DeletedKnockId)
        ));
        let deleted_at: Option<i64> =
            sqlx::query_scalar("SELECT deleted_at FROM knockz WHERE id = ?1")
                .bind(record.id.to_string())
                .fetch_one(&store.pool)
                .await
                .unwrap();
        assert!(deleted_at.is_some());
        let retained: (String, String, String, String, String, Option<String>) = sqlx::query_as(
            "SELECT node_id, status, scope_json, message, decisions_json, metadata_json FROM knockz WHERE id = ?1",
        )
        .bind(record.id.to_string())
        .fetch_one(&store.pool)
        .await
        .unwrap();
        assert_eq!(retained.0, "node-a");
        assert_eq!(retained.1, KnockStatus::Accepted.as_str());
        assert_eq!(
            retained.2,
            serde_json::to_string(&resource_scope("canvas-1")).unwrap()
        );
        assert_eq!(retained.3, "let me in");
        assert_eq!(
            serde_json::from_str::<Vec<KnockDecision>>(&retained.4).unwrap(),
            accepted.decisions
        );
        assert_eq!(retained.5, None);
        let journal: (String, Option<String>, Option<String>) = sqlx::query_as(
            "SELECT state, claim_id, claim_json FROM knock_decision_journalz WHERE knock_id = ?1",
        )
        .bind(record.id.to_string())
        .fetch_one(&store.pool)
        .await
        .unwrap();
        assert_eq!(journal.0, "finalized");
        assert_eq!(journal.1.as_deref(), Some(claim_id.to_string().as_str()));
        assert!(journal.2.is_some());
        assert!(store.list_all().await.unwrap().is_empty());
        assert!(store.list_pending().await.unwrap().is_empty());
        assert!(store.find_by_node_id("node-a").await.unwrap().is_none());
    }

    #[tokio::test]
    async fn deleted_pending_scope_allows_fresh_id_but_never_reuses_deleted_id() {
        let store = store().await;
        let deleted = store
            .create_knock_with_id(
                Uuid::new_v4(),
                "node-a",
                KnockDirection::Inbound,
                resource_scope("canvas-1"),
                "first".to_string(),
                100,
                86_400,
                None,
            )
            .await
            .unwrap();
        store.delete_knock(deleted.id).await.unwrap();
        assert!(matches!(
            store
                .create_knock_with_id(
                    deleted.id,
                    "node-a",
                    KnockDirection::Inbound,
                    resource_scope("canvas-1"),
                    "same id".to_string(),
                    101,
                    86_400,
                    None,
                )
                .await,
            Err(StoreError::DeletedKnockId)
        ));
        let fresh = store
            .create_knock_with_id(
                Uuid::new_v4(),
                "node-a",
                KnockDirection::Inbound,
                resource_scope("canvas-1"),
                "fresh id".to_string(),
                102,
                86_400,
                None,
            )
            .await
            .unwrap();
        assert_ne!(fresh.id, deleted.id);
        assert_eq!(store.list_pending().await.unwrap(), vec![fresh.clone()]);
        assert_eq!(store.find_by_node_id("node-a").await.unwrap(), Some(fresh));
    }

    #[tokio::test]
    async fn delete_and_claim_race_cannot_leave_a_deleted_claim_active() {
        let store = store().await;
        let record = store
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
        let decision = KnockDecision {
            by_node_id: "admin".to_string(),
            outcome: KnockStatus::Accepted,
            granted_role: None,
            at: 101,
        };
        let (claim, deletion) = tokio::join!(
            store.claim_decision(record.id, decision),
            store.delete_knock(record.id)
        );
        match (claim, deletion) {
            (Ok(Some(_)), Err(StoreError::KnockDecisionUnavailable)) => {
                assert!(store.get_knock(record.id).await.unwrap().is_some());
            }
            (Err(StoreError::NotFound), Ok(())) => {
                assert!(store.get_knock(record.id).await.unwrap().is_none());
            }
            outcome => panic!("unexpected delete/claim outcome: {outcome:?}"),
        }
    }

    #[tokio::test]
    async fn outbound_deletion_keeps_the_id_fence_without_a_journal() {
        let store = store().await;
        let id = Uuid::new_v4();
        store
            .create_knock_with_id(
                id,
                "node-a",
                KnockDirection::Outbound,
                resource_scope("canvas-1"),
                "outbound".to_string(),
                100,
                86_400,
                None,
            )
            .await
            .unwrap();
        let journal: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM knock_decision_journalz WHERE knock_id = ?1)",
        )
        .bind(id.to_string())
        .fetch_one(&store.pool)
        .await
        .unwrap();
        assert!(!journal);

        store.delete_knock(id).await.unwrap();
        assert!(matches!(
            store
                .create_knock_with_id(
                    id,
                    "node-a",
                    KnockDirection::Outbound,
                    resource_scope("canvas-1"),
                    "reuse".to_string(),
                    200,
                    86_400,
                    None,
                )
                .await,
            Err(StoreError::DeletedKnockId)
        ));
        let fresh = store
            .create_knock(
                "node-a",
                KnockDirection::Outbound,
                resource_scope("canvas-1"),
                "fresh".to_string(),
                201,
                None,
            )
            .await
            .unwrap();
        assert_ne!(fresh.id, id);
    }

    #[tokio::test]
    async fn claims_are_durable_and_not_released_after_a_lost_start() {
        let store = store().await;
        let record = store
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
        let first = KnockDecision {
            by_node_id: "admin-1".to_string(),
            outcome: KnockStatus::Accepted,
            granted_role: None,
            at: 101,
        };
        let second = KnockDecision {
            by_node_id: "admin-2".to_string(),
            outcome: KnockStatus::Accepted,
            granted_role: None,
            at: 102,
        };
        let claim_id = store
            .claim_decision(record.id, first.clone())
            .await
            .unwrap()
            .unwrap();
        let restarted_before_start = SqliteKnockStore::new(store.pool.clone());
        assert!(matches!(
            restarted_before_start
                .claim_decision(record.id, first.clone())
                .await,
            Err(StoreError::KnockDecisionUnavailable)
        ));
        assert!(store.claim_decision(record.id, second).await.is_err());
        assert!(!store
            .start_accept_effect(record.id, Uuid::new_v4())
            .await
            .unwrap());
        assert!(store
            .start_accept_effect(record.id, claim_id)
            .await
            .unwrap());
        assert!(!store
            .start_accept_effect(record.id, claim_id)
            .await
            .unwrap());
        let restarted = SqliteKnockStore::new(store.pool.clone());
        assert!(matches!(
            restarted
                .claim_decision(
                    record.id,
                    KnockDecision {
                        by_node_id: "restarted".to_string(),
                        outcome: KnockStatus::Accepted,
                        granted_role: None,
                        at: 102,
                    }
                )
                .await,
            Err(StoreError::KnockDecisionUnavailable)
        ));
        assert!(matches!(
            store.claim_decision(record.id, first).await,
            Err(StoreError::KnockDecisionUnavailable)
        ));
        let held = store.get_knock(record.id).await.unwrap().unwrap();
        assert_eq!(held.status, KnockStatus::Pending);
        assert!(held.decisions.is_empty());
        assert_eq!(held.processed_at, None);
        assert_eq!(held.processed_by, None);
    }

    #[tokio::test]
    async fn different_id_cannot_join_a_pending_scope_and_pending_never_expires() {
        let store = store().await;
        let pending = store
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
        let conflict = store
            .create_knock_with_id(
                Uuid::new_v4(),
                "node-a",
                KnockDirection::Inbound,
                resource_scope("canvas-1"),
                "different id".to_string(),
                i64::MAX,
                86_400,
                None,
            )
            .await
            .unwrap_err();
        assert!(matches!(conflict, StoreError::Conflict(_)));
        assert_eq!(
            store.get_knock(pending.id).await.unwrap().unwrap().status,
            KnockStatus::Pending
        );
    }

    #[tokio::test]
    async fn complete_claim_audits_the_actual_role() {
        let store = store().await;
        let record = store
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
        let claim = KnockDecision {
            by_node_id: "admin-1".to_string(),
            outcome: KnockStatus::Accepted,
            granted_role: None,
            at: 101,
        };
        let claim_id = store
            .claim_decision(record.id, claim.clone())
            .await
            .unwrap()
            .unwrap();
        assert!(store
            .start_accept_effect(record.id, claim_id)
            .await
            .unwrap());
        let completed = store
            .complete_decision(record.id, claim_id, Some("admin".to_string()))
            .await
            .unwrap();
        assert_eq!(completed.status, KnockStatus::Accepted);
        assert_eq!(completed.decisions.len(), 1);
        assert_eq!(
            completed.decisions[0].granted_role.as_deref(),
            Some("admin")
        );
        assert_eq!(completed.decisions[0].by_node_id, "admin-1");
        let claim_json: String = sqlx::query_scalar(
            "SELECT claim_json FROM knock_decision_journalz WHERE knock_id = ?1",
        )
        .bind(record.id.to_string())
        .fetch_one(&store.pool)
        .await
        .unwrap();
        assert!(store
            .finalized_result_matches(record.id, claim_id, &claim_json, &completed)
            .await
            .unwrap());
        let mut mismatched_result = completed.clone();
        mismatched_result.decisions[0].granted_role = Some("viewer".to_string());
        assert!(!store
            .finalized_result_matches(record.id, claim_id, &claim_json, &mismatched_result)
            .await
            .unwrap());
        assert!(!store
            .start_accept_effect(record.id, claim_id)
            .await
            .unwrap());
    }

    #[tokio::test]
    async fn lifecycle_fixture_covers_stable_retry_and_wait() {
        let path = format!(
            "{}/fixtures/knock/k1-lifecycle.json",
            env!("CARGO_MANIFEST_DIR")
        );
        let fixture = std::fs::read_to_string(path).unwrap();
        let json: serde_json::Value = serde_json::from_str(&fixture).unwrap();
        assert_eq!(json["retry_after_seconds"], 86_400);
        assert_eq!(json["events"].as_array().unwrap().len(), 9);
    }
}
