//! identity foundation primitives: peer keys, suites, endpoints, and legacy
//! iroh identifiers.
//!
//! this module is a contract-only port. it has no clock, randomness, store,
//! document parser, signature verifier, chain policy, resolver, or dialer.
//! time and persistence remain caller concerns.
//!
//! module removal: remove its consumers and this public surface, then remove
//! `pub mod foundation;` from `identity/mod.rs` and delete this directory.

mod legacy_iroh;
mod peer_key;
mod types;

use sha2::{Digest, Sha256};

pub use legacy_iroh::{
    legacy_friend_record_id, peer_key_from_legacy_iroh_node_id, LegacyIrohMigrationError,
    LegacyIrohMigrationFact,
};
pub use peer_key::{peer_key_friend_record_id, KeyScheme, PeerKey, PeerKeyError, PeerKeyStatus};
pub use types::{
    Endpoint, EndpointKind, IrohKeyBinding, IrohNodeId, IrohTransport, KeyClass, KeyEntry,
    KeyStatus, SuiteError, SuiteId, SuiteRef,
};

pub(crate) fn sha256_v1(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}

#[cfg(test)]
mod tests;
