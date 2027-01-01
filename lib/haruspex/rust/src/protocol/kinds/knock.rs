use super::super::registry::{decode_core, encode_core, KindEntry};
use crate::acl::Role;
use crate::knock::KnockScope;
use serde::{Deserialize, Serialize};
use zod_gen_derive::ZodSchema;

pub(crate) const KNOCK_REQUEST: KindEntry =
    KindEntry::new("knock-request", true, 1, decode_core, encode_core);
pub(crate) const KNOCK_ACK: KindEntry =
    KindEntry::new("knock-ack", false, 1, decode_core, encode_core);
pub(crate) const KNOCK_OUTCOME: KindEntry =
    KindEntry::new("knock-outcome", false, 1, decode_core, encode_core);
pub(crate) const INVITE_REQUEST: KindEntry =
    KindEntry::new("invite-request", true, 1, decode_core, encode_core);
pub(crate) const INVITE_REPLY: KindEntry =
    KindEntry::new("invite-reply", false, 1, decode_core, encode_core);

/// what an invitee asks of an app invite: `inspect` reads, `redeem` joins.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[non_exhaustive]
pub enum InviteOp {
    #[serde(rename = "inspect")]
    Inspect,
    #[serde(rename = "redeem")]
    Redeem,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, ZodSchema)]
#[serde(tag = "kind")]
#[non_exhaustive]
pub enum WireKnockScope {
    #[serde(rename = "account")]
    Account {
        #[serde(rename = "requestedUsername", skip_serializing_if = "Option::is_none")]
        requested_username: Option<String>,
    },
    #[serde(rename = "browse")]
    Browse,
    #[serde(rename = "resource")]
    Resource {
        #[serde(rename = "resourceId")]
        resource_id: String,
        #[serde(rename = "requestedRole", skip_serializing_if = "Option::is_none")]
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

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct GossipDigestPendingKnock {
    pub knock_id: String,
    pub node_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    pub message: String,
    pub scope: WireKnockScope,
    pub knocked_at: String,
}

impl GossipDigestPendingKnock {
    pub fn new(
        knock_id: impl Into<String>,
        node_id: impl Into<String>,
        username: Option<String>,
        message: impl Into<String>,
        scope: WireKnockScope,
        knocked_at: impl Into<String>,
    ) -> Self {
        Self {
            knock_id: knock_id.into(),
            node_id: node_id.into(),
            username,
            message: message.into(),
            scope,
            knocked_at: knocked_at.into(),
        }
    }
}
