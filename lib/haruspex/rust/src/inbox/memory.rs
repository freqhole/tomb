use async_trait::async_trait;
use std::collections::{HashMap, HashSet};
use std::sync::Mutex;

use super::model::{
    AppEntry, InboxItem, InboxQuery, InboxState, InboxStore, InboxStoreError, InsertResult,
    RegistryError, NO_EXPIRY_AT,
};
use super::state::{immutable_payload, transition, validate_time};

#[derive(Default)]
pub struct MemoryInboxStore {
    items: Mutex<HashMap<String, InboxItem>>,
    payloads: Mutex<HashMap<String, String>>,
    apps: Mutex<HashMap<String, AppEntry>>,
    muted: Mutex<HashSet<String>>,
}

impl MemoryInboxStore {
    pub fn new() -> Self {
        Self::default()
    }

    fn payload(item: &InboxItem) -> Result<String, InboxStoreError> {
        let value = serde_json::to_value(item).map_err(|_| InboxStoreError::InvalidItem)?;
        immutable_payload(value)
    }
}

#[async_trait]
impl InboxStore for MemoryInboxStore {
    async fn insert_received(&self, item: &InboxItem) -> Result<InsertResult, InboxStoreError> {
        let mut items = self
            .items
            .lock()
            .map_err(|_| InboxStoreError::Unavailable)?;
        let mut payloads = self
            .payloads
            .lock()
            .map_err(|_| InboxStoreError::Unavailable)?;
        let payload = Self::payload(item)?;
        if let Some(existing) = items.get(&item.envelope.id) {
            if payloads.get(&existing.envelope.id).map(String::as_str) != Some(payload.as_str()) {
                return Err(InboxStoreError::IdCollision);
            }

            return Ok(InsertResult::Duplicate);
        }
        let id = item.envelope.id.clone();
        payloads.insert(id.clone(), payload);
        items.insert(id, item.clone());
        Ok(InsertResult::Inserted)
    }

    async fn get(&self, id: &str) -> Result<Option<InboxItem>, InboxStoreError> {
        let items = self
            .items
            .lock()
            .map_err(|_| InboxStoreError::Unavailable)?;
        Ok(items.get(id).cloned())
    }

    async fn list(&self, query: &InboxQuery) -> Result<Vec<InboxItem>, InboxStoreError> {
        let items = self
            .items
            .lock()
            .map_err(|_| InboxStoreError::Unavailable)?;
        let states = query
            .states
            .as_ref()
            .map(|values| values.iter().cloned().collect::<HashSet<_>>());
        let mut rows: Vec<_> = items
            .values()
            .filter(|item| item.envelope.deleted_at.is_none())
            .filter(|item| {
                query
                    .app
                    .as_ref()
                    .map(|app| &item.app == app)
                    .unwrap_or(true)
            })
            .filter(|item| {
                states
                    .as_ref()
                    .map(|set| set.contains(&item.state))
                    .unwrap_or(true)
            })
            .cloned()
            .collect();
        rows.sort_by(|left, right| {
            right
                .envelope
                .updated_at
                .cmp(&left.envelope.updated_at)
                .then_with(|| left.envelope.id.cmp(&right.envelope.id))
        });
        rows.truncate(query.limit as usize);
        Ok(rows)
    }

    async fn set_state(
        &self,
        id: &str,
        expected_rev: u64,
        state: InboxState,
        now: i64,
    ) -> Result<InboxItem, InboxStoreError> {
        validate_time(now)?;
        let mut items = self
            .items
            .lock()
            .map_err(|_| InboxStoreError::Unavailable)?;
        let item = items.get_mut(id).ok_or(InboxStoreError::NotFound)?;
        transition(item, expected_rev, state, now)?;
        Ok(item.clone())
    }

    async fn expire_due(&self, now: i64) -> Result<Vec<String>, InboxStoreError> {
        validate_time(now)?;
        let mut items = self
            .items
            .lock()
            .map_err(|_| InboxStoreError::Unavailable)?;
        if items.values().any(|item| {
            item.envelope.deleted_at.is_none()
                && item.expires_at != NO_EXPIRY_AT
                && item.expires_at <= now
                && item.envelope.rev >= NO_EXPIRY_AT as u64
        }) {
            return Err(InboxStoreError::InvalidItem);
        }
        let mut ids = Vec::new();
        for item in items.values_mut() {
            if item.envelope.deleted_at.is_some()
                || item.expires_at == NO_EXPIRY_AT
                || item.expires_at > now
            {
                continue;
            }
            item.envelope.deleted_at = Some(now);
            item.envelope.updated_at = now;
            item.envelope.rev += 1;
            ids.push(item.envelope.id.clone());
        }
        ids.sort();
        Ok(ids)
    }

    async fn set_app_muted(&self, app: &str, muted: bool) -> Result<(), InboxStoreError> {
        let mut set = self
            .muted
            .lock()
            .map_err(|_| InboxStoreError::Unavailable)?;
        if muted {
            set.insert(app.to_owned());
        } else {
            set.remove(app);
        }
        Ok(())
    }

    async fn is_app_muted(&self, app: &str) -> Result<bool, InboxStoreError> {
        let set = self
            .muted
            .lock()
            .map_err(|_| InboxStoreError::Unavailable)?;
        Ok(set.contains(app))
    }

    async fn register_app(&self, entry: &AppEntry) -> Result<(), RegistryError> {
        if entry.app.is_empty() || entry.name.is_empty() || entry.version == 0 {
            return Err(RegistryError::InvalidEntry);
        }
        let mut apps = self
            .apps
            .lock()
            .map_err(|_| RegistryError::Store(InboxStoreError::Unavailable))?;
        match apps.get(&entry.app) {
            None => {
                apps.insert(entry.app.clone(), entry.clone());
                Ok(())
            }
            Some(existing) if entry.version < existing.version => Err(RegistryError::StaleVersion),
            Some(existing) if entry.version == existing.version => {
                if existing == entry {
                    Ok(())
                } else {
                    Err(RegistryError::VersionConflict)
                }
            }
            Some(_) => {
                apps.insert(entry.app.clone(), entry.clone());
                Ok(())
            }
        }
    }

    async fn get_app(&self, app: &str) -> Result<Option<AppEntry>, InboxStoreError> {
        let apps = self.apps.lock().map_err(|_| InboxStoreError::Unavailable)?;
        Ok(apps.get(app).cloned())
    }

    async fn list_apps(&self) -> Result<Vec<AppEntry>, InboxStoreError> {
        let apps = self.apps.lock().map_err(|_| InboxStoreError::Unavailable)?;
        Ok(apps.values().cloned().collect())
    }
}
