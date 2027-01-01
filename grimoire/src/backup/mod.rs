//! backups of the app's small, critical files: the sqlite databases, the
//! config file and the node identity key.
//!
//! a backup is a directory under `<backup dir>/<kind>/` holding a copy of each
//! file plus a `manifest.json` that records what each copy is, its blake3 hash
//! and, for databases, how far its migrations had run. databases are copied
//! with the sqlite online backup api, so a running app does not have to stop.
//!
//! media files and blob storage are deliberately not included. the big
//! `grimoire-blobdata.db` is opt-in.
//!
//! restore rules, which make backups safe across upgrades: migrations only
//! move forward, so a backup written by an older build restores fine into a
//! newer one (it just migrates again). a backup written by a newer build than
//! the running binary is refused.

mod restore;
mod retention;
pub(crate) mod snapshot;

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use sqlx::migrate::Migrator;

use crate::config::GrimoireConfig;
use crate::error::{GrimoireError, GrimoireResult};
use crate::migration_state::{migration_state, MIGRATOR};

pub use restore::{restore_backup, RestoreAction, RestoreOptions, RestorePlan};
pub use retention::prune_pre_migration_backups;

const MANIFEST_NAME: &str = "manifest.json";
const FORMAT_VERSION: u8 = 1;

/// why a backup was taken. each kind lives in its own directory so retention
/// only ever touches automatic backups.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum BackupKind {
    /// taken automatically before adopting existing setup data.
    PreSetup,
    /// taken automatically before pending migrations are applied.
    PreMigration,
    /// taken on request; never pruned automatically.
    Manual,
    /// taken automatically before a restore overwrites the current files.
    PreRestore,
}

impl BackupKind {
    pub(crate) fn directory_name(self) -> &'static str {
        match self {
            BackupKind::PreSetup => "pre-setup",
            BackupKind::PreMigration => "pre-migration",
            BackupKind::Manual => "manual",
            BackupKind::PreRestore => "pre-restore",
        }
    }
}

/// what a backed-up file is. this decides where a restore puts it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum BackupRole {
    Grimoire,
    Haruspex,
    Reliquary,
    BlobData,
    Config,
    IrohIdentity,
}

impl BackupRole {
    fn file_name(self) -> &'static str {
        match self {
            BackupRole::Grimoire => "grimoire.db",
            BackupRole::Haruspex => "haruspex.db",
            BackupRole::Reliquary => "reliquary.db",
            BackupRole::BlobData => "blob-data.db",
            BackupRole::Config => "config.toml",
            BackupRole::IrohIdentity => "iroh-identity.key",
        }
    }

    fn is_database(self) -> bool {
        !matches!(self, BackupRole::Config | BackupRole::IrohIdentity)
    }

    /// the migrations a database of this role is expected to have applied.
    fn migrator(self) -> Option<&'static Migrator> {
        match self {
            BackupRole::Grimoire => Some(&MIGRATOR),
            BackupRole::Haruspex => Some(&haruspex::sqlite::MIGRATOR),
            BackupRole::Reliquary => Some(&reliquary::db::MIGRATOR),
            _ => None,
        }
    }

    /// where this role's file lives in the running app's configuration.
    pub(crate) fn live_path(self, config: &GrimoireConfig) -> Option<PathBuf> {
        match self {
            BackupRole::Grimoire => Some(config.database_path()),
            BackupRole::Haruspex => {
                Some(config.data_dir.join(haruspex::sqlite::DEFAULT_DB_FILENAME))
            }
            BackupRole::Reliquary => Some(config.reliquary_db_path()),
            BackupRole::BlobData => Some(config.blob_data_path()),
            BackupRole::Config => config.loaded_from.clone(),
            BackupRole::IrohIdentity => Some(config.data_dir.join("iroh-identity.key")),
        }
    }
}

