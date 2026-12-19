//! the unified friendz protocol message set - the normative wire-message
//! table for peer-to-peer presence, friend requests, knocks, and identity
//! updates. see PHASE_4_HARUSPEX_RUST.md's "wire-message mapping" section
//! (in the tomb repo's xl-refactor plan) for the full normative table this
//! implements.
//!
//! # normalization rules applied here
//!
//! 1. discriminants are kebab-case.
//! 2. fields are camelCase everywhere.
//! 3. every message carries `v: 1`; missing `v` is still accepted on
//!    deserialize via `#[serde(default)]`, since a transition window where
//!    not every peer sends it is expected.
//! 4. identity naming: `nodeId` everywhere; `username` for handle-like
//!    names; avatars use a blob-id reference (`avatarBlobId`) on handshakes
//!    (hello/hello-ok) and an inline data url (`avatarDataUrl`) is allowed
//!    on profile-response/identity-update (status quo, documented here).
//! 5. knock outcome status vocabulary is `pending | accepted | denied`
//!    (`crate::knock::KnockStatus` already matches this).
//! 6. optionality style: every `Option<T>` field is
//!    `skip_serializing_if = "Option::is_none"` and every `Vec<T>` field is
//!    `#[serde(default, skip_serializing_if = "Vec::is_empty")]` - applied
//!    uniformly across the whole message set, so an empty `sharedCanvasIds`
//!    and an empty `pendingKnocks` serialize the same way.
//!
//! # profile-response fields
//!
//! the `ProfileResponse` variant carries `profileDocId` and
//! `profileUpdatedAt` alongside the rest of the profile fields
//! but were never added to the rust enum. both fields are present below.
//!
//! # app extension mechanism (decision Q6)
//!
//! an unknown `type` string containing a `:` (e.g. `skein:canvas-invite`,
//! `playlistz:list-playlists`) deserializes into
//! [`FriendzMessage::AppExtension`] - a raw json passthrough haruspex never
//! inspects the shape of. an app registers its own handler against
//! `message_type` and parses `payload` with its own types (zod on the ts
//! side, serde on the rust side) - haruspex only owns the framing + the
//! `:` - prefixed routing convention, never the app payload shapes
//! themselves. unknown non-namespaced types remain visible as typed
//! unsupported messages.

use serde::de::Error as DeError;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::{Map, Value};
use std::collections::BTreeMap;

use super::features::{deserialize_features, Features};
use crate::acl::Role;
use crate::knock::{KnockScope, KnockStatus};
use crate::record::Ext;

pub const MAX_V: u8 = 1;
pub const CORE_MESSAGE_TYPES: [&str; 19] = [
    "profile-request",
    "profile-response",
    "friend-request",
    "friend-accept",
    "friend-accept-ack",
    "friend-reject",
    "heartbeat",
    "offline-announcement",
    "hello",
    "hello-ok",
    "knock-request",
    "knock-ack",
    "knock-outcome",
    "identity-update",
    "acl-change",
    "gossip-digest",
    "blob-seek",
    "blob-offer",
    "error",
];

pub fn is_request_type(message_type: &str) -> bool {
    message_type == "hello" || message_type.ends_with("-request")
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum UnsupportedReason {
    UnknownType,
    Version { v: u64 },
    AuthorizingValue { field: String },
}

impl UnsupportedReason {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::UnknownType => "unknown-type",
            Self::Version { .. } => "version",
            Self::AuthorizingValue { .. } => "authorizing-value",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
#[non_exhaustive]
pub struct UnsupportedMessage {
    pub message_type: String,
    pub reason: UnsupportedReason,
    pub raw: Value,
}

impl UnsupportedMessage {
    pub fn new(message_type: impl Into<String>, reason: UnsupportedReason, raw: Value) -> Self {
        Self {
            message_type: message_type.into(),
            reason,
            raw,
        }
    }

    pub fn is_request(&self) -> bool {
        is_request_type(&self.message_type)
    }

    pub fn reply_text(&self) -> String {
        match &self.reason {
            UnsupportedReason::UnknownType => {
                format!("unknown friendz message type \"{}\"", self.message_type)
            }
            UnsupportedReason::Version { v } => format!(
                "unsupported version {v} of friendz message type \"{}\"",
                self.message_type
            ),
            UnsupportedReason::AuthorizingValue { field } => format!(
                "unsupported value in \"{field}\" of friendz message type \"{}\"",
                self.message_type
            ),
        }
    }
}

fn default_version() -> u8 {
    1
}

fn deserialize_profile_ext<'de, D>(deserializer: D) -> Result<Option<Ext>, D::Error>
where
    D: Deserializer<'de>,
{
    let ext = Option::<Ext>::deserialize(deserializer)?;
    if ext.as_ref().is_some_and(|ext| !valid_profile_ext(ext)) {
        return Err(DeError::custom("invalid profile extension bag"));
    }
    Ok(ext)
}

fn serialize_profile_ext<S>(ext: &Option<Ext>, serializer: S) -> Result<S::Ok, S::Error>
where
    S: Serializer,
{
    if ext.as_ref().is_some_and(|ext| !valid_profile_ext(ext)) {
        return Err(serde::ser::Error::custom("invalid profile extension bag"));
    }
    ext.serialize(serializer)
}

fn valid_profile_ext(ext: &Ext) -> bool {
    if !ext.is_valid() {
        return false;
    }
    const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
    let mut pending: Vec<_> = ext.namespaces().map(|(_, value)| value).collect();
    while let Some(value) = pending.pop() {
        match value {
            Value::Number(number) => {
                let safe = if let Some(value) = number.as_i64() {
                    value.unsigned_abs() <= MAX_SAFE_INTEGER
                } else if let Some(value) = number.as_u64() {
                    value <= MAX_SAFE_INTEGER
                } else {
                    number.as_f64().is_some_and(|value| {
                        value.is_finite()
                            && (value.fract() != 0.0 || value.abs() <= MAX_SAFE_INTEGER as f64)
                    })
                };
                if !safe {
                    return false;
                }
            }
            Value::Array(values) => pending.extend(values),
            Value::Object(values) => pending.extend(values.values()),
            _ => {}
        }
    }
    true
}

// ---------------------------------------------------------------------------
// sub-types used within messages
// ---------------------------------------------------------------------------

/// capability bag carried on the `hello`/`hello-ok` handshake - replaces
/// playlistz's bare `public: bool` (`public` becomes `capabilities.browse ==
/// "public"`, per PHASE_4_HARUSPEX_RUST.md's wire-message-mapping section).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Capabilities {
    pub browse: BrowseCapability,
    #[serde(
        default,
        skip_serializing_if = "BTreeMap::is_empty",
        deserialize_with = "deserialize_features"
    )]
    pub features: Features,
}

