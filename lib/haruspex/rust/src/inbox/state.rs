use super::{InboxItem, InboxState, InboxStoreError, NO_EXPIRY_AT};

pub(crate) fn validate_time(now: i64) -> Result<(), InboxStoreError> {
    if (0..=NO_EXPIRY_AT).contains(&now) {
        Ok(())
    } else {
        Err(InboxStoreError::InvalidItem)
    }
}

pub(crate) fn transition(
    item: &mut InboxItem,
    expected_rev: u64,
    state: InboxState,
    now: i64,
) -> Result<(), InboxStoreError> {
    validate_time(now)?;
    if item.envelope.deleted_at.is_some() {
        return Err(InboxStoreError::NotFound);
    }
    if item.envelope.rev != expected_rev {
        return Err(InboxStoreError::RevisionConflict);
    }
    let allowed = matches!(
        (&item.state, &state),
        (InboxState::New, InboxState::Seen)
            | (InboxState::New, InboxState::Accepted)
            | (InboxState::New, InboxState::Declined)
            | (InboxState::New, InboxState::Dismissed)
            | (InboxState::Seen, InboxState::Accepted)
            | (InboxState::Seen, InboxState::Declined)
            | (InboxState::Seen, InboxState::Dismissed)
    );
    if !allowed {
        return Err(InboxStoreError::RevisionConflict);
    }
    if item.envelope.rev >= NO_EXPIRY_AT as u64 {
        return Err(InboxStoreError::InvalidItem);
    }
    item.state = state;
    item.envelope.rev += 1;
    item.envelope.updated_at = now;
    Ok(())
}

pub(crate) fn immutable_payload(mut value: serde_json::Value) -> Result<String, InboxStoreError> {
    let fields = value.as_object_mut().ok_or(InboxStoreError::InvalidItem)?;
    for key in ["id", "rev", "updated_at", "deleted_at", "v", "state"] {
        fields.remove(key);
    }
    crate::record::canonical_json(&value).map_err(|_| InboxStoreError::InvalidItem)
}