const ALL_ROLES: [BackupRole; 6] = [
    BackupRole::Grimoire,
    BackupRole::Haruspex,
    BackupRole::Reliquary,
    BackupRole::BlobData,
    BackupRole::Config,
    BackupRole::IrohIdentity,
];

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BackupEntry {
    pub role: BackupRole,
    /// file name inside the backup directory.
    pub name: String,
    /// where the file lived when it was backed up.
    pub source: PathBuf,
    pub blake3: String,
    pub bytes: u64,
    /// highest applied migration, for databases that have a migrator.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub migration_version: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BackupManifest {
    pub format_version: u8,
    pub app_version: String,
    /// unix seconds.
    pub created_at: i64,
    pub kind: BackupKind,
    pub entries: Vec<BackupEntry>,
    /// plain-language list of what this backup does not contain.
    pub not_included: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct BackupSummary {
    pub directory: PathBuf,
    pub manifest: BackupManifest,
}

#[derive(Debug, Clone, Copy)]
pub struct BackupOptions {
    pub kind: BackupKind,
    /// include `grimoire-blobdata.db`, which can be large.
    pub include_blob_data: bool,
}

/// read the config for backup commands without initializing the app. unlike
/// `init_config` this takes no shared data lease, so a restore (which needs
/// the exclusive lock) can run from the same process.
pub fn load_config(path: &Path) -> GrimoireResult<GrimoireConfig> {
    let path = fs::canonicalize(path).map_err(|e| backup_failed(e.into()))?;
    let mut config = crate::config::read_config_from_file(&path)?;
    config.loaded_from = Some(path);
    Ok(config)
}

fn backup_failed(error: anyhow::Error) -> GrimoireError {
    GrimoireError::BackupFailed {
        message: format!("{error:#}"),
    }
}

/// back up the app's existing databases, config and identity key.
/// at least one supported file must exist, except for pre-setup backups where
/// the detected data may consist only of excluded blob storage or backups.
pub async fn create_backup(
    config: &GrimoireConfig,
    options: BackupOptions,
) -> GrimoireResult<BackupSummary> {
    create_backup_inner(config, options)
        .await
        .map_err(backup_failed)
}

async fn create_backup_inner(
    config: &GrimoireConfig,
    options: BackupOptions,
) -> Result<BackupSummary> {
    let kind_dir = config.backup_dir().join(options.kind.directory_name());
    create_private_directories(&kind_dir)?;
    // the directory is reserved with an exclusive create, so a backup can never
    // land in (or over) one that already exists.
    let directory = reserve_directory(&kind_dir)?;
    // the manifest is written last; a directory without one is not a backup.
    let manifest = match write_backup(config, options, &directory).await {
        Ok(manifest) => manifest,
        Err(error) => {
            // only ever remove the directory this call just created
            let _ = fs::remove_dir_all(&directory);
            return Err(error);
        }
    };
    snapshot::sync_directory(&kind_dir)?;
    Ok(BackupSummary {
        directory,
        manifest,
    })
}

async fn write_backup(
    config: &GrimoireConfig,
    options: BackupOptions,
    directory: &Path,
) -> Result<BackupManifest> {
    let mut entries = Vec::new();
    let mut not_included = vec![
        "media files and blob storage (freqhole-blobz, blob-files, renditions, fetched files)"
            .to_string(),
    ];
    for role in ALL_ROLES {
        let Some(source) = role.live_path(config) else {
            continue;
        };
        if role == BackupRole::BlobData && !options.include_blob_data {
            if source.exists() {
                not_included.push(format!(
                    "{} (large, opt in with include_blob_data)",
                    source.display()
                ));
            }
            continue;
        }
        if !source.is_file() {
            continue;
        }
        let destination = directory.join(role.file_name());
        if role.is_database() {
            snapshot::copy_database(&source, &destination, true)
                .await
                .with_context(|| format!("failed to back up {}", source.display()))?;
        } else {
            let mut from = fs::File::open(&source)
                .with_context(|| format!("failed to back up {}", source.display()))?;
            let mut to = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&destination)?;
            std::io::copy(&mut from, &mut to)
                .with_context(|| format!("failed to back up {}", source.display()))?;
            to.sync_all()?;
        }
        restrict_to_owner(&destination)?;
        let migration_version = match role.migrator() {
            Some(migrator) => {
                let mut connection = snapshot::connect_backup(&destination).await?;
                let state = migration_state(&mut connection, migrator)
                    .await
                    .map_err(|e| anyhow::anyhow!("{e}"))?;
                state.applied
            }
            None => None,
        };
        entries.push(BackupEntry {
            role,
            name: role.file_name().to_string(),
            source,
            blake3: hash_file(&destination)?,
            bytes: fs::metadata(&destination)?.len(),
            migration_version,
        });
    }
    if entries.is_empty() && options.kind != BackupKind::PreSetup {
        bail!("there are no supported files to back up");
    }
    if entries.is_empty() {
        not_included.push("no supported files were present to back up".to_string());
    }
    let manifest = BackupManifest {
        format_version: FORMAT_VERSION,
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        created_at: time::OffsetDateTime::now_utc().unix_timestamp(),
        kind: options.kind,
        entries,
        not_included,
    };
    let manifest_path = directory.join(MANIFEST_NAME);
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&manifest_path)?;
    file.write_all(&serde_json::to_vec_pretty(&manifest)?)?;
    file.sync_all()?;
    restrict_to_owner(&manifest_path)?;
    snapshot::sync_directory(directory)?;
    Ok(manifest)
}

