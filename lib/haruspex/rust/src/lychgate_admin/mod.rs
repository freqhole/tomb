//! the auth-flavored subset of the lychgate admin protocol: friend crud
//! (allow/remove/block/list), admin promote/demote, and profile get/set - as
//! transport-agnostic request/response types plus a plain async handler over
//! haruspex's own stores.
//!
//! this module ships only auth-related operations. canvas/blob lifecycle ops
//! (disk usage, canvas usage, soft/hard-delete blobs, unsync canvas,
//! pending-knock aggregation, avatar image upload) stay app-side - consuming
//! apps dispatch those directly and call [`LychgateAdmin::handle`] for the auth
//! ops covered here. this follows the "transport does framing, core does
//! logic" split `protocol::service` already uses - no wire protocol or ALPN
//! handler lives in this module.
//!
//! # store mapping (deliberately different from skein's flat tables)
//!
//! - friend allow/remove/block/list: [`crate::friend::FriendStore`] (already
//!   has the right status vocabulary - allowed/accepted/blocked/pending, no
//!   new store needed).
//! - admin promote/demote: NOT skein's separate `adminz` flat allow-list.
//!   haruspex folds lychgate-admin rights into the acl model instead, per the
//!   phase doc's mapping table entry for `skein hub_adminz`: a grant of
//!   `Role::Admin` on `Resource::instance()` to the identity resolved from
//!   the target node id (creating an anonymous identity for a never-seen
//!   node id, same as `crate::knock::GrantOnAcceptPolicy`). `is_admin`
//!   checks go through the same [`AclEvaluator`] every other privilege check
//!   in this crate uses - there is no second admin bookkeeping table to keep
//!   in sync.
//! - profile get/set: [`crate::profile::PeerDirectory`]'s `is_self` row for
//!   `local_node_id`. skein's `HubProfile` in-memory `RwLock` is a read
//!   cache in front of the same `userz` table this maps to; haruspex has no
//!   equivalent cache here since `PeerDirectory::get_profile` is already a
//!   single indexed row read - the cache was skein's optimization for a very
//!   hot path (every `profile-request` reply), not a correctness
//!   requirement, and adding one is an app-level (or a later `protocol`
//!   module) concern, not this handler's.
//!
//! # revocation
//!
//! `FriendRemove` and `DemoteAdmin` both fire
//! [`crate::acl::AccessChangeBus::on_access_changed`] for the target's
//! resolved identity, if one is registered - haruspex's equivalent of
//! skein's `HubRepo::cancel_peer` call from the same two request handlers.

use serde::{Deserialize, Serialize};

use crate::acl::GrantStore;
use crate::acl::{AccessChangeBus, AclEvaluator, Caller};
use crate::friend::FriendStatus;
use crate::friend::FriendStore;
use crate::identity::IdentityStore;
use crate::profile::accent_color_serde;
use crate::profile::PeerDirectory;

mod admin;
mod friends;
mod profile;
pub mod resource;

// ---------------------------------------------------------------------------
// types
// ---------------------------------------------------------------------------

