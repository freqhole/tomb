//! relay items: opaque signed items a peer holds for a target that is offline, handed over when
//! the target reconnects. one store serves every offline delivery (friend requests and
//! outcomes now; inbox items and messages later); a kind is only a string the target decodes,
//! and [`RELAY_KINDS`] is the registry of the kinds a relay holds, with their default caps.
//! [`RelayTarget`] is who an item is held for: a peer key or a backup locator, and
//! [`relay_header_aad`] the header bytes a seal authenticates.
//!
//! port: [`RelayStore`], with [`MemoryRelayStore`] and [`sqlite::SqliteRelayStore`] behind one
//! conformance suite and the shared fixtures `fixtures/relay/caps.json`,
//! `fixtures/relay/v2/store.json` and `fixtures/relay/backup/`. the store keys items by
//! `(target, id)` and applies the item
//! and byte caps of [`RelayPolicy`], expiry, slot replacement and the write-key slot binding;
//! whether the handing peer has a live role, and whether a proof's signature checks, are the
//! caller's checks, and only the author's signature inside the payload is ever trusted.
//! [`put_proof_bytes`] and [`retract_proof_bytes`] are what a write key signs, and
//! [`forget_proof_bytes`] what a device key signs so a relay forgets it (`RelayStore::forget`).
//! [`RelayHubPolicy`] applies the hosted app's live role and the host's slot replacement floor.
//!
//! never depends on the social engine, the protocol or a transport, so a relay can hold kinds
//! it does not understand.
//! remove consumers first, then `pub mod relay;`, this folder, the surface list and the tables
//! of migrations 0017 and 0023 (by a new migration that drops them).

// the hub holds copies through RelayStore::put_admission; the holding and ledger helpers stay unused
#[allow(dead_code)]
pub(crate) mod admission;
mod header;
mod hub;
mod kinds;
mod memory;
mod policy;
mod proof;
pub mod sqlite;
mod store;
mod target;

pub use header::relay_header_aad;
pub use hub::{row_policy, RelayHub, RelayHubPolicy};
pub(crate) use kinds::MAX_BACKUP_PAYLOAD_BYTES;
pub use kinds::{
    relay_kind, RelayDelivery, RelayHandOver, RelayKindCaps, RelayKindRow, RelayTargetForm,
    RELAY_KINDS,
};
pub use memory::MemoryRelayStore;
pub use proof::{forget_proof_bytes, put_proof_bytes, retract_proof_bytes};
pub use store::{
    relay_item_id, PurgeScope, RelayHoldFor, RelayItem, RelayPolicy, RelayPutResult, RelayRefusal,
    RelayStore, SlotBinding, VerifiedProof,
};
pub use target::{InvalidRelayTarget, RelayTarget, LOCATOR_PREFIX};
