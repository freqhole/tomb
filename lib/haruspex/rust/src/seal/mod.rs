//! sealed threads for haruspex: end to end encrypted conversations between the devices of two or
//! more people, over mls (openmls), with key rotation and suite changes built in.
//!
//! port: [`Device`] (create, add, remove, rotate, re-key, seal, open, export and import state),
//! the envelope types ([`Envelope`], [`Ticket`], [`Opened`]), the suite registry ([`suite`]),
//! the pure rotation planner ([`plan_rotation`]), the async [`SealStore`] with
//! [`MemorySealStore`] and [`sqlite::SqliteSealStore`] behind a conformance suite, the typed [`SealError`], and
//! the sans-io manager [`Seal`] (plain data in, [`Effects`] out, with a json `call` boundary).
//!
//! never depends on the rest of haruspex (it takes the allowed device list and the clock as
//! parameters), on a transport, on the relay or on an app; only the store port names the
//! crate's `StoreError`. only this module imports openmls. `lib/haruspex/seal-wasm` compiles this
//! directory by path for the browser without the `seal` feature, so everything that needs the
//! rest of the crate (the store, the tests) sits behind `#[cfg(feature = "seal")]`.
//! remove it by deleting this directory, `seal-wasm`, the `pub mod seal;` line in the crate
//! root, and the `seal` feature with its dependency lines.

mod credential;
mod device;
mod error;
mod manager;
mod model;
mod rotation;
#[cfg(feature = "seal")]
pub mod sqlite;
#[cfg(feature = "seal")]
mod store;
pub mod suite;
#[cfg(all(feature = "seal", any(test, feature = "test-utils")))]
pub mod testing;
#[cfg(test)]
mod tests;

pub use device::{Added, Device, Rekeyed, REKEY_CONTENT_TYPE, RETENTION_EPOCHS};
pub use error::SealError;
pub use manager::{
    AckResult, AllowedDevices, Ask, Audience, BundleTicket, Delivery, DeviceKey, DeviceSeed,
    Effects, Gate, HeldItem, IdentityKey, IntentPolicy, Notice, OutId, OutItem, PendingDevice,
    RotationOptions, Seal, SealOptions, SealRng, SealView, SendOptions, StateBlob, ThreadView,
    TicketBundle, TicketKind, TicketPolicy, Via, DEFAULT_TTL_MS, MLS_KIND,
};
pub use model::{DeviceRef, Envelope, EnvelopeKind, Opened, ThreadMeta, Ticket};
pub use rotation::{plan_rotation, RotationPlan, RotationPolicy};
#[cfg(feature = "seal")]
pub use store::{MemorySealStore, SealStore};
