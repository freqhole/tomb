//! credential storage contracts and adapters.

pub mod sqlite;
pub mod store;

pub use store::{Credential, CredentialManagementStore, CredentialStore};
