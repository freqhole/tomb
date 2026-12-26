//! backup commands: databases, config and the node identity key.

use std::path::PathBuf;

use clap::Subcommand;
use grimoire::backup::{
    create_backup, list_backups, load_config, restore_backup, BackupKind, BackupOptions,
    RestoreOptions,
};

use crate::plumbing::utils::CommandOutput;

#[derive(Subcommand)]
pub enum BackupAction {
    /// back up the databases, the config file and the node identity key.
    /// media files are not included.
    Create {
        /// also include grimoire-blobdata.db, which can be large
        #[arg(long)]
        include_blob_data: bool,
    },

    /// list backups, newest first
    List,

    /// restore a backup over the current files. run with --dry-run first.
    /// stop every freqhole app before a real restore.
    Restore {
        /// backup directory to restore
        backup: PathBuf,
        /// show what would be restored and change nothing
        #[arg(long)]
        dry_run: bool,
        /// acknowledge that current databases will be replaced
        #[arg(long)]
        confirm_overwrite: bool,
        /// also restore the config file
        #[arg(long)]
        restore_config: bool,
    },
}

pub async fn handle_command(
    action: BackupAction,
    config_path: Option<PathBuf>,
) -> CommandOutput<serde_json::Value> {
    let config = match grimoire::config::find_config(config_path)
        .map_err(|e| e.to_string())
        .and_then(|path| load_config(&path).map_err(|e| e.to_string()))
    {
        Ok(config) => config,
        Err(error) => return CommandOutput::failure(error, vec![], ()),
    };
    match action {
        BackupAction::Create { include_blob_data } => {
            let options = BackupOptions {
                kind: BackupKind::Manual,
                include_blob_data,
            };
            match create_backup(&config, options).await {
                Ok(summary) => CommandOutput::success(
                    format!("backup written to {}", summary.directory.display()),
                    summary,
                ),
                Err(error) => CommandOutput::failure(error.to_string(), vec![], ()),
            }
        }
        BackupAction::List => {
            let backups = list_backups(&config);
            CommandOutput::success(format!("{} backup(s)", backups.len()), backups)
        }
        BackupAction::Restore {
            backup,
            dry_run,
            confirm_overwrite,
            restore_config,
        } => {
            let options = RestoreOptions {
                dry_run,
                confirm_overwrite,
                restore_config,
            };
            match restore_backup(&config, &backup, options).await {
                Ok(plan) => {
                    let message = if plan.dry_run {
                        format!("dry run: {} file(s) would be restored", plan.actions.len())
                    } else {
                        format!("restored {} file(s)", plan.actions.len())
                    };
                    CommandOutput::success(message, plan)
                }
                Err(error) => CommandOutput::failure(error.to_string(), vec![], ()),
            }
        }
    }
}
