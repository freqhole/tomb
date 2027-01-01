//! portable social snapshots, deltas, and adapter ports.

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::friend::FriendEdge;
use crate::identity::PeerKey;
use crate::record::{Envelope, Enveloped, Ext, Extra, RecordLimits};

use super::super::{
    AppGrantBody, DecisionClaim, OutboundRequest, PendingRequest, PolicyTrace, RateWindow,
    RecordId, RelayedOutcome, RelayedRequest, SocialPolicy, SocialRecordKind, UnixMillis,
};
use super::ordered::{OrderedEntry, OrderedPage};

mod store;
pub(crate) use store::{
    apply_tombstone, compare_exchange_opaque, ensure_supported, list_opaque, load_opaque,
    rate_windows_map, record_json, snapshot_from, upsert, upsert_loaded, RecordMap,
};

/// `SocialTransaction::stored_bytes` keys for the owner's rate windows and decision claims.
pub(crate) const STORED_RATE_WINDOWS: &str = "rate_window";
pub(crate) const STORED_DECISION_CLAIMS: &str = "decision_claim";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
#[non_exhaustive]
pub struct OpaqueSocialRecord {
    pub record_kind: String,
    pub id: RecordId,
    pub revision: u64,
    pub updated_at: i64,
    pub deleted_at: Option<i64>,
    pub v: u32,
    pub value: Value,
}

