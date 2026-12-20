use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use async_trait::async_trait;
use serde_json::{json, Value};

use crate::record::{ExtRegistry, RecordLimits};
use crate::social::{
    OpaqueSocialRecord, RecordId, SocialStore, SocialStoreError, SocialTransaction,
};

use super::state::{immutable_payload, transition, validate_time};
use super::{
    AppEntry, InboxItem, InboxQuery, InboxState, InboxStore, InboxStoreError, InsertResult,
    RegistryError, NO_EXPIRY_AT,
};

const ITEM: &str = "inbox_item";
const APP: &str = "inbox_app";
const MUTE: &str = "inbox_mute";
const MAX_ATTEMPTS: usize = 16;
const ENVELOPE_KEYS: [&str; 5] = ["id", "rev", "updated_at", "deleted_at", "v"];

type Step<'a, T> = Pin<
    Box<
        dyn Future<Output = Result<(Result<T, InboxStoreError>, bool), SocialStoreError>>
            + Send
            + 'a,
    >,
>;

/// an inbox adapter over an owner-bound social store.
pub struct SocialInboxStore {
    store: Arc<dyn SocialStore>,
    limits: RecordLimits,
    registry: ExtRegistry,
    opaque_limits: RecordLimits,
}

impl SocialInboxStore {
    /// opaque limits bound the entire stored body, separately from record bag limits.
    pub fn new(
        store: Arc<dyn SocialStore>,
        limits: RecordLimits,
        registry: ExtRegistry,
        opaque_limits: RecordLimits,
    ) -> Self {
        Self {
            store,
            limits,
            registry,
            opaque_limits,
        }
    }

