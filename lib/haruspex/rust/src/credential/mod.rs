//! credential storage contracts and adapters.

pub mod manage;
pub mod sqlite;
pub mod store;

pub use manage::{PasskeyManagement, PasskeySummary};
pub use store::{Credential, CredentialManagementStore, CredentialStore};
