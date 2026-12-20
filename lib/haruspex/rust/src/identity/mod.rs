//! the multi-device identity model: a stable identity id owning n device
//! node ids.
//!
//! keypair file management does NOT live here - reliquary::identity owns
//! the key file; haruspex only ever consumes node ids as plain strings.
//!
//! document admission is not available until its authority checks and
//! atomic storage are implemented.
//! ```compile_fail
//! use haruspex::identity::authority::admit_identity_document;
//! ```
//! ```compile_fail
//! use haruspex::identity::inspect_untrusted_chain_link;
//! ```

pub mod api_key;
pub mod attestation;
pub mod foundation;
pub mod lifecycle;
pub mod lookup;
pub mod sqlite;
pub mod store;

mod strong_authorizer;

#[cfg(test)]
mod authority_migration_tests;

pub use attestation::{
    attestation_message, verify_device_attestation, AttestationError, DeviceAttestation,
};
pub use foundation::{
    legacy_friend_record_id, peer_key_friend_record_id, peer_key_from_legacy_iroh_node_id,
    IrohNodeId, LegacyIrohMigrationFact, PeerKey, PeerKeyError, PeerKeyStatus,
};
pub use store::{
    ApiKeyEnsureStore, DeviceManagementStore, IdentityCompareAndSetStore, IdentityStore,
    IdentityUniqueMetadataStore,
};
pub use strong_authorizer::UnavailableStrongAuthorizer;

use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// a stable auth identity. `id` is a stable identifier independent of any
/// device's node id; `username` is optional since skein/playlistz peers may
/// be anonymous.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Identity {
    pub id: Uuid,
    pub username: Option<String>,
    pub created_at: i64,
    pub metadata: Option<serde_json::Value>,
    pub deleted_at: Option<i64>,
}

/// one device (iroh node id) belonging to an identity.
///
/// `node_id` is globally unique even across soft-deleted rows, so a node id
/// that was ever registered - even if later soft-deleted - can never be
/// silently re-registered to a different identity. see
/// `haruspex::identity::sqlite` for the enforcement.
///
/// `created_at` is the unix timestamp at which the device was first
/// registered. `last_seen_at` advances on each `touch_device` call and
/// may diverge from `created_at` over time.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct DeviceNode {
    pub identity_id: Uuid,
    pub node_id: String,
    pub instance_name: Option<String>,
    /// when the device was first registered with this identity.
    pub created_at: i64,
    pub last_seen_at: i64,
    pub deleted_at: Option<i64>,
}
