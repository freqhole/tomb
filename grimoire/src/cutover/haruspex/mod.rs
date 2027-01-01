//! temporary grimoire-to-haruspex account migration.
//!
//! the migration runner calls [`run_account_cutover`] between migration 101
//! and the migration that drops the legacy account tables, so every database
//! that still has them is carried over, however many releases it skipped.
//! remove this module once supported installs no longer upgrade from such a
//! database. existing SQL migrations must remain unchanged.

pub(crate) mod haruspex_bridge;
mod migrate_to_haruspex;

pub use migrate_to_haruspex::{
    has_legacy_accounts, has_legacy_knocks, run_account_cutover, MigrationReport,
    RewrittenReference, TableCounts, UnresolvedUserRef,
};
