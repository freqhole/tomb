use super::*;
use crate::inbox::{MemoryInboxStore, SocialInboxStore};
use crate::record::{ExtRegistry, RecordBody, RecordLimits};
use crate::social::{MemorySocialStore, SocialOwner, SqliteSocialStore};
use std::sync::Arc;

fn owner(byte: char) -> PeerKey {
    PeerKey::parse(&format!("ed25519-v1:{}", byte.to_string().repeat(64))).unwrap()
}

fn social_inbox(store: Arc<dyn crate::social::SocialStore>) -> SocialInboxStore {
    SocialInboxStore::new(
        store,
        RecordLimits::new(80_000, 8),
        ExtRegistry::standard(),
        RecordLimits::new(160_000, 20),
    )
}

#[tokio::test]
async fn memory_conforms() {
    run_inbox_store_suite(&MemoryInboxStore::new())
        .await
        .unwrap();
}

#[tokio::test]
async fn social_memory_conforms() {
    let social = MemorySocialStore::new(owner('a')).unwrap();
    run_inbox_store_suite(&social_inbox(Arc::new(social)))
        .await
        .unwrap();
}

#[tokio::test]
async fn social_sqlite_conforms() {
    let pool = crate::testing::open_in_memory().await;
    let social = SqliteSocialStore::new(pool, owner('a')).unwrap();
    run_inbox_store_suite(&social_inbox(Arc::new(social)))
        .await
        .unwrap();
}

#[tokio::test]
async fn social_sqlite_reopens_and_isolates_bounded_unknown_data() {
    let pool = crate::testing::open_in_memory().await;
    let first = social_inbox(Arc::new(
        SqliteSocialStore::new(pool.clone(), owner('a')).unwrap(),
    ));
    let mut value: serde_json::Value =
        serde_json::from_str(include_str!("../../../fixtures/inbox/item-record.json")).unwrap();
    value["future_field"] = serde_json::json!({ "large": "x".repeat(70_000) });
    let item = InboxItem::from_value_with_policy(
        value.clone(),
        RecordLimits::new(80_000, 8),
        &ExtRegistry::standard(),
    )
    .unwrap();
    assert_eq!(
        first.insert_received(&item).await,
        Ok(InsertResult::Inserted)
    );
    first
        .set_state(&item.envelope.id, 1, InboxState::Seen, 150)
        .await
        .unwrap();

    let reopened = social_inbox(Arc::new(
        SqliteSocialStore::new(pool.clone(), owner('a')).unwrap(),
    ));
    let stored = reopened.get(&item.envelope.id).await.unwrap().unwrap();
    value["state"] = serde_json::json!("seen");
    value["rev"] = serde_json::json!(2);
    value["updated_at"] = serde_json::json!(150);
    assert_eq!(
        stored
            .to_value_with_policy(RecordLimits::new(80_000, 8), &ExtRegistry::standard())
            .unwrap(),
        value
    );
    let other = social_inbox(Arc::new(SqliteSocialStore::new(pool, owner('b')).unwrap()));
    assert_eq!(other.get(&item.envelope.id).await, Ok(None));
}

#[tokio::test]
async fn social_sqlite_account_owner_does_not_adopt_peer_partition() {
    let pool = crate::testing::open_in_memory().await;
    let account = SocialOwner::account(
        uuid::Uuid::parse_str("e10b3e4c-9e2d-49a2-8ab3-8783c60c25b4").unwrap(),
    );
    let first = social_inbox(Arc::new(
        SqliteSocialStore::with_owner(pool.clone(), account.clone()).unwrap(),
    ));
    let value: serde_json::Value =
        serde_json::from_str(include_str!("../../../fixtures/inbox/item-record.json")).unwrap();
    let item: InboxItem = serde_json::from_value(value).unwrap();
    assert_eq!(
        first.insert_received(&item).await,
        Ok(InsertResult::Inserted)
    );
    let reopened = social_inbox(Arc::new(
        SqliteSocialStore::with_owner(pool.clone(), account).unwrap(),
    ));
    assert_eq!(
        reopened.get(&item.envelope.id).await,
        Ok(Some(item.clone()))
    );
    let peer = social_inbox(Arc::new(SqliteSocialStore::new(pool, owner('a')).unwrap()));
    assert_eq!(peer.get(&item.envelope.id).await, Ok(None));
}

