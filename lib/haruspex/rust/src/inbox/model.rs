use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::Arc;

use crate::acl::Role;
use crate::identity::PeerKey;
use crate::record::canonical_json;
use crate::record::{Envelope, Enveloped, Ext, Extra, RecordBody, RecordLimits};

pub const NO_EXPIRY_AT: i64 = 9_007_199_254_740_991;

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum InboxState {
    New,
    Seen,
    Accepted,
    Declined,
    Dismissed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum InboxAction {
    Accept,
    Decline,
    Dismiss,
    Open,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[non_exhaustive]
pub struct InboxSummary {
    pub title: String,
    pub subtitle: Option<String>,
    pub thumbnail: Option<String>,
    pub message: Option<String>,
    #[serde(default, flatten)]
    unknown_fields: Extra,
}

impl InboxSummary {
    pub fn new(title: impl Into<String>) -> Self {
        Self {
            title: title.into(),
            subtitle: None,
            thumbnail: None,
            message: None,
            unknown_fields: Extra::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[non_exhaustive]
pub enum InboxOffer {
    Resource {
        resource: String,
        role: Role,
        #[serde(default, flatten)]
        unknown_fields: Extra,
    },
    Group {
        group: String,
        #[serde(default, flatten)]
        unknown_fields: Extra,
    },
}

impl InboxOffer {
    pub fn resource(resource: impl Into<String>, role: Role) -> Self {
        Self::Resource {
            resource: resource.into(),
            role,
            unknown_fields: Extra::new(),
        }
    }

    pub fn group(group: impl Into<String>) -> Self {
        Self::Group {
            group: group.into(),
            unknown_fields: Extra::new(),
        }
    }

    fn unknown_fields(&self) -> &Extra {
        match self {
            Self::Resource { unknown_fields, .. } | Self::Group { unknown_fields, .. } => {
                unknown_fields
            }
        }
    }

    fn unknown_fields_mut(&mut self) -> &mut Extra {
        match self {
            Self::Resource { unknown_fields, .. } | Self::Group { unknown_fields, .. } => {
                unknown_fields
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "target", rename_all = "snake_case")]
#[non_exhaustive]
pub enum OpenLink {
    App {
        url: String,
        #[serde(default, flatten)]
        unknown_fields: Extra,
    },
    Web {
        url: String,
        #[serde(default, flatten)]
        unknown_fields: Extra,
    },
}

impl OpenLink {
    pub fn app(url: impl Into<String>) -> Self {
        Self::App {
            url: url.into(),
            unknown_fields: Extra::new(),
        }
    }

    pub fn web(url: impl Into<String>) -> Self {
        Self::Web {
            url: url.into(),
            unknown_fields: Extra::new(),
        }
    }

    fn unknown_fields(&self) -> &Extra {
        match self {
            Self::App { unknown_fields, .. } | Self::Web { unknown_fields, .. } => unknown_fields,
        }
    }

    fn unknown_fields_mut(&mut self) -> &mut Extra {
        match self {
            Self::App { unknown_fields, .. } | Self::Web { unknown_fields, .. } => unknown_fields,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub struct AppEntry {
    pub app: String,
    pub name: String,
    pub icon: Option<String>,
    pub scheme: Option<String>,
    pub web_url_template: Option<String>,
    pub kinds: Vec<String>,
    pub version: u32,
}

impl AppEntry {
    /// creates an entry with no icon, scheme, URL template, or advertised kinds.
    pub fn new(app: impl Into<String>, name: impl Into<String>, version: u32) -> Self {
        Self {
            app: app.into(),
            name: name.into(),
            icon: None,
            scheme: None,
            web_url_template: None,
            kinds: Vec::new(),
            version,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub struct InboxItemBody {
    pub kind: String,
    pub app: String,
    pub from: PeerKey,
    pub to: Vec<PeerKey>,
    pub summary: InboxSummary,
    pub offer: Option<InboxOffer>,
    pub open: Vec<OpenLink>,
    pub actions: Vec<InboxAction>,
    pub state: InboxState,
    pub expires_at: i64,
    #[serde(default, flatten)]
    unknown_fields: Extra,
}

pub type InboxItem = Enveloped<InboxItemBody>;

impl InboxItemBody {
    pub fn from_delivery(message: &InboxItemDelivery) -> Self {
        Self {
            kind: message.kind.clone(),
            app: message.app.clone(),
            from: message.from.clone(),
            to: message.to.clone(),
            summary: message.summary.clone(),
            offer: message.offer.clone(),
            open: message.open.clone(),
            actions: message.actions.clone(),
            state: InboxState::New,
            expires_at: message.expires_at,
            unknown_fields: Extra::new(),
        }
    }
}

impl RecordBody for InboxItemBody {
    const KIND: &'static str = "inbox_item";
    const V: u32 = 1;

    fn validate(&self) -> Result<(), String> {
        self.validate_with_limits(RecordLimits::default())
    }

    fn validate_with_limits(&self, limits: RecordLimits) -> Result<(), String> {
        if self.kind.is_empty() || self.app.is_empty() {
            return Err("inbox kind and app must not be empty".into());
        }
        self.from
            .canonical_text()
            .map_err(|_| "invalid sender key")?;
        for peer in &self.to {
            peer.canonical_text().map_err(|_| "invalid recipient key")?;
        }
        if !(0..=NO_EXPIRY_AT).contains(&self.expires_at) {
            return Err("expiry must be a nonnegative safe integer".into());
        }
        if !self.unknown_fields.is_valid_with_limits(limits) {
            return Err("unknown inbox fields exceed record limits".into());
        }
        if !self.summary.unknown_fields.is_valid_with_limits(limits)
            || self
                .offer
                .as_ref()
                .is_some_and(|offer| !offer.unknown_fields().is_valid_with_limits(limits))
            || self
                .open
                .iter()
                .any(|link| !link.unknown_fields().is_valid_with_limits(limits))
        {
            return Err("unknown nested inbox fields exceed record limits".into());
        }
        Ok(())
    }

    fn from_value_with_limits(
        value: serde_json::Value,
        limits: RecordLimits,
    ) -> Result<Self, String> {
        let mut fields = value
            .as_object()
            .cloned()
            .ok_or_else(|| "inbox body must be an object".to_owned())?;
        let known = [
            "kind",
            "app",
            "from",
            "to",
            "summary",
            "offer",
            "open",
            "actions",
            "state",
            "expires_at",
        ];
        let unknown = fields
            .iter()
            .filter(|(key, _)| !known.contains(&key.as_str()))
            .map(|(key, value)| (key.clone(), value.clone()))
            .collect();
        fields.retain(|key, _| known.contains(&key.as_str()));
        let mut body: Self = serde_json::from_value(serde_json::Value::Object(fields))
            .map_err(|error| error.to_string())?;
        body.unknown_fields =
            Extra::from_value_with_limits(serde_json::Value::Object(unknown), limits);
        body.summary.unknown_fields = nested_unknown(
            value.get("summary"),
            &["title", "subtitle", "thumbnail", "message"],
            limits,
        );
        if let Some(offer) = &mut body.offer {
            let known: &[&str] = match offer {
                InboxOffer::Resource { .. } => &["kind", "resource", "role"],
                InboxOffer::Group { .. } => &["kind", "group"],
            };
            *offer.unknown_fields_mut() = nested_unknown(value.get("offer"), known, limits);
        }
        if let Some(raw_links) = value.get("open").and_then(serde_json::Value::as_array) {
            for (link, raw) in body.open.iter_mut().zip(raw_links) {
                *link.unknown_fields_mut() = nested_unknown(Some(raw), &["target", "url"], limits);
            }
        }
        Ok(body)
    }

    fn unknown_fields(&self) -> &Extra {
        &self.unknown_fields
    }

    fn index(&self) -> Vec<(String, String)> {
        vec![("app".to_owned(), self.app.clone())]
    }
}

fn nested_unknown(
    value: Option<&serde_json::Value>,
    known: &[&str],
    limits: RecordLimits,
) -> Extra {
    let fields = value
        .and_then(serde_json::Value::as_object)
        .map(|object| {
            object
                .iter()
                .filter(|(key, _)| !known.contains(&key.as_str()))
                .map(|(key, value)| (key.clone(), value.clone()))
                .collect()
        })
        .unwrap_or_default();
    Extra::from_value_with_limits(serde_json::Value::Object(fields), limits)
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub struct InboxItemDelivery {
    pub source_item_id: String,
    pub kind: String,
    pub app: String,
    pub from: PeerKey,
    pub to: Vec<PeerKey>,
    pub summary: InboxSummary,
    pub offer: Option<InboxOffer>,
    pub open: Vec<OpenLink>,
    pub actions: Vec<InboxAction>,
    pub expires_at: i64,
    pub ext: Ext,
    pub extra: Extra,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub struct InboxQuery {
    pub app: Option<String>,
    pub states: Option<Vec<InboxState>>,
    pub limit: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InsertResult {
    Inserted,
    Duplicate,
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum InboxStoreError {
    NotFound,
    IdCollision,
    RevisionConflict,
    InvalidItem,
    Unavailable,
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum RegistryError {
    InvalidEntry,
    StaleVersion,
    VersionConflict,
    HandlerConflict,
    Store(InboxStoreError),
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum InboxActionFailure {
    Unavailable,
    InvalidAction,
    HandlerFailed { code: String, retryable: bool },
}

#[derive(Debug, Clone, PartialEq)]
#[non_exhaustive]
pub enum ActionResult {
    Done,
    NeedsApp { open: Vec<OpenLink> },
    Failed(InboxActionFailure),
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum InboxError {
    InvalidItem,
    IdCollision,
    UnsupportedAction,
    Store(InboxStoreError),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[non_exhaustive]
pub enum ShareRecipient {
    Friend { peer: PeerKey },
    Group { group: String },
}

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
    async fn register_app(&self, entry: &AppEntry) -> Result<(), RegistryError>;
    async fn get_app(&self, app: &str) -> Result<Option<AppEntry>, InboxStoreError>;
    async fn list_apps(&self) -> Result<Vec<AppEntry>, InboxStoreError>;
}

#[async_trait]
pub trait ActionHandler: Send + Sync {
    async fn handle(&self, item: &InboxItem, action: InboxAction) -> ActionResult;
}

pub struct InboxRegistry {
    handlers: HashMap<String, Arc<dyn ActionHandler>>,
    apps: HashMap<String, AppEntry>,
}

impl InboxRegistry {
    pub fn new() -> Self {
        Self {
            handlers: HashMap::new(),
            apps: HashMap::new(),
        }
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
        if entry.app.is_empty() || entry.name.is_empty() || entry.version == 0 {
            return Err(RegistryError::InvalidEntry);
        }
        match self.apps.get(&entry.app) {
            None => {
                self.apps.insert(entry.app.clone(), entry);
                Ok(())
            }
            Some(existing) if entry.version < existing.version => Err(RegistryError::StaleVersion),
            Some(existing) if entry.version == existing.version => {
                if existing == &entry {
                    Ok(())
                } else {
                    Err(RegistryError::VersionConflict)
                }
            }
            Some(_) => {
                self.apps.insert(entry.app.clone(), entry);
                Ok(())
            }
        }
    }

    pub fn handler(&self, kind: &str) -> Option<Arc<dyn ActionHandler>> {
        self.handlers.get(kind).cloned()
    }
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
    if now < 0 || now > 9_007_199_254_740_991 {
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
