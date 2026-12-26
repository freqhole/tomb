//! invite admin command envelopes: haruspex owns the wire types.
//!
//! response shapes:
//! - `invites_list` -> `Vec<AdminInviteInfo>`
//! - `invites_generate` -> `AdminInvitesGenerateResponse`
//! - `invites_revoke` -> `EmptyResponse`
//! - `invites_revoke_all` -> `AdminInvitesRevokeAllResponse`
//! - `invites_update_role` -> `EmptyResponse`

pub use haruspex::api::invites::{
    AdminGeneratedInvite, AdminInviteInfo, AdminInvitesGenerateRequest,
    AdminInvitesGenerateResponse, AdminInvitesListRequest, AdminInvitesRevokeAllResponse,
    AdminInvitesRevokeRequest, AdminInvitesUpdateRoleRequest,
};
