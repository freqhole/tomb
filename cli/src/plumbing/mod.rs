//! CLI module for grimoire
//!
//! This module is organized into subcommands, each in its own file:
//! - jobs: Job queue management
//! - database: Database operations
//! - music: Music query and manipulation
//! - musicbrainz: MusicBrainz API integration
//! - wordlist: Wordlist generation and validation
//! - users: User management
//! - maintenance: Maintenance operations
//! - analytics: Analytics operations
//! - utils: Shared utilities

use clap::{Parser, Subcommand};

mod analytics;
mod backfill_instance_grants;
mod backup;
mod blobz;
mod config;
mod database;
mod dir_tags;
pub mod dispatch;
mod federation;
mod jobs;
mod maintenance;
mod migrate_to_haruspex;
mod migrate_to_reliquary;
mod music;
#[cfg(feature = "libmpv-playback")]
mod player_smoke_test;
mod radio;
mod rathole_remote;
mod sync;
mod users;
pub mod utils;
mod video;
mod wordlist;

// Re-export action enums for use in main CLI
pub use analytics::AnalyticsAction;
pub use backup::BackupAction;
pub use blobz::BlobzAction;
pub use config::ConfigAction;
pub use database::DatabaseAction;
pub use dir_tags::DirTagsAction;
pub use federation::FederationAction;
pub use jobs::JobAction;
pub use maintenance::MaintenanceAction;
pub use music::MusicAction;
#[cfg(feature = "libmpv-playback")]
pub use player_smoke_test::run as handle_player_smoke_test;
pub use radio::RadioAction;
pub use rathole_remote::RatholeRemoteAction;
pub use sync::SyncAction;
pub use users::UserAction;
pub use video::VideoAction;
pub use wordlist::WordlistAction;

use std::path::PathBuf;
use utils::OutputFormat;

#[derive(Parser)]
#[command(name = "grimoire")]
#[command(about = "A CLI for managing the grimoire system", long_about = None)]
pub struct Cli {
    /// Optional path to config file
    #[arg(long, global = true)]
    pub config: Option<PathBuf>,

    #[command(subcommand)]
    pub command: Commands,
}

#[derive(Subcommand)]
#[allow(clippy::large_enum_variant)]
pub enum Commands {
    /// Configuration management
    Config {
        #[command(subcommand)]
        action: ConfigAction,
        /// Output as JSON
        #[arg(long, global = true)]
        json_output: bool,
    },
    /// Job queue management
    Jobs {
        #[command(subcommand)]
        action: JobAction,
        /// Output as JSON
        #[arg(long, global = true)]
        json_output: bool,
    },
    /// Database operations
    Database {
        #[command(subcommand)]
        action: DatabaseAction,
        /// Output as JSON
        #[arg(long, global = true)]
        json_output: bool,
    },
    /// Music query operations
    Music {
        #[command(subcommand)]
        action: MusicAction,
        /// Output as JSON (applies to list/query commands)
        #[arg(long, global = true)]
        json_output: bool,
    },
    /// Wordlist operations
    Wordlist {
        #[command(subcommand)]
        action: WordlistAction,
        /// Output as JSON
        #[arg(long, global = true)]
        json_output: bool,
    },
    /// User management operations
    Users {
        #[command(subcommand)]
        action: UserAction,
        /// Output as JSON
        #[arg(long, global = true)]
        json_output: bool,
    },
    /// Maintenance operations
    Maintenance {
        #[command(subcommand)]
        action: MaintenanceAction,
        /// Output as JSON
        #[arg(long, global = true)]
        json_output: bool,
    },
    /// Analytics operations
    Analytics {
        #[command(subcommand)]
        action: AnalyticsAction,
        /// Output as JSON
        #[arg(long, global = true)]
        json_output: bool,
    },
    /// Directory tag rules (auto-tag albums based on file location)
    DirTags {
        #[command(subcommand)]
        action: DirTagsAction,
        /// Output as JSON
        #[arg(long, global = true)]
        json_output: bool,
    },
    /// Blob operations (blake3 hashes for P2P streaming)
    Blobz {
        #[command(subcommand)]
        action: BlobzAction,
        /// Output as JSON
        #[arg(long, global = true)]
        json_output: bool,
    },
    /// Sync operations (send albums/songs/playlists to local grimoire over offal)
    Sync {
        #[command(subcommand)]
        action: SyncAction,
        /// Output as JSON
        #[arg(long, global = true)]
        json_output: bool,
    },
}

