use std::collections::BTreeMap;

use async_trait::async_trait;
use serde::Serialize;
use serde_json::Value;

use crate::{peer::AppRegistration, social::UnixMillis};

use super::{CastName, Fields};

/// the peer facade seam; `probe` is a command, not a separate adapter method.
#[async_trait]
pub trait ScenarioPeer: Send + Sync {
    fn name(&self) -> CastName;
    async fn run(&self, command: &str, args: &Fields) -> Result<(), String>;
    async fn view(&self) -> Result<ScenarioView, String>;
    async fn restart(&self) -> Result<(), String>;

    /// waits for background work; a synchronous adapter can use the default.
    async fn idle(&self) -> Result<(), String> {
        Ok(())
    }
}

/// the scenario projection, using cast names when known and peer key text otherwise.
#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct ScenarioView {
    pub friends: Vec<FriendView>,
    pub requests: RequestView,
    pub audience: String,
    pub findings: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub requests_suppressed: Option<usize>,
    pub groups: Value,
    /// chat threads, the unread total and the last page read; omitted by adapters without chat.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chat: Option<Value>,
    /// the backup facade's status and the last restore; omitted without the `backup` feature.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub backup: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub outbox: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub apps: Option<Vec<AppRegistration>>,
    /// omitted until the adapter supplies a reachability setting.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reachability: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub settings: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub connections: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub access: Option<Value>,
    /// direct app data this peer's subscriptions received and the app data drop counts.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app_data: Option<Value>,
    /// the limits in effect and how much of each is used.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limits: Option<Value>,
    /// omitted when the adapter does not provide a probe.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub probe: Option<ProbeView>,
    /// omitted when the adapter does not report dial counts.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dials: Option<BTreeMap<String, usize>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub self_avatar_bytes: Option<usize>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub avatars: BTreeMap<String, Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub avatar_reply: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub invalid_avatar_count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profile: Option<Value>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub cards: BTreeMap<String, Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profile_reply: Option<Value>,
    /// the last reply this peer's relay probe got, or "silent".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub relay_reply: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub relay_puts: Option<Vec<Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version_notices: Option<Vec<Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_sets: Option<BTreeMap<String, Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub devices: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub connection: Option<crate::peer::TransportStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wipes: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stored_authority: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub relay_held_for: Option<Vec<&'static str>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub presence_transitions: Option<Vec<Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sync: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub link: Option<Value>,
    /// whether subscribers heard a change since the last `markNotified`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notified: Option<bool>,
}

impl ScenarioView {
    pub fn new(audience: impl Into<String>) -> Self {
        Self {
            audience: audience.into(),
            groups: serde_json::json!({ "owned": [], "memberOf": [], "invites": [] }),
            ..Self::default()
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct FriendView {
    pub peer: String,
    pub status: FriendStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// `None` omits the field; `Some(None)` reports an explicitly cleared alias.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub alias: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tags: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub presence: Option<FriendPresence>,
    /// `None` omits the field; `Some(None)` reports that no heartbeat has been seen.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_seen: Option<Option<UnixMillis>>,
    /// names of the groups this peer and the friend are both in, sorted.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shared_groups: Option<Vec<String>>,
}

impl FriendView {
    pub fn new(peer: impl Into<String>, status: FriendStatus) -> Self {
        Self {
            peer: peer.into(),
            status,
            name: None,
            alias: None,
            tags: None,
            presence: None,
            last_seen: None,
            shared_groups: None,
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum FriendStatus {
    Pending,
    Accepted,
    Allowed,
    Blocked,
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum FriendPresence {
    Online,
    Offline,
    Nearby,
    Unknown,
}

#[derive(Debug, Default, Serialize)]
pub struct RequestView {
    pub incoming: Vec<IncomingRequest>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub open: Option<Vec<IncomingRequest>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub handled: Option<Vec<IncomingRequest>>,
    pub outgoing: Vec<OutgoingRequest>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IncomingRequest {
    pub from: String,
    pub status: String,
    pub expires_at: Option<UnixMillis>,
    pub relayed: bool,
    pub shared_apps: Option<Value>,
    pub mutual_friends: Option<Vec<String>>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OutgoingRequest {
    pub to: String,
    pub status: String,
    pub expires_at: Option<UnixMillis>,
    /// queued, sent, held or waiting while the request is open; omitted once it is answered.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delivery: Option<String>,
}

#[derive(Debug, Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeView {
    pub replies: usize,
    pub closed: usize,
    pub pull_advertised: bool,
}
