//! the unified knock (access-request) record.
//!
//! this module owns the record shape, dedup rule, and guarded first-wins
//! decision contract alongside the knock acceptance policy.

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use uuid::Uuid;
use zod_gen_derive::ZodSchema;

use crate::acl::Role;
use crate::error::StoreError;
use crate::social::{ContactProfile, REQUEST_PROFILE_KEY};

/// who initiated the knock: a peer knocking on us (`Inbound`) or us knocking
/// on a peer (`Outbound`).
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, ZodSchema)]
pub enum KnockDirection {
    #[serde(rename = "inbound")]
    Inbound,
    #[serde(rename = "outbound")]
    Outbound,
}

impl KnockDirection {
    pub fn as_str(&self) -> &'static str {
        match self {
            KnockDirection::Inbound => "inbound",
            KnockDirection::Outbound => "outbound",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "inbound" => Some(KnockDirection::Inbound),
            "outbound" => Some(KnockDirection::Outbound),
            _ => None,
        }
    }
}

/// what access is being requested. `PartialEq` backs the dedup check (one
/// active knock per node id + scope); the sqlite store additionally uses a
/// canonical json rendering of this enum as the dedup key.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case", tag = "kind")]
pub enum KnockScope {
    /// tomb: acceptance creates a user account.
    Account { requested_username: Option<String> },
    /// playlistz: list access, no specific resource.
    Browse,
    /// skein canvas / playlistz doc_access: access to one resource.
    Resource {
        resource_id: String,
        requested_role: Option<Role>,
    },
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, ZodSchema)]
pub enum KnockStatus {
    #[serde(rename = "pending")]
    Pending,
    #[serde(rename = "accepted")]
    Accepted,
    #[serde(rename = "denied")]
    Denied,
}

impl KnockStatus {
    /// project internal status to the requester-visible status.
    pub fn requester_status(&self) -> &'static str {
        match self {
            KnockStatus::Pending => "pending",
            KnockStatus::Accepted => "accepted",
            KnockStatus::Denied => "declined",
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            KnockStatus::Pending => "pending",
            KnockStatus::Accepted => "accepted",
            KnockStatus::Denied => "denied",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "pending" => Some(KnockStatus::Pending),
            "accepted" => Some(KnockStatus::Accepted),
            "denied" => Some(KnockStatus::Denied),
            _ => None,
        }
    }
}

/// one responder's decision on a knock, kept in an append-only log rather
/// than a single mutable status field. the first responder to claim a
/// pending knock is the sole responder allowed to finalize it.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct KnockDecision {
    pub by_node_id: String,
    pub outcome: KnockStatus,
    pub granted_role: Option<String>,
    pub at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct KnockRecord {
    pub id: Uuid,
    pub node_id: String,
    pub direction: KnockDirection,
    pub scope: KnockScope,
    pub message: String,
    pub status: KnockStatus,
    pub created_at: i64,
    pub processed_at: Option<i64>,
    pub processed_by: Option<String>,
    /// full decision audit trail - see `KnockDecision`.
    pub decisions: Vec<KnockDecision>,
    /// an opaque, app-populated json bag for data the wire message carries
    /// that this record has no dedicated column for (e.g. a sender's
    /// display name alongside their knock message). this store never reads
    /// or interprets its contents - it only persists and returns whatever
    /// the caller supplied at creation time.
    pub metadata: Option<serde_json::Value>,
}

impl KnockRecord {
    pub(crate) fn requester_profile(&self) -> Option<ContactProfile> {
        if self.direction != KnockDirection::Inbound || !self.app_qualified() {
            return None;
        }
        ContactProfile::from_request(self.metadata.as_ref()?.get(REQUEST_PROFILE_KEY)?)
    }

    pub(crate) fn app_qualified(&self) -> bool {
        self.metadata
            .as_ref()
            .is_some_and(|metadata| !metadata["app"].is_null())
    }

    pub(crate) fn account_request(&self) -> bool {
        self.direction == KnockDirection::Inbound
            && matches!(self.scope, KnockScope::Account { .. })
            && !self.app_qualified()
    }