#[tokio::test]
async fn social_sqlite_rejects_malformed_opaque_wrapper() {
    let pool = crate::testing::open_in_memory().await;
    sqlx::query(
        "INSERT INTO social_records \
             (owner_peer_key, record_kind, record_id, rev, updated_at, deleted_at, v, record_json) \
             VALUES (?, 'inbox_item', 'broken', 1, 100, NULL, 1, ?)",
    )
    .bind(owner('a').canonical_text().unwrap())
    .bind(r#"{"kind":"unknown","record_kind":"inbox_item","id":"forged","revision":1,"updated_at":100,"deleted_at":null,"v":1,"value":{}}"#)
    .execute(&pool)
    .await
    .unwrap();
    let store = social_inbox(Arc::new(SqliteSocialStore::new(pool, owner('a')).unwrap()));
    assert_eq!(store.get("broken").await, Err(InboxStoreError::Unavailable));
}

#[test]
fn shared_record_fixture_preserves_extensions_and_unknown_fields() {
    let value: serde_json::Value =
        serde_json::from_str(include_str!("../../../fixtures/inbox/item-record.json")).unwrap();
    let item: InboxItem = serde_json::from_value(value.clone()).unwrap();
    assert_eq!(InboxItemBody::KIND, "inbox_item");
    assert_eq!(
        item.unknown_fields().get("future_field"),
        value.get("future_field")
    );
    assert_eq!(serde_json::to_value(item).unwrap(), value);
}

#[test]
fn record_rejects_invalid_expiry_and_oversized_unknown_fields() {
    let mut value: serde_json::Value =
        serde_json::from_str(include_str!("../../../fixtures/inbox/item-record.json")).unwrap();
    value["expires_at"] = serde_json::json!(-1);
    assert!(serde_json::from_value::<InboxItem>(value.clone()).is_err());
    value["expires_at"] = serde_json::json!(200);
    value["future_field"] = serde_json::json!("x".repeat(70_000));
    assert!(serde_json::from_value::<InboxItem>(value).is_err());
}

#[test]
fn record_rejects_oversized_unknown_nested_fields() {
    let fixture: serde_json::Value =
        serde_json::from_str(include_str!("../../../fixtures/inbox/item-record.json")).unwrap();
    for field in ["summary", "offer", "open"] {
        let mut value = fixture.clone();
        if field == "open" {
            value["open"][0]["future_link"] = serde_json::json!("x".repeat(70_000));
        } else {
            value[field]["future"] = serde_json::json!("x".repeat(70_000));
        }
        assert!(
            serde_json::from_value::<InboxItem>(value).is_err(),
            "{field}"
        );
    }
}

#[test]
fn record_applies_custom_limits_to_nested_fields_on_read_and_write() {
    use crate::record::{ExtRegistry, RecordLimits};
    let fixture: serde_json::Value =
        serde_json::from_str(include_str!("../../../fixtures/inbox/item-record.json")).unwrap();
    for field in ["summary", "offer", "open"] {
        let mut value = fixture.clone();
        if field == "open" {
            value["open"][0]["future_link"] = serde_json::json!("x".repeat(128));
        } else {
            value[field]["future"] = serde_json::json!("x".repeat(128));
        }
        let generous = RecordLimits::new(1024, 8);
        let strict = RecordLimits::new(96, 8);
        let item = InboxItem::from_value_with_limits(value.clone(), generous).unwrap();
        assert!(
            InboxItem::from_value_with_limits(value, strict).is_err(),
            "{field}"
        );
        assert!(
            item.to_value_with_policy(strict, &ExtRegistry::standard())
                .is_err(),
            "{field}"
        );
    }
}

#[tokio::test]
async fn memory_preserves_unknown_fields_and_detects_collisions() {
    let mut value: serde_json::Value =
        serde_json::from_str(include_str!("../../../fixtures/inbox/item-record.json")).unwrap();
    let item: InboxItem = serde_json::from_value(value.clone()).unwrap();
    let store = MemoryInboxStore::new();
    assert_eq!(
        store.insert_received(&item).await.unwrap(),
        InsertResult::Inserted
    );
    assert_eq!(store.get(&item.envelope.id).await.unwrap().unwrap(), item);
    value["future_field"] = serde_json::json!({"v": 3});
    let mut nested = value.clone();
    nested["future_field"] = serde_json::json!({"v": 2, "text": "preserve"});
    nested["summary"]["future_summary"] = serde_json::json!({"v": 9});
    let changed: InboxItem = serde_json::from_value(value).unwrap();
    assert_eq!(
        store.insert_received(&changed).await,
        Err(super::super::InboxStoreError::IdCollision)
    );
    let changed_nested: InboxItem = serde_json::from_value(nested).unwrap();
    assert_eq!(
        store.insert_received(&changed_nested).await,
        Err(super::super::InboxStoreError::IdCollision)
    );
}

#[tokio::test]
async fn memory_rejects_invalid_timestamps_and_revision_overflow_without_mutation() {
    let value: serde_json::Value =
        serde_json::from_str(include_str!("../../../fixtures/inbox/item-record.json")).unwrap();
    let mut item: InboxItem = serde_json::from_value(value).unwrap();
    item.envelope.rev = super::super::NO_EXPIRY_AT as u64;
    let store = MemoryInboxStore::new();
    store.insert_received(&item).await.unwrap();
    assert_eq!(
        store
            .set_state(&item.envelope.id, item.envelope.rev, InboxState::Seen, -1)
            .await,
        Err(super::super::InboxStoreError::InvalidItem)
    );
    assert_eq!(
        store
            .set_state(&item.envelope.id, item.envelope.rev, InboxState::Seen, 150)
            .await,
        Err(super::super::InboxStoreError::InvalidItem)
    );
    assert_eq!(
        store.expire_due(-1).await,
        Err(super::super::InboxStoreError::InvalidItem)
    );
    assert_eq!(
        store.expire_due(200).await,
        Err(super::super::InboxStoreError::InvalidItem)
    );
    assert_eq!(store.get(&item.envelope.id).await.unwrap(), Some(item));
}

#[tokio::test]
async fn dispatch_does_not_invoke_handlers_before_authorized_claims_exist() {
    use crate::inbox::{
        dispatch_action, ActionHandler, ActionResult, InboxActionFailure, InboxRegistry,
    };
    use async_trait::async_trait;
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };

    struct Handler(Arc<AtomicUsize>);

    #[async_trait]
    impl ActionHandler for Handler {
        async fn handle(&self, _item: &InboxItem, _action: InboxAction) -> ActionResult {
            self.0.fetch_add(1, Ordering::SeqCst);
            ActionResult::Done
        }
    }

    let calls = Arc::new(AtomicUsize::new(0));
    let mut registry = InboxRegistry::new();
    registry
        .register_handler("group-invite".into(), Arc::new(Handler(calls.clone())))
        .unwrap();
    let store = MemoryInboxStore::new();
    for action in [
        InboxAction::Accept,
        InboxAction::Decline,
        InboxAction::Open,
        InboxAction::Dismiss,
    ] {
        assert_eq!(
            dispatch_action("invite-1", 1, action, 100, &store, &registry).await,
            Ok(ActionResult::Failed(InboxActionFailure::Unavailable))
        );
    }
    assert_eq!(calls.load(Ordering::SeqCst), 0);
}
