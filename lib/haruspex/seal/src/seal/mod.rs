//! sealed threads for haruspex: end to end encrypted conversations between the devices of two or
//! more people, over mls (openmls), with key rotation and suite changes built in.
//!
//! port: [`Device`] (create, add, remove, rotate, re-key, seal, open, export and import state),
//! the envelope types ([`Envelope`], [`Ticket`], [`Opened`]), the suite registry ([`suite`]),
//! the pure rotation planner ([`plan_rotation`]), [`SealStore`] with [`MemorySealStore`] behind the
//! conformance suite in [`testing`], and the typed [`SealError`].
//!
//! never depends on the rest of haruspex (it takes the allowed device list and the clock as
//! parameters), on a transport, on the relay or on an app. only this module imports openmls.
//! remove it by deleting this directory and the `pub mod seal;` line in the crate root (and, once
//! integrated, the `seal` feature and its dependency lines).

mod credential;
mod device;
mod error;
mod model;
mod rotation;
mod store;
pub mod suite;
#[cfg(any(test, feature = "test-utils"))]
pub mod testing;

pub use device::{Added, Device, Rekeyed, REKEY_CONTENT_TYPE, RETENTION_EPOCHS};
pub use error::SealError;
pub use model::{DeviceRef, Envelope, EnvelopeKind, Opened, ThreadMeta, Ticket};
pub use rotation::{plan_rotation, RotationPlan, RotationPolicy};
pub use store::{MemorySealStore, SealStore};
