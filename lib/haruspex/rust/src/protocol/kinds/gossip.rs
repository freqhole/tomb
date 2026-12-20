use super::super::registry::{decode_core, encode_core, KindEntry};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use zod_gen::{zod_number, zod_object, zod_string, ZodSchema};

pub(crate) const GOSSIP_DIGEST: KindEntry =
    KindEntry::new("gossip-digest", false, 1, decode_core, encode_core);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct GossipDigestProfileEntry {
    pub peer_node_id: String,
    pub profile_doc_id: String,
    pub updated_at: String,
}

impl ZodSchema for GossipDigestProfileEntry {
    fn zod_schema() -> String {
        zod_object(&[
            ("peerNodeId", zod_string()),
            ("profileDocId", zod_string()),
            ("updatedAt", zod_string()),
        ])
    }
}

impl GossipDigestProfileEntry {
    pub fn new(
        peer_node_id: impl Into<String>,
        profile_doc_id: impl Into<String>,
        updated_at: impl Into<String>,
    ) -> Self {
        Self {
            peer_node_id: peer_node_id.into(),
            profile_doc_id: profile_doc_id.into(),
            updated_at: updated_at.into(),
        }
    }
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

impl ZodSchema for GossipDigestPendingFriendRequest {
    fn zod_schema() -> String {
        let optional_string = format!("{}.optional()", zod_string());
        let optional_number = format!("{}.optional()", zod_number());
        zod_object(&[
            ("fromNodeId", zod_string()),
            ("fromUsername", zod_string()),
            ("fromBio", &optional_string),
            ("fromAvatarDataUrl", &optional_string),
            ("fromAccentColor", &optional_number),
            ("toNodeId", zod_string()),
            ("toUsername", &optional_string),
            ("toBio", &optional_string),
            ("toAvatarDataUrl", &optional_string),
            ("toAccentColor", &optional_number),
            ("requestedAt", zod_string()),
            ("expiresAt", zod_string()),
        ])
    }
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

impl ZodSchema for GossipDigestFriendRequestOutcome {
    fn zod_schema() -> String {
        let optional_string = format!("{}.optional()", zod_string());
        let optional_number = format!("{}.optional()", zod_number());
        zod_object(&[
            ("fromNodeId", zod_string()),
            ("resolverNodeId", zod_string()),
            ("outcome", "z.enum(['accepted', 'rejected'])"),
            ("resolverUsername", &optional_string),
            ("resolverBio", &optional_string),
            ("resolverAvatarDataUrl", &optional_string),
            ("resolverAccentColor", &optional_number),
            ("resolvedAt", zod_string()),
            ("expiresAt", zod_string()),
        ])
    }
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
