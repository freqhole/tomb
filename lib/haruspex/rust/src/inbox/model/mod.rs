//! inbox contracts: item states and actions, app entries, queries, errors and
//! share recipients. the record body lives in `body`, the ports, registry and
//! delivery receipt in `ports`.

use serde::{Deserialize, Serialize};
use zod_gen_derive::ZodSchema;

use crate::identity::PeerKey;
use crate::record::Extra;
use crate::social::UnixMillis;

mod app_display;
mod app_write;
mod body;
mod ports;

pub use app_display::{
    validate_app_display, AppDisplay, AppDisplayError, APP_DESCRIPTION_MAX_CHARS,
    APP_ICON_MAX_BYTES, APP_ICON_MIME_TYPES,
};
pub(crate) use app_write::AppChange;
pub use app_write::{AppPatch, AppWrite};
pub use body::{InboxItem, InboxItemBody, InboxItemDelivery, InboxOffer, OpenLink};
pub(crate) use ports::normalize_app_entry;
pub use ports::{
    dispatch_action, inbox_deterministic_id, receive_delivery, ActionHandler, InboxRegistry,
    InboxStore, OwnKeyStore,
};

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

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, ZodSchema)]
#[non_exhaustive]
pub enum AppVisibility {
    #[default]
    #[serde(rename = "public")]
    Public,
    #[serde(rename = "invite_only")]
    InviteOnly,
}

impl AppVisibility {
    pub(crate) fn deserialize_optional<'de, D: serde::Deserializer<'de>>(
        value: D,
    ) -> Result<Option<Self>, D::Error> {
        Self::deserialize(value).map(Some)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub struct AppEntry {
    pub app: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub icon: Option<String>,
    /// an omitted class is public for compatibility with existing registrations.
    #[serde(
        default,
        deserialize_with = "AppVisibility::deserialize_optional",
        skip_serializing_if = "Option::is_none"
    )]
    pub visibility: Option<AppVisibility>,
    pub scheme: Option<String>,
    pub web_url_template: Option<String>,
    pub kinds: Vec<String>,
    pub version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay: Option<AppRelay>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ZodSchema)]
#[non_exhaustive]
pub struct AppRelay {
    pub key: PeerKey,
    #[serde(default)]
    pub provides: bool,
    #[serde(rename = "checkedAt", default, skip_serializing_if = "Option::is_none")]
    pub checked_at: Option<UnixMillis>,
}

impl AppRelay {
    pub fn new(key: PeerKey) -> Self {
        Self {
            key,
            provides: false,
            checked_at: None,
        }
    }
}

impl AppEntry {
    /// creates an entry with no description, icon, scheme, URL template, or advertised kinds.
    pub fn new(app: impl Into<String>, name: impl Into<String>, version: u32) -> Self {
        Self {
            app: app.into(),
            name: name.into(),
            description: None,
            icon: None,
            visibility: None,
            scheme: None,
            web_url_template: None,
            kinds: Vec::new(),
            version,
            relay: None,
        }
    }

    pub(crate) fn is_discoverable(&self) -> bool {
        self.visibility.unwrap_or_default() == AppVisibility::Public
    }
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
    InvalidDisplay(AppDisplayError),
    NotFound,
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
