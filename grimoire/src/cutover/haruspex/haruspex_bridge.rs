// CUTOVER: legacy account id mapping for the one-time account import; deleted
// together with the importer once supported installs no longer upgrade from
// databases that still have `user_accountz`.

//! maps a legacy grimoire account id (`user_accountz.id`, a short random hex
//! string) to the haruspex identity it was imported as.
//!
//! the mapping is derived, not stored: an identity created for a legacy
//! account always has `uuid_v5(namespace, legacy_id)` as its id and records
//! the legacy id under the `grimoire_user_id` metadata key. after the cutover
//! every grimoire user id is simply an identity id, so nothing outside the
//! importer uses this.

use haruspex::identity::Identity;
use uuid::Uuid;

/// namespace used to derive a stable haruspex identity id from a legacy
/// account id. arbitrary but fixed.
const GRIMOIRE_USER_NAMESPACE: Uuid = Uuid::from_bytes([
    0x9a, 0x1e, 0x3b, 0x77, 0x0c, 0x0a, 0x4b, 0x63, 0x9a, 0x6e, 0x0e, 0x9f, 0x0b, 0x1d, 0x2a, 0x5c,
]);

/// deterministically derive the haruspex identity id for a legacy account.
pub(crate) fn identity_id_for_existing_user(user_id: &str) -> Uuid {
    Uuid::new_v5(&GRIMOIRE_USER_NAMESPACE, user_id.as_bytes())
}

/// whether `identity` records `user_id` as its legacy account.
pub(crate) fn identity_maps_to_user(identity: &Identity, user_id: &str) -> bool {
    identity
        .metadata
        .as_ref()
        .and_then(|metadata| metadata.get("grimoire_user_id"))
        .and_then(serde_json::Value::as_str)
        == Some(user_id)
}
