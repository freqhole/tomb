//! temporary grimoire-to-haruspex migration and account ID compatibility.
//!
//! entry points: `upgrade::upgrade_config_and_migrate` and the CLI's
//! `migrate-to-haruspex`, `audit-account-references` and
//! `backfill-instance-grants` commands. `backup-account-cutover` and
//! `restore-account-cutover` operate offline before pools or migrations open.
//! runtime callers still use the ID bridge while grimoire accounts remain
//! authoritative.
//! `users` re-exports the migration entry points for compatibility.
//! remove the bridge, these entry points and this module once supported
//! instances use haruspex accounts and their references have been migrated.
//! existing SQL migrations must remain unchanged.

mod backfill_instance_grants;
mod backup;
pub(crate) mod haruspex_bridge;
pub(crate) mod knock_accounts;
mod migrate_to_haruspex;
mod reference_audit;
pub(crate) mod restore;

pub use backfill_instance_grants::{backfill_instance_grants, BackfillReport};
pub use backup::{backup_account_cutover, AccountCutoverBackup};
pub use migrate_to_haruspex::{
    migrate_to_haruspex, MigrationReport, TableCounts, UnresolvedUserRef,
};
pub use reference_audit::{
    audit_account_references, AccountReferenceAudit, ReferenceCounts, ReferenceKind,
};
pub use restore::{restore_account_cutover, AccountCutoverRestore, AccountRestoreAction};