impl Capabilities {
    pub fn new(browse: BrowseCapability) -> Self {
        Self {
            browse,
            features: Features::new(),
        }
    }

    pub fn with_feature(mut self, name: impl Into<String>, version: u32) -> Self {
        self.features.insert(name.into(), version);
        self
    }
}

/// whether a peer may browse without knocking first, or must knock.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BrowseCapability {
    Public,
    Knock,
}

impl Serialize for BrowseCapability {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        serializer.serialize_str(match self {
            Self::Public => "public",
            Self::Knock => "knock",
        })
    }
}

impl<'de> Deserialize<'de> for BrowseCapability {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let value = String::deserialize(deserializer)?;
        Ok(match value.as_str() {
            "public" => Self::Public,
            "knock" => Self::Knock,
            _ => Self::Knock,
        })
    }
}

/// the wire shape of a knock's scope - camelCase, distinct from
/// `crate::knock::KnockScope` (whose fields are snake_case, a storage
/// concern) but otherwise structurally identical. converts to/from the
/// store type via [`WireKnockScope::to_store`]/[`WireKnockScope::from_store`]
/// at the app/store boundary.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum WireKnockScope {
    #[serde(rename_all = "camelCase")]
    Account {
        #[serde(skip_serializing_if = "Option::is_none")]
        requested_username: Option<String>,
    },
    Browse,
    #[serde(rename_all = "camelCase")]
    Resource {
        resource_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        requested_role: Option<Role>,
    },
}

impl WireKnockScope {
    pub fn from_store(scope: KnockScope) -> Self {
        match scope {
            KnockScope::Account { requested_username } => {
                WireKnockScope::Account { requested_username }
            }
            KnockScope::Browse => WireKnockScope::Browse,
            KnockScope::Resource {
                resource_id,
                requested_role,
            } => WireKnockScope::Resource {
                resource_id,
                requested_role,
            },
        }
    }

    pub fn to_store(self) -> KnockScope {
        match self {
            WireKnockScope::Account { requested_username } => {
                KnockScope::Account { requested_username }
            }
            WireKnockScope::Browse => KnockScope::Browse,
            WireKnockScope::Resource {
                resource_id,
                requested_role,
            } => KnockScope::Resource {
                resource_id,
                requested_role,
            },
        }
    }
}

/// a pending-knock entry gossiped in a `gossip-digest` - the unified knock
/// shape (per the phase doc: "pendingKnocks (re-expressed with the unified
/// knock shape)"), minus `v`/`type` since it is always nested, not a
/// top-level message.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GossipDigestPendingKnock {
    pub knock_id: String,
    pub node_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    pub message: String,
    pub scope: WireKnockScope,
    pub knocked_at: String,
}

/// a profile-doc pointer entry in a gossip digest - lets the receiver
/// compare against any cached copy for staleness without needing a direct
/// connection to the profile's owner.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GossipDigestProfileEntry {
    pub peer_node_id: String,
    pub profile_doc_id: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct GossipDigestPendingFriendRequest {
    pub from_node_id: String,
    pub from_username: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_bio: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_avatar_data_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_accent_color: Option<i64>,
    pub to_node_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_username: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_bio: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_avatar_data_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_accent_color: Option<i64>,
    pub requested_at: String,
    pub expires_at: String,
}

