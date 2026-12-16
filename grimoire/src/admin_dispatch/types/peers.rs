//! device (peer node) admin command envelopes: haruspex owns the wire types.
//!
//! response shapes:
//! - `peers_list_all` -> `Vec<AdminPeerSummary>`
//! - `peers_list_for_user` -> `Vec<AdminPeerNodeSummary>`
//! - `peers_remove`, `peers_restore`, `peers_reassign_user` -> `EmptyResponse`
//! - `peers_hard_delete` -> `AdminPeersHardDeleteResponse`
//! - `peers_allow` -> `AdminPeersAllowResponse`

pub use haruspex::api::peers::{
    AdminPeerNodeSummary, AdminPeerSummary, AdminPeersAllowRequest, AdminPeersAllowResponse,
    AdminPeersHardDeleteRequest, AdminPeersHardDeleteResponse, AdminPeersListAllRequest,
    AdminPeersListForUserRequest, AdminPeersReassignUserRequest, AdminPeersRemoveRequest,
    AdminPeersRestoreRequest,
};
