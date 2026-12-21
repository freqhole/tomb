//! relay items: opaque signed items a peer holds for a target that is offline, handed over when
//! the target reconnects. one store serves every offline delivery (friend requests and
//! outcomes now; inbox items and messages later); a kind is only a string the target decodes.
//!
//! port: [`RelayStore`], with [`MemoryRelayStore`] and [`sqlite::SqliteRelayStore`] behind one
//! conformance suite and the shared fixture `fixtures/relay/caps.json`. the store applies the
//! numeric caps of [`RelayPolicy`] and expiry; whether the handing peer is a friend is the
//! caller's check, and only the author's signature inside the payload is ever trusted.
//!
//! never depends on the social engine, the protocol or a transport (only `identity::PeerKey`
//! and `social::UnixMillis` as value types), so a relay can hold kinds it does not understand.
//! remove consumers first, then `pub mod relay;`, this folder, the surface list and migration
//! 0017's table (by a new migration that drops it).

mod memory;
mod policy;
pub mod sqlite;
mod store;

pub use memory::MemoryRelayStore;
pub use store::{
    relay_item_id, RelayHoldFor, RelayItem, RelayPolicy, RelayPutResult, RelayRefusal, RelayStore,
};
