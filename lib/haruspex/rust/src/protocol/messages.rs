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
use crate::devices::DeviceOp;
use crate::invite::AppInviteStatus;
use crate::knock::KnockStatus;
use crate::record::Ext;

pub use super::kinds::core::{BrowseCapability, Capabilities};
pub use super::kinds::gossip::{
    drop_unsupported_digest_entries, FriendRequestOutcomeKind, GossipDigestFriendRequestOutcome,
    GossipDigestPendingFriendRequest, GossipDigestProfileEntry,
};
pub use super::kinds::knock::{GossipDigestPendingKnock, InviteOp, WireKnockScope};
pub use super::kinds::profile::ProfileStatusWire;
pub use super::registry::CORE_MESSAGE_TYPES;
pub use super::wire::{FriendzMessage, UnsupportedMessage};

use super::codec::authority;
pub use super::codec::FriendSignature;
use super::kinds::profile::{
    deserialize_profile_ext, deserialize_profile_status, serialize_profile_ext,
};
use super::wire::{
    ZOD_OPTIONAL_AUTHORITY, ZOD_OPTIONAL_BOOLEAN, ZOD_OPTIONAL_I64, ZOD_OPTIONAL_JSON,
    ZOD_OPTIONAL_ROLE, ZOD_OPTIONAL_SIGNATURE, ZOD_OPTIONAL_STRING,
};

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
            #[serde(skip_serializing_if = "Option::is_none")]
            request_id: Option<String> => ("requestId", ZOD_OPTIONAL_STRING),
            #[serde(skip_serializing_if = "Option::is_none")]
            resolved_at: Option<i64> => ("resolvedAt", ZOD_OPTIONAL_I64),
            #[serde(skip_serializing_if = "Option::is_none")]
            request_deadline: Option<i64> => ("requestDeadline", ZOD_OPTIONAL_I64),
            #[serde(default, skip_serializing_if = "Option::is_none")]
            signature: Option<FriendSignature> => ("signature", ZOD_OPTIONAL_SIGNATURE),
            #[serde(default, skip_serializing_if = "Option::is_none", with = "authority")]
            authority: Option<Vec<DeviceOp>> => ("authority", ZOD_OPTIONAL_AUTHORITY),
        },

        /// tells a friend this identity ended the friendship; signed so it cannot be forged.
        #[serde(rename_all = "camelCase")]
        FriendRemove => FriendRemoveWire ("friend-remove") {
            #[serde(default = "default_version")]
            v: u8 => ("v", "z.number().int().nonnegative().max(1).default(1)"),
            from_node_id: String => ("fromNodeId", "z.string()"),
            removed_at: i64 => ("removedAt", "z.number().int()"),
            #[serde(default, skip_serializing_if = "Option::is_none")]
            signature: Option<FriendSignature> => ("signature", ZOD_OPTIONAL_SIGNATURE),
        },

        /// periodic presence ping with optional app-specific activity.
        #[serde(rename_all = "camelCase")]
        Heartbeat => HeartbeatWire ("heartbeat") {
            #[serde(default = "default_version")]
            v: u8 => ("v", "z.number().int().nonnegative().max(1).default(1)"),
            node_id: String => ("nodeId", "z.string()"),
            username: String => ("username", "z.string()"),
            #[serde(skip_serializing_if = "Option::is_none")]
            app_payload: Option<serde_json::Value> => ("appPayload", ZOD_OPTIONAL_JSON),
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
            resource_id: Option<String> => ("resourceId", ZOD_OPTIONAL_STRING),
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

        /// the outcome of a knock for status re-checks and notifications.
        #[serde(rename_all = "camelCase")]
        KnockOutcome => KnockOutcomeWire ("knock-outcome") {
            #[serde(default = "default_version")]
            v: u8 => ("v", "z.number().int().nonnegative().max(1).default(1)"),
            #[serde(skip_serializing_if = "Option::is_none")]
            knock_id: Option<String> => ("knockId", ZOD_OPTIONAL_STRING),
            status: KnockStatus => ("status", "z.enum(['pending', 'accepted', 'denied'])"),
            #[serde(skip_serializing_if = "Option::is_none")]
            granted_role: Option<Role> => ("grantedRole", ZOD_OPTIONAL_ROLE),
            #[serde(default, skip_serializing_if = "Vec::is_empty")]
            granted_resource_ids: Vec<String> => ("grantedResourceIds", "z.array(z.string()).default([])"),
            #[serde(skip_serializing_if = "Option::is_none")]
            by_node_id: Option<String> => ("byNodeId", ZOD_OPTIONAL_STRING),
            #[serde(skip_serializing_if = "Option::is_none")]
            app: Option<String> => ("app", "z.string().max(256).optional()"),
        },

        /// an invitee asks an app's authority about an invite code, or redeems it.
        #[serde(rename_all = "camelCase")]
        InviteRequest => InviteRequestWire ("invite-request") {
            #[serde(default = "default_version")]
            v: u8 => ("v", "z.number().int().nonnegative().max(1).default(1)"),
            request_id: String => ("requestId", "z.string().max(64)"),
            op: InviteOp => ("op", "z.enum(['inspect', 'redeem'])"),
            resource_id: String => ("resourceId", "z.string().min(1).max(256)"),
            code: String => ("code", "z.string().min(16).max(128)"),
            #[serde(default, skip_serializing_if = "Option::is_none", with = "authority")]
            authority: Option<Vec<DeviceOp>> => ("authority", "FriendAuthorityWireSchema.optional()"),
            #[serde(
                default,
                skip_serializing_if = "Option::is_none",
                deserialize_with = "deserialize_profile_ext",
                serialize_with = "serialize_profile_ext"
            )]
            ext: Option<Ext> => ("ext", "ProfileExtSchema"),
        },

        /// the authority's answer to an invite request; never echoes the code.
        #[serde(rename_all = "camelCase")]
        InviteReply => InviteReplyWire ("invite-reply") {
            #[serde(default = "default_version")]
            v: u8 => ("v", "z.number().int().nonnegative().max(1).default(1)"),
            request_id: String => ("requestId", "z.string().max(64)"),
            status: AppInviteStatus => ("status", "z.enum(['available', 'expired', 'used_up', 'revoked', 'unavailable', 'joined'])"),
            #[serde(skip_serializing_if = "Option::is_none")]
            role: Option<Role> => ("role", ZOD_OPTIONAL_ROLE),
            resource_id: String => ("resourceId", "z.string().max(256)"),
            #[serde(skip_serializing_if = "Option::is_none")]
            expires_at: Option<i64> => ("expiresAt", ZOD_OPTIONAL_I64),
            #[serde(default)]
            bound: bool => ("bound", "z.boolean().default(false)"),
        },

        /// proactive identity update for established peers.
        #[serde(rename_all = "camelCase")]
        IdentityUpdate => IdentityUpdateWire ("identity-update") {
            #[serde(default = "default_version")]
            v: u8 => ("v", "z.number().int().nonnegative().max(1).default(1)"),
            node_id: String => ("nodeId", "z.string()"),
            #[serde(skip_serializing_if = "Option::is_none")]
            username: Option<String> => ("username", ZOD_OPTIONAL_STRING),
            #[serde(skip_serializing_if = "Option::is_none")]
            avatar_data_url: Option<String> => ("avatarDataUrl", ZOD_OPTIONAL_STRING),
            #[serde(skip_serializing_if = "Option::is_none")]
            bio: Option<String> => ("bio", ZOD_OPTIONAL_STRING),
            #[serde(skip_serializing_if = "Option::is_none")]
            accent_color: Option<i64> => ("accentColor", ZOD_OPTIONAL_I64),
            #[serde(
                default,
                skip_serializing_if = "Option::is_none",
                deserialize_with = "deserialize_profile_ext",
                serialize_with = "serialize_profile_ext"
            )]
            ext: Option<Ext> => ("ext", "ProfileExtSchema"),
        },

        /// notify a peer that their role on a resource changed.
        /// `new_role: None` means access was removed entirely.
        #[serde(rename_all = "camelCase")]
        AclChange => AclChangeWire ("acl-change") {
            #[serde(default = "default_version")]
            v: u8 => ("v", "z.number().int().nonnegative().max(1).default(1)"),
            resource_id: String => ("resourceId", "z.string()"),
            #[serde(skip_serializing_if = "Option::is_none")]
            resource_title: Option<String> => ("resourceTitle", ZOD_OPTIONAL_STRING),
            target_node_id: String => ("targetNodeId", "z.string()"),
            #[serde(skip_serializing_if = "Option::is_none")]
            new_role: Option<Role> => ("newRole", ZOD_OPTIONAL_ROLE),
            changed_by: String => ("changedBy", "z.string()"),
            changed_by_username: String => ("changedByUsername", "z.string()"),
        },

        /// response with profile data.
        #[serde(rename_all = "camelCase")]
        ProfileResponse => ProfileResponseWire ("profile-response") {
            #[serde(default = "default_version")]
            v: u8 => ("v", "z.number().int().nonnegative().max(1).default(1)"),
            username: String => ("username", "z.string()"),
            bio: String => ("bio", "z.string()"),
            avatar_data_url: String => ("avatarDataUrl", "z.string()"),
            #[serde(skip_serializing_if = "Option::is_none")]
            accent_color: Option<i64> => ("accentColor", ZOD_OPTIONAL_I64),
            #[serde(skip_serializing_if = "Option::is_none")]
            profile_doc_id: Option<String> => ("profileDocId", ZOD_OPTIONAL_STRING),
            #[serde(skip_serializing_if = "Option::is_none")]
            profile_updated_at: Option<String> => ("profileUpdatedAt", ZOD_OPTIONAL_STRING),
            #[serde(skip_serializing_if = "Option::is_none")]
            is_hub: Option<bool> => ("isHub", ZOD_OPTIONAL_BOOLEAN),
            #[serde(
                default,
                skip_serializing_if = "Option::is_none",
                deserialize_with = "deserialize_profile_ext",
                serialize_with = "serialize_profile_ext"
            )]
            ext: Option<Ext> => ("ext", "ProfileExtSchema"),
            #[serde(
                default,
                skip_serializing_if = "Option::is_none",
                deserialize_with = "deserialize_profile_status"
            )]
            status: Option<ProfileStatusWire> => ("status", "ProfileStatusSchema"),
        },

        /// send a friend request to a peer.
        #[serde(rename_all = "camelCase")]
        FriendRequest => FriendRequestWire ("friend-request") {
            #[serde(default = "default_version")]
            v: u8 => ("v", "z.number().int().nonnegative().max(1).default(1)"),
            from_node_id: String => ("fromNodeId", "z.string()"),
            from_username: String => ("fromUsername", "z.string()"),
            #[serde(skip_serializing_if = "Option::is_none")]
            bio: Option<String> => ("bio", ZOD_OPTIONAL_STRING),
            #[serde(skip_serializing_if = "Option::is_none")]
            avatar_data_url: Option<String> => ("avatarDataUrl", ZOD_OPTIONAL_STRING),
            #[serde(skip_serializing_if = "Option::is_none")]
            accent_color: Option<i64> => ("accentColor", ZOD_OPTIONAL_I64),
            #[serde(skip_serializing_if = "Option::is_none")]
            is_hub: Option<bool> => ("isHub", ZOD_OPTIONAL_BOOLEAN),
            #[serde(
                default,
                skip_serializing_if = "Option::is_none",
                deserialize_with = "deserialize_profile_ext",
                serialize_with = "serialize_profile_ext"
            )]
            ext: Option<Ext> => ("ext", "ProfileExtSchema"),
            #[serde(skip_serializing_if = "Option::is_none")]
            request_id: Option<String> => ("requestId", ZOD_OPTIONAL_STRING),
            #[serde(skip_serializing_if = "Option::is_none")]
            sent_at: Option<i64> => ("sentAt", ZOD_OPTIONAL_I64),
            #[serde(skip_serializing_if = "Option::is_none")]
            expires_at: Option<i64> => ("expiresAt", ZOD_OPTIONAL_I64),
            #[serde(skip_serializing_if = "Option::is_none")]
            message: Option<String> => ("message", ZOD_OPTIONAL_STRING),
            /// optional unsigned display hint; malformed values cannot invalidate the signed request.
            #[serde(skip_serializing_if = "Option::is_none")]
            apps: Option<serde_json::Value> => ("apps", "z.unknown().optional()"),
            /// optional seal ticket bundles, outside the signed statement (plan 2.3); a malformed
            /// value cannot invalidate the signed request.
            #[serde(skip_serializing_if = "Option::is_none")]
            tickets: Option<serde_json::Value> => ("tickets", "z.unknown().optional()"),
            #[serde(default, skip_serializing_if = "Option::is_none")]
            signature: Option<FriendSignature> => ("signature", ZOD_OPTIONAL_SIGNATURE),
            #[serde(default, skip_serializing_if = "Option::is_none", with = "authority")]
            authority: Option<Vec<DeviceOp>> => ("authority", ZOD_OPTIONAL_AUTHORITY),
        },

        /// accept an incoming friend request.
        #[serde(rename_all = "camelCase")]
        FriendAccept => FriendAcceptWire ("friend-accept") {
            #[serde(default = "default_version")]
            v: u8 => ("v", "z.number().int().nonnegative().max(1).default(1)"),
            from_node_id: String => ("fromNodeId", "z.string()"),
            from_username: String => ("fromUsername", "z.string()"),
            #[serde(skip_serializing_if = "Option::is_none")]
            bio: Option<String> => ("bio", ZOD_OPTIONAL_STRING),
            #[serde(skip_serializing_if = "Option::is_none")]
            avatar_data_url: Option<String> => ("avatarDataUrl", ZOD_OPTIONAL_STRING),
            #[serde(skip_serializing_if = "Option::is_none")]
            accent_color: Option<i64> => ("accentColor", ZOD_OPTIONAL_I64),
            #[serde(skip_serializing_if = "Option::is_none")]
            is_hub: Option<bool> => ("isHub", ZOD_OPTIONAL_BOOLEAN),
            #[serde(
                default,
                skip_serializing_if = "Option::is_none",
                deserialize_with = "deserialize_profile_ext",
                serialize_with = "serialize_profile_ext"
            )]
            ext: Option<Ext> => ("ext", "ProfileExtSchema"),
            #[serde(skip_serializing_if = "Option::is_none")]
            request_id: Option<String> => ("requestId", ZOD_OPTIONAL_STRING),
            #[serde(skip_serializing_if = "Option::is_none")]
            resolved_at: Option<i64> => ("resolvedAt", ZOD_OPTIONAL_I64),
            #[serde(skip_serializing_if = "Option::is_none")]
            request_deadline: Option<i64> => ("requestDeadline", ZOD_OPTIONAL_I64),
            /// optional seal ticket bundles, outside the signed statement (plan 2.3).
            #[serde(skip_serializing_if = "Option::is_none")]
            tickets: Option<serde_json::Value> => ("tickets", "z.unknown().optional()"),
            #[serde(default, skip_serializing_if = "Option::is_none")]
            signature: Option<FriendSignature> => ("signature", ZOD_OPTIONAL_SIGNATURE),
            #[serde(default, skip_serializing_if = "Option::is_none", with = "authority")]
            authority: Option<Vec<DeviceOp>> => ("authority", ZOD_OPTIONAL_AUTHORITY),
        },

        /// capability handshake: "here's who i am and what i support".
        #[serde(rename_all = "camelCase")]
        Hello => HelloWire ("hello") {
            #[serde(default = "default_version")]
            v: u8 => ("v", "z.number().int().nonnegative().max(1).default(1)"),
            node_id: String => ("nodeId", "z.string()"),
            #[serde(skip_serializing_if = "Option::is_none")]
            username: Option<String> => ("username", ZOD_OPTIONAL_STRING),
            #[serde(skip_serializing_if = "Option::is_none")]
            avatar_blob_id: Option<String> => ("avatarBlobId", ZOD_OPTIONAL_STRING),
            capabilities: Capabilities => ("capabilities", "CapabilitiesSchema"),
        },

        /// reply to `hello`.
        #[serde(rename_all = "camelCase")]
        HelloOk => HelloOkWire ("hello-ok") {
            #[serde(default = "default_version")]
            v: u8 => ("v", "z.number().int().nonnegative().max(1).default(1)"),
            node_id: String => ("nodeId", "z.string()"),
            #[serde(skip_serializing_if = "Option::is_none")]
            username: Option<String> => ("username", ZOD_OPTIONAL_STRING),
            #[serde(skip_serializing_if = "Option::is_none")]
            avatar_blob_id: Option<String> => ("avatarBlobId", ZOD_OPTIONAL_STRING),
            capabilities: Capabilities => ("capabilities", "CapabilitiesSchema"),
        },

        /// request access (a "knock").
        #[serde(rename_all = "camelCase")]
        KnockRequest => KnockRequestWire ("knock-request") {
            #[serde(default = "default_version")]
            v: u8 => ("v", "z.number().int().nonnegative().max(1).default(1)"),
            knock_id: String => ("knockId", "z.string()"),
            node_id: String => ("nodeId", "z.string()"),
            #[serde(skip_serializing_if = "Option::is_none")]
            username: Option<String> => ("username", ZOD_OPTIONAL_STRING),
            message: String => ("message", "z.string()"),
            scope: WireKnockScope => ("scope", "WireKnockScopeSchema"),
            #[serde(skip_serializing_if = "Option::is_none")]
            app: Option<String> => ("app", "z.string().max(256).optional()"),
            #[serde(default, skip_serializing_if = "Option::is_none", with = "authority")]
            authority: Option<Vec<DeviceOp>> => ("authority", "FriendAuthorityWireSchema.optional()"),
            #[serde(
                default,
                skip_serializing_if = "Option::is_none",
                deserialize_with = "deserialize_profile_ext",
                serialize_with = "serialize_profile_ext"
            )]
            ext: Option<Ext> => ("ext", "ProfileExtSchema"),
        },

        /// gossip digest with opaque app-specific sections.
        #[serde(rename_all = "camelCase")]
        GossipDigest => GossipDigestWire ("gossip-digest") {
            #[serde(default = "default_version")]
            v: u8 => ("v", "z.number().int().nonnegative().max(1).default(1)"),
            #[serde(default, skip_serializing_if = "Vec::is_empty")]
            pending_knocks: Vec<GossipDigestPendingKnock> => ("pendingKnocks", "z.array(GossipDigestPendingKnockSchema).default([])"),
            #[serde(default, skip_serializing_if = "Vec::is_empty")]
            profiles: Vec<GossipDigestProfileEntry> => ("profiles", "z.array(z.lazy(() => GossipDigestProfileEntrySchema)).default([])"),
            #[serde(default, skip_serializing_if = "Vec::is_empty")]
            pending_friend_requests: Vec<GossipDigestPendingFriendRequest> => ("pendingFriendRequests", "z.array(z.lazy(() => GossipDigestPendingFriendRequestSchema)).optional()"),
            #[serde(default, skip_serializing_if = "Vec::is_empty")]
            friend_request_outcomes: Vec<GossipDigestFriendRequestOutcome> => ("friendRequestOutcomes", "z.array(z.lazy(() => GossipDigestFriendRequestOutcomeSchema)).optional()"),
            #[serde(skip_serializing_if = "Option::is_none")]
            app_payload: Option<serde_json::Value> => ("appPayload", ZOD_OPTIONAL_JSON),
        },
    }
    remaining {}
}

