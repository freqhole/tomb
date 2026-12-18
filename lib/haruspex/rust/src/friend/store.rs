//! friend edges: node-id-scoped relationship state.

use async_trait::async_trait;
use serde::{Deserialize, Serialize};

use crate::error::StoreError;
use crate::record::{bump_rev, tombstone as tombstone_record, Envelope, Ext, Extra};

pub const FRIEND_EDGE_V: u32 = 1;

fn friend_edge_v() -> u32 {
    FRIEND_EDGE_V
}

fn ext_is_empty(ext: &Ext) -> bool {
    ext.namespaces().next().is_none()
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
    pub node_id: String,
    pub status: FriendStatus,
    pub direction: FriendDirection,
    pub alias: Option<String>,
    pub group_name: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(default)]
    pub rev: u64,
    #[serde(default)]
    pub deleted_at: Option<i64>,
    #[serde(default = "friend_edge_v")]
    pub v: u32,
    #[serde(default, skip_serializing_if = "ext_is_empty")]
    pub ext: Ext,
    #[serde(flatten)]
    pub extra: Extra,
}

impl FriendEdge {
    pub fn new(
        node_id: impl Into<String>,
        status: FriendStatus,
        direction: FriendDirection,
        now: i64,
    ) -> Self {
        Self {
            node_id: node_id.into(),
            status,
            direction,
            alias: None,
            group_name: None,
            created_at: now,
            updated_at: now,
            rev: 0,
            deleted_at: None,
            v: FRIEND_EDGE_V,
            ext: Ext::new(),
            extra: Extra::new(),
        }
    }

    pub fn carry_from(mut self, existing: Option<&FriendEdge>) -> Self {
        if let Some(existing) = existing {
            self.created_at = existing.created_at;
            self.rev = existing.rev.saturating_add(1);
            self.v = self.v.max(existing.v);
            self.deleted_at = None;
            self.ext = existing.ext.clone();
            self.extra = existing.extra.clone();
        }
        self
    }

    pub fn envelope(&self) -> Envelope {
        let mut envelope = Envelope::new(&self.node_id, self.updated_at)
            .expect("friend edge node id must not be empty");
        envelope.rev = self.rev;
        envelope.deleted_at = self.deleted_at;
        envelope.v = self.v;
        envelope
    }

    pub fn apply_envelope(&mut self, envelope: &Envelope) {
        self.rev = envelope.rev;
        self.updated_at = envelope.updated_at;
        self.deleted_at = envelope.deleted_at;
        self.v = envelope.v;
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