// Public handler functions for use in main.rs
// Config must be initialized before calling these handlers (done in main.rs)

pub async fn handle_config(
    action: ConfigAction,
    json_output: bool,
    global_config: Option<std::path::PathBuf>,
) -> anyhow::Result<()> {
    let format = OutputFormat::from_json_flag(json_output);
    let output = config::handle_command(action, global_config).await;
    utils::print_and_exit(output, format);
}

pub async fn handle_jobs(action: JobAction, json_output: bool) -> anyhow::Result<()> {
    let format = OutputFormat::from_json_flag(json_output);
    let output = jobs::handle_command(action).await;
    utils::print_and_exit(output, format);
}

pub async fn handle_database(action: DatabaseAction, json_output: bool) -> anyhow::Result<()> {
    let format = OutputFormat::from_json_flag(json_output);
    let output = database::handle_command(action).await;
    utils::print_and_exit(output, format);
}

pub async fn handle_music(action: MusicAction, json_output: bool) -> anyhow::Result<()> {
    let format = OutputFormat::from_json_flag(json_output);
    let output = music::handle_command(action).await;
    utils::print_and_exit(output, format);
}

pub async fn handle_video(action: VideoAction, json_output: bool) -> anyhow::Result<()> {
    let format = OutputFormat::from_json_flag(json_output);
    let output = video::handle_command(action).await;
    utils::print_and_exit(output, format);
}

pub async fn handle_wordlist(action: WordlistAction, json_output: bool) -> anyhow::Result<()> {
    let format = OutputFormat::from_json_flag(json_output);
    let output = wordlist::handle_command(action).await;
    utils::print_and_exit(output, format);
}

pub async fn handle_users(action: UserAction, json_output: bool) -> anyhow::Result<()> {
    let format = OutputFormat::from_json_flag(json_output);
    let output = users::handle_command(action).await;
    utils::print_and_exit(output, format);
}

pub async fn handle_maintenance(
    action: MaintenanceAction,
    json_output: bool,
    global_config: Option<std::path::PathBuf>,
) -> anyhow::Result<()> {
    let format = OutputFormat::from_json_flag(json_output);
    let output = maintenance::handle_command(action, global_config).await;
    utils::print_and_exit(output, format);
}

pub async fn handle_analytics(action: AnalyticsAction, json_output: bool) -> anyhow::Result<()> {
    let format = OutputFormat::from_json_flag(json_output);
    let output = analytics::handle_command(action).await;
    utils::print_and_exit(output, format);
}

pub async fn handle_dir_tags(action: DirTagsAction, json_output: bool) -> anyhow::Result<()> {
    let format = OutputFormat::from_json_flag(json_output);
    let output = dir_tags::handle_command(action).await;
    utils::print_and_exit(output, format);
}

pub async fn handle_federation(action: FederationAction, json_output: bool) -> anyhow::Result<()> {
    let format = OutputFormat::from_json_flag(json_output);
    let output = federation::handle_command(action).await;
    utils::print_and_exit(output, format);
}

pub async fn handle_blobz(action: BlobzAction, json_output: bool) -> anyhow::Result<()> {
    let format = OutputFormat::from_json_flag(json_output);
    let output = blobz::handle_command(action).await;
    utils::print_and_exit(output, format);
}

pub async fn handle_migrate_to_reliquary(json_output: bool) -> anyhow::Result<()> {
    let format = OutputFormat::from_json_flag(json_output);
    let output = migrate_to_reliquary::handle_command().await;
    utils::print_and_exit(output, format);
}

pub async fn handle_migrate_to_haruspex(json_output: bool) -> anyhow::Result<()> {
    let format = OutputFormat::from_json_flag(json_output);
    let output = migrate_to_haruspex::handle_command().await;
    utils::print_and_exit(output, format);
}

