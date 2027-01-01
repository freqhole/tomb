//! the relay wire: haruspex-namespaced messages for the additional-kinds registry, sent only on
//! a stream whose hello and hello-ok both advertised [`RELAY_ITEMS_FEATURE`]. a put is answered by
//! an ack, a batch of items by the ids taken; version 2 adds the header fields (`suite`,
//! `ttl_ms`, `slot`, `app`, `proof`) and the get, list, retract, purge and info exchanges. a
//! version 1 message reads exactly as before. shapes and bounds match the ts codec through the
//! generated schemas and the shared fixtures `protocol/relay-items` and `relay/v2`.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::super::registry::KindEntry;
use super::super::wire::RegisteredKind;
use crate::identity::signing::base64url_decode;
use crate::identity::Signature;
use crate::relay::RelayTarget;

mod schema;
#[cfg(test)]
mod tests;

pub(crate) use schema::register_types;

pub const RELAY_ITEMS_FEATURE: &str = "relay-items";
/// the version this peer advertises; the codec already reads [`RELAY_ITEMS_MAX_V`].
pub const RELAY_ITEMS_VERSION: u32 = 2;
pub const RELAY_ITEMS_MAX_V: u8 = 2;
pub const MAX_RELAY_BATCH: usize = 20;
pub const MAX_RELAY_LIST: usize = 100;
/// the payload ceiling of a version 1 message.
pub const MAX_RELAY_PAYLOAD_BYTES: usize = 16 * 1024;
/// the payload ceiling of a version 2 message; each kind's row caps it lower.
pub const MAX_RELAY_V2_PAYLOAD_BYTES: usize = 1024 * 1024;
/// the only kind fetched by locator.
pub const RELAY_LOCATOR_KIND: &str = "haruspex:backup";

const V2: u8 = 2;
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;
const MAX_ID: usize = 128;
const MAX_KIND: usize = 64;
const MAX_TARGET: usize = 256;
const MAX_SUITE: usize = 32;
const MAX_SLOT: usize = 128;
const MAX_APP: usize = 64;
const MAX_LIMITS_ENTRIES: usize = 64;
const MAX_ADMISSION: usize = crate::relay::admission::offer::MAX_OFFER_CHARS;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type")]
#[non_exhaustive]
pub enum RelayMessage {
    #[serde(rename = "haruspex:relay-put")]
    Put {
        #[serde(default = "one")]
        v: u8,
        kind: String,
        target: String,
        payload: String,
        /// absent: `none`, the version 1 behaviour.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        suite: Option<String>,
        /// relative to receipt; absent: the deadline signed inside the payload.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ttl_ms: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        slot: Option<String>,
        /// required by an app relay for admission; absent values are decoded for refusal.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        app: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        proof: Option<RelayProof>,
        /// an admission copy's sealing evidence: the target authority's signed delegation of
        /// this app's admission holding to this hub. opaque to every other kind.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        admission: Option<String>,
    },
    #[serde(rename = "haruspex:relay-ack")]
    Ack {
        #[serde(default = "one")]
        v: u8,
        id: String,
        result: RelayAckResult,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<RelayAckReason>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        granted_ttl_ms: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        retry_after_ms: Option<u64>,
        /// a `slot_conflict`: the sequence the slot is bound at, so a writer can retry above it.
        /// older peers ignore it.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        stored_seq: Option<u64>,
        /// a `slot_conflict` on a slot that holds nothing: its copy was taken down, and a retry
        /// must not bring it back.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        taken_down: Option<bool>,
    },
    #[serde(rename = "haruspex:relay-items")]
    Items {
        #[serde(default = "one")]
        v: u8,
        items: Vec<RelayWireItem>,
    },
    #[serde(rename = "haruspex:relay-taken")]
    Taken {
        #[serde(default = "one")]
        v: u8,
        ids: Vec<String>,
    },
    /// the answer is `relay-items`.
    #[serde(rename = "haruspex:relay-get")]
    Get {
        v: u8,
        #[serde(flatten)]
        by: RelayGetBy,
    },
    /// headers only, for what is held for the asker; the answer is `relay-listing`.
    #[serde(rename = "haruspex:relay-list")]
    List {
        v: u8,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        after: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        limit: Option<u64>,
    },
    #[serde(rename = "haruspex:relay-listing")]
    Listing {
        v: u8,
        entries: Vec<RelayListingEntry>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        next: Option<String>,
    },
    /// by ids, or one slot named by kind, target and slot; the answer is `relay-removed`.
    #[serde(rename = "haruspex:relay-retract")]
    Retract {
        v: u8,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ids: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        kind: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        slot: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        target: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        proof: Option<RelayProof>,
    },
    /// the answer is `relay-removed`.
    #[serde(rename = "haruspex:relay-purge")]
    Purge { v: u8, scope: RelayPurgeScope },
    #[serde(rename = "haruspex:relay-removed")]
    Removed { v: u8, removed: u64 },
    /// `sig` is `device`'s signature over [`crate::relay::forget_proof_bytes`]; the relay drops
    /// and refuses device-addressed items for it. the answer is `relay-removed`.
    #[serde(rename = "haruspex:relay-forget")]
    Forget {
        v: u8,
        device: String,
        sig: Signature,
    },
    /// the answer is `relay-limits`.
    #[serde(rename = "haruspex:relay-info")]
    Info { v: u8 },
    #[serde(rename = "haruspex:relay-limits")]
    Limits {
        v: u8,
        class: RelayClass,
        relay_version: u32,
        apps: RelayApps,
        kinds: BTreeMap<String, RelayKindLimits>,
        /// the hub class of the asker, when the relay identified it.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        asker_class: Option<String>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RelayAckResult {
    Stored,
    Duplicate,
    Refused,
}

/// the relay refusals, `invalid` for a statement or target that does not check, and the version
/// 2 reasons after it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum RelayAckReason {
    NotAFriend,
    PolicyOff,
    TooLarge,
    Expired,
    Full,
    TooManyFromPeer,
    TooManyForTarget,
    Invalid,
    KindNotAllowed,
    SuiteNotAllowed,
    RateLimited,
    QuotaBytes,
    BadProof,
    SlotConflict,
    AppNotAllowed,
    TargetNotAllowed,
    NotAMember,
}

