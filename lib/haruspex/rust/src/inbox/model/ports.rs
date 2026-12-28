//! the inbox store and action handler ports, the kind registry, deterministic
//! item ids, and delivery receipt.

use async_trait::async_trait;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::Arc;

use crate::identity::PeerKey;
use crate::record::canonical_json;
use crate::record::Envelope;

use super::{
    validate_app_display, ActionResult, AppChange, AppDisplay, AppEntry, AppWrite, InboxAction,
    InboxActionFailure, InboxError, InboxItem, InboxItemBody, InboxItemDelivery, InboxQuery,
    InboxState, InboxStoreError, InsertResult, RegistryError,
};

#[async_trait]
pub trait InboxStore: Send + Sync {
    async fn insert_received(&self, item: &InboxItem) -> Result<InsertResult, InboxStoreError>;
    async fn get(&self, id: &str) -> Result<Option<InboxItem>, InboxStoreError>;
    async fn list(&self, query: &InboxQuery) -> Result<Vec<InboxItem>, InboxStoreError>;
    async fn set_state(
        &self,
        id: &str,
        expected_rev: u64,
        state: InboxState,
        now: i64,
    ) -> Result<InboxItem, InboxStoreError>;
    async fn expire_due(&self, now: i64) -> Result<Vec<String>, InboxStoreError>;
    async fn set_app_muted(&self, app: &str, muted: bool) -> Result<(), InboxStoreError>;
    async fn is_app_muted(&self, app: &str) -> Result<bool, InboxStoreError>;
    async fn register_app(&self, entry: &AppEntry) -> Result<(), RegistryError> {
        self.write_app(AppWrite::Register {
            entry: entry.clone(),
            if_absent: false,
        })
        .await
        .map(|_| ())
    }
    /// returns whether the store committed a change.
    async fn write_app(&self, write: AppWrite) -> Result<bool, RegistryError>;
    async fn get_app(&self, app: &str) -> Result<Option<AppEntry>, InboxStoreError>;
    async fn list_apps(&self) -> Result<Vec<AppEntry>, InboxStoreError>;
}

#[async_trait]
pub trait ActionHandler: Send + Sync {
    async fn handle(&self, item: &InboxItem, action: InboxAction) -> ActionResult;
}

#[derive(Default)]
pub struct InboxRegistry {
    handlers: HashMap<String, Arc<dyn ActionHandler>>,
    apps: HashMap<String, AppEntry>,
}

impl InboxRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register_handler(
        &mut self,
        kind: String,
        handler: Arc<dyn ActionHandler>,
    ) -> Result<(), RegistryError> {
        if kind.is_empty() {
            return Err(RegistryError::InvalidEntry);
        }
        if self.handlers.contains_key(&kind) {
            return Err(RegistryError::HandlerConflict);
        }
        self.handlers.insert(kind, handler);
        Ok(())
    }

    pub fn register_app(&mut self, entry: AppEntry) -> Result<(), RegistryError> {
        let mut write = AppWrite::Register {
            entry,
            if_absent: false,
        };
        write.validate()?;
        let previous = self.apps.get(write.id()).cloned();
        if let AppChange::Save(entry) = write.decide(previous)? {
            self.apps.insert(entry.app.clone(), *entry);
        }
        Ok(())
    }

    pub fn handler(&self, kind: &str) -> Option<Arc<dyn ActionHandler>> {
        self.handlers.get(kind).cloned()
    }
}

/// normalize before comparing against the stored entry at the same version.
pub(crate) fn normalize_app_entry(entry: &mut AppEntry) -> Result<(), RegistryError> {
    if entry.app.is_empty() || entry.name.is_empty() || entry.version == 0 {
        return Err(RegistryError::InvalidEntry);
    }
    let display = validate_app_display(&AppDisplay::new(
        entry.description.take(),
        entry.icon.take(),
    ))
    .map_err(RegistryError::InvalidDisplay)?;
    entry.description = display.description;
    entry.icon = display.icon;
    Ok(())
}

pub fn inbox_deterministic_id(
    from: &PeerKey,
    kind: &str,
    source_item_id: &str,
) -> Result<String, InboxError> {
    if kind.is_empty() || source_item_id.is_empty() {
        return Err(InboxError::InvalidItem);
    }
    let peer = from.canonical_text().map_err(|_| InboxError::InvalidItem)?;
    let canonical = serde_json::json!({
        "from": peer,
        "kind": kind,
        "source_item_id": source_item_id
    });
    let bytes = canonical_json(&canonical).map_err(|_| InboxError::InvalidItem)?;
    let digest = Sha256::digest(bytes.as_bytes());
    Ok(hex::encode(digest))
}

#[async_trait]
pub trait OwnKeyStore: Send + Sync {
    async fn list(&self) -> Result<Vec<PeerKey>, InboxStoreError>;
}

pub async fn receive_delivery(
    message: &InboxItemDelivery,
    now: i64,
    store: &dyn InboxStore,
    own_keys: &dyn OwnKeyStore,
) -> Result<InsertResult, InboxError> {
    if message.source_item_id.is_empty() || message.kind.is_empty() {
        return Err(InboxError::InvalidItem);
    }
    if !(0..=9_007_199_254_740_991).contains(&now) {
        return Err(InboxError::InvalidItem);
    }
    let own = own_keys.list().await.map_err(InboxError::Store)?;
    if !message.to.iter().any(|peer| own.contains(peer)) {
        return Err(InboxError::InvalidItem);
    }
    let id = inbox_deterministic_id(&message.from, &message.kind, &message.source_item_id)?;
    let mut envelope = Envelope::new(id, now).map_err(|_| InboxError::InvalidItem)?;
    envelope.rev = 1;
    let mut item = InboxItem::new(envelope, InboxItemBody::from_delivery(message))
        .map_err(|_| InboxError::InvalidItem)?;
    item.ext = message.ext.clone();
    item.extra = message.extra.clone();
    item.validate().map_err(|_| InboxError::InvalidItem)?;
    store
        .insert_received(&item)
        .await
        .map_err(InboxError::Store)
}

/// dispatch remains unavailable until caller authorization and fenced claims exist.
pub async fn dispatch_action(
    _id: &str,
    _expected_rev: u64,
    _action: InboxAction,
    _now: i64,
    _store: &dyn InboxStore,
    _registry: &InboxRegistry,
) -> Result<ActionResult, InboxError> {
    Ok(ActionResult::Failed(InboxActionFailure::Unavailable))
}