pub async fn handle_backup(
    action: BackupAction,
    config_path: Option<PathBuf>,
    json_output: bool,
) -> anyhow::Result<()> {
    let format = OutputFormat::from_json_flag(json_output);
    let output = backup::handle_command(action, config_path).await;
    utils::print_and_exit(output, format);
}

pub async fn handle_backup_account_cutover(
    config: &std::path::Path,
    json_output: bool,
) -> anyhow::Result<()> {
    let output = match grimoire::cutover::haruspex::backup_account_cutover(config).await {
        Ok(report) => utils::CommandOutput::success(
            "account cutover databases backed up; no data was migrated",
            report,
        ),
        Err(error) => utils::CommandOutput::failure(
            format!("account cutover backup failed: {error:#}"),
            vec![],
            (),
        ),
    };
    utils::print_and_exit(output, OutputFormat::from_json_flag(json_output));
}

pub async fn handle_restore_account_cutover(
    config: &std::path::Path,
    action: grimoire::cutover::haruspex::AccountRestoreAction,
    json_output: bool,
) -> anyhow::Result<()> {
    let output = match grimoire::cutover::haruspex::restore_account_cutover(config, action).await {
        Ok(report) => {
            let message = if report.rolled_back {
                "account databases returned to the safety backup"
            } else if report.source_has_checksums {
                "account databases restored; the previous databases were saved in the safety backup"
            } else {
                "account databases restored; this older backup has no original checksums; the previous databases were saved in the safety backup"
            };
            utils::CommandOutput::success(message, report)
        }
        Err(error) => utils::CommandOutput::failure(
            format!("account backup restore failed: {error:#}"),
            vec![],
            (),
        ),
    };
    utils::print_and_exit(output, OutputFormat::from_json_flag(json_output));
}

pub async fn handle_audit_account_references(json_output: bool) -> anyhow::Result<()> {
    let output = match grimoire::cutover::haruspex::audit_account_references().await {
        Ok(report) => {
            let unresolved: i64 = report
                .references
                .iter()
                .filter(|reference| {
                    reference.kind == grimoire::cutover::haruspex::ReferenceKind::AccountOnly
                })
                .map(|reference| reference.unmatched + reference.account_without_identity)
                .sum();
            let mixed: i64 = report
                .references
                .iter()
                .filter(|reference| {
                    reference.kind == grimoire::cutover::haruspex::ReferenceKind::Mixed
                })
                .map(|reference| reference.unmatched)
                .sum();
            let summary = format!(
                "audited {} accounts; {} missing identities, {} non-derived mappings, {} unresolved account-only references, {} unmatched mixed-field references",
                report.accounts, report.accounts_without_identity, report.non_derived_mappings, unresolved, mixed
            );
            utils::CommandOutput::success(summary, report)
        }
        Err(error) => {
            let message = format!("account reference audit failed: {error}");
            utils::CommandOutput::failure(message, vec![error.into()], ())
        }
    };
    utils::print_and_exit(output, OutputFormat::from_json_flag(json_output));
}

pub async fn handle_backfill_instance_grants(json_output: bool) -> anyhow::Result<()> {
    let format = OutputFormat::from_json_flag(json_output);
    let output = backfill_instance_grants::handle_command().await;
    utils::print_and_exit(output, format);
}

pub async fn handle_sync(action: SyncAction, json_output: bool) -> anyhow::Result<()> {
    let format = OutputFormat::from_json_flag(json_output);
    let output = sync::handle_command(action).await;
    utils::print_and_exit(output, format);
}

pub async fn handle_radio(action: RadioAction, json_output: bool) -> anyhow::Result<()> {
    let format = OutputFormat::from_json_flag(json_output);
    let output = radio::handle_command(action).await;
    utils::print_and_exit(output, format);
}

pub async fn handle_rathole_remote(
    action: RatholeRemoteAction,
    json_output: bool,
) -> anyhow::Result<()> {
    let format = OutputFormat::from_json_flag(json_output);
    let output = rathole_remote::handle_command(action);
    utils::print_and_exit(output, format);
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::CommandFactory;

    #[test]
    fn test_cli_parsing() {
        // Verify the CLI structure is valid
        Cli::command().debug_assert();
    }
}
