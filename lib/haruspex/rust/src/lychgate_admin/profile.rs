//! profile get and set for [`LychgateAdmin`]: the local peer's own directory row.

use crate::profile::PeerProfile;

use super::{LychgateAdmin, LychgateAdminResponse};

impl LychgateAdmin<'_> {
    pub(super) async fn get_profile(&self) -> LychgateAdminResponse {
        match self.peers.get_profile(&self.local_node_id).await {
            Ok(Some(p)) => LychgateAdminResponse::Profile {
                display_name: p.display_name,
                bio: p.bio,
                accent_color: p.accent_color,
            },
            Ok(None) => LychgateAdminResponse::Profile {
                display_name: None,
                bio: None,
                accent_color: None,
            },
            Err(e) => LychgateAdminResponse::Error {
                message: format!("profile lookup failed: {e}"),
            },
        }
    }

    pub(super) async fn set_profile(
        &self,
        display_name: Option<String>,
        bio: Option<String>,
        accent_color: Option<i64>,
        now: i64,
    ) -> LychgateAdminResponse {
        if let Some(name) = &display_name {
            if name.trim().is_empty() {
                return LychgateAdminResponse::Error {
                    message: "display name cannot be empty".to_string(),
                };
            }
            if name.len() > 64 {
                return LychgateAdminResponse::Error {
                    message: "display name exceeds 64 characters".to_string(),
                };
            }
        }
        if let Some(bio) = &bio {
            if bio.len() > 512 {
                return LychgateAdminResponse::Error {
                    message: "bio exceeds 512 characters".to_string(),
                };
            }
        }

        // upsert_profile is a coalesce-based partial upsert (see
        // PeerDirectory's doc comment) - fields left `None` here leave any
        // existing value alone, and this call also bootstraps the row on a
        // fresh peer with no prior self profile at all.
        let profile = PeerProfile {
            node_id: self.local_node_id.clone(),
            display_name,
            alias: None,
            bio,
            avatar_blake3: None,
            accent_color,
            ext: None,
            is_self: true,
            is_hub: false,
            first_seen: now,
            last_seen: now,
        };
        match self.peers.upsert_profile(profile).await {
            Ok(p) => LychgateAdminResponse::Profile {
                display_name: p.display_name,
                bio: p.bio,
                accent_color: p.accent_color,
            },
            Err(e) => LychgateAdminResponse::Error {
                message: format!("profile update failed: {e}"),
            },
        }
    }
}