/// take a pre-migration backup when upgrading an existing library.
///
/// returns `None` when nothing needs protecting (fresh install, everything
/// already migrated) or automatic backups are turned off. a failure is
/// returned as an error: starting the upgrade without its safety copy would
/// defeat the point, and `[backup] keep_pre_migration = 0` opts out.
pub async fn backup_before_migration(
    config: &GrimoireConfig,
) -> GrimoireResult<Option<BackupSummary>> {
    let keep = config.backup.keep_pre_migration;
    if keep == 0 {
        return Ok(None);
    }
    if !needs_pre_migration_backup(config).await? {
        return Ok(None);
    }
    let summary = create_backup(
        config,
        BackupOptions {
            kind: BackupKind::PreMigration,
            include_blob_data: false,
        },
    )
    .await
    .map_err(|error| GrimoireError::BackupFailed {
        message: format!(
            "{error}. set `keep_pre_migration = 0` under [backup] in the config to skip \
             automatic backups"
        ),
    })?;
    tracing::info!(
        directory = %summary.directory.display(),
        "backed up databases before migrating"
    );
    if let Err(error) = prune_pre_migration_backups(config) {
        tracing::warn!(error = %error, "failed to prune old pre-migration backups");
    }
    Ok(Some(summary))
}

async fn needs_pre_migration_backup(config: &GrimoireConfig) -> GrimoireResult<bool> {
    let mut existing = false;
    let mut pending = false;
    for role in [
        BackupRole::Grimoire,
        BackupRole::Haruspex,
        BackupRole::Reliquary,
    ] {
        let (Some(path), Some(migrator)) = (role.live_path(config), role.migrator()) else {
            continue;
        };
        if !path.is_file() {
            continue;
        }
        let mut connection = snapshot::connect(&path, true)
            .await
            .map_err(backup_failed)?;
        let state = migration_state(&mut connection, migrator).await?;
        // a database from a newer build fails the migration step with its own
        // message; copying it first would only hide that.
        if state.is_newer_than_binary() {
            return Ok(false);
        }
        existing |= state.has_existing_data();
        pending |= state.is_pending();
    }
    Ok(existing && pending)
}

/// read and parse a backup's manifest.
pub fn read_manifest(directory: &Path) -> Result<BackupManifest> {
    let bytes = fs::read(directory.join(MANIFEST_NAME))
        .with_context(|| format!("{} has no readable manifest", directory.display()))?;
    let manifest: BackupManifest = serde_json::from_slice(&bytes)
        .with_context(|| format!("{} has an invalid manifest", directory.display()))?;
    if manifest.format_version > FORMAT_VERSION {
        bail!(
            "backup format {} is newer than this build understands",
            manifest.format_version
        );
    }
    Ok(manifest)
}

/// every complete backup under the configured backup directory, newest first.
pub fn list_backups(config: &GrimoireConfig) -> Vec<BackupSummary> {
    let mut found = Vec::new();
    for kind in [
        BackupKind::PreSetup,
        BackupKind::PreMigration,
        BackupKind::Manual,
        BackupKind::PreRestore,
    ] {
        let Ok(read) = fs::read_dir(config.backup_dir().join(kind.directory_name())) else {
            continue;
        };
        for entry in read.flatten() {
            let path = entry.path();
            if let Ok(manifest) = read_manifest(&path) {
                found.push(BackupSummary {
                    directory: path,
                    manifest,
                });
            }
        }
    }
    found.sort_by_key(|summary| std::cmp::Reverse(summary.manifest.created_at));
    found
}

pub(crate) fn hash_file(path: &Path) -> Result<String> {
    let mut file = fs::File::open(path)?;
    let mut hasher = blake3::Hasher::new();
    std::io::copy(&mut file, &mut hasher)?;
    Ok(hasher.finalize().to_hex().to_string())
}

fn create_private_directories(path: &Path) -> Result<()> {
    fs::create_dir_all(path)?;
    restrict_directory(path)
}

fn restrict_directory(path: &Path) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    }
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

// backups hold credentials, so only the owner may read them.
fn restrict_to_owner(path: &Path) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    }
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

// timestamped so names sort oldest to newest. create_dir fails if the name is
// taken, so a counter keeps backups in the same second apart without ever
// reusing a directory.
fn reserve_directory(kind_dir: &Path) -> Result<PathBuf> {
    let now = time::OffsetDateTime::now_utc();
    let stamp = format!(
        "{:04}{:02}{:02}-{:02}{:02}{:02}",
        now.year(),
        u8::from(now.month()),
        now.day(),
        now.hour(),
        now.minute(),
        now.second()
    );
    let version = env!("CARGO_PKG_VERSION");
    for attempt in 0..1000 {
        let name = if attempt == 0 {
            format!("{stamp}-v{version}")
        } else {
            format!("{stamp}-v{version}-{attempt}")
        };
        let candidate = kind_dir.join(name);
        match fs::create_dir(&candidate) {
            Ok(()) => {
                restrict_directory(&candidate)?;
                return Ok(candidate);
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error.into()),
        }
    }
    bail!(
        "could not choose a backup directory name in {}",
        kind_dir.display()
    )
}

/// whether a directory name looks like one this module created.
pub(crate) fn is_backup_directory_name(name: &str) -> bool {
    let mut parts = name.splitn(3, '-');
    let (Some(date), Some(time), Some(rest)) = (parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    date.len() == 8
        && time.len() == 6
        && date.bytes().chain(time.bytes()).all(|b| b.is_ascii_digit())
        && rest.starts_with('v')
}

#[cfg(test)]
mod tests;
