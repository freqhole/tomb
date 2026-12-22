//! conversion between inbox items and app entries and the opaque social
//! records that hold them.

use serde_json::{json, Value};

use crate::inbox::state::immutable_payload;
use crate::inbox::{AppEntry, InboxItem, InboxStoreError, NO_EXPIRY_AT};
use crate::record::{ExtRegistry, RecordLimits};
use crate::social::{OpaqueSocialRecord, RecordId};

use super::{APP, ENVELOPE_KEYS, ITEM};

pub(super) fn record_id(value: &str) -> Result<RecordId, InboxStoreError> {
    RecordId::new(value).map_err(|_| InboxStoreError::InvalidItem)
}

pub(super) fn app_id(app: &str) -> RecordId {
    RecordId::new(format!("app:{app}")).expect("app prefix is nonempty")
}

pub(super) fn to_opaque(
    item: &InboxItem,
    limits: RecordLimits,
    registry: &ExtRegistry,
) -> Result<OpaqueSocialRecord, InboxStoreError> {
    let value = item
        .to_value_with_policy(limits, registry)
        .map_err(|_| InboxStoreError::InvalidItem)?;
    let mut body = value
        .as_object()
        .cloned()
        .ok_or(InboxStoreError::InvalidItem)?;
    for key in ENVELOPE_KEYS {
        body.remove(key);
    }
    OpaqueSocialRecord::new(
        ITEM.to_owned(),
        record_id(&item.envelope.id)?,
        item.envelope.rev,
        item.envelope.updated_at,
        item.envelope.deleted_at,
        item.envelope.v,
        Value::Object(body),
    )
    .map_err(|_| InboxStoreError::InvalidItem)
}

pub(super) fn from_opaque(
    record: &OpaqueSocialRecord,
    limits: RecordLimits,
    registry: &ExtRegistry,
) -> Result<InboxItem, InboxStoreError> {
    if record.record_kind != ITEM {
        return Err(InboxStoreError::InvalidItem);
    }
    let mut fields = record
        .value
        .as_object()
        .cloned()
        .ok_or(InboxStoreError::InvalidItem)?;
    if ENVELOPE_KEYS.iter().any(|key| fields.contains_key(*key)) {
        return Err(InboxStoreError::InvalidItem);
    }
    fields.insert("id".into(), json!(record.id.as_str()));
    fields.insert("rev".into(), json!(record.revision));
    fields.insert("updated_at".into(), json!(record.updated_at));
    fields.insert("deleted_at".into(), json!(record.deleted_at));
    fields.insert("v".into(), json!(record.v));
    InboxItem::from_value_with_policy(Value::Object(fields), limits, registry)
        .map_err(|_| InboxStoreError::InvalidItem)
}

pub(super) fn payload(
    item: &InboxItem,
    limits: RecordLimits,
    registry: &ExtRegistry,
) -> Result<String, InboxStoreError> {
    immutable_payload(
        item.to_value_with_policy(limits, registry)
            .map_err(|_| InboxStoreError::InvalidItem)?,
    )
}

pub(super) fn app_from_opaque(record: &OpaqueSocialRecord) -> Result<AppEntry, InboxStoreError> {
    let app: AppEntry =
        serde_json::from_value(record.value.clone()).map_err(|_| InboxStoreError::InvalidItem)?;
    if record.record_kind != APP
        || record.deleted_at.is_some()
        || app.app.is_empty()
        || app.name.is_empty()
        || app.version == 0
        || app_id(&app.app) != record.id
        || serde_json::to_value(&app).ok().as_ref() != Some(&record.value)
    {
        return Err(InboxStoreError::InvalidItem);
    }
    Ok(app)
}

pub(super) fn auxiliary(
    kind: &str,
    id: RecordId,
    existing: Option<&OpaqueSocialRecord>,
    value: Value,
) -> Result<OpaqueSocialRecord, InboxStoreError> {
    let revision = match existing {
        Some(row) if row.revision >= NO_EXPIRY_AT as u64 => {
            return Err(InboxStoreError::InvalidItem)
        }
        Some(row) => row.revision + 1,
        None => 0,
    };
    OpaqueSocialRecord::new(kind.to_owned(), id, revision, 0, None, 1, value)
        .map_err(|_| InboxStoreError::InvalidItem)
}
