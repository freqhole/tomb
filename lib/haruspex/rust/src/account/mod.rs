//! local accounts: an identity that holds a role on the instance resource.
//!
//! accounts have no table of their own. the identity row owns the username,
//! creation time, soft deletion and free-form metadata; the role is the
//! identity's grant on `Resource::instance()`. the instance owner is stored as
//! a grant whose role is `Role::Root`, which applications never hand out
//! through ordinary role changes.
//!
//! `AccountStore` is the raw storage contract for trusted setup and migration
//! code. request handlers use `ManagedAccountStore`, which checks the acting
//! account and the account rules (root protection, admin-only changes) in the
//! same transaction as the change.

pub(crate) mod admin;
pub mod sqlite;
pub mod store;

pub use store::{
    Account, AccountManagementError, AccountQuery, AccountStore, ManagedAccountStore, ROOT_GRANTOR,
};