impl GossipDigestPendingFriendRequest {
    pub fn new(
        from_node_id: impl Into<String>,
        from_username: impl Into<String>,
        to_node_id: impl Into<String>,
        requested_at: impl Into<String>,
        expires_at: impl Into<String>,
    ) -> Self {
        Self {
            from_node_id: from_node_id.into(),
            from_username: from_username.into(),
            from_bio: None,
            from_avatar_data_url: None,
            from_accent_color: None,
            to_node_id: to_node_id.into(),
            to_username: None,
            to_bio: None,
            to_avatar_data_url: None,
            to_accent_color: None,
            requested_at: requested_at.into(),
            expires_at: expires_at.into(),
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
#[non_exhaustive]
pub enum FriendRequestOutcomeKind {
    Accepted,
    Rejected,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct GossipDigestFriendRequestOutcome {
    pub from_node_id: String,
    pub resolver_node_id: String,
    pub outcome: FriendRequestOutcomeKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolver_username: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolver_bio: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolver_avatar_data_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolver_accent_color: Option<i64>,
    pub resolved_at: String,
    pub expires_at: String,
}

impl GossipDigestFriendRequestOutcome {
    pub fn new(
        from_node_id: impl Into<String>,
        resolver_node_id: impl Into<String>,
        outcome: FriendRequestOutcomeKind,
        resolved_at: impl Into<String>,
        expires_at: impl Into<String>,
    ) -> Self {
        Self {
            from_node_id: from_node_id.into(),
            resolver_node_id: resolver_node_id.into(),
            outcome,
            resolver_username: None,
            resolver_bio: None,
            resolver_avatar_data_url: None,
            resolver_accent_color: None,
            resolved_at: resolved_at.into(),
            expires_at: expires_at.into(),
        }
    }
}

// ---------------------------------------------------------------------------
// the core message set
// ---------------------------------------------------------------------------

/// the derive-based union of every core (non-namespaced) friendz message.
/// public so callers can construct/match every variant - [`FriendzMessage`]
/// just wraps this plus the app-extension passthrough.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum CoreMessage {
    /// request the peer's profile.
    ProfileRequest {
        #[serde(default = "default_version")]
        v: u8,
    },

    /// response with profile data.
    #[serde(rename_all = "camelCase")]
    ProfileResponse {
        #[serde(default = "default_version")]
        v: u8,
        username: String,
        bio: String,
        avatar_data_url: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        accent_color: Option<i64>,
        /// bug-fix: skein's rust variant silently dropped this field (see
        /// the module doc comment's "known divergence fixed here").
        #[serde(skip_serializing_if = "Option::is_none")]
        profile_doc_id: Option<String>,
        /// bug-fix: same as `profile_doc_id` above.
        #[serde(skip_serializing_if = "Option::is_none")]
        profile_updated_at: Option<String>,
        /// self-declared: true if the responding peer is a reliquary hub
        /// node - mirrors friend-request/friend-accept's own `is_hub`
        /// field, so a stale or missed hub flag can be corrected simply
        /// by asking the peer for their current profile.
        #[serde(skip_serializing_if = "Option::is_none")]
        is_hub: Option<bool>,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_profile_ext",
            serialize_with = "serialize_profile_ext"
        )]
        ext: Option<Ext>,
    },

    /// send a friend request to a peer.
    #[serde(rename_all = "camelCase")]
    FriendRequest {
        #[serde(default = "default_version")]
        v: u8,
        from_node_id: String,
        from_username: String,
        /// identity info sent alongside a friend request regardless of
        /// the sender's own profile visibility setting - the recipient
        /// hasn't agreed to anything yet, but seeing a name/avatar/bio
        /// rather than a bare node id is expected for a request the
        /// sender is actively initiating themselves.
        #[serde(skip_serializing_if = "Option::is_none")]
        bio: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        avatar_data_url: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        accent_color: Option<i64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        is_hub: Option<bool>,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_profile_ext",
            serialize_with = "serialize_profile_ext"
        )]
        ext: Option<Ext>,
    },

    /// accept an incoming friend request.
    #[serde(rename_all = "camelCase")]
    FriendAccept {
        #[serde(default = "default_version")]
        v: u8,
        from_node_id: String,
        from_username: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        bio: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        avatar_data_url: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        accent_color: Option<i64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        is_hub: Option<bool>,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_profile_ext",
            serialize_with = "serialize_profile_ext"
        )]
        ext: Option<Ext>,
    },

    /// acknowledge a friend-accept (two-phase handshake).
    #[serde(rename_all = "camelCase")]
    FriendAcceptAck {
        #[serde(default = "default_version")]
        v: u8,
        from_node_id: String,
    },

    /// reject an incoming friend request.
    #[serde(rename_all = "camelCase")]
    FriendReject {
        #[serde(default = "default_version")]
        v: u8,
        from_node_id: String,
    },

    /// periodic presence ping. app-specific activity summaries (skein's
    /// `canvasActivity`) live in `app_payload`, not a dedicated field.
    #[serde(rename_all = "camelCase")]
    Heartbeat {
        #[serde(default = "default_version")]
        v: u8,
        node_id: String,
        username: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        app_payload: Option<serde_json::Value>,
    },

    /// sent when a peer is about to go offline.
    #[serde(rename_all = "camelCase")]
    OfflineAnnouncement {
        #[serde(default = "default_version")]
        v: u8,
        node_id: String,
    },

    /// capability handshake: "here's who i am and what i support".
    #[serde(rename_all = "camelCase")]
    Hello {
        #[serde(default = "default_version")]
        v: u8,
        node_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        username: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        avatar_blob_id: Option<String>,
        capabilities: Capabilities,
    },

    /// reply to `hello`.
    #[serde(rename_all = "camelCase")]
    HelloOk {
        #[serde(default = "default_version")]
        v: u8,
        node_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        username: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        avatar_blob_id: Option<String>,
        capabilities: Capabilities,
    },

    /// request access (a "knock") - unifies skein's canvas-knock,
    /// playlistz's knock, and tomb's `POST /api/knock`.
    #[serde(rename_all = "camelCase")]
    KnockRequest {
        #[serde(default = "default_version")]
        v: u8,
        knock_id: String,
        node_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        username: Option<String>,
        message: String,
        scope: WireKnockScope,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_profile_ext",
            serialize_with = "serialize_profile_ext"
        )]
        ext: Option<Ext>,
    },

    /// acknowledge receipt of a knock request. delivery ack, optional to
    /// send - the actual accept/deny decision is `knock-outcome`.
    #[serde(rename_all = "camelCase")]
    KnockAck {
        #[serde(default = "default_version")]
        v: u8,
        knock_id: String,
        acker_node_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        resource_id: Option<String>,
    },

    /// the outcome of a knock - serves both the pull (status re-check) and
    /// push (notify) paths. unifies skein's canvas-knock-approve/decline,
    /// playlistz's knock_status/knock_notify, and tomb's
    /// `GET /api/knock/status` response.
    #[serde(rename_all = "camelCase")]
    KnockOutcome {
        #[serde(default = "default_version")]
        v: u8,
        #[serde(skip_serializing_if = "Option::is_none")]
        knock_id: Option<String>,
        status: KnockStatus,
        #[serde(skip_serializing_if = "Option::is_none")]
        granted_role: Option<Role>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        granted_resource_ids: Vec<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        by_node_id: Option<String>,
    },

    /// proactive identity update: a peer broadcasts its current
    /// username/bio/avatar to peers it has an established connection
    /// with, immediately after editing its own profile - so already-
    /// connected friends see the change right away instead of waiting
    /// for the next on-demand profile fetch.
    #[serde(rename_all = "camelCase")]
    IdentityUpdate {
        #[serde(default = "default_version")]
        v: u8,
        node_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        username: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        avatar_data_url: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        bio: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        accent_color: Option<i64>,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_profile_ext",
            serialize_with = "serialize_profile_ext"
        )]
        ext: Option<Ext>,
    },

    /// notify a peer that their role on a resource changed.
    /// `new_role: None` means access was removed entirely (replaces
    /// skein's `newRole: "removed"` string convention with a typed
    /// `Option<Role>` - no grant is exactly "no role").
    #[serde(rename_all = "camelCase")]
    AclChange {
        #[serde(default = "default_version")]
        v: u8,
        resource_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        resource_title: Option<String>,
        target_node_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        new_role: Option<Role>,
        changed_by: String,
        changed_by_username: String,
    },

    /// gossip digest sent when a peer comes online. relay fields are sent
    /// only when the relay feature is negotiated; app-specific sections
    /// (skein's `canvasUpdates`/`pendingInvites`/`sharedCanvasIds`) remain
    /// opaque in `app_payload`.
    #[serde(rename_all = "camelCase")]
    GossipDigest {
        #[serde(default = "default_version")]
        v: u8,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        pending_knocks: Vec<GossipDigestPendingKnock>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        profiles: Vec<GossipDigestProfileEntry>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        pending_friend_requests: Vec<GossipDigestPendingFriendRequest>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        friend_request_outcomes: Vec<GossipDigestFriendRequestOutcome>,
        #[serde(skip_serializing_if = "Option::is_none")]
        app_payload: Option<serde_json::Value>,
    },

    /// batch blob availability query - "i need these blobs, which do you
    /// have?".
    #[serde(rename_all = "camelCase")]
    BlobSeek {
        #[serde(default = "default_version")]
        v: u8,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        needed: Vec<String>,
    },

    /// batch blob availability response - "i have these blobs".
    #[serde(rename_all = "camelCase")]
    BlobOffer {
        #[serde(default = "default_version")]
        v: u8,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        available: Vec<String>,
    },

    /// a protocol-level error.
    #[serde(rename_all = "camelCase")]
    Error {
        #[serde(default = "default_version")]
        v: u8,
        code: String,
        message: String,
    },
}

