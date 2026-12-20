//! the unified friendz protocol message set - the normative wire-message
//! table for peer-to-peer presence, friend requests, knocks, and identity
//! updates.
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

use serde::{Deserialize, Serialize};

use crate::acl::Role;
use crate::knock::KnockStatus;
use crate::record::Ext;

pub use super::kinds::core::{BrowseCapability, Capabilities};
pub use super::kinds::gossip::{
    drop_unsupported_digest_entries, FriendRequestOutcomeKind, GossipDigestFriendRequestOutcome,
    GossipDigestPendingFriendRequest, GossipDigestProfileEntry,
};
pub use super::kinds::knock::{GossipDigestPendingKnock, WireKnockScope};
pub use super::registry::CORE_MESSAGE_TYPES;
pub use super::wire::{FriendzMessage, UnsupportedMessage};

use super::kinds::profile::{deserialize_profile_ext, serialize_profile_ext};

pub const MAX_V: u8 = 1;

pub fn is_request_type(message_type: &str) -> bool {
    super::registry::get_kind(message_type)
        .map(|entry| entry.request)
        .unwrap_or(message_type == "hello" || message_type.ends_with("-request"))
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

fn default_version() -> u8 {
    1
}

// ---------------------------------------------------------------------------
// the core message set
// ---------------------------------------------------------------------------

macro_rules! define_core_messages {
    (
        generated {
            $(
                $(#[$variant_meta:meta])*
                $variant:ident => $schema:ident ($wire_type:literal) {
                    $(
                        $(#[$field_meta:meta])*
                        $field:ident: $field_type:ty => ($wire_field:literal, $zod:expr)
                    ),* $(,)?
                }
            ),* $(,)?
        }
        remaining { $($remaining:tt)* }
    ) => {
        /// the core friendz message union; [`FriendzMessage`] wraps this
        /// alongside unsupported and app-extension messages.
        #[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
        #[serde(tag = "type", rename_all = "kebab-case")]
        #[non_exhaustive]
        pub enum CoreMessage {
            $(
                $(#[$variant_meta])*
                $variant {
                    $($(#[$field_meta])* $field: $field_type),*
                },
            )*
            $($remaining)*
        }

        $(
            pub(super) struct $schema;

            impl zod_gen::ZodSchema for $schema {
                fn zod_schema() -> String {
                    let wire_type = zod_gen::zod_literal($wire_type);
                    zod_gen::zod_object(&[
                        ("type", wire_type.as_str()),
                        $(($wire_field, $zod),)*
                    ])
                }
            }
        )*
    };
}

define_core_messages! {
    generated {
        /// request the peer's profile.
        ProfileRequest => ProfileRequestWire ("profile-request") {
            #[serde(default = "default_version")]
            v: u8 => ("v", "z.number().int().nonnegative().max(1).default(1)"),
        },

        /// acknowledge a friend-accept (two-phase handshake).
        #[serde(rename_all = "camelCase")]
        FriendAcceptAck => FriendAcceptAckWire ("friend-accept-ack") {
            #[serde(default = "default_version")]
            v: u8 => ("v", "z.number().int().nonnegative().max(1).default(1)"),
            from_node_id: String => ("fromNodeId", "z.string()"),
        },

        /// reject an incoming friend request.
        #[serde(rename_all = "camelCase")]
        FriendReject => FriendRejectWire ("friend-reject") {
            #[serde(default = "default_version")]
            v: u8 => ("v", "z.number().int().nonnegative().max(1).default(1)"),
            from_node_id: String => ("fromNodeId", "z.string()"),
        },

        /// periodic presence ping with optional app-specific activity.
        #[serde(rename_all = "camelCase")]
        Heartbeat => HeartbeatWire ("heartbeat") {
            #[serde(default = "default_version")]
            v: u8 => ("v", "z.number().int().nonnegative().max(1).default(1)"),
            node_id: String => ("nodeId", "z.string()"),
            username: String => ("username", "z.string()"),
            #[serde(skip_serializing_if = "Option::is_none")]
            app_payload: Option<serde_json::Value> => ("appPayload", "z.unknown().optional()"),
        },

        /// sent when a peer is about to go offline.
        #[serde(rename_all = "camelCase")]
        OfflineAnnouncement => OfflineAnnouncementWire ("offline-announcement") {
            #[serde(default = "default_version")]
            v: u8 => ("v", "z.number().int().nonnegative().max(1).default(1)"),
            node_id: String => ("nodeId", "z.string()"),
        },

        /// acknowledge receipt of a knock request.
        #[serde(rename_all = "camelCase")]
        KnockAck => KnockAckWire ("knock-ack") {
            #[serde(default = "default_version")]
            v: u8 => ("v", "z.number().int().nonnegative().max(1).default(1)"),
            knock_id: String => ("knockId", "z.string()"),
            acker_node_id: String => ("ackerNodeId", "z.string()"),
            #[serde(skip_serializing_if = "Option::is_none")]
            resource_id: Option<String> => ("resourceId", "z.string().optional()"),
        },

        /// batch blob availability query.
        #[serde(rename_all = "camelCase")]
        BlobSeek => BlobSeekWire ("blob-seek") {
            #[serde(default = "default_version")]
            v: u8 => ("v", "z.number().int().nonnegative().max(1).default(1)"),
            #[serde(default, skip_serializing_if = "Vec::is_empty")]
            needed: Vec<String> => ("needed", "z.array(z.string()).default([])"),
        },

        /// batch blob availability response.
        #[serde(rename_all = "camelCase")]
        BlobOffer => BlobOfferWire ("blob-offer") {
            #[serde(default = "default_version")]
            v: u8 => ("v", "z.number().int().nonnegative().max(1).default(1)"),
            #[serde(default, skip_serializing_if = "Vec::is_empty")]
            available: Vec<String> => ("available", "z.array(z.string()).default([])"),
        },

        /// a protocol-level error.
        #[serde(rename_all = "camelCase")]
        Error => ErrorWire ("error") {
            #[serde(default = "default_version")]
            v: u8 => ("v", "z.number().int().nonnegative().max(1).default(1)"),
            code: String => ("code", "z.string()"),
            message: String => ("message", "z.string()"),
        },
    }
    remaining {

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

    }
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

/// the ALPN protocol identifier for the friendz protocol.
pub const FRIENDZ_ALPN: &[u8] = b"freqhole-friendz/1";

#[cfg(test)]
#[path = "messages/tests.rs"]
mod tests;
