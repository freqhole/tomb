//! which record versions this build reads and writes.
//!
//! a build must not rewrite a record whose `v` is above what it supports: it reads the record as
//! unsupported, refuses to write it, and never deletes it. a newer build may have written it;
//! this one must leave it exactly as it is.

/// the highest record `v` this build understands.
pub const SUPPORTED_RECORD_V: u32 = 1;

pub fn is_supported_record_version(v: u32) -> bool {
    v <= SUPPORTED_RECORD_V
}
