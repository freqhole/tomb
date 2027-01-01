//! friend allow, list, remove and block for [`LychgateAdmin`].

use crate::acl::AccessChangeSubject;
use crate::friend::{FriendDirection, FriendEdge, FriendStatus};
use crate::identity::foundation::IrohTransport;
use crate::identity::{
    peer_key_friend_record_id, peer_key_from_legacy_iroh_node_id, IrohNodeId,
    LegacyIrohMigrationFact,
};

use super::{FriendSummary, LychgateAdmin, LychgateAdminResponse};

/// the edge an admin command writes for an iroh node id. a new edge takes the current peer-key
/// record id and resolved key the node id spells; an existing edge keeps its own id and key.
fn admin_edge(
    node_id: &str,
    status: FriendStatus,
    existing: Option<&FriendEdge>,
    now: i64,
) -> Result<FriendEdge, String> {
    let iroh_node_id = IrohNodeId {
        transport: IrohTransport::Iroh,
        node_id: node_id.to_string(),
    };
    let peer_key = peer_key_from_legacy_iroh_node_id(
        &iroh_node_id,
        &LegacyIrohMigrationFact::LegacyEd25519V1Verified,
    )
    .map_err(|_| "node_id is not a valid iroh node id".to_string())?;
    let record_id = peer_key_friend_record_id(&peer_key)
        .map_err(|error| format!("invalid peer key: {error}"))?;
    let mut edge = FriendEdge::new(
        record_id,
        Some(peer_key),
        Some(iroh_node_id),
        status,
        existing
            .map(|edge| edge.direction)
            .unwrap_or(FriendDirection::Inbound),
        now,
    )
    .carry_from(existing)
    .map_err(|error| error.to_string())?;
    if let Some(existing) = existing {
        edge.alias = existing.alias.clone();
        edge.tags = existing.tags.clone();
        edge.card = existing.card.clone();
        edge.last_seen_at = existing.last_seen_at;
    }
    Ok(edge)
}

impl LychgateAdmin<'_> {
    pub(super) async fn friend_allow(&self, node_id: &str, now: i64) -> LychgateAdminResponse {
        let node_id = node_id.trim();
        if node_id.is_empty() {
            return LychgateAdminResponse::Error {
                message: "node_id cannot be empty".to_string(),
            };
        }

        let existing = match self.friends.get_edge(node_id).await {
            Ok(e) => e,
            Err(e) => {
                return LychgateAdminResponse::Error {
                    message: format!("friend lookup failed: {e}"),
                };
            }
        };
        // mirror skein's promote-or-leave semantics: never demote an
        // already-accepted friend back to allowed.
        if matches!(
            existing.as_ref().map(|f| f.status),
            Some(FriendStatus::Accepted)
        ) {
            return LychgateAdminResponse::FriendAllowed {
                node_id: node_id.to_string(),
                status: FriendStatus::Accepted,
            };
        }

        let edge = match admin_edge(node_id, FriendStatus::Allowed, existing.as_ref(), now) {
            Ok(edge) => edge,
            Err(message) => return LychgateAdminResponse::Error { message },
        };
        match self.friends.upsert_edge(edge).await {
            Ok(e) => match e.iroh_node_id {
                Some(iroh_node_id) => LychgateAdminResponse::FriendAllowed {
                    node_id: iroh_node_id.node_id,
                    status: e.status,
                },
                None => LychgateAdminResponse::Error {
                    message: "friend edge has no Iroh node id".to_string(),
                },
            },
            Err(e) => LychgateAdminResponse::Error {
                message: format!("friend upsert failed: {e}"),
            },
        }
    }

    pub(super) async fn friend_list(&self, now: i64) -> LychgateAdminResponse {
        let edges = match self.friends.list_edges(None).await {
            Ok(e) => e,
            Err(e) => {
                return LychgateAdminResponse::Error {
                    message: format!("friend list failed: {e}"),
                };
            }
        };

        let mut summaries = Vec::with_capacity(edges.len());
        for edge in edges {
            let Some(iroh_node_id) = edge.iroh_node_id else {
                continue;
            };
            let node_id = iroh_node_id.node_id;
            let profile = self.peers.get_profile(&node_id).await.ok().flatten();
            let is_admin = self.is_admin_node(&node_id, now).await;
            summaries.push(FriendSummary {
                node_id,
                status: edge.status,
                updated_at: edge.updated_at,
                display_name: profile.as_ref().and_then(|p| p.display_name.clone()),
                bio: profile.as_ref().and_then(|p| p.bio.clone()),
                avatar_blake3: profile.as_ref().and_then(|p| p.avatar_blake3.clone()),
                is_admin,
            });
        }
        LychgateAdminResponse::FriendList { friends: summaries }
    }

    pub(super) async fn friend_remove(&self, node_id: &str) -> LychgateAdminResponse {
        let node_id = node_id.trim();
        if node_id.is_empty() {
            return LychgateAdminResponse::Error {
                message: "node_id cannot be empty".to_string(),
            };
        }

        if let Err(e) = self.friends.remove_edge(node_id).await {
            return LychgateAdminResponse::Error {
                message: format!("friend remove failed: {e}"),
            };
        }

        self.notify_access_changed(node_id).await;
        LychgateAdminResponse::FriendRemoved {
            node_id: node_id.to_string(),
        }
    }

    pub(super) async fn friend_block(&self, node_id: &str, now: i64) -> LychgateAdminResponse {
        let node_id = node_id.trim();
        if node_id.is_empty() {
            return LychgateAdminResponse::Error {
                message: "node_id cannot be empty".to_string(),
            };
        }

        let existing = self.friends.get_edge(node_id).await.ok().flatten();
        let edge = match admin_edge(node_id, FriendStatus::Blocked, existing.as_ref(), now) {
            Ok(edge) => edge,
            Err(message) => return LychgateAdminResponse::Error { message },
        };
        match self.friends.upsert_edge(edge).await {
            Ok(_) => LychgateAdminResponse::FriendBlocked {
                node_id: node_id.to_string(),
            },
            Err(e) => LychgateAdminResponse::Error {
                message: format!("friend upsert failed: {e}"),
            },
        }
    }

    /// fires `on_access_changed` for `node_id`'s resolved identity, if any -
    /// a no-op if the node id never resolved to one or `access_changed` was
    /// not configured. see module docs.
    async fn notify_access_changed(&self, node_id: &str) {
        let Some(bus) = self.access_changed else {
            return;
        };
        if let Ok(Some(device)) = self.identities.resolve_device(node_id).await {
            bus.on_access_changed(AccessChangeSubject::Identity(device.identity_id))
                .await;
        }
    }
}