impl CoreMessage {
    pub fn message_type(&self) -> &'static str {
        match self {
            CoreMessage::ProfileRequest { .. } => "profile-request",
            CoreMessage::ProfileResponse { .. } => "profile-response",
            CoreMessage::FriendRequest { .. } => "friend-request",
            CoreMessage::FriendAccept { .. } => "friend-accept",
            CoreMessage::FriendAcceptAck { .. } => "friend-accept-ack",
            CoreMessage::FriendReject { .. } => "friend-reject",
            CoreMessage::Heartbeat { .. } => "heartbeat",
            CoreMessage::OfflineAnnouncement { .. } => "offline-announcement",
            CoreMessage::Hello { .. } => "hello",
            CoreMessage::HelloOk { .. } => "hello-ok",
            CoreMessage::KnockRequest { .. } => "knock-request",
            CoreMessage::KnockAck { .. } => "knock-ack",
            CoreMessage::KnockOutcome { .. } => "knock-outcome",
            CoreMessage::IdentityUpdate { .. } => "identity-update",
            CoreMessage::AclChange { .. } => "acl-change",
            CoreMessage::GossipDigest { .. } => "gossip-digest",
            CoreMessage::BlobSeek { .. } => "blob-seek",
            CoreMessage::BlobOffer { .. } => "blob-offer",
            CoreMessage::Error { .. } => "error",
        }
    }
}

// ---------------------------------------------------------------------------
// FriendzMessage - core messages + the namespaced app-extension passthrough
// ---------------------------------------------------------------------------

/// the full friendz protocol message set: every core (unified) message plus
/// the namespaced app-extension passthrough. see the module doc comment for
/// the app-extension mechanism (decision Q6).
///
/// hand-rolls `Serialize`/`Deserialize` rather than deriving them, because a
/// derived internally-tagged enum has no way to fall back to raw-payload
/// variants for types it doesn't recognize - see the `Deserialize` impl.
#[derive(Debug, Clone, PartialEq)]
pub enum FriendzMessage {
    Core(CoreMessage),
    Unsupported(UnsupportedMessage),
    /// an unknown, namespace-prefixed `type` (e.g. `skein:canvas-invite`,
    /// `playlistz:list-playlists`) - haruspex never inspects `payload`'s
    /// shape, only routes on `message_type`. `payload` is the full received
    /// json object (including `type` and `v`), so an app can deserialize it
    /// with its own types directly.
    AppExtension {
        message_type: String,
        payload: serde_json::Value,
    },
}

