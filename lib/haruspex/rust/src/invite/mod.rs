//! invitation contracts and storage.

mod admin;
pub mod code;
pub mod pairing;
pub mod policy;
pub mod sqlite;
pub mod store;

pub use pairing::{PairRefusal, Paired, PairingDesk};

pub use store::{
    generate_invite_code, InviteCode, InviteCodeType, InviteManagementError, InviteManagementStore,
    InviteStore, ManagedInviteStore, NewInvite, RedeemedInvite, ACCOUNT_LINK_TTL_SECS,
};
