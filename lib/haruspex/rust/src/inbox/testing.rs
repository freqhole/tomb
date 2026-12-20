use super::{
    inbox_deterministic_id, AppEntry, InboxAction, InboxItem, InboxItemBody, InboxItemDelivery,
    InboxQuery, InboxState, InboxStore, InboxStoreError, InboxSummary, InsertResult, RegistryError,
    NO_EXPIRY_AT,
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
    let inserted = store
        .insert_received(&item)
        .await
        .map_err(|error| InboxTestError::Assertion(format!("{error:?}")))?;
    if inserted != InsertResult::Inserted {
        return Err(InboxTestError::Assertion(
            "first insert was not inserted".to_owned(),
        ));
    }
    let duplicate = store
        .insert_received(&item)
        .await
        .map_err(|error| InboxTestError::Assertion(format!("{error:?}")))?;
    if duplicate != InsertResult::Duplicate {
        return Err(InboxTestError::Assertion(
            "duplicate was not preserved".to_owned(),
        ));
    }
    let mut collision = item.clone();
    collision.summary.title = "different".to_owned();
    if store.insert_received(&collision).await != Err(InboxStoreError::IdCollision) {
        return Err(InboxTestError::Assertion(
            "collision was not rejected".to_owned(),
        ));
    }

    for ordering_id in ["a", "Z"] {
        let mut ordered = item.clone();
        ordered.envelope.id = ordering_id.to_owned();
        ordered.envelope.updated_at = 110;
        ordered.app = "ordering".to_owned();
        ordered.expires_at = NO_EXPIRY_AT;
        store
            .insert_received(&ordered)
            .await
            .map_err(|error| InboxTestError::Assertion(format!("{error:?}")))?;
    }
    let query = InboxQuery {
        app: Some("ordering".into()),
        states: None,
        limit: 10,
    };
    let ordered = store
        .list(&query)
        .await
        .map_err(|error| InboxTestError::Assertion(format!("{error:?}")))?;
    if ordered
        .iter()
        .map(|row| row.envelope.id.as_str())
        .collect::<Vec<_>>()
        != ["Z", "a"]
    {
        return Err(InboxTestError::Assertion(
            "listing order mismatch".to_owned(),
        ));
    }
    store
        .set_state("Z", 1, InboxState::Dismissed, 120)
        .await
        .map_err(|error| InboxTestError::Assertion(format!("{error:?}")))?;
    if store
        .set_state("Z", 2, InboxState::Accepted, 121)
        .await
        .is_ok()
    {
        return Err(InboxTestError::Assertion(
            "terminal state changed".to_owned(),
        ));
    }
    let active = InboxQuery {
        app: Some("ordering".into()),
        states: Some(vec![InboxState::New]),
        limit: 1,
    };
    let active_rows = store
        .list(&active)
        .await
        .map_err(|error| InboxTestError::Assertion(format!("{error:?}")))?;
    if active_rows.len() != 1 || active_rows[0].envelope.id != "a" {
        return Err(InboxTestError::Assertion(
            "state-filtered listing mismatch".to_owned(),
        ));
    }
    let seen = store
        .set_state(&id, 1, InboxState::Seen, 150)
        .await
        .map_err(|error| InboxTestError::Assertion(format!("{error:?}")))?;
    if seen.state != InboxState::Seen || seen.envelope.rev != 2 {
        return Err(InboxTestError::Assertion(
            "state revision mismatch".to_owned(),
        ));
    }
    if store
        .set_state(&id, 1, InboxState::Dismissed, 151)
        .await
        .is_ok()
    {
        return Err(InboxTestError::Assertion(
            "stale revision was accepted".to_owned(),
        ));
    }
    if store.insert_received(&item).await != Ok(InsertResult::Duplicate)
        || store
            .get(&id)
            .await
            .map_err(|error| InboxTestError::Assertion(format!("{error:?}")))?
            != Some(seen.clone())
    {
        return Err(InboxTestError::Assertion(
            "duplicate reset local state".to_owned(),
        ));
    }

    if !store
        .expire_due(199)
        .await
        .map_err(|error| InboxTestError::Assertion(format!("{error:?}")))?
        .is_empty()
    {
        return Err(InboxTestError::Assertion("item expired early".to_owned()));
    }
    let due = store
        .expire_due(200)
        .await
        .map_err(|error| InboxTestError::Assertion(format!("{error:?}")))?;
    if due != vec![id.clone()] {
        return Err(InboxTestError::Assertion(
            "expiry boundary mismatch".to_owned(),
        ));
    }
    let repeated = store
        .expire_due(201)
        .await
        .map_err(|error| InboxTestError::Assertion(format!("{error:?}")))?;
    if !repeated.is_empty() {
        return Err(InboxTestError::Assertion(
            "expiry replay was not idempotent".to_owned(),
        ));
    }
    let tombstone = store
        .get(&id)
        .await
        .map_err(|error| InboxTestError::Assertion(format!("{error:?}")))?
        .ok_or_else(|| InboxTestError::Assertion("tombstone was removed".to_owned()))?;
    if tombstone.envelope.deleted_at != Some(200)
        || tombstone.envelope.rev != 3
        || tombstone.state != InboxState::Seen
        || tombstone.summary != item.summary
        || store
            .get("a")
            .await
            .map_err(|error| InboxTestError::Assertion(format!("{error:?}")))?
            .map_or(true, |row| row.envelope.deleted_at.is_some())
    {
        return Err(InboxTestError::Assertion(
            "expiry did not preserve the record".to_owned(),
        ));
    }
    if store.insert_received(&item).await != Ok(InsertResult::Duplicate)
        || store.insert_received(&collision).await != Err(InboxStoreError::IdCollision)
        || store
            .get(&id)
            .await
            .map_err(|error| InboxTestError::Assertion(format!("{error:?}")))?
            != Some(tombstone)
    {
        return Err(InboxTestError::Assertion(
            "replay changed an expired item".to_owned(),
        ));
    }
    let mut entry = AppEntry {
        app: "suite".into(),
        name: "suite".into(),
        icon: None,
        scheme: None,
        web_url_template: None,
        kinds: vec!["share".into()],
        version: 1,
    };
    store
        .register_app(&entry)
        .await
        .map_err(|error| InboxTestError::Assertion(format!("{error:?}")))?;
    store
        .register_app(&entry)
        .await
        .map_err(|error| InboxTestError::Assertion(format!("{error:?}")))?;
    entry.name = "changed".into();
    if store.register_app(&entry).await != Err(RegistryError::VersionConflict) {
        return Err(InboxTestError::Assertion(
            "registry conflict was not rejected".to_owned(),
        ));
    }
    entry.version = 2;
    store
        .register_app(&entry)
        .await
        .map_err(|error| InboxTestError::Assertion(format!("{error:?}")))?;
    entry.version = 1;
    if store.register_app(&entry).await != Err(RegistryError::StaleVersion) {
        return Err(InboxTestError::Assertion(
            "stale registry version was not rejected".to_owned(),
        ));
    }
    entry.version = 2;
    if store
        .get_app("suite")
        .await
        .map_err(|error| InboxTestError::Assertion(format!("{error:?}")))?
        != Some(entry.clone())
        || !store
            .list_apps()
            .await
            .map_err(|error| InboxTestError::Assertion(format!("{error:?}")))?
            .contains(&entry)
    {
        return Err(InboxTestError::Assertion(
            "registry update was not stored".to_owned(),
        ));
    }
    store
        .set_app_muted("suite", true)
        .await
        .map_err(|error| InboxTestError::Assertion(format!("{error:?}")))?;
    let muted = store
        .is_app_muted("suite")
        .await
        .map_err(|error| InboxTestError::Assertion(format!("{error:?}")))?;
    if !muted {
        return Err(InboxTestError::Assertion("mute was not stored".to_owned()));
    }
    store
        .set_app_muted("suite", false)
        .await
        .map_err(|error| InboxTestError::Assertion(format!("{error:?}")))?;
    if store
        .is_app_muted("suite")
        .await
        .map_err(|error| InboxTestError::Assertion(format!("{error:?}")))?
    {
        return Err(InboxTestError::Assertion("mute was not cleared".to_owned()));
    }

    let mut concurrent = item.clone();
    concurrent.envelope.id = "concurrent".into();
    concurrent.expires_at = NO_EXPIRY_AT;
    let (left, right) = tokio::join!(
        store.insert_received(&concurrent),
        store.insert_received(&concurrent)
    );
    if !matches!(
        (left, right),
        (Ok(InsertResult::Inserted), Ok(InsertResult::Duplicate))
            | (Ok(InsertResult::Duplicate), Ok(InsertResult::Inserted))
    ) {
        return Err(InboxTestError::Assertion(
            "concurrent duplicate was not atomic".to_owned(),
        ));
    }

    let mut collision_one = concurrent.clone();
    collision_one.envelope.id = "concurrent-collision".into();
    let mut collision_two = collision_one.clone();
    collision_two.summary.title = "competing payload".into();
    let (left, right) = tokio::join!(
        store.insert_received(&collision_one),
        store.insert_received(&collision_two)
    );
    let winner = match (left, right) {
        (Ok(InsertResult::Inserted), Err(InboxStoreError::IdCollision)) => collision_one,
        (Err(InboxStoreError::IdCollision), Ok(InsertResult::Inserted)) => collision_two,
        _ => {
            return Err(InboxTestError::Assertion(
                "concurrent collision was not atomic".to_owned(),
            ))
        }
    };
    if store
        .get("concurrent-collision")
        .await
        .map_err(|error| InboxTestError::Assertion(format!("{error:?}")))?
        != Some(winner)
    {
        return Err(InboxTestError::Assertion(
            "concurrent collision changed the winner".to_owned(),
        ));
    }
    let (seen_result, dismissed_result) = tokio::join!(
        store.set_state("concurrent", 1, InboxState::Seen, 205),
        store.set_state("concurrent", 1, InboxState::Dismissed, 205)
    );
    let expected_state = match (seen_result, dismissed_result) {
        (Ok(_), Err(InboxStoreError::RevisionConflict)) => InboxState::Seen,
        (Err(InboxStoreError::RevisionConflict), Ok(_)) => InboxState::Dismissed,
        _ => {
            return Err(InboxTestError::Assertion(
                "concurrent state changes both succeeded".to_owned(),
            ))
        }
    };
    let changed = store
        .get("concurrent")
        .await
        .map_err(|error| InboxTestError::Assertion(format!("{error:?}")))?
        .ok_or_else(|| InboxTestError::Assertion("concurrent item was removed".to_owned()))?;
    if changed.state != expected_state || changed.envelope.rev != 2 {
        return Err(InboxTestError::Assertion(
            "concurrent state result mismatch".to_owned(),
        ));
    }

    let mut expiring = item.clone();
    expiring.envelope.id = "concurrent-expiry".into();
    expiring.expires_at = 210;
    store
        .insert_received(&expiring)
        .await
        .map_err(|error| InboxTestError::Assertion(format!("{error:?}")))?;
    let (state_result, expiry_result) = tokio::join!(
        store.set_state("concurrent-expiry", 1, InboxState::Seen, 210),
        store.expire_due(210)
    );
    if expiry_result != Ok(vec!["concurrent-expiry".to_owned()]) {
        return Err(InboxTestError::Assertion(
            "concurrent expiry failed".to_owned(),
        ));
    }
    let expired = store
        .get("concurrent-expiry")
        .await
        .map_err(|error| InboxTestError::Assertion(format!("{error:?}")))?
        .ok_or_else(|| InboxTestError::Assertion("concurrent tombstone was removed".to_owned()))?;
    let expected = match state_result {
        Ok(_) => (InboxState::Seen, 3),
        Err(InboxStoreError::NotFound) => (InboxState::New, 2),
        _ => {
            return Err(InboxTestError::Assertion(
                "concurrent expiry state result was invalid".to_owned(),
            ))
        }
    };
    if expired.state != expected.0
        || expired.envelope.rev != expected.1
        || expired.envelope.deleted_at != Some(210)
    {
        return Err(InboxTestError::Assertion(
            "concurrent expiry lost an update".to_owned(),
        ));
    }

    let mut saturated = item.clone();
    saturated.envelope.id = "saturated".into();
    saturated.envelope.rev = NO_EXPIRY_AT as u64;
    saturated.expires_at = 210;
    let mut due_peer = item.clone();
    due_peer.envelope.id = "due-peer".into();
    due_peer.expires_at = 210;
    store
        .insert_received(&saturated)
        .await
        .map_err(|error| InboxTestError::Assertion(format!("{error:?}")))?;
    store
        .insert_received(&due_peer)
        .await
        .map_err(|error| InboxTestError::Assertion(format!("{error:?}")))?;
    if store
        .set_state("saturated", saturated.envelope.rev, InboxState::Seen, 205)
        .await
        != Err(InboxStoreError::InvalidItem)
        || store.expire_due(-1).await != Err(InboxStoreError::InvalidItem)
        || store.expire_due(210).await != Err(InboxStoreError::InvalidItem)
        || store
            .get("due-peer")
            .await
            .map_err(|error| InboxTestError::Assertion(format!("{error:?}")))?
            != Some(due_peer)
    {
        return Err(InboxTestError::Assertion(
            "invalid update changed records".to_owned(),
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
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
            serde_json::from_str(include_str!("../../fixtures/inbox/item-record.json")).unwrap();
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
            serde_json::from_str(include_str!("../../fixtures/inbox/item-record.json")).unwrap();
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
            serde_json::from_str(include_str!("../../fixtures/inbox/item-record.json")).unwrap();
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
            serde_json::from_str(include_str!("../../fixtures/inbox/item-record.json")).unwrap();
        value["expires_at"] = serde_json::json!(-1);
        assert!(serde_json::from_value::<InboxItem>(value.clone()).is_err());
        value["expires_at"] = serde_json::json!(200);
        value["future_field"] = serde_json::json!("x".repeat(70_000));
        assert!(serde_json::from_value::<InboxItem>(value).is_err());
    }

    #[test]
    fn record_rejects_oversized_unknown_nested_fields() {
        let fixture: serde_json::Value =
            serde_json::from_str(include_str!("../../fixtures/inbox/item-record.json")).unwrap();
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
            serde_json::from_str(include_str!("../../fixtures/inbox/item-record.json")).unwrap();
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
            serde_json::from_str(include_str!("../../fixtures/inbox/item-record.json")).unwrap();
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
            serde_json::from_str(include_str!("../../fixtures/inbox/item-record.json")).unwrap();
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
}
