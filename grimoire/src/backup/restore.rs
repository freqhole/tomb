//! restoring a backup over the current files, with a dry run.

use std::fs;
use std::path::{Path, PathBuf};

use serde::Serialize;

use super::{
    create_backup, hash_file, read_manifest, BackupKind, BackupOptions, BackupRole, BackupSummary,
};
use crate::config::GrimoireConfig;
use crate::error::{GrimoireError, GrimoireResult};

#[derive(Debug, Clone, Copy, Default)]
pub struct RestoreOptions {
    /// only report what would happen; change nothing and take no lock.
    pub dry_run: bool,
    /// required for a real restore, which overwrites the current files.
    pub confirm_overwrite: bool,
    /// also restore the config file. off by default because it can change
    /// paths and settings of the install being restored into.
    pub restore_config: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct RestoreAction {
    pub role: BackupRole,
    pub from: PathBuf,
    pub to: PathBuf,
    pub bytes: u64,
    /// a file already exists at the destination and would be replaced.
    pub overwrites_existing: bool,
    pub migration_version: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct RestorePlan {
    pub backup: PathBuf,
    pub app_version: String,
    pub created_at: i64,
    pub dry_run: bool,
    pub actions: Vec<RestoreAction>,
    pub warnings: Vec<String>,
    /// the backup of the files that were replaced; `None` on a dry run.
    pub safety_backup: Option<BackupSummary>,
}

fn refused(message: impl Into<String>) -> GrimoireError {
    GrimoireError::RestoreRefused {
        message: message.into(),
    }
}

/// restore `directory` over the files of the install described by `config`.
///
/// refuses when a database in the backup was migrated by a newer build than
/// this one, or when any file does not match its recorded hash. a real
/// restore needs every app stopped (it takes the exclusive data lock) and
/// first saves the current files as a `pre-restore` backup.
pub async fn restore_backup(
    config: &GrimoireConfig,
    directory: &Path,
    options: RestoreOptions,
) -> GrimoireResult<RestorePlan> {
    let manifest = read_manifest(directory).map_err(|e| refused(format!("{e:#}")))?;
    let mut actions = Vec::new();
    let mut warnings = Vec::new();
    for entry in &manifest.entries {
        let from = directory.join(&entry.name);
        let hash = hash_file(&from).map_err(|e| refused(format!("{}: {e:#}", entry.name)))?;
        if hash != entry.blake3 {
            return Err(refused(format!(
                "{} does not match its recorded hash; the backup is damaged",
                entry.name
            )));
        }
        if let (Some(version), Some(migrator)) = (entry.migration_version, entry.role.migrator()) {
            let known = migrator
                .iter()
                .map(|migration| migration.version)
                .max()
                .unwrap_or(0);
            if version > known {
                return Err(refused(format!(
                    "{} was migrated to version {version} by a newer freqhole (this build knows \
                     {known}); upgrade freqhole before restoring it",
                    entry.name
                )));
            }
            if version < known {
                warnings.push(format!(
                    "{} is at migration {version}; it will be upgraded to {known} the next time \
                     freqhole starts",
                    entry.name
                ));
            }
        }
        if entry.role == BackupRole::Config && !options.restore_config {
            continue;
        }
        let Some(to) = entry.role.live_path(config) else {
            warnings.push(format!("{} has no destination here; skipped", entry.name));
            continue;
        };
        actions.push(RestoreAction {
            role: entry.role,
            from,
            overwrites_existing: to.exists(),
            to,
            bytes: entry.bytes,
            migration_version: entry.migration_version,
        });
    }
    if actions.is_empty() {
        return Err(refused("the backup has no files selected for restoration"));
    }
    if !manifest
        .entries
        .iter()
        .any(|e| e.role == BackupRole::Grimoire)
    {
        warnings.push("this is a partial backup with no main database".to_string());
    }
    if manifest
        .entries
        .iter()
        .any(|e| e.role == BackupRole::Config)
        && !options.restore_config
    {
        warnings.push("the config file was not restored (use restore_config)".to_string());
    }
    for note in &manifest.not_included {
        warnings.push(format!("not part of this backup: {note}"));
    }

    let mut plan = RestorePlan {
        backup: directory.to_path_buf(),
        app_version: manifest.app_version.clone(),
        created_at: manifest.created_at,
        dry_run: options.dry_run,
        actions,
        warnings,
        safety_backup: None,
    };
    if options.dry_run {
        return Ok(plan);
    }
    if !options.confirm_overwrite {
        return Err(refused(
            "restoring replaces current files; confirm the overwrite, or run a dry run first",
        ));
    }
    let config_path = config
        .loaded_from
        .as_deref()
        .ok_or_else(|| refused("the config file location is unknown"))?;
    // exclusive lock: fails while any freqhole app has the data open.
    let _lease = crate::storage_migration::lock_offline_data(config_path)
        .map_err(|e| refused(format!("stop every freqhole app first: {e:#}")))?;

    let restores_blob_data = plan.actions.iter().any(|a| a.role == BackupRole::BlobData);
    if plan.actions.iter().any(|action| action.overwrites_existing) {
        plan.safety_backup = Some(
            create_backup(
                config,
                BackupOptions {
                    kind: BackupKind::PreRestore,
                    include_blob_data: restores_blob_data,
                },
            )
            .await?,
        );
    }
    for action in &plan.actions {
        replace_file(&action.from, &action.to).map_err(|e| GrimoireError::BackupFailed {
            message: format!("failed to restore {}: {e:#}", action.to.display()),
        })?;
    }
    Ok(plan)
}

// copy next to the destination, drop the old database's sidecar files (a stale
// -wal would be replayed onto the restored file), then swap into place.
fn replace_file(from: &Path, to: &Path) -> anyhow::Result<()> {
    if let Some(parent) = to.parent() {
        fs::create_dir_all(parent)?;
    }
    let mut temporary = to.as_os_str().to_os_string();
    temporary.push(".restore-tmp");
    let temporary = PathBuf::from(temporary);
    fs::copy(from, &temporary)?;
    for suffix in ["-wal", "-shm", "-journal"] {
        let mut sidecar = to.as_os_str().to_os_string();
        sidecar.push(suffix);
        match fs::remove_file(PathBuf::from(sidecar)) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
    }
    fs::rename(&temporary, to)?;
    Ok(())
}
