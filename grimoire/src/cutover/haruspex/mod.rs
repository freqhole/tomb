//! temporary grimoire-to-haruspex migration and account ID compatibility.
//!
//! entry points: `upgrade::upgrade_config_and_migrate` and the CLI's
//! `migrate-to-haruspex` and `backfill-instance-grants` commands. runtime
//! callers still use the ID bridge while grimoire accounts remain authoritative.
//! `users` re-exports the migration entry points for compatibility.
//! remove the bridge, these entry points and this module once supported
//! instances use haruspex accounts and their references have been migrated.
//! existing SQL migrations must remain unchanged.

mod backfill_instance_grants;
pub(crate) mod haruspex_bridge;
pub(crate) mod knock_accounts;
mod migrate_to_haruspex;

pub use backfill_instance_grants::{backfill_instance_grants, BackfillReport};
pub use migrate_to_haruspex::{
    migrate_to_haruspex, MigrationReport, TableCounts, UnresolvedUserRef,
};