    pub(crate) fn app_request(&self, app: &str) -> bool {
        self.direction == KnockDirection::Inbound
            && matches!(&self.scope, KnockScope::Resource { resource_id, .. } if resource_id == app)
            && self
                .metadata
                .as_ref()
                .and_then(|metadata| metadata["app"].as_str())
                == Some(app)
    }
}

#[async_trait]
pub trait KnockStore: Send + Sync {
    /// imports an authenticated inbound pending knock without changing an
    /// existing record. returns `false` when the request is already present
    /// or another pending knock already occupies its node + scope.
    /// the caller must authorize the source before merging; authentication
    /// alone is insufficient.
    async fn merge_knock(&self, record: KnockRecord) -> Result<bool, StoreError>;
    /// replaces an unprocessed inbound pending knock's message and metadata, for the full text
    /// of a request first taken in shortened. `false`: no such knock has that id.
    async fn replace_pending_text(
        &self,
        knock_id: Uuid,
        message: String,
        metadata: Option<serde_json::Value>,
    ) -> Result<bool, StoreError>;
    /// enforces the dedup rule: one active (pending) knock per node id +
    /// scope. returns `StoreError::Conflict` if one already exists.
    /// `metadata` is stored and returned as-is, never interpreted; pass
    /// `None` for a knock with nothing to attach.
    async fn create_knock(
        &self,
        node_id: &str,
        direction: KnockDirection,
        scope: KnockScope,
        message: String,
        created_at: i64,
        metadata: Option<serde_json::Value>,
    ) -> Result<KnockRecord, StoreError>;
    // public signature; a params struct is listed for a later api change.
    #[allow(clippy::too_many_arguments)]
    async fn create_knock_with_id(
        &self,
        id: Uuid,
        node_id: &str,
        direction: KnockDirection,
        scope: KnockScope,
        message: String,
        created_at: i64,
        retry_after_seconds: i64,
        metadata: Option<serde_json::Value>,
    ) -> Result<KnockRecord, StoreError>;
    async fn claim_decision(
        &self,
        id: Uuid,
        decision: KnockDecision,
    ) -> Result<Option<Uuid>, StoreError>;
    async fn start_accept_effect(&self, id: Uuid, claim_id: Uuid) -> Result<bool, StoreError>;
    async fn complete_decision(
        &self,
        id: Uuid,
        claim_id: Uuid,
        granted_role: Option<String>,
    ) -> Result<KnockRecord, StoreError>;
    async fn reject_decision(
        &self,
        id: Uuid,
        decision: KnockDecision,
    ) -> Result<Option<KnockRecord>, StoreError>;
    async fn get_knock(&self, knock_id: Uuid) -> Result<Option<KnockRecord>, StoreError>;
    async fn list_pending(&self) -> Result<Vec<KnockRecord>, StoreError>;
    /// all knock records regardless of status, ordered by `created_at` desc.
    async fn list_all(&self) -> Result<Vec<KnockRecord>, StoreError>;
    /// the most recent non-deleted knock record for `node_id`, regardless of
    /// status, or `None` if no live record exists for this node.
    async fn find_by_node_id(&self, node_id: &str) -> Result<Option<KnockRecord>, StoreError>;
    /// appends a decision to the record's audit log when the store's guard
    /// permits it. inbound records require a ready journal entry.
    async fn record_decision(
        &self,
        knock_id: Uuid,
        decision: KnockDecision,
    ) -> Result<KnockRecord, StoreError>;
    /// soft-delete a knock record. the id remains reserved, while a fresh id
    /// can create a new request for the same node and scope.
    async fn delete_knock(&self, knock_id: Uuid) -> Result<(), StoreError>;
}

#[cfg(test)]
mod requester_status_tests {
    use super::KnockStatus;

    #[test]
    fn status_projection_matches_shared_fixture() {
        let cases: Vec<serde_json::Value> =
            serde_json::from_str(include_str!("../../fixtures/knock/requester-status.json"))
                .unwrap();
        for case in cases {
            let status: KnockStatus = serde_json::from_value(case["stored"].clone()).unwrap();
            assert_eq!(
                status.requester_status(),
                case["requester"].as_str().unwrap()
            );
        }
    }
}