impl OpaqueSocialRecord {
    pub fn new(
        record_kind: String,
        id: RecordId,
        revision: u64,
        updated_at: i64,
        deleted_at: Option<i64>,
        v: u32,
        value: Value,
    ) -> Result<Self, &'static str> {
        let record = Self {
            record_kind,
            id,
            revision,
            updated_at,
            deleted_at,
            v,
            value,
        };
        record.validate_envelope()?;
        Ok(record)
    }

    pub(crate) fn validate_envelope(&self) -> Result<(), &'static str> {
        if self.record_kind.is_empty() || self.v == 0 {
            return Err("invalid opaque social record envelope");
        }
        if self.revision > super::super::MAX_UNIX_MILLIS as u64 {
            return Err("record revision must be a nonnegative safe integer");
        }
        if !matches!(
            SocialRecordKind::parse(&self.record_kind),
            SocialRecordKind::Unknown(_)
        ) {
            return Err("opaque record kind is reserved for social records");
        }
        UnixMillis::new(self.updated_at)?;
        if let Some(deleted_at) = self.deleted_at {
            UnixMillis::new(deleted_at)?;
        }
        Ok(())
    }

    pub fn validate_with_limits(&self, limits: RecordLimits) -> Result<(), &'static str> {
        self.validate_envelope()?;
        if !limits.contains(&self.value) {
            return Err("opaque record value exceeds configured limits");
        }
        Ok(())
    }

    pub(crate) fn to_wire_json(&self) -> Result<String, serde_json::Error> {
        self.validate_envelope()
            .map_err(<serde_json::Error as serde::ser::Error>::custom)?;
        serde_json::to_string(&UnknownSocialRecordWire {
            kind: "unknown",
            record_kind: &self.record_kind,
            id: self.id.as_str(),
            revision: self.revision,
            updated_at: self.updated_at,
            deleted_at: self.deleted_at,
            v: self.v,
            value: &self.value,
        })
    }

    pub(crate) fn into_social_record(self) -> SocialRecord {
        SocialRecord::Unknown {
            kind: self.record_kind,
            id: self.id.into_string(),
            revision: self.revision,
            updated_at: self.updated_at,
            deleted_at: self.deleted_at,
            v: self.v,
            value: self.value,
        }
    }

    pub(crate) fn from_social_record(record: &SocialRecord) -> Option<Self> {
        match record {
            SocialRecord::Unknown {
                kind,
                id,
                revision,
                updated_at,
                deleted_at,
                v,
                value,
            } => Some(Self {
                record_kind: kind.clone(),
                id: RecordId::new(id.clone()).ok()?,
                revision: *revision,
                updated_at: *updated_at,
                deleted_at: *deleted_at,
                v: *v,
                value: value.clone(),
            }),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SocialScope {
    pub local_peer: PeerKey,
    pub peers: Vec<PeerKey>,
    pub record_kinds: Vec<SocialRecordKind>,
    pub group_ids: Vec<String>,
}

impl SocialScope {
    pub fn validate(&self) -> Result<(), &'static str> {
        self.local_peer
            .canonical_text()
            .map_err(|_| "invalid local peer key")?;
        if self.peers.iter().any(|peer| peer.canonical_text().is_err()) {
            return Err("invalid peer key");
        }
        if self.group_ids.iter().any(String::is_empty) {
            return Err("group ids must not be empty");
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct RelayQueueItem {
    pub envelope: Envelope,
    pub ext: Ext,
    pub extra: Extra,
    pub sender: PeerKey,
    pub target: PeerKey,
    /// retained as opaque JSON until the transport-neutral `RelayItem` port exists.
    pub item: Value,
}

impl Serialize for RelayQueueItem {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        self.validate().map_err(serde::ser::Error::custom)?;
        #[derive(Serialize)]
        struct Wire<'a> {
            #[serde(flatten)]
            envelope: &'a Envelope,
            ext: &'a Ext,
            extra: &'a Extra,
            sender: &'a PeerKey,
            target: &'a PeerKey,
            item: &'a Value,
        }
        Wire {
            envelope: &self.envelope,
            ext: &self.ext,
            extra: &self.extra,
            sender: &self.sender,
            target: &self.target,
            item: &self.item,
        }
        .serialize(serializer)
    }
}

#[derive(Deserialize)]
struct RelayQueueItemWire {
    #[serde(flatten)]
    envelope: Envelope,
    #[serde(default)]
    ext: Ext,
    #[serde(default)]
    extra: Extra,
    sender: PeerKey,
    target: PeerKey,
    item: Value,
}

impl<'de> Deserialize<'de> for RelayQueueItem {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let wire = RelayQueueItemWire::deserialize(deserializer)?;
        let record = Self {
            envelope: wire.envelope,
            ext: wire.ext,
            extra: wire.extra,
            sender: wire.sender,
            target: wire.target,
            item: wire.item,
        };
        record.validate().map_err(serde::de::Error::custom)?;
        Ok(record)
    }
}

impl RelayQueueItem {
    pub fn validate(&self) -> Result<(), &'static str> {
        if self.envelope.id.is_empty() {
            return Err("record id must not be empty");
        }
        if self.envelope.v == 0 || self.envelope.rev > super::super::MAX_UNIX_MILLIS as u64 {
            return Err("invalid record envelope");
        }
        UnixMillis::new(self.envelope.updated_at)?;
        if let Some(deleted_at) = self.envelope.deleted_at {
            UnixMillis::new(deleted_at)?;
        }
        self.sender
            .canonical_text()
            .map_err(|_| "invalid sender peer key")?;
        self.target
            .canonical_text()
            .map_err(|_| "invalid target peer key")?;
        validate_bags(&self.ext, &self.extra)?;
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GroupMembership {
    pub group_id: String,
    pub peer: PeerKey,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GroupMembershipSnapshot {
    pub complete_for: Vec<String>,
    pub memberships: Vec<GroupMembership>,
    pub as_of: UnixMillis,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SocialSnapshot {
    pub local_peer: PeerKey,
    pub policy: SocialPolicy,
    pub edges: Vec<FriendEdge>,
    pub pending_requests: Vec<PendingRequest>,
    pub outbound_requests: Vec<OutboundRequest>,
    pub relayed_requests: Vec<RelayedRequest>,
    pub relayed_outcomes: Vec<RelayedOutcome>,
    pub rate_windows: Vec<RateWindow>,
    pub relay_items: Vec<RelayQueueItem>,
    pub app_grants: Vec<Enveloped<AppGrantBody>>,
    pub group_memberships: Option<GroupMembershipSnapshot>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum SocialRecord {
    FriendEdge(FriendEdge),
    PendingRequest(PendingRequest),
    OutboundRequest(OutboundRequest),
    RelayedRequest(RelayedRequest),
    RelayedOutcome(RelayedOutcome),
    RelayQueueItem(RelayQueueItem),
    SocialPolicy(SocialPolicy),
    AppGrant(Enveloped<AppGrantBody>),
    Unknown {
        kind: String,
        id: String,
        revision: u64,
        updated_at: i64,
        deleted_at: Option<i64>,
        v: u32,
        value: Value,
    },
}

#[derive(Serialize)]
struct UnknownSocialRecordWire<'a> {
    kind: &'static str,
    record_kind: &'a str,
    id: &'a str,
    revision: u64,
    updated_at: i64,
    deleted_at: Option<i64>,
    v: u32,
    value: &'a Value,
}

impl Serialize for SocialRecord {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        self.validate().map_err(serde::ser::Error::custom)?;
        if let Self::Unknown {
            kind,
            id,
            revision,
            updated_at,
            deleted_at,
            v,
            value,
        } = self
        {
            return UnknownSocialRecordWire {
                kind: "unknown",
                record_kind: kind,
                id,
                revision: *revision,
                updated_at: *updated_at,
                deleted_at: *deleted_at,
                v: *v,
                value,
            }
            .serialize(serializer);
        }
        #[derive(Serialize)]
        #[serde(tag = "kind", content = "record", rename_all = "snake_case")]
        enum Wire<'a> {
            FriendEdge(&'a FriendEdge),
            PendingRequest(&'a PendingRequest),
            OutboundRequest(&'a OutboundRequest),
            RelayedRequest(&'a RelayedRequest),
            RelayedOutcome(&'a RelayedOutcome),
            RelayQueueItem(&'a RelayQueueItem),
            SocialPolicy(&'a SocialPolicy),
            AppGrant(&'a Enveloped<AppGrantBody>),
        }
        let wire = match self {
            Self::FriendEdge(record) => Wire::FriendEdge(record),
            Self::PendingRequest(record) => Wire::PendingRequest(record),
            Self::OutboundRequest(record) => Wire::OutboundRequest(record),
            Self::RelayedRequest(record) => Wire::RelayedRequest(record),
            Self::RelayedOutcome(record) => Wire::RelayedOutcome(record),
            Self::RelayQueueItem(record) => Wire::RelayQueueItem(record),
            Self::SocialPolicy(record) => Wire::SocialPolicy(record),
            Self::AppGrant(record) => Wire::AppGrant(record),
            Self::Unknown { .. } => {
                unreachable!("unknown social records serialize before this match")
            }
        };
        wire.serialize(serializer)
    }
}

#[derive(Deserialize)]
#[serde(tag = "kind", content = "record", rename_all = "snake_case")]
enum SocialRecordWire {
    FriendEdge(FriendEdge),
    PendingRequest(PendingRequest),
    OutboundRequest(OutboundRequest),
    RelayedRequest(RelayedRequest),
    RelayedOutcome(RelayedOutcome),
    RelayQueueItem(RelayQueueItem),
    SocialPolicy(SocialPolicy),
    AppGrant(Enveloped<AppGrantBody>),
}

impl<'de> Deserialize<'de> for SocialRecord {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = Value::deserialize(deserializer)?;
        if let Some(object) = value.as_object() {
            if object.get("kind").and_then(Value::as_str) == Some("unknown") {
                let kind = object
                    .get("record_kind")
                    .and_then(Value::as_str)
                    .ok_or_else(|| serde::de::Error::custom("unknown record kind is missing"))?
                    .to_owned();
                let id = object
                    .get("id")
                    .and_then(Value::as_str)
                    .ok_or_else(|| serde::de::Error::custom("unknown record id is missing"))?
                    .to_owned();
                let revision = object
                    .get("revision")
                    .and_then(Value::as_u64)
                    .ok_or_else(|| {
                        serde::de::Error::custom("unknown record revision is missing")
                    })?;
                let updated_at = object
                    .get("updated_at")
                    .and_then(Value::as_i64)
                    .ok_or_else(|| {
                        serde::de::Error::custom("unknown record updated time is missing")
                    })?;
                let deleted_at = object.get("deleted_at").and_then(Value::as_i64);
                let v = object
                    .get("v")
                    .and_then(Value::as_u64)
                    .and_then(|value| u32::try_from(value).ok())
                    .ok_or_else(|| serde::de::Error::custom("unknown record version is missing"))?;
                let payload = object.get("value").cloned().unwrap_or(Value::Null);
                let record = Self::Unknown {
                    kind,
                    id,
                    revision,
                    updated_at,
                    deleted_at,
                    v,
                    value: payload,
                };
                record.validate().map_err(serde::de::Error::custom)?;
                return Ok(record);
            }
        }
        let record = match serde_json::from_value::<SocialRecordWire>(value)
            .map_err(serde::de::Error::custom)?
        {
            SocialRecordWire::FriendEdge(record) => Self::FriendEdge(record),
            SocialRecordWire::PendingRequest(record) => Self::PendingRequest(record),
            SocialRecordWire::OutboundRequest(record) => Self::OutboundRequest(record),
            SocialRecordWire::RelayedRequest(record) => Self::RelayedRequest(record),
            SocialRecordWire::RelayedOutcome(record) => Self::RelayedOutcome(record),
            SocialRecordWire::RelayQueueItem(record) => Self::RelayQueueItem(record),
            SocialRecordWire::SocialPolicy(record) => Self::SocialPolicy(record),
            SocialRecordWire::AppGrant(record) => Self::AppGrant(record),
        };
        record.validate().map_err(serde::de::Error::custom)?;
        Ok(record)
    }
}

impl SocialRecord {
    pub fn kind(&self) -> SocialRecordKind {
        match self {
            Self::FriendEdge(_) => SocialRecordKind::FriendEdge,
            Self::PendingRequest(_) => SocialRecordKind::PendingRequest,
            Self::OutboundRequest(_) => SocialRecordKind::OutboundRequest,
            Self::RelayedRequest(_) => SocialRecordKind::RelayedRequest,
            Self::RelayedOutcome(_) => SocialRecordKind::RelayedOutcome,
            Self::RelayQueueItem(_) => SocialRecordKind::RelayQueueItem,
            Self::SocialPolicy(_) => SocialRecordKind::SocialPolicy,
            Self::AppGrant(_) => SocialRecordKind::AppGrant,
            Self::Unknown { kind, .. } => SocialRecordKind::Unknown(kind.clone()),
        }
    }

    pub fn id(&self) -> &str {
        match self {
            Self::FriendEdge(record) => &record.record_id,
            Self::PendingRequest(record) => &record.envelope.id,
            Self::OutboundRequest(record) => &record.envelope.id,
            Self::RelayedRequest(record) => &record.envelope.id,
            Self::RelayedOutcome(record) => &record.envelope.id,
            Self::RelayQueueItem(record) => &record.envelope.id,
            Self::SocialPolicy(record) => &record.envelope.id,
            Self::AppGrant(record) => &record.envelope.id,
            Self::Unknown { id, .. } => id,
        }
    }

    pub fn revision(&self) -> u64 {
        match self {
            Self::FriendEdge(record) => record.rev,
            Self::PendingRequest(record) => record.envelope.rev,
            Self::OutboundRequest(record) => record.envelope.rev,
            Self::RelayedRequest(record) => record.envelope.rev,
            Self::RelayedOutcome(record) => record.envelope.rev,
            Self::RelayQueueItem(record) => record.envelope.rev,
            Self::SocialPolicy(record) => record.envelope.rev,
            Self::AppGrant(record) => record.envelope.rev,
            Self::Unknown { revision, .. } => *revision,
        }
    }

    pub fn updated_at(&self) -> i64 {
        match self {
            Self::FriendEdge(record) => record.updated_at,
            Self::PendingRequest(record) => record.envelope.updated_at,
            Self::OutboundRequest(record) => record.envelope.updated_at,
            Self::RelayedRequest(record) => record.envelope.updated_at,
            Self::RelayedOutcome(record) => record.envelope.updated_at,
            Self::RelayQueueItem(record) => record.envelope.updated_at,
            Self::SocialPolicy(record) => record.envelope.updated_at,
            Self::AppGrant(record) => record.envelope.updated_at,
            Self::Unknown { updated_at, .. } => *updated_at,
        }
    }

    pub fn deleted_at(&self) -> Option<i64> {
        match self {
            Self::FriendEdge(record) => record.deleted_at,
            Self::PendingRequest(record) => record.envelope.deleted_at,
            Self::OutboundRequest(record) => record.envelope.deleted_at,
            Self::RelayedRequest(record) => record.envelope.deleted_at,
            Self::RelayedOutcome(record) => record.envelope.deleted_at,
            Self::RelayQueueItem(record) => record.envelope.deleted_at,
            Self::SocialPolicy(record) => record.envelope.deleted_at,
            Self::AppGrant(record) => record.envelope.deleted_at,
            Self::Unknown { deleted_at, .. } => *deleted_at,
        }
    }

    pub fn version(&self) -> u32 {
        match self {
            Self::FriendEdge(record) => record.v,
            Self::PendingRequest(record) => record.envelope.v,
            Self::OutboundRequest(record) => record.envelope.v,
            Self::RelayedRequest(record) => record.envelope.v,
            Self::RelayedOutcome(record) => record.envelope.v,
            Self::RelayQueueItem(record) => record.envelope.v,
            Self::SocialPolicy(record) => record.envelope.v,
            Self::AppGrant(record) => record.envelope.v,
            Self::Unknown { v, .. } => *v,
        }
    }

    fn peer_matches(&self, peers: &[PeerKey]) -> bool {
        let has_peer = |peer: &PeerKey| peers.iter().any(|candidate| candidate == peer);
        match self {
            Self::FriendEdge(record) => record.peer_key.as_ref().is_some_and(has_peer),
            Self::PendingRequest(record) => has_peer(&record.from.key),
            Self::OutboundRequest(record) => has_peer(&record.to.key),
            Self::RelayedRequest(record) => has_peer(&record.from.key) || has_peer(&record.to.key),
            Self::RelayedOutcome(record) => {
                has_peer(&record.from.key) || has_peer(&record.resolver.key)
            }
            Self::RelayQueueItem(record) => has_peer(&record.sender) || has_peer(&record.target),
            Self::SocialPolicy(_) => true,
            Self::AppGrant(_) => true,
            Self::Unknown { .. } => false,
        }
    }

    fn validate(&self) -> Result<(), &'static str> {
        match self {
            Self::FriendEdge(record) => {
                if record.record_id.is_empty() || record.v == 0 {
                    return Err("invalid friend-edge envelope");
                }
                if record.rev > super::super::MAX_UNIX_MILLIS as u64 {
                    return Err("record revision must be a nonnegative safe integer");
                }
                UnixMillis::new(record.updated_at)?;
                UnixMillis::new(record.created_at)?;
                if let Some(deleted_at) = record.deleted_at {
                    UnixMillis::new(deleted_at)?;
                }
                if let Some(peer) = &record.peer_key {
                    peer.canonical_text().map_err(|_| "invalid peer key")?;
                }
                validate_bags(&record.ext, &record.extra)?;
                Ok(())
            }
            Self::PendingRequest(record) => {
                Self::validate_envelope(&record.envelope)?;
                record
                    .from
                    .key
                    .canonical_text()
                    .map_err(|_| "invalid from peer key")?;
                if let Some(peer) = &record.relayed_by {
                    peer.canonical_text()
                        .map_err(|_| "invalid relayed_by peer key")?;
                }
                if let Some(peers) = &record.vouched_by {
                    if peers.iter().any(|peer| peer.canonical_text().is_err()) {
                        return Err("invalid vouched_by peer key");
                    }
                }
                Self::validate_optional_time(record.expires_at)?;
                UnixMillis::new(record.received_at.get())?;
                validate_bags(&record.ext, &record.extra)?;
                Ok(())
            }
            Self::OutboundRequest(record) => {
                Self::validate_envelope(&record.envelope)?;
                record
                    .to
                    .key
                    .canonical_text()
                    .map_err(|_| "invalid peer key")?;
                UnixMillis::new(record.sent_at.get())?;
                Self::validate_optional_time(record.expires_at)?;
                validate_bags(&record.ext, &record.extra)?;
                Ok(())
            }
            Self::RelayedRequest(record) => {
                Self::validate_envelope(&record.envelope)?;
                record
                    .from
                    .key
                    .canonical_text()
                    .map_err(|_| "invalid peer key")?;
                record
                    .to
                    .key
                    .canonical_text()
                    .map_err(|_| "invalid peer key")?;
                UnixMillis::new(record.requested_at.get())?;
                UnixMillis::new(record.expires_at.get())?;
                validate_bags(&record.ext, &record.extra)?;
                Ok(())
            }
            Self::RelayedOutcome(record) => {
                Self::validate_envelope(&record.envelope)?;
                record
                    .from
                    .key
                    .canonical_text()
                    .map_err(|_| "invalid from peer key")?;
                record
                    .resolver
                    .key
                    .canonical_text()
                    .map_err(|_| "invalid resolver peer key")?;
                UnixMillis::new(record.resolved_at.get())?;
                UnixMillis::new(record.expires_at.get())?;
                validate_bags(&record.ext, &record.extra)?;
                Ok(())
            }
            Self::RelayQueueItem(record) => record.validate(),
            Self::SocialPolicy(record) => {
                Self::validate_envelope(&record.envelope)?;
                validate_bags(&record.ext, &record.extra)?;
                record.validate().map_err(|_| "invalid social policy")
            }
            Self::AppGrant(record) => record.validate().map_err(|_| "invalid app grant"),
            Self::Unknown {
                kind,
                id,
                revision,
                updated_at,
                deleted_at,
                v,
                value,
            } => {
                if kind.is_empty()
                    || id.is_empty()
                    || *v == 0
                    || *revision > super::super::MAX_UNIX_MILLIS as u64
                {
                    return Err("invalid unknown record envelope");
                }
                UnixMillis::new(*updated_at)?;
                if let Some(deleted_at) = deleted_at {
                    UnixMillis::new(*deleted_at)?;
                }
                validate_bag(value)
            }
        }
    }

    fn validate_envelope(envelope: &Envelope) -> Result<(), &'static str> {
        if envelope.id.is_empty() || envelope.v == 0 {
            return Err("invalid record envelope");
        }
        if envelope.rev > super::super::MAX_UNIX_MILLIS as u64 {
            return Err("record revision must be a nonnegative safe integer");
        }
        UnixMillis::new(envelope.updated_at)?;
        if let Some(deleted_at) = envelope.deleted_at {
            UnixMillis::new(deleted_at)?;
        }
        Ok(())
    }

    fn validate_optional_time(value: Option<UnixMillis>) -> Result<(), &'static str> {
        if let Some(value) = value {
            UnixMillis::new(value.get())?;
        }
        Ok(())
    }

    fn set_tombstone(
        &mut self,
        expected_rev: u64,
        deleted_at: UnixMillis,
    ) -> Result<(), &'static str> {
        if self.revision() != expected_rev {
            return Err("revision conflict");
        }
        let next_rev = expected_rev
            .checked_add(1)
            .filter(|rev| *rev <= super::super::MAX_UNIX_MILLIS as u64)
            .ok_or("record revision exceeds the safe-integer range")?;
        match self {
            Self::FriendEdge(record) => {
                record.rev = next_rev;
                record.updated_at = deleted_at.get();
                record.deleted_at = Some(deleted_at.get());
            }
            Self::PendingRequest(record) => {
                set_envelope(&mut record.envelope, next_rev, deleted_at)
            }
            Self::OutboundRequest(record) => {
                set_envelope(&mut record.envelope, next_rev, deleted_at)
            }
            Self::RelayedRequest(record) => {
                set_envelope(&mut record.envelope, next_rev, deleted_at)
            }
            Self::RelayedOutcome(record) => {
                set_envelope(&mut record.envelope, next_rev, deleted_at)
            }
            Self::RelayQueueItem(record) => {
                set_envelope(&mut record.envelope, next_rev, deleted_at)
            }
            Self::SocialPolicy(record) => set_envelope(&mut record.envelope, next_rev, deleted_at),
            Self::AppGrant(record) => set_envelope(&mut record.envelope, next_rev, deleted_at),
            Self::Unknown {
                revision,
                updated_at,
                deleted_at: tombstone_deleted_at,
                ..
            } => {
                *revision = next_rev;
                *updated_at = deleted_at.get();
                *tombstone_deleted_at = Some(deleted_at.get());
            }
        }
        Ok(())
    }
}

fn validate_bags(ext: &Ext, extra: &Extra) -> Result<(), &'static str> {
    if ext.was_dropped() || extra.was_dropped() {
        return Err("record data was dropped because it exceeded size or depth limits");
    }
    validate_bag(ext)?;
    validate_bag(extra)
}

fn validate_bag<T: Serialize>(bag: &T) -> Result<(), &'static str> {
    let value = serde_json::to_value(bag).map_err(|_| "invalid record data")?;
    let size = serde_json::to_vec(&value)
        .map_err(|_| "invalid record data")?
        .len();
    if size > crate::record::MAX_EXTRA_BYTES || value_depth(&value) > crate::record::MAX_EXTRA_DEPTH
    {
        return Err("record data exceeds size or depth limit");
    }
    Ok(())
}

fn serialize_revision<S: serde::Serializer>(value: &u64, serializer: S) -> Result<S::Ok, S::Error> {
    if *value > super::super::MAX_UNIX_MILLIS as u64 {
        return Err(serde::ser::Error::custom(
            "record revision must be a nonnegative safe integer",
        ));
    }
    serializer.serialize_u64(*value)
}

fn deserialize_revision<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<u64, D::Error> {
    let value = u64::deserialize(deserializer)?;
    if value > super::super::MAX_UNIX_MILLIS as u64 {
        return Err(serde::de::Error::custom(
            "record revision must be a nonnegative safe integer",
        ));
    }
    Ok(value)
}

fn value_depth(value: &Value) -> usize {
    match value {
        Value::Array(values) => 1 + values.iter().map(value_depth).max().unwrap_or_default(),
        Value::Object(values) => 1 + values.values().map(value_depth).max().unwrap_or_default(),
        _ => 0,
    }
}

fn set_envelope(envelope: &mut Envelope, rev: u64, deleted_at: UnixMillis) {
    envelope.rev = rev;
    envelope.updated_at = deleted_at.get();
    envelope.deleted_at = Some(deleted_at.get());
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
#[allow(clippy::large_enum_variant)]
pub enum DeltaOperation {
    Upsert {
        record: SocialRecord,
    },
    Tombstone {
        record_kind: SocialRecordKind,
        id: RecordId,
        #[serde(
            serialize_with = "serialize_revision",
            deserialize_with = "deserialize_revision"
        )]
        expected_rev: u64,
        deleted_at: UnixMillis,
    },
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct SocialDelta {
    pub operations: Vec<DeltaOperation>,
    pub claim: Option<DecisionClaim>,
    pub rate_windows: Vec<RateWindow>,
    pub policy_trace: PolicyTrace,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Effect {
    pub id: super::super::EffectId,
    /// effect interpretation and execution are owned by the later service port.
    pub kind: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Decision {
    pub delta: SocialDelta,
    pub effects: Vec<Effect>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EffectReceipt {
    pub effect_id: super::super::EffectId,
    pub status: EffectStatus,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EffectStatus {
    Completed,
    /// a send is best effort: a failed send still finalizes the decision it belongs to.
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", content = "receipt", rename_all = "snake_case")]
pub enum EffectReport {
    Executed(EffectReceipt),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SocialServiceResult {
    pub decision: Decision,
    pub effect_reports: Vec<EffectReport>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum DecisionClaimState {
    Pending { decision: Decision },
    Finalized { result: SocialServiceResult },
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[non_exhaustive]
pub enum SocialStoreError {
    #[error("record write conflicted for {record_id}")]
    Conflict { record_id: String },
    #[error("invalid social store scope: {reason}")]
    InvalidScope { reason: String },
    #[error("store operation is unavailable: {operation}")]
    Unavailable { operation: String },
    #[error("stored record {record_id} is corrupt: {reason}")]
    CorruptRecord { record_id: String, reason: String },
    #[error("record {record_id} has version {found}; this build supports up to {supported}")]
    UnsupportedVersion {
        record_id: String,
        found: u32,
        supported: u32,
    },
    #[error("decision target {target} is already claimed")]
    ClaimConflict { target: String },
    #[error("decision claim {claim_id} was reused with a mismatched decision")]
    ClaimMismatch { claim_id: String },
}

#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum SocialError {
    #[error("invalid social record field {field}: {reason}")]
    InvalidRecord { field: String, reason: String },
    #[error("social operation is not yet implemented: {operation}")]
    NotYetImplemented { operation: String },
    #[error(transparent)]
    Store(#[from] SocialStoreError),
    #[error("friend origin proof: {0}")]
    OriginProof(OriginProofError),
    #[error("request suppressed")]
    RequestSuppressed,
}

/// why a friend request or outcome was dropped before any decision.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[non_exhaustive]
pub enum OriginProofError {
    #[error("friend_request_without_proof")]
    Missing,
    #[error("friend_proof_invalid")]
    Invalid,
}

#[async_trait]
pub trait SocialStore: Send + Sync {
    async fn begin(&self) -> Result<Box<dyn SocialTransaction>, SocialStoreError>;
}

#[async_trait]
pub trait SocialTransaction: Send {
    async fn load(&mut self, scope: &SocialScope) -> Result<SocialSnapshot, SocialStoreError>;
    async fn load_opaque(
        &mut self,
        kind: &str,
        id: &RecordId,
        limits: RecordLimits,
    ) -> Result<Option<OpaqueSocialRecord>, SocialStoreError>;
    async fn list_opaque(
        &mut self,
        kind: &str,
        limits: RecordLimits,
    ) -> Result<Vec<OpaqueSocialRecord>, SocialStoreError>;
    async fn compare_exchange_opaque(
        &mut self,
        kind: &str,
        id: &RecordId,
        expected_revision: Option<u64>,
        next: OpaqueSocialRecord,
        limits: RecordLimits,
    ) -> Result<(), SocialStoreError>;
    async fn load_claim(
        &mut self,
        _claim_id: &RecordId,
    ) -> Result<Option<DecisionClaimState>, SocialStoreError> {
        Ok(None)
    }
    async fn claim_first_wins(
        &mut self,
        _decision: &Decision,
    ) -> Result<DecisionClaimState, SocialStoreError> {
        Err(SocialStoreError::Unavailable {
            operation: "first-wins claim finalization is not implemented".to_owned(),
        })
    }
    async fn apply(&mut self, delta: SocialDelta) -> Result<(), SocialStoreError>;
    /// writes one entry to an ordered stream; false when the id is already there (kept as is).
    async fn put_ordered(
        &mut self,
        _kind: &str,
        _stream: &str,
        _entry: OrderedEntry,
    ) -> Result<bool, SocialStoreError> {
        Err(SocialStoreError::Unavailable {
            operation: "ordered entries are not supported by this store".to_owned(),
        })
    }
    /// replaces an ordered entry's value by its key without changing its page position.
    /// returns false when the id is not held in the stream.
    async fn replace_ordered(
        &mut self,
        _kind: &str,
        _stream: &str,
        _id: &str,
        _value: serde_json::Value,
    ) -> Result<bool, SocialStoreError> {
        Err(SocialStoreError::Unavailable {
            operation: "ordered entries are not supported by this store".to_owned(),
        })
    }
    /// one page of a stream, newest first; see `OrderedPage`.
    async fn page_ordered(
        &mut self,
        _kind: &str,
        _stream: &str,
        _page: &OrderedPage,
    ) -> Result<Vec<OrderedEntry>, SocialStoreError> {
        Err(SocialStoreError::Unavailable {
            operation: "ordered entries are not supported by this store".to_owned(),
        })
    }
    /// read-only: the stored payload bytes of this owner's rows, keyed by record or ordered kind
    /// (and `STORED_RATE_WINDOWS` / `STORED_DECISION_CLAIMS`). counts the persisted JSON text
    /// as UTF-8, never row, index or file overhead, and never another owner's rows. `None` when
    /// the store does not measure them.
    async fn stored_bytes(
        &mut self,
    ) -> Result<Option<std::collections::BTreeMap<String, u64>>, SocialStoreError> {
        Ok(None)
    }
    async fn apply_and_finalize(
        &mut self,
        _claim_id: &RecordId,
        _effect_reports: Vec<EffectReport>,
    ) -> Result<SocialServiceResult, SocialStoreError> {
        Err(SocialStoreError::Unavailable {
            operation: "claim finalization is blocked pending its recovery contract".to_owned(),
        })
    }
    /// returns `Conflict` only after confirming no commit occurred and cleanup succeeded.
    /// ambiguous outcomes and cleanup failures must be reported as `Unavailable`.
    async fn commit(self: Box<Self>) -> Result<(), SocialStoreError>;
    async fn rollback(self: Box<Self>);
    /// the default is trustworthy only for adapters whose rollback cannot fail.
    /// adapters with fallible rollback must override this method.
    async fn rollback_checked(self: Box<Self>) -> Result<(), SocialStoreError> {
        self.rollback().await;
        Ok(())
    }
}

#[cfg(test)]
mod tests;
