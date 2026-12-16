//! account admin command envelopes: haruspex owns the wire types.
//!
//! response shapes:
//! - `users_list` -> `Vec<AdminUserSummary>`
//! - `users_get` -> `AdminUserSummary`
//! - `users_update_role`, `users_delete`, `users_hard_delete` -> `EmptyResponse`
//! - `users_restore` -> `AdminUserSummary`
//! - `users_generate_account_link` -> `AdminAccountLinkResponse`
//! - `users_add_peer_node` -> `AdminPeerNodeSummary`
//! - `users_remove_peer_node` -> `EmptyResponse`

use crate::users::User;

pub use haruspex::api::users::{
    AdminAccountLinkResponse, AdminUserSummary, AdminUsersDeleteRequest,
    AdminUsersGenerateAccountLinkRequest, AdminUsersGetRequest, AdminUsersHardDeleteRequest,
    AdminUsersListRequest, AdminUsersRestoreRequest, AdminUsersUpdateRoleRequest,
};

pub use haruspex::api::peers::{AdminUsersAddPeerNodeRequest, AdminUsersRemovePeerNodeRequest};

impl From<User> for AdminUserSummary {
    fn from(user: User) -> Self {
        Self {
            id: user.id,
            username: user.username,
            role: user.role.to_string(),
            created_at: user.created_at,
            updated_at: user.updated_at,
            deleted_at: user.deleted_at,
            haruspex_user_id: user.haruspex_user_id,
        }
    }
}