    async fn transaction<T, F>(&self, operation: F) -> Result<T, InboxStoreError>
    where
        T: Send + 'static,
        F: for<'a> Fn(&'a mut (dyn SocialTransaction + 'static)) -> Step<'a, T> + Send + Sync,
    {
        for _ in 0..MAX_ATTEMPTS {
            let mut tx = match self.store.begin().await {
                Ok(tx) => tx,
                Err(SocialStoreError::Conflict { .. }) => continue,
                Err(_) => return Err(InboxStoreError::Unavailable),
            };
            let outcome = operation(tx.as_mut()).await;
            match outcome {
                Ok((Ok(value), true)) => match tx.commit().await {
                    Ok(()) => return Ok(value),
                    Err(SocialStoreError::Conflict { .. }) => continue,
                    Err(_) => return Err(InboxStoreError::Unavailable),
                },
                Ok((result, _)) => {
                    tx.rollback_checked()
                        .await
                        .map_err(|_| InboxStoreError::Unavailable)?;
                    return result;
                }
                Err(SocialStoreError::Conflict { .. }) => {
                    tx.rollback_checked()
                        .await
                        .map_err(|_| InboxStoreError::Unavailable)?;
                }
                Err(_) => {
                    tx.rollback_checked()
                        .await
                        .map_err(|_| InboxStoreError::Unavailable)?;
                    return Err(InboxStoreError::Unavailable);
                }
            }
        }
        Err(InboxStoreError::Unavailable)
    }
}

fn record_id(value: &str) -> Result<RecordId, InboxStoreError> {
    RecordId::new(value).map_err(|_| InboxStoreError::InvalidItem)
}

fn app_id(app: &str) -> RecordId {
    RecordId::new(format!("app:{app}")).expect("app prefix is nonempty")
}

fn to_opaque(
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

fn from_opaque(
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

fn payload(
    item: &InboxItem,
    limits: RecordLimits,
    registry: &ExtRegistry,
) -> Result<String, InboxStoreError> {
    immutable_payload(
        item.to_value_with_policy(limits, registry)
            .map_err(|_| InboxStoreError::InvalidItem)?,
    )
}

fn app_from_opaque(record: &OpaqueSocialRecord) -> Result<AppEntry, InboxStoreError> {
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

fn auxiliary(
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

#[async_trait]
impl InboxStore for SocialInboxStore {
    async fn insert_received(&self, item: &InboxItem) -> Result<InsertResult, InboxStoreError> {
        let next = to_opaque(item, self.limits, &self.registry)?;
        let incoming = payload(item, self.limits, &self.registry)?;
        let limits = self.limits;
        let opaque_limits = self.opaque_limits;
        let registry = self.registry.clone();
        self.transaction(move |tx| {
            let next = next.clone();
            let incoming = incoming.clone();
            let registry = registry.clone();
            Box::pin(async move {
                if let Some(record) = tx.load_opaque(ITEM, &next.id, opaque_limits).await? {
                    let result = from_opaque(&record, limits, &registry)
                        .and_then(|item| payload(&item, limits, &registry))
                        .and_then(|existing| {
                            if existing == incoming {
                                Ok(InsertResult::Duplicate)
                            } else {
                                Err(InboxStoreError::IdCollision)
                            }
                        });
                    return Ok((result, false));
                }
                tx.compare_exchange_opaque(ITEM, &next.id, None, next.clone(), opaque_limits)
                    .await?;
                Ok((Ok(InsertResult::Inserted), true))
            })
        })
        .await
    }

    async fn get(&self, id: &str) -> Result<Option<InboxItem>, InboxStoreError> {
        if id.is_empty() {
            return Ok(None);
        }
        let id = record_id(id)?;
        let limits = self.limits;
        let opaque_limits = self.opaque_limits;
        let registry = self.registry.clone();
        self.transaction(move |tx| {
            let id = id.clone();
            let registry = registry.clone();
            Box::pin(async move {
                let record = tx.load_opaque(ITEM, &id, opaque_limits).await?;
                Ok((
                    record
                        .as_ref()
                        .map(|row| from_opaque(row, limits, &registry))
                        .transpose(),
                    false,
                ))
            })
        })
        .await
    }

    async fn list(&self, query: &InboxQuery) -> Result<Vec<InboxItem>, InboxStoreError> {
        let query = query.clone();
        let limits = self.limits;
        let opaque_limits = self.opaque_limits;
        let registry = self.registry.clone();
        self.transaction(move |tx| {
            let query = query.clone();
            let registry = registry.clone();
            Box::pin(async move {
                let records = tx.list_opaque(ITEM, opaque_limits).await?;
                let items = records
                    .iter()
                    .map(|row| from_opaque(row, limits, &registry))
                    .collect::<Result<Vec<_>, _>>();
                let result = items.map(|items| {
                    let mut items: Vec<_> = items
                        .into_iter()
                        .filter(|item| item.envelope.deleted_at.is_none())
                        .filter(|item| query.app.as_ref().map_or(true, |app| &item.app == app))
                        .filter(|item| {
                            query
                                .states
                                .as_ref()
                                .map_or(true, |states| states.contains(&item.state))
                        })
                        .collect();
                    items.sort_by(|left, right| {
                        right
                            .envelope
                            .updated_at
                            .cmp(&left.envelope.updated_at)
                            .then_with(|| left.envelope.id.cmp(&right.envelope.id))
                    });
                    items.truncate(query.limit as usize);
                    items
                });
                Ok((result, false))
            })
        })
        .await
    }

    async fn set_state(
        &self,
        id: &str,
        expected_rev: u64,
        state: InboxState,
        now: i64,
    ) -> Result<InboxItem, InboxStoreError> {
        validate_time(now)?;
        if id.is_empty() {
            return Err(InboxStoreError::NotFound);
        }
        let id = record_id(id)?;
        let limits = self.limits;
        let opaque_limits = self.opaque_limits;
        let registry = self.registry.clone();
        self.transaction(move |tx| {
            let id = id.clone();
            let state = state.clone();
            let registry = registry.clone();
            Box::pin(async move {
                let Some(record) = tx.load_opaque(ITEM, &id, opaque_limits).await? else {
                    return Ok((Err(InboxStoreError::NotFound), false));
                };
                let item = from_opaque(&record, limits, &registry).and_then(|mut item| {
                    transition(&mut item, expected_rev, state, now)?;
                    Ok(item)
                });
                let item = match item {
                    Ok(item) => item,
                    Err(error) => return Ok((Err(error), false)),
                };
                let next = match to_opaque(&item, limits, &registry) {
                    Ok(next) => next,
                    Err(error) => return Ok((Err(error), false)),
                };
                tx.compare_exchange_opaque(ITEM, &id, Some(expected_rev), next, opaque_limits)
                    .await?;
                Ok((Ok(item), true))
            })
        })
        .await
    }

    async fn expire_due(&self, now: i64) -> Result<Vec<String>, InboxStoreError> {
        validate_time(now)?;
        let limits = self.limits;
        let opaque_limits = self.opaque_limits;
        let registry = self.registry.clone();
        self.transaction(move |tx| {
            let registry = registry.clone();
            Box::pin(async move {
                let records = tx.list_opaque(ITEM, opaque_limits).await?;
                let items = records
                    .iter()
                    .map(|row| from_opaque(row, limits, &registry))
                    .collect::<Result<Vec<_>, _>>();
                let items = match items {
                    Ok(items) => items,
                    Err(error) => return Ok((Err(error), false)),
                };
                let due: Vec<_> = items
                    .into_iter()
                    .filter(|item| {
                        item.envelope.deleted_at.is_none()
                            && item.expires_at != NO_EXPIRY_AT
                            && item.expires_at <= now
                    })
                    .collect();
                if due
                    .iter()
                    .any(|item| item.envelope.rev >= NO_EXPIRY_AT as u64)
                {
                    return Ok((Err(InboxStoreError::InvalidItem), false));
                }
                let mut ids = Vec::new();
                for mut item in due {
                    let expected = item.envelope.rev;
                    item.envelope.rev += 1;
                    item.envelope.updated_at = now;
                    item.envelope.deleted_at = Some(now);
                    let next = match to_opaque(&item, limits, &registry) {
                        Ok(next) => next,
                        Err(error) => return Ok((Err(error), false)),
                    };
                    tx.compare_exchange_opaque(
                        ITEM,
                        &next.id,
                        Some(expected),
                        next.clone(),
                        opaque_limits,
                    )
                    .await?;
                    ids.push(item.envelope.id);
                }
                ids.sort();
                let changed = !ids.is_empty();
                Ok((Ok(ids), changed))
            })
        })
        .await
    }

    async fn set_app_muted(&self, app: &str, muted: bool) -> Result<(), InboxStoreError> {
        let id = app_id(app);
        let limits = self.opaque_limits;
        self.transaction(move |tx| {
            let id = id.clone();
            Box::pin(async move {
                let existing = tx.load_opaque(MUTE, &id, limits).await?;
                let current = match existing.as_ref() {
                    None => false,
                    Some(row) if row.deleted_at.is_none() => {
                        match row.value.get("muted").and_then(Value::as_bool) {
                            Some(value) => value,
                            None => return Ok((Err(InboxStoreError::InvalidItem), false)),
                        }
                    }

                    Some(_) => return Ok((Err(InboxStoreError::InvalidItem), false)),
                };
                if current == muted {
                    return Ok((Ok(()), false));
                }
                let next = match auxiliary(
                    MUTE,
                    id.clone(),
                    existing.as_ref(),
                    json!({ "muted": muted }),
                ) {
                    Ok(next) => next,
                    Err(error) => return Ok((Err(error), false)),
                };
                tx.compare_exchange_opaque(
                    MUTE,
                    &id,
                    existing.as_ref().map(|row| row.revision),
                    next,
                    limits,
                )
                .await?;
                Ok((Ok(()), true))
            })
        })
        .await
    }

    async fn is_app_muted(&self, app: &str) -> Result<bool, InboxStoreError> {
        let id = app_id(app);
        let limits = self.opaque_limits;
        self.transaction(move |tx| {
            let id = id.clone();
            Box::pin(async move {
                let existing = tx.load_opaque(MUTE, &id, limits).await?;
                let result = match existing {
                    None => Ok(false),
                    Some(row) if row.deleted_at.is_none() => row
                        .value
                        .get("muted")
                        .and_then(Value::as_bool)
                        .ok_or(InboxStoreError::InvalidItem),
                    Some(_) => Err(InboxStoreError::InvalidItem),
                };
                Ok((result, false))
            })
        })
        .await
    }

    async fn register_app(&self, entry: &AppEntry) -> Result<(), RegistryError> {
        if entry.app.is_empty() || entry.name.is_empty() || entry.version == 0 {
            return Err(RegistryError::InvalidEntry);
        }
        let entry = entry.clone();
        let id = app_id(&entry.app);
        let limits = self.opaque_limits;
        self.transaction(move |tx| {
            let id = id.clone();
            let entry = entry.clone();
            Box::pin(async move {
                let existing = tx.load_opaque(APP, &id, limits).await?;
                if let Some(record) = &existing {
                    let previous = match app_from_opaque(record) {
                        Ok(value) => value,
                        Err(error) => return Ok((Err(error), false)),
                    };
                    if entry.version < previous.version {
                        return Ok((Ok(Err(RegistryError::StaleVersion)), false));
                    }
                    if entry.version == previous.version {
                        let result = if entry == previous {
                            Ok(())
                        } else {
                            Err(RegistryError::VersionConflict)
                        };
                        return Ok((Ok(result), false));
                    }
                }
                let value = match serde_json::to_value(&entry) {
                    Ok(value) => value,
                    Err(_) => return Ok((Err(InboxStoreError::InvalidItem), false)),
                };
                let next = match auxiliary(APP, id.clone(), existing.as_ref(), value) {
                    Ok(next) => next,
                    Err(error) => return Ok((Err(error), false)),
                };
                tx.compare_exchange_opaque(
                    APP,
                    &id,
                    existing.as_ref().map(|row| row.revision),
                    next,
                    limits,
                )
                .await?;
                Ok((Ok(Ok(())), true))
            })
        })
        .await
        .map_err(RegistryError::Store)?
    }

    async fn get_app(&self, app: &str) -> Result<Option<AppEntry>, InboxStoreError> {
        let id = app_id(app);
        let limits = self.opaque_limits;
        self.transaction(move |tx| {
            let id = id.clone();
            Box::pin(async move {
                let existing = tx.load_opaque(APP, &id, limits).await?;
                Ok((existing.as_ref().map(app_from_opaque).transpose(), false))
            })
        })
        .await
    }

    async fn list_apps(&self) -> Result<Vec<AppEntry>, InboxStoreError> {
        let limits = self.opaque_limits;
        self.transaction(move |tx| {
            Box::pin(async move {
                let records = tx.list_opaque(APP, limits).await?;
                Ok((records.iter().map(app_from_opaque).collect(), false))
            })
        })
        .await
    }
}
