//! knock admin command envelopes: haruspex owns the wire types.
//!
//! response shapes:
//! - `knocks_list` / `knocks_list_all` -> `Vec<KnockRequest>`
//! - `knocks_accept` / `knocks_reject` -> `KnockRequest`
//! - `knocks_delete` -> `EmptyResponse`
//! - `knocks_reject_all` -> `KnocksRejectAllResponse`

pub use haruspex::api::knocks::{
    KnocksAcceptRequest, KnocksDeleteRequest, KnocksRejectAllResponse, KnocksRejectRequest,
};
