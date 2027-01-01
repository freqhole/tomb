use super::{
    inbox_deterministic_id, AppDisplayError, AppEntry, AppPatch, AppVisibility, AppWrite,
    InboxAction, InboxItem, InboxItemBody, InboxItemDelivery, InboxQuery, InboxState, InboxStore,
    InboxStoreError, InboxSummary, InsertResult, RegistryError, NO_EXPIRY_AT,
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
            .is_none_or(|row| row.envelope.deleted_at.is_some())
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
        description: None,
        icon: None,
        visibility: None,
        scheme: None,
        web_url_template: None,
        kinds: vec!["share".into()],
        version: 1,
        relay: None,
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
    entry.description = Some("  shared space  ".into());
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
    entry.description = Some("shared space".into());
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
    entry.version = 3;
    entry.icon = Some("data:image/svg+xml;base64,PHN2Zy8+".into());
    if store.register_app(&entry).await
        != Err(RegistryError::InvalidDisplay(
            AppDisplayError::IconMimeNotAllowed,
        ))
    {
        return Err(InboxTestError::Assertion(
            "app icon was not validated".to_owned(),
        ));
    }
    entry.icon = Some("data:image/png;base64,iVBORw0KGgo=".into());
    store
        .register_app(&entry)
        .await
        .map_err(|error| InboxTestError::Assertion(format!("{error:?}")))?;
    if store
        .get_app("suite")
        .await
        .map_err(|error| InboxTestError::Assertion(format!("{error:?}")))?
        != Some(entry.clone())
    {
        return Err(InboxTestError::Assertion(
            "app icon was not stored".to_owned(),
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
    let update = |patch| AppWrite::Update {
        id: "suite".into(),
        patch,
    };
    let (rename, describe, set_visibility) = tokio::join!(
        store.write_app(update(AppPatch {
            name: Some("renamed".into()),
            ..AppPatch::default()
        })),
        store.write_app(update(AppPatch {
            description: Some("revised".into()),
            ..AppPatch::default()
        })),
        store.write_app(update(AppPatch {
            visibility: Some(AppVisibility::InviteOnly),
            ..AppPatch::default()
        })),
    );
    entry.name = "renamed".into();
    entry.description = Some("revised".into());
    entry.visibility = Some(AppVisibility::InviteOnly);
    entry.version += 3;
    if rename != Ok(true)
        || describe != Ok(true)
        || set_visibility != Ok(true)
        || store.get_app("suite").await != Ok(Some(entry))
    {
        return Err(InboxTestError::Assertion(
            "app patches did not merge atomically".into(),
        ));
    }
    let remove = || AppWrite::Remove { id: "suite".into() };
    if store.write_app(remove()).await != Ok(true)
        || store.write_app(remove()).await != Ok(false)
        || store.get_app("suite").await != Ok(None)
        || !matches!(store.list_apps().await, Ok(apps) if apps.iter().all(|entry| entry.app != "suite"))
        || store.is_app_muted("suite").await != Ok(true)
        || !matches!(store.get(&id).await, Ok(Some(_)))
    {
        return Err(InboxTestError::Assertion(
            "app removal did not preserve inbox data".into(),
        ));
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
mod tests;
