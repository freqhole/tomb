//! local accounts: an identity that holds a role on the instance resource.
//!
//! accounts have no table of their own. the identity row owns the username,
//! creation time, soft deletion and free-form metadata; the role is the
//! identity's grant on `Resource::instance()`. the instance owner is stored as
//! a grant whose role is `Role::Root`, which applications never hand out
//! through ordinary role changes.

pub mod sqlite;
pub mod store;

pub use store::{Account, AccountQuery, AccountStore};
