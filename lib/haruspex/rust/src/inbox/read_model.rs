//! transport-neutral inbox and notification contracts.

use std::{collections::BTreeMap, sync::Arc};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use zod_gen::{
    zod_array, zod_enum, zod_nullable, zod_number, zod_object, zod_record, zod_string, ZodSchema,
};
use zod_gen_derive::ZodSchema;

use super::OpenLink;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ZodSchema)]
pub enum InboxEntryState {
    #[serde(rename = "unread")]
    Unread,
    #[serde(rename = "read")]
    Read,
    #[serde(rename = "resolved")]
    Resolved,
    #[serde(rename = "ignored")]
    Ignored,
    #[serde(rename = "dismissed")]
    Dismissed,
}

impl InboxEntryState {
    pub(crate) fn handled(self) -> bool {
        !matches!(self, Self::Unread | Self::Read)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ZodSchema)]
pub struct InboxResolution {
    pub how: String,
    pub at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct EntryStatus {
    pub state: InboxEntryState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolution: Option<InboxResolution>,
}

impl EntryStatus {
    pub(crate) fn valid(&self) -> bool {
        self.resolution.as_ref().is_none_or(|resolution| {
            !resolution.how.is_empty() && crate::social::UnixMillis::new(resolution.at).is_ok()
        })
    }
}

/// kind names are strings so hosts can carry future and `app:<id>/<kind>` kinds.
pub type InboxKind = String;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ZodSchema)]
pub struct InboxPerson {
    pub id: crate::identity::PeerKey,
    pub name: String,
    pub initials: String,
    pub tone: String,
    pub description: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profile: Option<crate::social::ContactProfile>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InboxMessage {
    pub key: String,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub values: BTreeMap<String, Value>,
}

// `values` is a `BTreeMap`, which zod_gen has no schema for.
impl ZodSchema for InboxMessage {
    fn zod_schema() -> String {
        let values = format!(
            "{}.optional()",
            <std::collections::HashMap<String, Value>>::zod_schema()
        );
        zod_object(&[("key", zod_string()), ("values", &values)])
    }
}

impl InboxMessage {
    pub(crate) fn key(key: &str) -> Self {
        Self {
            key: key.to_owned(),
            values: BTreeMap::new(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ZodSchema)]
pub enum InboxActionRole {
    #[serde(rename = "primary")]
    Primary,
    #[serde(rename = "secondary")]
    Secondary,
    #[serde(rename = "destructive")]
    Destructive,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ZodSchema)]
pub struct InboxEntryAction {
    pub id: String,
    pub label: String,
    pub role: InboxActionRole,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ZodSchema)]
pub struct InboxTarget {
    pub kind: InboxKind,
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ZodSchema)]
pub struct InboxEntry {
    pub id: String,
    pub kind: InboxKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from: Option<InboxPerson>,
    pub summary: InboxMessage,
    #[serde(rename = "createdAt")]
    pub created_at: i64,
    pub state: InboxEntryState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolution: Option<InboxResolution>,
    pub actions: Vec<InboxEntryAction>,
    pub target: InboxTarget,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum InboxSelection<T> {
    One(T),
    Many(Vec<T>),
}

impl<T: PartialEq> InboxSelection<T> {
    pub(crate) fn includes(&self, item: Option<&T>) -> bool {
        match self {
            Self::One(value) => item == Some(value),
            Self::Many(values) => {
                values.is_empty() || item.is_some_and(|item| values.contains(item))
            }
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct InboxFilter {
    pub kind: Option<InboxSelection<InboxKind>>,
    pub state: Option<InboxSelection<InboxEntryState>>,
    pub app: Option<InboxSelection<String>>,
    pub handled: Option<bool>,
}

impl InboxFilter {
    pub(crate) fn matches(&self, row: &InboxEntry) -> bool {
        self.kind
            .as_ref()
            .is_none_or(|filter| filter.includes(Some(&row.kind)))
            && self
                .state
                .as_ref()
                .is_none_or(|filter| filter.includes(Some(&row.state)))
            && self
                .app
                .as_ref()
                .is_none_or(|filter| filter.includes(row.app.as_ref()))
            && self
                .handled
                .is_none_or(|handled| handled == row.state.handled())
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct InboxListOptions {
    #[serde(flatten)]
    pub filter: InboxFilter,
    pub limit: Option<usize>,
    pub after: Option<crate::social::OrderedCursor>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InboxPage {
    pub items: Vec<InboxEntry>,
    pub total: usize,
    pub next: Option<crate::social::OrderedCursor>,
}

// `usize` has no zod_gen impl; counts and totals are nonnegative integers on the wire.
fn zod_count() -> String {
    format!("{}.int().nonnegative()", zod_number())
}

impl ZodSchema for InboxPage {
    fn zod_schema() -> String {
        zod_object(&[
            ("items", &zod_array(&InboxEntry::zod_schema())),
            ("total", &zod_count()),
            (
                "next",
                &zod_nullable(&crate::social::OrderedCursor::zod_schema()),
            ),
        ])
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct InboxKindCounts {
    pub unread: usize,
    pub actionable: usize,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InboxCounts {
    pub unread: usize,
    pub actionable: usize,
    pub by_kind: BTreeMap<InboxKind, InboxKindCounts>,
}

impl ZodSchema for InboxKindCounts {
    fn zod_schema() -> String {
        zod_object(&[("unread", &zod_count()), ("actionable", &zod_count())])
    }
}

impl ZodSchema for InboxCounts {
    fn zod_schema() -> String {
        zod_object(&[
            ("unread", &zod_count()),
            ("actionable", &zod_count()),
            ("byKind", &zod_record(&InboxKindCounts::zod_schema())),
        ])
    }
}

// the derive would list the flattened `unknown_fields` as a key; readers strip unknown link fields.
impl ZodSchema for OpenLink {
    fn zod_schema() -> String {
        zod_object(&[
            ("target", &zod_enum(&["app", "web"])),
            ("url", zod_string()),
        ])
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, ZodSchema)]
pub struct InboxActionResult {
    /// sender-provided links are data; hosts validate them before navigation.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub open: Option<Vec<OpenLink>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum InboxCommandError {
    #[error("inbox entry not found")]
    NotFound,
    #[error("invalid inbox state transition")]
    InvalidState,
    #[error("invalid inbox action")]
    InvalidAction,
    #[error("invalid notification policy")]
    InvalidPolicy,
    #[error("inbox undo expired")]
    UndoExpired,
    #[error("inbox operation failed")]
    Failed,
}

pub type InboxResult = Result<InboxActionResult, InboxCommandError>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NotificationPreview {
    Full,
    Hidden,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct QuietHours {
    pub start: u16,
    pub end: u16,
    #[serde(default, flatten)]
    pub extra: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationPolicy {
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub kinds: BTreeMap<InboxKind, bool>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub apps: BTreeMap<String, bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quiet_hours: Option<QuietHours>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview: Option<NotificationPreview>,
    #[serde(default, flatten)]
    pub extra: BTreeMap<String, Value>,
}

impl NotificationPolicy {
    pub(crate) fn valid(&self) -> bool {
        self.extra
            .keys()
            .all(|key| !matches!(key.as_str(), "kinds" | "apps" | "quietHours" | "preview"))
            && self.quiet_hours.as_ref().is_none_or(|quiet| {
                quiet.start < 1440
                    && quiet.end < 1440
                    && !quiet.extra.contains_key("start")
                    && !quiet.extra.contains_key("end")
            })
            && crate::record::RecordLimits::DEFAULT.contains(self)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ZodSchema)]
pub enum NotificationUrgency {
    #[serde(rename = "info")]
    Info,
    #[serde(rename = "normal")]
    Normal,
    #[serde(rename = "alert")]
    Alert,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ZodSchema)]
pub struct Notification {
    pub id: String,
    #[serde(rename = "entryId")]
    pub entry_id: String,
    pub kind: InboxKind,
    pub urgency: NotificationUrgency,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actor: Option<InboxPerson>,
    pub title: InboxMessage,
    pub body: InboxMessage,
    #[serde(rename = "groupKey")]
    pub group_key: String,
    #[serde(rename = "createdAt")]
    pub created_at: i64,
    pub target: InboxTarget,
}

pub type NotificationSink = Arc<dyn Fn(Notification) + Send + Sync>;
pub type NotificationFilter = Arc<dyn Fn(&Notification) -> bool + Send + Sync>;
pub type PeerEventListener = Arc<dyn Fn(PeerEvent) + Send + Sync>;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct NotificationContext {
    pub focused: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ZodSchema)]
#[serde(tag = "type")]
pub enum PeerEvent {
    #[serde(rename = "inbox.entry")]
    InboxEntry { entry: InboxEntry },
    #[serde(rename = "notification")]
    Notification { notification: Notification },
    #[serde(rename = "chat.sound")]
    ChatSound { notification: Notification },
    /// app data for an app the bridge subscribed to; `item.from` is the authenticated sender.
    #[serde(rename = "app.data")]
    AppData { item: crate::peer::AppData },
}
