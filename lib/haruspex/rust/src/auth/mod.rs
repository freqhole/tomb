//! who is this caller, and the api keys an account can authenticate with.
//!
//! every credential kind resolves to an `Account` through one definition of
//! "active": the account exists, holds an instance role and is not deleted,
//! and (for a device) the device is not removed. `AuthResolver` returns a
//! typed reason when a credential does not resolve, so a transport can tell
//! "never heard of it" from "deleted" without re-reading rows.
//!
//! api keys are issued, revoked and checked here, always for an active
//! account, in the same transaction as the key change.

pub mod sqlite;
pub mod store;

pub use store::{ApiKeyError, AuthFailure, AuthResolver, ManagedApiKeyStore};