impl RelayAckReason {
    pub const ALL: [Self; 17] = [
        Self::NotAFriend,
        Self::PolicyOff,
        Self::TooLarge,
        Self::Expired,
        Self::Full,
        Self::TooManyFromPeer,
        Self::TooManyForTarget,
        Self::Invalid,
        Self::KindNotAllowed,
        Self::SuiteNotAllowed,
        Self::RateLimited,
        Self::QuotaBytes,
        Self::BadProof,
        Self::SlotConflict,
        Self::AppNotAllowed,
        Self::TargetNotAllowed,
        Self::NotAMember,
    ];
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RelayWireItem {
    pub id: String,
    pub kind: String,
    pub payload: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suite: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slot: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remaining_ttl_ms: Option<u64>,
}

/// a write-key proof over a put or a retract; `write_pub` binds a slot at its first put.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RelayProof {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub write_pub: Option<String>,
    pub seq: u64,
    pub sig: Signature,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "by", rename_all = "snake_case")]
pub enum RelayGetBy {
    /// the asker is the target of these items.
    Id { ids: Vec<String> },
    /// anyone holding the locator; `kind` is [`RELAY_LOCATOR_KIND`].
    Locator { kind: String, target: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RelayListingEntry {
    pub id: String,
    pub kind: String,
    pub suite: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slot: Option<String>,
    pub size: u64,
    pub remaining_ttl_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum RelayPurgeScope {
    /// everything held for the asker.
    Mine(RelayPurgeMine),
    /// everything one peer handed over for the asker.
    HandedBy { handed_by: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum RelayPurgeMine {
    #[serde(rename = "mine")]
    Mine,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RelayClass {
    Friend,
    Hub,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum RelayApps {
    Any(RelayAppsAny),
    Only(Vec<String>),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum RelayAppsAny {
    #[serde(rename = "any")]
    Any,
}

impl RelayApps {
    pub(crate) fn within_bounds(&self) -> bool {
        match self {
            Self::Any(_) => true,
            Self::Only(apps) => {
                apps.len() <= MAX_LIMITS_ENTRIES && apps.iter().all(|app| text(app, MAX_APP))
            }
        }
    }
}

/// one kind's row of the limits document.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RelayKindLimits {
    pub allowed: bool,
    pub suites: Vec<String>,
    pub max_payload_bytes: u64,
    pub max_ttl_ms: u64,
    pub slots: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quota_remaining: Option<RelayQuota>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct RelayQuota {
    pub items: u64,
    pub bytes: u64,
}

fn one() -> u8 {
    1
}

fn text(value: &str, max: usize) -> bool {
    !value.is_empty() && value.chars().count() <= max
}

fn opt_text(value: &Option<String>, max: usize) -> bool {
    value.as_deref().is_none_or(|value| text(value, max))
}

fn safe(value: &Option<u64>) -> bool {
    value.is_none_or(|value| value <= MAX_SAFE_INTEGER)
}

fn payload_max(v: u8, kind: &str) -> usize {
    if v >= V2 && kind == RELAY_LOCATOR_KIND {
        crate::relay::MAX_BACKUP_PAYLOAD_BYTES as usize
    } else if v >= V2 {
        MAX_RELAY_V2_PAYLOAD_BYTES
    } else {
        MAX_RELAY_PAYLOAD_BYTES
    }
}

fn payload(value: &str, max: usize) -> bool {
    value.len() <= (max * 4).div_ceil(3)
        && base64url_decode(value).is_some_and(|bytes| bytes.len() <= max)
}

fn ids(ids: &[String], max: usize) -> bool {
    ids.len() <= max && ids.iter().all(|id| text(id, MAX_ID))
}

impl RelayProof {
    fn within_bounds(&self) -> bool {
        opt_text(&self.write_pub, MAX_TARGET) && self.seq <= MAX_SAFE_INTEGER
    }
}

impl RelayWireItem {
    fn within_bounds(&self, v: u8) -> bool {
        text(&self.id, MAX_ID)
            && text(&self.kind, MAX_KIND)
            && payload(&self.payload, payload_max(v, &self.kind))
            && opt_text(&self.suite, MAX_SUITE)
            && opt_text(&self.slot, MAX_SLOT)
            && safe(&self.remaining_ttl_ms)
    }
}

impl RelayListingEntry {
    fn within_bounds(&self) -> bool {
        text(&self.id, MAX_ID)
            && text(&self.kind, MAX_KIND)
            && text(&self.suite, MAX_SUITE)
            && opt_text(&self.slot, MAX_SLOT)
            && self.size <= MAX_SAFE_INTEGER
            && self.remaining_ttl_ms <= MAX_SAFE_INTEGER
    }
}

impl RelayKindLimits {
    fn within_bounds(&self) -> bool {
        self.suites.len() <= MAX_LIMITS_ENTRIES
            && self.suites.iter().all(|suite| text(suite, MAX_SUITE))
            && self.max_payload_bytes <= MAX_SAFE_INTEGER
            && self.max_ttl_ms <= MAX_SAFE_INTEGER
            && self.quota_remaining.is_none_or(|quota| {
                quota.items <= MAX_SAFE_INTEGER && quota.bytes <= MAX_SAFE_INTEGER
            })
    }
}

impl RelayMessage {
    fn within_bounds(&self) -> bool {
        match self {
            Self::Put {
                v,
                kind,
                target,
                payload: body,
                suite,
                ttl_ms,
                slot,
                app,
                proof,
                admission,
            } => {
                text(kind, MAX_KIND)
                    && text(target, MAX_TARGET)
                    && payload(body, payload_max(*v, kind))
                    && opt_text(suite, MAX_SUITE)
                    && safe(ttl_ms)
                    && opt_text(slot, MAX_SLOT)
                    && opt_text(app, MAX_APP)
                    && proof.as_ref().is_none_or(RelayProof::within_bounds)
                    && admission.as_deref().is_none_or(|admission| {
                        text(admission, MAX_ADMISSION)
                            && admission
                                .bytes()
                                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
                    })
            }
            Self::Ack {
                id,
                granted_ttl_ms,
                retry_after_ms,
                stored_seq,
                ..
            } => {
                text(id, MAX_ID) && safe(granted_ttl_ms) && safe(retry_after_ms) && safe(stored_seq)
            }
            Self::Items { v, items } => {
                items.len() <= MAX_RELAY_BATCH && items.iter().all(|item| item.within_bounds(*v))
            }
            Self::Taken { ids: taken, .. } => ids(taken, MAX_RELAY_BATCH),
            Self::Get { v, by } => {
                *v == V2
                    && match by {
                        RelayGetBy::Id { ids: wanted } => ids(wanted, MAX_RELAY_BATCH),
                        RelayGetBy::Locator { kind, target } => {
                            kind == RELAY_LOCATOR_KIND
                                && matches!(target.parse(), Ok(RelayTarget::Locator(_)))
                        }
                    }
            }
            Self::List { v, after, limit } => {
                *v == V2
                    && opt_text(after, MAX_ID)
                    && limit.is_none_or(|limit| (1..=MAX_RELAY_LIST as u64).contains(&limit))
            }
            Self::Listing { v, entries, next } => {
                *v == V2
                    && entries.len() <= MAX_RELAY_LIST
                    && entries.iter().all(RelayListingEntry::within_bounds)
                    && opt_text(next, MAX_ID)
            }
            Self::Retract {
                v,
                ids: retracted,
                kind,
                slot,
                target,
                proof,
            } => {
                *v == V2
                    && retracted
                        .as_deref()
                        .is_none_or(|retracted| ids(retracted, MAX_RELAY_LIST))
                    && opt_text(kind, MAX_KIND)
                    && opt_text(slot, MAX_SLOT)
                    && opt_text(target, MAX_TARGET)
                    && proof.as_ref().is_none_or(RelayProof::within_bounds)
                    && (retracted.is_some()
                        || (kind.is_some() && slot.is_some() && target.is_some()))
            }
            Self::Purge { v, scope } => {
                *v == V2
                    && match scope {
                        RelayPurgeScope::Mine(_) => true,
                        RelayPurgeScope::HandedBy { handed_by } => text(handed_by, MAX_TARGET),
                    }
            }
            Self::Removed { v, removed } => *v == V2 && *removed <= MAX_SAFE_INTEGER,
            Self::Forget { v, device, .. } => *v == V2 && text(device, MAX_TARGET),
            Self::Info { v } => *v == V2,
            Self::Limits {
                v,
                apps,
                kinds,
                asker_class,
                ..
            } => {
                *v == V2
                    && apps.within_bounds()
                    && kinds.len() <= MAX_LIMITS_ENTRIES
                    && kinds
                        .iter()
                        .all(|(kind, limits)| text(kind, MAX_KIND) && limits.within_bounds())
                    && opt_text(asker_class, MAX_APP)
            }
        }
    }
}

impl RegisteredKind for RelayMessage {
    fn message_type(&self) -> &str {
        match self {
            Self::Put { .. } => "haruspex:relay-put",
            Self::Ack { .. } => "haruspex:relay-ack",
            Self::Items { .. } => "haruspex:relay-items",
            Self::Taken { .. } => "haruspex:relay-taken",
            Self::Get { .. } => "haruspex:relay-get",
            Self::List { .. } => "haruspex:relay-list",
            Self::Listing { .. } => "haruspex:relay-listing",
            Self::Retract { .. } => "haruspex:relay-retract",
            Self::Purge { .. } => "haruspex:relay-purge",
            Self::Removed { .. } => "haruspex:relay-removed",
            Self::Forget { .. } => "haruspex:relay-forget",
            Self::Info { .. } => "haruspex:relay-info",
            Self::Limits { .. } => "haruspex:relay-limits",
        }
    }

    fn as_any(&self) -> &dyn std::any::Any {
        self
    }
}

fn checked(message: RelayMessage) -> Result<RelayMessage, serde_json::Error> {
    if message.within_bounds() {
        Ok(message)
    } else {
        Err(<serde_json::Error as serde::de::Error>::custom(
            "relay message is outside its bounds",
        ))
    }
}

fn decode(value: Value) -> Result<RelayMessage, serde_json::Error> {
    checked(serde_json::from_value(value)?)
}

fn encode(message: &RelayMessage) -> Result<Value, serde_json::Error> {
    serde_json::to_value(checked(message.clone())?)
}

const fn kind(ty: &'static str, request: bool) -> KindEntry<RelayMessage> {
    KindEntry::haruspex(ty, request, RELAY_ITEMS_MAX_V, decode, encode)
}

/// the relay kinds for the additional-kinds registry.
pub static RELAY_ITEM_KINDS: &[KindEntry<RelayMessage>] = &[
    kind("haruspex:relay-put", true),
    kind("haruspex:relay-ack", false),
    kind("haruspex:relay-items", true),
    kind("haruspex:relay-taken", false),
    kind("haruspex:relay-get", true),
    kind("haruspex:relay-list", true),
    kind("haruspex:relay-listing", false),
    kind("haruspex:relay-retract", true),
    kind("haruspex:relay-purge", true),
    kind("haruspex:relay-removed", false),
    kind("haruspex:relay-forget", true),
    kind("haruspex:relay-info", true),
    kind("haruspex:relay-limits", false),
];
