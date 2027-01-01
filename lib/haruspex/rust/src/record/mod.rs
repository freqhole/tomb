//! shared record primitives: bounded [`Extra`] bags for unknown row fields,
//! namespaced opaque [`Ext`] app data, versioned [`Envelope`] tombstones, and
//! [`canonical_json`] for deterministic RFC 8785 bytes.
//!
//! sqlite conventions: `rev INTEGER NOT NULL DEFAULT 0`,
//! `deleted_at INTEGER`, `v INTEGER NOT NULL DEFAULT 1`,
//! `ext/extra TEXT NOT NULL DEFAULT '{}'`, an index on `updated_at`, and
//! `record_id` as the primary key with peer references indexed (unique
//! where present). this module is a contract-only port: it has
//! no dependency on another module, adapter, clock, or app. time is supplied
//! by callers, and this module owns no persistence implementation.
//!
//! module removal: first remove consumer imports and the public-surface
//! contract, then remove `pub mod record;` from the crate root and delete
//! this module and its fixtures.
//!
//! compatibility: bags are limited to 65,536 canonical-json bytes and depth
//! eight; over-limit bags are dropped whole, warned once, and report
//! `was_dropped`, without a global counter. canonical json follows RFC 8785
//! key ordering and number rules. envelopes require a nonempty id, nonzero
//! version, unsigned revision, and signed update time; tombstones retain the
//! record with `deleted_at` set.

mod body;
mod canonical;
mod envelope;
mod ext_registry;
mod extra;
mod limits;
mod presentation;
mod support;
#[cfg(test)]
pub(crate) mod test_extension;
pub mod wire;

pub use body::{Enveloped, RecordBody};
pub use canonical::canonical_json;
pub use envelope::{bump_rev, tombstone, Envelope};
pub use ext_registry::{ExtRegistry, ExtRegistryError, ExtSpec};
pub use extra::{Ext, Extra, MAX_EXTRA_BYTES, MAX_EXTRA_DEPTH};
pub use limits::RecordLimits;
pub use presentation::{PresentationV1, PRESENTATION_SPEC};
pub use support::{is_supported_record_version, SUPPORTED_RECORD_V};