impl FriendzMessage {
    /// the wire `type` discriminant, for logging/dispatch - `"profile-
    /// request"`, `"heartbeat"`, or the app-extension's own namespaced type
    /// string (e.g. `"skein:canvas-invite"`).
    pub fn message_type(&self) -> &str {
        match self {
            FriendzMessage::Core(core) => core.message_type(),
            FriendzMessage::AppExtension { message_type, .. } => message_type,
            FriendzMessage::Unsupported(message) => &message.message_type,
        }
    }
}

impl Serialize for FriendzMessage {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        match self {
            FriendzMessage::Core(core) => core.serialize(serializer),
            FriendzMessage::AppExtension { payload, .. } => payload.serialize(serializer),
            FriendzMessage::Unsupported(message) => message.raw.serialize(serializer),
        }
    }
}

impl<'de> Deserialize<'de> for FriendzMessage {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let value = Value::deserialize(deserializer)?;
        if !value.is_object() {
            return Err(DeError::custom("friendz message must be an object"));
        }
        let type_str = value
            .get("type")
            .and_then(|t| t.as_str())
            .ok_or_else(|| DeError::missing_field("type"))?
            .to_string();

        // a namespace-prefixed type (e.g. "skein:canvas-invite") is always
        // an app extension - core message types never contain ':'.
        if type_str.contains(':') {
            return Ok(FriendzMessage::AppExtension {
                message_type: type_str,
                payload: value,
            });
        }

        if !CORE_MESSAGE_TYPES.contains(&type_str.as_str()) {
            return Ok(FriendzMessage::Unsupported(UnsupportedMessage::new(
                type_str,
                UnsupportedReason::UnknownType,
                value,
            )));
        }
        if let Some(version) = value.get("v") {
            if let Some(v) = version.as_u64() {
                if v > u64::from(MAX_V) {
                    return Ok(FriendzMessage::Unsupported(UnsupportedMessage::new(
                        type_str,
                        UnsupportedReason::Version { v },
                        value,
                    )));
                }
            } else if !version.is_u64() {
                return Err(DeError::custom("invalid message version"));
            }
        }
        if let Some(field) = find_unknown_authorizing_value(&value, &type_str) {
            return Ok(FriendzMessage::Unsupported(UnsupportedMessage::new(
                type_str,
                UnsupportedReason::AuthorizingValue { field },
                value,
            )));
        }
        let mut value = value;
        if type_str == "gossip-digest" {
            if let Some(object) = value.as_object_mut() {
                let dropped = drop_unsupported_digest_entries(object);
                if dropped > 0 {
                    tracing::warn!(
                        count = dropped,
                        "dropped gossip digest entries with unsupported authorizing values"
                    );
                }
            }
        }
        let core: CoreMessage = serde_json::from_value(value).map_err(DeError::custom)?;
        Ok(FriendzMessage::Core(core))
    }
}

fn find_unknown_authorizing_value(value: &Value, message_type: &str) -> Option<String> {
    let obj = value.as_object()?;
    let unknown = |field: &str| {
        obj.get(field)
            .and_then(Value::as_str)
            .is_some_and(|s| !matches!(s, "viewer" | "member" | "admin" | "root"))
    };
    match message_type {
        "knock-outcome" => {
            if obj
                .get("status")
                .and_then(Value::as_str)
                .is_some_and(|s| !matches!(s, "pending" | "accepted" | "denied"))
            {
                Some("status".into())
            } else if unknown("grantedRole") {
                Some("grantedRole".into())
            } else {
                None
            }
        }
        "acl-change" if unknown("newRole") => Some("newRole".into()),
        "knock-request" => {
            let scope = obj.get("scope")?.as_object()?;
            if scope
                .get("kind")
                .and_then(Value::as_str)
                .is_some_and(|s| !matches!(s, "account" | "browse" | "resource"))
            {
                return Some("scope.kind".into());
            }
            if scope.get("kind").and_then(Value::as_str) == Some("resource")
                && scope
                    .get("requestedRole")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !matches!(s, "viewer" | "member" | "admin" | "root"))
            {
                return Some("scope.requestedRole".into());
            }
            None
        }
        _ => None,
    }
}

pub fn drop_unsupported_digest_entries(object: &mut Map<String, Value>) -> usize {
    let mut dropped = 0;
    if let Some(entries) = object
        .get_mut("pendingKnocks")
        .and_then(Value::as_array_mut)
    {
        let before = entries.len();
        entries.retain(|entry| {
            let Some(scope) = entry.get("scope").and_then(Value::as_object) else {
                return true;
            };
            let bad_kind = scope
                .get("kind")
                .and_then(Value::as_str)
                .is_some_and(|s| !matches!(s, "account" | "browse" | "resource"));
            let bad_role = scope.get("kind").and_then(Value::as_str) == Some("resource")
                && scope
                    .get("requestedRole")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !matches!(s, "viewer" | "member" | "admin" | "root"));
            !(bad_kind || bad_role)
        });
        dropped += before - entries.len();
    }
    if let Some(entries) = object
        .get_mut("friendRequestOutcomes")
        .and_then(Value::as_array_mut)
    {
        let before = entries.len();
        entries.retain(|entry| {
            !entry
                .get("outcome")
                .and_then(Value::as_str)
                .is_some_and(|outcome| !matches!(outcome, "accepted" | "rejected"))
        });
        dropped += before - entries.len();
    }
    dropped
}

// ---------------------------------------------------------------------------
// timing constants (matching skein/loam)
// ---------------------------------------------------------------------------

/// how often to send heartbeat pings to friends (ms).
pub const HEARTBEAT_INTERVAL_MS: u64 = 30_000;

/// time after last heartbeat before marking a friend offline (ms).
pub const HEARTBEAT_TIMEOUT_MS: u64 = 90_000;

