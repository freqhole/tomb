//! friend edges: stable-record relationship state.

use async_trait::async_trait;
use serde::{de, Deserialize, Deserializer, Serialize};

use crate::error::StoreError;
use crate::identity::{self, PeerKeyStatus};
use crate::record::{
    bump_rev, is_supported_record_version, tombstone as tombstone_record, Envelope, Ext, Extra,
    SUPPORTED_RECORD_V,
};
use crate::social::{valid_tag_list, ContactProfile};

pub const FRIEND_EDGE_V: u32 = 1;

pub(crate) fn ensure_supported(record_id: &str, v: u32) -> Result<(), StoreError> {
    if is_supported_record_version(v) {
        return Ok(());
    }
    Err(StoreError::UnsupportedVersion {
        record_id: record_id.to_owned(),
        found: v,
        supported: SUPPORTED_RECORD_V,
    })
}

fn friend_edge_v() -> u32 {
    FRIEND_EDGE_V
}

fn ext_is_empty(ext: &Ext) -> bool {
    ext.namespaces().next().is_none()
}

/// a field that must be present, though its value may be null.
fn required<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer)
}

fn checked_tags<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Vec<String>, D::Error> {
    let tags = Vec::<String>::deserialize(deserializer)?;
    if !valid_tag_list(&tags) {
        return Err(de::Error::custom("invalid friend tags"));
    }
    Ok(tags)
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum FriendStatus {
    Pending,
    Accepted,
    Allowed,
    Blocked,
}

impl FriendStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            FriendStatus::Pending => "pending",
            FriendStatus::Accepted => "accepted",
            FriendStatus::Allowed => "allowed",
            FriendStatus::Blocked => "blocked",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "pending" => Some(FriendStatus::Pending),
            "accepted" => Some(FriendStatus::Accepted),
            "allowed" => Some(FriendStatus::Allowed),
            "blocked" => Some(FriendStatus::Blocked),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum FriendDirection {
    Outbound,
    Inbound,
}

impl FriendDirection {
    pub fn as_str(&self) -> &'static str {
        match self {
            FriendDirection::Outbound => "outbound",
            FriendDirection::Inbound => "inbound",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "outbound" => Some(FriendDirection::Outbound),
            "inbound" => Some(FriendDirection::Inbound),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[non_exhaustive]
pub struct FriendEdge {
    #[serde(rename = "id")]
    pub record_id: String,
    pub peer_key: Option<identity::PeerKey>,
    pub peer_key_status: PeerKeyStatus,
    pub iroh_node_id: Option<identity::IrohNodeId>,
    pub status: FriendStatus,
    pub direction: FriendDirection,
    pub alias: Option<String>,
    /// private to this identity: at most 16 normalized, distinct tags.
    #[serde(deserialize_with = "checked_tags")]
    pub tags: Vec<String>,
    /// what the friend last told us about itself, stored only from an authenticated friend.
    #[serde(deserialize_with = "required")]
    pub card: Option<ContactProfile>,
    /// when a heartbeat from the friend was last recorded (at most once a minute).
    #[serde(deserialize_with = "required")]
    pub last_seen_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(default)]
    pub rev: u64,
    #[serde(default)]
    pub deleted_at: Option<i64>,
    #[serde(default = "friend_edge_v")]
    pub v: u32,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub hlc: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
    #[serde(default, skip_serializing_if = "ext_is_empty")]
    pub ext: Ext,
    #[serde(flatten)]
    pub extra: Extra,
}

impl FriendEdge {
    pub fn new(
        record_id: impl Into<String>,
        peer_key: Option<identity::PeerKey>,
        iroh_node_id: Option<identity::IrohNodeId>,
        status: FriendStatus,
        direction: FriendDirection,
        now: i64,
    ) -> Self {
        Self {
            record_id: record_id.into(),
            peer_key_status: if peer_key.is_some() {
                PeerKeyStatus::Resolved
            } else {
                PeerKeyStatus::Unresolved
            },
            peer_key,
            iroh_node_id,
            status,
            direction,
            alias: None,
            tags: Vec::new(),
            card: None,
            last_seen_at: None,
            created_at: now,
            updated_at: now,
            rev: 0,
            deleted_at: None,
            v: FRIEND_EDGE_V,
            hlc: String::new(),
            origin: None,
            ext: Ext::new(),
            extra: Extra::new(),
        }
    }

    pub fn carry_from(mut self, existing: Option<&FriendEdge>) -> Result<Self, StoreError> {
        ensure_supported(&self.record_id, self.v)?;
        if let Some(existing) = existing {
            ensure_supported(&existing.record_id, existing.v)?;
            self.record_id = existing.record_id.clone();
            self.peer_key = existing.peer_key.clone();
            self.peer_key_status = existing.peer_key_status;
            self.iroh_node_id = existing.iroh_node_id.clone();
            self.created_at = existing.created_at;
            self.rev = existing.rev.saturating_add(1);
            self.v = self.v.max(existing.v);
            self.hlc.clone_from(&existing.hlc);
            self.origin.clone_from(&existing.origin);
            self.deleted_at = None;
            self.ext = existing.ext.clone();
            self.extra = existing.extra.clone();
        }
        Ok(self)
    }

    pub fn envelope(&self) -> Envelope {
        let mut envelope = Envelope::new(&self.record_id, self.updated_at)
            .expect("friend edge record id must not be empty");
        envelope.rev = self.rev;
        envelope.deleted_at = self.deleted_at;
        envelope.v = self.v;
        envelope.hlc.clone_from(&self.hlc);
        envelope.origin.clone_from(&self.origin);
        envelope
    }

    pub fn apply_envelope(&mut self, envelope: &Envelope) {
        self.rev = envelope.rev;
        self.updated_at = envelope.updated_at;
        self.deleted_at = envelope.deleted_at;
        self.v = envelope.v;
        self.hlc.clone_from(&envelope.hlc);
        self.origin.clone_from(&envelope.origin);
    }

    pub fn touch(&mut self, now: i64) {
        let mut envelope = self.envelope();
        bump_rev(&mut envelope, now);
        self.apply_envelope(&envelope);
    }

    pub fn tombstone(&mut self, now: i64) {
        let mut envelope = self.envelope();
        tombstone_record(&mut envelope, now);
        self.apply_envelope(&envelope);
    }

    pub fn is_deleted(&self) -> bool {
        self.deleted_at.is_some()
    }
}

#[async_trait]
pub trait FriendStore: Send + Sync {
    async fn upsert_edge(&self, edge: FriendEdge) -> Result<FriendEdge, StoreError>;
    async fn get_edge(&self, node_id: &str) -> Result<Option<FriendEdge>, StoreError>;
    async fn list_edges(&self, status: Option<FriendStatus>)
        -> Result<Vec<FriendEdge>, StoreError>;
    async fn remove_edge(&self, node_id: &str) -> Result<(), StoreError>;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::identity::foundation::IrohTransport;

    fn legacy_edge() -> FriendEdge {
        let iroh = identity::IrohNodeId {
            transport: IrohTransport::Iroh,
            node_id: "node-abc".to_string(),
        };
        FriendEdge::new(
            "legacy:6e6f64652d616263",
            None,
            Some(iroh),
            FriendStatus::Accepted,
            FriendDirection::Outbound,
            1690000000000,
        )
    }

    #[test]
    fn complete_record_serializes_with_envelope_id_only() {
        let mut edge = legacy_edge();
        edge.rev = 3;
        edge.updated_at = 1700000000000;
        edge.alias = Some("bestie".to_string());
        edge.ext
            .set("skein", serde_json::json!({"v": 1, "color": 255}));
        edge.extra.insert("future_field", serde_json::json!("kept"));

        let value = serde_json::to_value(&edge).unwrap();
        assert_eq!(value["id"], "legacy:6e6f64652d616263");
        assert_eq!(value["peer_key_status"], "unresolved");
        assert_eq!(value["iroh_node_id"]["node_id"], "node-abc");
        assert_eq!(value["peer_key"], serde_json::Value::Null);
        assert_eq!(value["future_field"], "kept");
        assert!(value.get("record_id").is_none());
        assert!(value.get("node_id").is_none());
    }

    #[test]
    fn unresolved_legacy_record_keeps_iroh_id_without_peer_key() {
        let edge = legacy_edge();
        assert_eq!(edge.peer_key, None);
        assert_eq!(edge.peer_key_status, PeerKeyStatus::Unresolved);
        assert_eq!(
            edge.iroh_node_id.as_ref().map(|id| id.node_id.as_str()),
            Some("node-abc")
        );
    }

    #[test]
    fn carry_from_preserves_stable_identity_and_unknown_data() {
        let mut old = legacy_edge();
        old.alias = Some("old".to_string());
        old.rev = 3;
        old.deleted_at = Some(1700000004000);
        old.ext.set("existing", serde_json::json!({"keep": true}));
        old.extra
            .insert("nested_future", serde_json::json!({"a": 1}));

        let mut replacement = legacy_edge();
        replacement.record_id = "legacy:replacement".to_string();
        replacement.iroh_node_id = None;
        replacement.alias = Some("renamed".to_string());
        replacement.rev = 0;
        replacement.deleted_at = None;
        replacement.v = FRIEND_EDGE_V;

        let carried = replacement.clone().carry_from(Some(&old)).unwrap();
        assert_eq!(carried.record_id, "legacy:6e6f64652d616263");
        assert_eq!(carried.peer_key, old.peer_key);
        assert_eq!(carried.peer_key_status, old.peer_key_status);
        assert_eq!(carried.iroh_node_id, old.iroh_node_id);
        assert_eq!(carried.created_at, old.created_at);
        assert_eq!(
            carried.ext.get_raw("existing"),
            Some(&serde_json::json!({"keep": true}))
        );
        assert_eq!(
            carried.extra.get("nested_future"),
            Some(&serde_json::json!({"a": 1}))
        );
        assert_eq!(carried.rev, 4);
        assert_eq!(carried.v, FRIEND_EDGE_V);
        assert_eq!(carried.deleted_at, None);

        old.v = SUPPORTED_RECORD_V + 1;
        assert!(matches!(
            replacement.carry_from(Some(&old)),
            Err(StoreError::UnsupportedVersion { record_id, .. }) if record_id == old.record_id
        ));
    }

    #[test]
    fn envelope_uses_record_id() {
        let edge = legacy_edge();
        let envelope = edge.envelope();
        assert_eq!(envelope.id, edge.record_id);
        assert_ne!(envelope.id, "node-abc");
    }
}
