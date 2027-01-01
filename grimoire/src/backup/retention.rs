//! retention for automatic backups.

use std::fs;
use std::time::{Duration, SystemTime};

use anyhow::Result;

use super::{is_backup_directory_name, read_manifest, BackupKind};
use crate::config::GrimoireConfig;

// a backup directory without a manifest this old was abandoned by a crash.
const STALE_INCOMPLETE: Duration = Duration::from_secs(24 * 60 * 60);

/// delete the oldest pre-migration backups beyond `[backup] keep_pre_migration`
/// and any abandoned unfinished ones. returns how many backups were removed.
///
/// `-1` keeps everything and `0` turns automatic backups off; neither deletes
/// anything, so lowering the setting never destroys a backup by surprise. only
/// complete backups beyond the limit are removed, plus this module's own
/// incomplete directories once they are a day old.
pub fn prune_pre_migration_backups(config: &GrimoireConfig) -> Result<usize> {
    let keep = config.backup.keep_pre_migration;
    let directory = config
        .backup_dir()
        .join(BackupKind::PreMigration.directory_name());
    let Ok(read) = fs::read_dir(&directory) else {
        return Ok(0);
    };
    let mut complete = Vec::new();
    for entry in read.flatten() {
        let path = entry.path();
        let Ok(manifest) = read_manifest(&path) else {
            // no valid manifest: not a backup. clear it away only when it is
            // one of ours and old enough that no running process is writing it.
            let ours = path
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(is_backup_directory_name);
            let stale = entry
                .metadata()
                .and_then(|m| m.modified())
                .ok()
                .and_then(|modified| SystemTime::now().duration_since(modified).ok())
                .is_some_and(|age| age > STALE_INCOMPLETE);
            if ours && stale {
                let _ = fs::remove_dir_all(&path);
            }
            continue;
        };
        complete.push((manifest.created_at, path));
    }
    if keep <= 0 {
        return Ok(0);
    }
    // newest first; the name breaks ties between backups in the same second.
    complete.sort_by(|a, b| b.cmp(a));
    let mut removed = 0;
    for (_, path) in complete.into_iter().skip(keep as usize) {
        fs::remove_dir_all(&path)?;
        removed += 1;
    }
    Ok(removed)
}