impl CoreMessage {
    pub fn friend_signature(&self) -> Option<&FriendSignature> {
        match self {
            Self::FriendRequest { signature, .. }
            | Self::FriendAccept { signature, .. }
            | Self::FriendReject { signature, .. }
            | Self::FriendRemove { signature, .. } => signature.as_ref(),
            _ => None,
        }
    }

    pub fn set_friend_signature(&mut self, proof: impl Into<FriendSignature>) {
        match self {
            Self::FriendRequest { signature, .. }
            | Self::FriendAccept { signature, .. }
            | Self::FriendReject { signature, .. }
            | Self::FriendRemove { signature, .. } => *signature = Some(proof.into()),
            _ => {}
        }
    }

    pub fn friend_authority(&self) -> &[DeviceOp] {
        match self {
            Self::FriendRequest { authority, .. }
            | Self::FriendAccept { authority, .. }
            | Self::FriendReject { authority, .. } => authority.as_deref().unwrap_or_default(),
            _ => &[],
        }
    }

    pub fn message_type(&self) -> &'static str {
        match self {
            CoreMessage::ProfileRequest { .. } => "profile-request",
            CoreMessage::ProfileResponse { .. } => "profile-response",
            CoreMessage::FriendRequest { .. } => "friend-request",
            CoreMessage::FriendAccept { .. } => "friend-accept",
            CoreMessage::FriendAcceptAck { .. } => "friend-accept-ack",
            CoreMessage::FriendReject { .. } => "friend-reject",
            CoreMessage::FriendRemove { .. } => "friend-remove",
            CoreMessage::Heartbeat { .. } => "heartbeat",
            CoreMessage::OfflineAnnouncement { .. } => "offline-announcement",
            CoreMessage::Hello { .. } => "hello",
            CoreMessage::HelloOk { .. } => "hello-ok",
            CoreMessage::KnockRequest { .. } => "knock-request",
            CoreMessage::KnockAck { .. } => "knock-ack",
            CoreMessage::KnockOutcome { .. } => "knock-outcome",
            CoreMessage::InviteRequest { .. } => "invite-request",
            CoreMessage::InviteReply { .. } => "invite-reply",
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
