//! group membership, administration and storage.

pub mod sqlite;
pub mod store;

pub use store::{
    Group, GroupManagementError, GroupStore, ManagedGroupMember, ManagedGroupStore, Membership,
    MAX_GROUP_SCOPES,
};