/// a single friend edge as reported to a remote admin, enriched with
/// best-effort peer-directory profile info and the acl-derived admin flag.
/// `avatar_blake3` is the blob reference only (not resolved image bytes,
/// unlike skein's `avatar_data_url` - resolving a blob is a reliquary/media
/// concern, out of scope here; see this module's doc comment).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct FriendSummary {
    pub node_id: String,
    pub status: FriendStatus,
    pub updated_at: i64,
    pub display_name: Option<String>,
    pub bio: Option<String>,
    pub avatar_blake3: Option<String>,
    pub is_admin: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub enum LychgateAdminRequest {
    /// pre-approve a peer (mirrors skein's `AdminRequest::Allow`). never
    /// demotes an already-`Accepted` friend back to `Allowed`.
    FriendAllow { node_id: String },
    /// list every friend edge, enriched with profile + admin info.
    FriendList,
    /// remove a peer from the friend store entirely, firing
    /// `on_access_changed` for its resolved identity.
    FriendRemove { node_id: String },
    /// block a peer outright.
    FriendBlock { node_id: String },
    /// grant a peer lychgate-admin rights (a `Role::Admin` grant on the instance
    /// resource - see module docs).
    PromoteAdmin { node_id: String },
    /// revoke a peer's lychgate-admin rights, firing `on_access_changed`.
    DemoteAdmin { node_id: String },
    /// read the local peer's own profile.
    GetProfile,
    /// update one or more local profile fields in place - `None` leaves a
    /// field unchanged (`PeerDirectory::upsert_profile`'s coalesce
    /// semantics). rejects an empty display name and enforces the same
    /// length caps skein's `SetHubProfile` does (display name <= 64, bio
    /// <= 512 chars).
    SetProfile {
        display_name: Option<String>,
        bio: Option<String>,
        #[serde(default, with = "accent_color_serde")]
        accent_color: Option<i64>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub enum LychgateAdminResponse {
    FriendAllowed {
        node_id: String,
        status: FriendStatus,
    },
    FriendList {
        friends: Vec<FriendSummary>,
    },
    FriendRemoved {
        node_id: String,
    },
    FriendBlocked {
        node_id: String,
    },
    /// response to `PromoteAdmin`/`DemoteAdmin`.
    AdminChanged {
        node_id: String,
        is_admin: bool,
    },
    /// caller's role fails `Caller::is_admin` - checked once up front in
    /// `LychgateAdmin::handle`, before any request-specific logic runs.
    NotAdmin,
    /// response to `GetProfile`/`SetProfile`.
    Profile {
        display_name: Option<String>,
        bio: Option<String>,
        #[serde(default, with = "accent_color_serde")]
        accent_color: Option<i64>,
    },
    /// request-level failure (bad node_id, store error, validation, etc).
    Error {
        message: String,
    },
}

// ---------------------------------------------------------------------------
// handler
// ---------------------------------------------------------------------------

/// bundles the store handles [`LychgateAdmin::handle`] needs. transport-agnostic
/// by construction - holds no iroh (or any other transport) types, matching
/// `protocol::service::dispatch`'s discipline. a transport constructs one of
/// these (typically once, wrapped in an `Arc` alongside its other long-lived
/// state) and calls `handle` per inbound request.
pub struct LychgateAdmin<'a> {
    /// this peer's own node id - the row `GetProfile`/`SetProfile` operate
    /// on, and the actor stamped as `RoleGrant::granted_by` on promote.
    pub local_node_id: String,
    pub identities: &'a dyn IdentityStore,
    pub friends: &'a dyn FriendStore,
    pub peers: &'a dyn PeerDirectory,
    pub grants: &'a dyn GrantStore,
    pub evaluator: &'a AclEvaluator,
    /// the live-revocation hook `FriendRemove`/`DemoteAdmin` fire for the
    /// target's resolved identity. `None` skips revocation notification
    /// entirely (e.g. a caller with no live-connection registry to speak
    /// of, such as a test harness).
    pub access_changed: Option<&'a AccessChangeBus>,
}

impl<'a> LychgateAdmin<'a> {
    /// dispatch one request. checks `caller.is_admin()` up front - every
    /// request in this subset is privileged, so the admin check runs once
    /// before any request-specific matching.
    pub async fn handle(
        &self,
        caller: &Caller,
        request: LychgateAdminRequest,
        now: i64,
    ) -> LychgateAdminResponse {
        if !caller.is_admin() {
            return LychgateAdminResponse::NotAdmin;
        }

        match request {
            LychgateAdminRequest::FriendAllow { node_id } => self.friend_allow(&node_id, now).await,
            LychgateAdminRequest::FriendList => self.friend_list(now).await,
            LychgateAdminRequest::FriendRemove { node_id } => self.friend_remove(&node_id).await,
            LychgateAdminRequest::FriendBlock { node_id } => self.friend_block(&node_id, now).await,
            LychgateAdminRequest::PromoteAdmin { node_id } => {
                self.set_admin(&node_id, true, now).await
            }
            LychgateAdminRequest::DemoteAdmin { node_id } => {
                self.set_admin(&node_id, false, now).await
            }
            LychgateAdminRequest::GetProfile => self.get_profile().await,
            LychgateAdminRequest::SetProfile {
                display_name,
                bio,
                accent_color,
            } => self.set_profile(display_name, bio, accent_color, now).await,
        }
    }
}

#[cfg(test)]
mod tests;
