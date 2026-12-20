use super::{
    inbox_deterministic_id, InboxAction, InboxItem, InboxItemBody, InboxItemDelivery, InboxState,
    InboxStore, InboxSummary, InsertResult,
};
use crate::identity::PeerKey;
use crate::record::{Envelope, Ext, Extra};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InboxTestError {
    Assertion(String),
}

pub async fn run_inbox_store_suite(store: &dyn InboxStore) -> Result<(), InboxTestError> {
    let peer = PeerKey::parse(
        "ed25519-v1:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    )
    .map_err(|error| InboxTestError::Assertion(format!("{error:?}")))?;
    let id = inbox_deterministic_id(&peer, "share", "suite-source")
        .map_err(|error| InboxTestError::Assertion(format!("{error:?}")))?;
    let mut envelope = Envelope::new(id.clone(), 100)
        .map_err(|error| InboxTestError::Assertion(error.to_string()))?;
    envelope.rev = 1;
    let delivery = InboxItemDelivery {
        source_item_id: "suite-source".to_owned(),
        ext: Ext::new(),
        extra: Extra::new(),
        kind: "share".to_owned(),
        app: "suite".to_owned(),
        from: peer.clone(),
        to: vec![peer],
        summary: InboxSummary::new("suite item"),
        offer: None,
        open: vec![],
        actions: vec![InboxAction::Dismiss, InboxAction::Open],
        expires_at: 200,
    };
    let item = InboxItem::new(envelope, InboxItemBody::from_delivery(&delivery))
        .map_err(InboxTestError::Assertion)?;
    let inserted = store.insert_received(&item).await
        .map_err(|error| InboxTestError::Assertion(format!("{error:?}")))?;
    if inserted != InsertResult::Inserted {
        return Err(InboxTestError::Assertion("first insert was not inserted".to_owned()));
    }
    let duplicate = store.insert_received(&item).await
        .map_err(|error| InboxTestError::Assertion(format!("{error:?}")))?;
    if duplicate != InsertResult::Duplicate {
        return Err(InboxTestError::Assertion("duplicate was not preserved".to_owned()));
    }
    let seen = store.set_state(&id, 1, InboxState::Seen, 150).await
        .map_err(|error| InboxTestError::Assertion(format!("{error:?}")))?;
    if seen.state != InboxState::Seen || seen.envelope.rev != 2 {
        return Err(InboxTestError::Assertion("state revision mismatch".to_owned()));
    }
    if store.set_state(&id, 1, InboxState::Dismissed, 151).await.is_ok() {
        return Err(InboxTestError::Assertion("stale revision was accepted".to_owned()));
    }
    let due = store.expire_due(200).await
        .map_err(|error| InboxTestError::Assertion(format!("{error:?}")))?;
    if due != vec![id] {
        return Err(InboxTestError::Assertion("expiry boundary mismatch".to_owned()));
    }
    let repeated = store.expire_due(201).await
        .map_err(|error| InboxTestError::Assertion(format!("{error:?}")))?;
    if !repeated.is_empty() {
        return Err(InboxTestError::Assertion("expiry replay was not idempotent".to_owned()));
    }
    store.set_app_muted("suite", true).await
        .map_err(|error| InboxTestError::Assertion(format!("{error:?}")))?;
    let muted = store.is_app_muted("suite").await
        .map_err(|error| InboxTestError::Assertion(format!("{error:?}")))?;
    if !muted {
        return Err(InboxTestError::Assertion("mute was not stored".to_owned()));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::inbox::MemoryInboxStore;
    use crate::record::RecordBody;

    #[tokio::test]
    async fn memory_conforms() {
        run_inbox_store_suite(&MemoryInboxStore::new()).await.unwrap();
    }

    #[test]
    fn shared_record_fixture_preserves_extensions_and_unknown_fields() {
        let value: serde_json::Value = serde_json::from_str(include_str!(
            "../../fixtures/inbox/item-record.json"
        )).unwrap();
        let item: InboxItem = serde_json::from_value(value.clone()).unwrap();
        assert_eq!(InboxItemBody::KIND, "inbox_item");
        assert_eq!(item.unknown_fields().get("future_field"), value.get("future_field"));
        assert_eq!(serde_json::to_value(item).unwrap(), value);
    }

    #[test]
    fn record_rejects_invalid_expiry_and_oversized_unknown_fields() {
        let mut value: serde_json::Value = serde_json::from_str(include_str!(
            "../../fixtures/inbox/item-record.json"
        )).unwrap();
        value["expires_at"] = serde_json::json!(-1);
        assert!(serde_json::from_value::<InboxItem>(value.clone()).is_err());
        value["expires_at"] = serde_json::json!(200);
        value["future_field"] = serde_json::json!("x".repeat(70_000));
        assert!(serde_json::from_value::<InboxItem>(value).is_err());
    }

    #[test]
    fn record_rejects_oversized_unknown_nested_fields() {
        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../fixtures/inbox/item-record.json"
        )).unwrap();
        for field in ["summary", "offer", "open"] {
            let mut value = fixture.clone();
            if field == "open" {
                value["open"][0]["future_link"] = serde_json::json!("x".repeat(70_000));
            } else {
                value[field]["future"] = serde_json::json!("x".repeat(70_000));
            }
            assert!(serde_json::from_value::<InboxItem>(value).is_err(), "{field}");
        }
    }

    #[test]
    fn record_applies_custom_limits_to_nested_fields_on_read_and_write() {
        use crate::record::{ExtRegistry, RecordLimits};
        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../fixtures/inbox/item-record.json"
        )).unwrap();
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
            assert!(InboxItem::from_value_with_limits(value, strict).is_err(), "{field}");
            assert!(item.to_value_with_policy(strict, &ExtRegistry::standard()).is_err(), "{field}");
        }
    }

    #[tokio::test]
    async fn memory_preserves_unknown_fields_and_detects_collisions() {
        let mut value: serde_json::Value = serde_json::from_str(include_str!(
            "../../fixtures/inbox/item-record.json"
        )).unwrap();
        let item: InboxItem = serde_json::from_value(value.clone()).unwrap();
        let store = MemoryInboxStore::new();
        assert_eq!(store.insert_received(&item).await.unwrap(), InsertResult::Inserted);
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
    async fn dispatch_does_not_invoke_handlers_before_authorized_claims_exist() {
        use std::sync::{Arc, atomic::{AtomicUsize, Ordering}};
        use async_trait::async_trait;
        use crate::inbox::{
            dispatch_action, ActionHandler, ActionResult, InboxActionFailure, InboxRegistry,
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
        registry.register_handler("group-invite".into(), Arc::new(Handler(calls.clone()))).unwrap();
        let store = MemoryInboxStore::new();
        for action in [InboxAction::Accept, InboxAction::Decline, InboxAction::Open, InboxAction::Dismiss] {
            assert_eq!(
                dispatch_action("invite-1", 1, action, 100, &store, &registry).await,
                Ok(ActionResult::Failed(InboxActionFailure::Unavailable))
            );
        }
        assert_eq!(calls.load(Ordering::SeqCst), 0);
    }
}
