//! the `InboxStore` impl for [`SocialInboxStore`].

use async_trait::async_trait;
use serde_json::{json, Value};

use crate::inbox::model::AppChange;
use crate::inbox::state::{transition, validate_time};
use crate::inbox::{
    AppEntry, AppWrite, InboxItem, InboxQuery, InboxState, InboxStore, InboxStoreError,
    InsertResult, RegistryError, NO_EXPIRY_AT,
};

use super::records::{
    app_from_opaque, app_id, auxiliary, from_opaque, payload, record_id, to_opaque,
};
use super::{SocialInboxStore, APP, ITEM, MUTE};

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
                        .filter(|item| query.app.as_ref().is_none_or(|app| &item.app == app))
                        .filter(|item| {
                            query
                                .states
                                .as_ref()
                                .is_none_or(|states| states.contains(&item.state))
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

    async fn write_app(&self, mut write: AppWrite) -> Result<bool, RegistryError> {
        write.validate()?;
        let id = app_id(write.id());
        let limits = self.opaque_limits;
        self.transaction(move |tx| {
            let id = id.clone();
            let write = write.clone();
            Box::pin(async move {
                let existing = tx.load_opaque(APP, &id, limits).await?;
                let live = existing.as_ref().filter(|row| row.deleted_at.is_none());
                let previous = match live.map(app_from_opaque).transpose() {
                    Ok(previous) => previous,
                    Err(error) => return Ok((Err(error), false)),
                };
                let (value, deleted_at) = match write.decide(previous) {
                    Err(error) => return Ok((Ok(Err(error)), false)),
                    Ok(AppChange::Unchanged) => return Ok((Ok(Ok(false)), false)),
                    Ok(AppChange::Save(entry)) => match serde_json::to_value(entry) {
                        Ok(value) => (value, None),
                        Err(_) => return Ok((Err(InboxStoreError::InvalidItem), false)),
                    },
                    Ok(AppChange::Remove) => {
                        let row = live.expect("remove is only decided for a live entry");
                        (row.value.clone(), Some(row.updated_at))
                    }
                };
                let mut next = match auxiliary(APP, id.clone(), existing.as_ref(), value) {
                    Ok(next) => next,
                    Err(error) => return Ok((Err(error), false)),
                };
                next.deleted_at = deleted_at;
                tx.compare_exchange_opaque(
                    APP,
                    &id,
                    existing.as_ref().map(|row| row.revision),
                    next,
                    limits,
                )
                .await?;
                Ok((Ok(Ok(true)), true))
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
                Ok((
                    existing
                        .as_ref()
                        .filter(|row| row.deleted_at.is_none())
                        .map(app_from_opaque)
                        .transpose(),
                    false,
                ))
            })
        })
        .await
    }

    async fn list_apps(&self) -> Result<Vec<AppEntry>, InboxStoreError> {
        let limits = self.opaque_limits;
        self.transaction(move |tx| {
            Box::pin(async move {
                let records = tx.list_opaque(APP, limits).await?;
                Ok((
                    records
                        .iter()
                        .filter(|row| row.deleted_at.is_none())
                        .map(app_from_opaque)
                        .collect(),
                    false,
                ))
            })
        })
        .await
    }
}