/// interval for probing offline friends to see if they came back (ms).
pub const DISCOVERY_SWEEP_MS: u64 = 300_000;

// ---------------------------------------------------------------------------
// ALPN identifier
// ---------------------------------------------------------------------------

/// the ALPN protocol identifier for the friendz protocol (tomb's string
/// wins, per PHASE_4_HARUSPEX_RUST.md's protocol section).
pub const FRIENDZ_ALPN: &[u8] = b"freqhole-friendz/1";

#[cfg(test)]
mod tests {
    use super::*;

    fn v(msg: &serde_json::Value) -> &serde_json::Value {
        msg.get("v").expect("v field must be present")
    }

    #[test]
    fn profile_request_round_trips_with_v() {
        let msg = FriendzMessage::Core(CoreMessage::ProfileRequest { v: 1 });
        let json = serde_json::to_string(&msg).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed["type"], "profile-request");
        assert_eq!(v(&parsed), 1);

        let back: FriendzMessage = serde_json::from_str(&json).unwrap();
        assert_eq!(back, msg);
    }

    #[test]
    fn profile_response_carries_the_two_bug_fix_fields() {
        let msg = FriendzMessage::Core(CoreMessage::ProfileResponse {
            v: 1,
            username: "alice".to_string(),
            bio: "hello".to_string(),
            avatar_data_url: "data:image/png;base64,abc".to_string(),
            accent_color: None,
            profile_doc_id: Some("doc-123".to_string()),
            profile_updated_at: Some("2026-07-07T00:00:00Z".to_string()),
            is_hub: None,
            ext: None,
        });
        let json = serde_json::to_string(&msg).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed["profileDocId"], "doc-123");
        assert_eq!(parsed["profileUpdatedAt"], "2026-07-07T00:00:00Z");

        let back: FriendzMessage = serde_json::from_str(&json).unwrap();
        assert_eq!(back, msg);
    }

    #[test]
    fn profile_response_omits_absent_optionals() {
        let msg = FriendzMessage::Core(CoreMessage::ProfileResponse {
            v: 1,
            username: "alice".to_string(),
            bio: String::new(),
            avatar_data_url: String::new(),
            accent_color: None,
            profile_doc_id: None,
            profile_updated_at: None,
            is_hub: None,
            ext: None,
        });
        let json = serde_json::to_string(&msg).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert!(parsed.get("accentColor").is_none());
        assert!(parsed.get("profileDocId").is_none());
        assert!(parsed.get("profileUpdatedAt").is_none());
    }

    #[test]
    fn empty_vecs_are_omitted_everywhere_consistently() {
        let digest = FriendzMessage::Core(CoreMessage::GossipDigest {
            v: 1,
            pending_knocks: vec![],
            profiles: vec![],
            pending_friend_requests: vec![],
            friend_request_outcomes: vec![],
            app_payload: None,
        });
        let json = serde_json::to_string(&digest).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert!(parsed.get("pendingKnocks").is_none());
        assert!(parsed.get("profiles").is_none());
        assert!(parsed.get("pendingFriendRequests").is_none());
        assert!(parsed.get("friendRequestOutcomes").is_none());

        let seek = FriendzMessage::Core(CoreMessage::BlobSeek {
            v: 1,
            needed: vec![],
        });
        let json = serde_json::to_string(&seek).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert!(parsed.get("needed").is_none());
    }

    #[test]
    fn missing_v_defaults_to_one_on_deserialize() {
        let json = r#"{"type":"offline-announcement","nodeId":"node-abc"}"#;
        let msg: FriendzMessage = serde_json::from_str(json).unwrap();
        match msg {
            FriendzMessage::Core(CoreMessage::OfflineAnnouncement { v, node_id }) => {
                assert_eq!(v, 1);
                assert_eq!(node_id, "node-abc");
            }
            _ => panic!("expected OfflineAnnouncement"),
        }
    }

    #[test]
    fn hello_capabilities_round_trip() {
        let msg = FriendzMessage::Core(CoreMessage::Hello {
            v: 1,
            node_id: "node-abc".to_string(),
            username: Some("alice".to_string()),
            avatar_blob_id: None,
            capabilities: Capabilities::new(BrowseCapability::Knock),
        });
        let json = serde_json::to_string(&msg).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed["type"], "hello");
        assert_eq!(parsed["capabilities"]["browse"], "knock");
        assert!(parsed.get("avatarBlobId").is_none());

        let back: FriendzMessage = serde_json::from_str(&json).unwrap();
        assert_eq!(back, msg);
    }

    #[test]
    fn knock_request_resource_scope_round_trips() {
        let msg = FriendzMessage::Core(CoreMessage::KnockRequest {
            v: 1,
            knock_id: "knock-1".to_string(),
            node_id: "node-stranger".to_string(),
            username: Some("stranger".to_string()),
            message: "let me in".to_string(),
            scope: WireKnockScope::Resource {
                resource_id: "doc-1".to_string(),
                requested_role: Some(Role::Member),
            },
            ext: None,
        });
        let json = serde_json::to_string(&msg).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed["type"], "knock-request");
        assert_eq!(parsed["scope"]["kind"], "resource");
        assert_eq!(parsed["scope"]["resourceId"], "doc-1");
        assert_eq!(parsed["scope"]["requestedRole"], "member");

        let back: FriendzMessage = serde_json::from_str(&json).unwrap();
        assert_eq!(back, msg);
    }

    #[test]
    fn acl_change_new_role_none_means_removed() {
        let msg = FriendzMessage::Core(CoreMessage::AclChange {
            v: 1,
            resource_id: "doc-1".to_string(),
            resource_title: Some("my doc".to_string()),
            target_node_id: "node-def".to_string(),
            new_role: None,
            changed_by: "node-abc".to_string(),
            changed_by_username: "alice".to_string(),
        });
        let json = serde_json::to_string(&msg).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert!(parsed.get("newRole").is_none());

        let back: FriendzMessage = serde_json::from_str(&json).unwrap();
        assert_eq!(back, msg);
    }

    #[test]
    fn unknown_namespaced_type_becomes_app_extension() {
        let json =
            r#"{"v":1,"type":"skein:canvas-invite","inviteId":"inv-1","canvasDocId":"doc-1"}"#;
        let msg: FriendzMessage = serde_json::from_str(json).unwrap();
        match &msg {
            FriendzMessage::AppExtension {
                message_type,
                payload,
            } => {
                assert_eq!(message_type, "skein:canvas-invite");
                assert_eq!(payload["inviteId"], "inv-1");
            }
            _ => panic!("expected AppExtension"),
        }
        assert_eq!(msg.message_type(), "skein:canvas-invite");

        // round trip: serializing an AppExtension emits the payload as-is.
        let back_json = serde_json::to_string(&msg).unwrap();
        let back_parsed: serde_json::Value = serde_json::from_str(&back_json).unwrap();
        assert_eq!(back_parsed["type"], "skein:canvas-invite");
        assert_eq!(back_parsed["inviteId"], "inv-1");
    }

    #[test]
    fn unknown_non_namespaced_type_is_unsupported() {
        let json = r#"{"v":1,"type":"totally-unknown-type"}"#;
        let result: FriendzMessage = serde_json::from_str(json).unwrap();
        assert!(matches!(
            result,
            FriendzMessage::Unsupported(UnsupportedMessage {
                reason: UnsupportedReason::UnknownType,
                ..
            })
        ));
    }

    #[test]
    fn core_types_have_one_maximum_version() {
        assert_eq!(CORE_MESSAGE_TYPES.len(), 19);
        assert_eq!(MAX_V, 1);
        let unique: std::collections::HashSet<_> = CORE_MESSAGE_TYPES.iter().collect();
        assert_eq!(unique.len(), 19);
    }

    #[test]
    fn unsupported_message_serializes_raw_payload_unchanged() {
        let raw = serde_json::json!({"type":"future","v":2,"extra":true});
        let msg = FriendzMessage::Unsupported(UnsupportedMessage::new(
            "future",
            UnsupportedReason::UnknownType,
            raw.clone(),
        ));
        assert_eq!(serde_json::to_value(msg).unwrap(), raw);
    }

    #[test]
    fn unknown_browse_values_are_knock_and_non_strings_error() {
        let parsed: BrowseCapability = serde_json::from_value(serde_json::json!("future")).unwrap();
        assert_eq!(parsed, BrowseCapability::Knock);
        assert!(serde_json::from_value::<BrowseCapability>(serde_json::json!(false)).is_err());
    }

    #[test]
    fn invalid_versions_and_unknown_authorizing_values_are_handled() {
        for invalid in [
            serde_json::json!(-1),
            serde_json::json!(1.5),
            serde_json::json!("1"),
            serde_json::Value::Null,
        ] {
            let input = serde_json::json!({
                "type":"heartbeat","v":invalid,"nodeId":"node-a","username":"alice"
            });
            assert!(serde_json::from_value::<FriendzMessage>(input).is_err());
        }

        for (input, field) in [
            (
                serde_json::json!({"type":"knock-outcome","status":"future"}),
                "status",
            ),
            (
                serde_json::json!({"type":"knock-outcome","status":"accepted","grantedRole":"owner"}),
                "grantedRole",
            ),
            (
                serde_json::json!({"type":"acl-change","newRole":"superuser"}),
                "newRole",
            ),
            (
                serde_json::json!({"type":"knock-request","scope":{"kind":"teleport"}}),
                "scope.kind",
            ),
            (
                serde_json::json!({"type":"knock-request","scope":{"kind":"resource","requestedRole":"owner"}}),
                "scope.requestedRole",
            ),
        ] {
            let parsed: FriendzMessage = serde_json::from_value(input).unwrap();
            assert!(
                matches!(parsed, FriendzMessage::Unsupported(UnsupportedMessage {
                reason: UnsupportedReason::AuthorizingValue { field: ref actual }, ..
            }) if actual == field)
            );
        }
    }

    #[test]
    fn digest_drops_only_entries_with_unknown_authorizing_values() {
        let mut object = serde_json::json!({
            "pendingKnocks": [
                {"scope":{"kind":"teleport"}},
                {"scope":{"kind":"resource","requestedRole":"owner"}},
                {"scope":{"kind":"browse"}},
                {"scope":{"kind":"resource","requestedRole":"member"}},
                {"scope":"bad"},
                1
            ]
        })
        .as_object()
        .unwrap()
        .clone();
        assert_eq!(drop_unsupported_digest_entries(&mut object), 2);
        assert_eq!(object["pendingKnocks"].as_array().unwrap().len(), 4);
    }

    #[test]
    fn gossip_digest_friend_request_lists_round_trip() {
        let value = serde_json::json!({
            "type": "gossip-digest",
            "v": 1,
            "pendingFriendRequests": [{
                "fromNodeId": "alice",
                "fromUsername": "alice",
                "toNodeId": "bob",
                "requestedAt": "2026-07-01T00:00:00Z",
                "expiresAt": "2026-07-31T00:00:00Z"
            }],
            "friendRequestOutcomes": [{
                "fromNodeId": "carol",
                "resolverNodeId": "dave",
                "outcome": "accepted",
                "resolvedAt": "2026-07-02T00:00:00Z",
                "expiresAt": "2026-07-31T00:00:00Z"
            }]
        });
        let message: FriendzMessage = serde_json::from_value(value.clone()).unwrap();
        assert_eq!(serde_json::to_value(message).unwrap(), value);
    }

    #[test]
    fn old_gossip_digest_shape_defaults_and_omits_relay_lists() {
        let value = serde_json::json!({
            "type": "gossip-digest",
            "v": 1,
            "pendingKnocks": [],
            "profiles": []
        });
        let message: FriendzMessage = serde_json::from_value(value).unwrap();
        let FriendzMessage::Core(CoreMessage::GossipDigest {
            pending_friend_requests,
            friend_request_outcomes,
            ..
        }) = &message
        else {
            panic!("expected GossipDigest");
        };
        assert!(pending_friend_requests.is_empty());
        assert!(friend_request_outcomes.is_empty());
        let serialized = serde_json::to_value(message).unwrap();
        assert!(serialized.get("pendingFriendRequests").is_none());
        assert!(serialized.get("friendRequestOutcomes").is_none());
    }

    #[test]
    fn empty_friend_request_requested_at_round_trips() {
        let value = serde_json::json!({
            "type": "gossip-digest",
            "v": 1,
            "pendingFriendRequests": [{
                "fromNodeId": "alice",
                "fromUsername": "alice",
                "toNodeId": "bob",
                "requestedAt": "",
                "expiresAt": "2026-07-31T00:00:00Z"
            }]
        });
        let message: FriendzMessage = serde_json::from_value(value.clone()).unwrap();
        assert_eq!(serde_json::to_value(message).unwrap(), value);
    }

    #[test]
    fn unknown_friend_request_outcome_is_dropped_without_losing_valid_entries() {
        let value = serde_json::json!({
            "type": "gossip-digest",
            "v": 1,
            "friendRequestOutcomes": [
                {
                    "fromNodeId": "alice",
                    "resolverNodeId": "bob",
                    "outcome": "expired",
                    "resolvedAt": "2026-07-02T00:00:00Z",
                    "expiresAt": "2026-07-31T00:00:00Z"
                },
                {
                    "fromNodeId": "carol",
                    "resolverNodeId": "dave",
                    "outcome": "rejected",
                    "resolvedAt": "2026-07-02T00:00:00Z",
                    "expiresAt": "2026-07-31T00:00:00Z"
                }
            ]
        });
        let message: FriendzMessage = serde_json::from_value(value).unwrap();
        let FriendzMessage::Core(CoreMessage::GossipDigest {
            friend_request_outcomes,
            ..
        }) = message
        else {
            panic!("expected GossipDigest");
        };
        assert_eq!(friend_request_outcomes.len(), 1);
        assert_eq!(
            friend_request_outcomes[0].outcome,
            FriendRequestOutcomeKind::Rejected
        );
        assert_eq!(friend_request_outcomes[0].from_node_id, "carol");
    }

    #[test]
    fn digest_drops_unknown_outcomes_individually_and_keeps_order() {
        let mut object = serde_json::json!({
            "friendRequestOutcomes": [
                {"outcome": "expired"},
                {"outcome": "accepted"},
                {"outcome": "rejected"}
            ]
        })
        .as_object()
        .unwrap()
        .clone();
        assert_eq!(drop_unsupported_digest_entries(&mut object), 1);
        let outcomes = object["friendRequestOutcomes"].as_array().unwrap();
        assert_eq!(
            outcomes
                .iter()
                .map(|entry| entry["outcome"].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["accepted", "rejected"]
        );
    }

    #[test]
    fn digest_keeps_non_string_outcomes_for_strict_deserialization() {
        let input = serde_json::json!({
            "type": "gossip-digest",
            "v": 1,
            "friendRequestOutcomes": [{
                "fromNodeId": "alice",
                "resolverNodeId": "bob",
                "outcome": 5,
                "resolvedAt": "2026-07-02T00:00:00Z",
                "expiresAt": "2026-07-31T00:00:00Z"
            }]
        });
        let mut object = input.as_object().unwrap().clone();
        assert_eq!(drop_unsupported_digest_entries(&mut object), 0);
        assert_eq!(object["friendRequestOutcomes"][0]["outcome"], 5);
        assert!(serde_json::from_value::<FriendzMessage>(input).is_err());
    }

    #[test]
    fn digest_counts_unknown_scopes_and_outcomes_together() {
        let mut object = serde_json::json!({
            "pendingKnocks": [
                {"scope": {"kind": "teleport"}},
                {"scope": {"kind": "browse"}}
            ],
            "friendRequestOutcomes": [
                {"outcome": "expired"},
                {"outcome": "rejected"}
            ]
        })
        .as_object()
        .unwrap()
        .clone();
        assert_eq!(drop_unsupported_digest_entries(&mut object), 2);
        assert_eq!(object["pendingKnocks"].as_array().unwrap().len(), 1);
        assert_eq!(object["friendRequestOutcomes"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn playlistz_prefixed_extension_also_works() {
        let json = r#"{"v":1,"type":"playlistz:list-playlists"}"#;
        let msg: FriendzMessage = serde_json::from_str(json).unwrap();
        assert_eq!(msg.message_type(), "playlistz:list-playlists");
    }

    #[test]
    fn error_message_round_trips() {
        let msg = FriendzMessage::Core(CoreMessage::Error {
            v: 1,
            code: "not_found".to_string(),
            message: "resource not found".to_string(),
        });
        let json = serde_json::to_string(&msg).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed["type"], "error");
        assert_eq!(parsed["code"], "not_found");

        let back: FriendzMessage = serde_json::from_str(&json).unwrap();
        assert_eq!(back, msg);
    }
}
