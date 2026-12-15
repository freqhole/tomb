//! offline, resumable restoration of account-cutover backups.

use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use sqlx::Connection;

use super::backup::{self, AccountCutoverBackup};
use crate::storage_migration::OfflineDataLease;

const JOURNAL: &str = ".account-cutover-restore.json";

#[derive(Debug, Serialize, Deserialize)]
struct RestoreJournal {
    version: u8,
    backup_directory: PathBuf,
    grimoire_path: PathBuf,
    haruspex_path: PathBuf,
    grimoire_hash: String,
    haruspex_hash: Option<String>,
    backup_has_checksums: bool,
    safety_backup: AccountCutoverBackup,
    safety_grimoire_hash: String,
    safety_haruspex_hash: Option<String>,
    rolling_back: bool,
}

impl RestoreJournal {
    fn source(&self) -> (&Path, &str, Option<&str>) {
        if self.rolling_back {
            (
                &self.safety_backup.directory,
                &self.safety_grimoire_hash,
                self.safety_haruspex_hash.as_deref(),
            )
        } else {
            (
                &self.backup_directory,
                &self.grimoire_hash,
                self.haruspex_hash.as_deref(),
            )
        }
    }
}

#[derive(Debug, Serialize)]
pub struct AccountCutoverRestore {
    pub backup_directory: PathBuf,
    pub safety_backup: AccountCutoverBackup,
    pub rolled_back: bool,
    pub source_has_checksums: bool,
}

pub enum AccountRestoreAction {
    Restore(PathBuf),
    Resume,
    Rollback,
}

pub(crate) fn ensure_no_pending(data_dir: &Path) -> Result<()> {
    let path = data_dir.join(JOURNAL);
    match fs::symlink_metadata(&path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.into()),
        Ok(_) => bail!(
            "an account backup restore is incomplete; close all apps and resume it with \
             rathole --config <path> restore-account-cutover --resume --confirm-overwrite \
             or use --rollback --confirm-overwrite (journal: {})",
            path.display()
        ),
    }
}

fn absent(path: &Path) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(false),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(true),
        Err(error) => Err(error.into()),
    }
}

fn aliases(source: &Path, destination: &Path) -> Result<bool> {
    if source == destination {
        return Ok(true);
    }
    if absent(destination)? {
        return Ok(false);
    }
    Ok(same_file::is_same_file(source, destination)?)
}

fn destinations_alias(first: &Path, second: &Path) -> Result<bool> {
    if first == second {
        return Ok(true);
    }
    if absent(first)? || absent(second)? {
        return Ok(false);
    }
    Ok(same_file::is_same_file(first, second)?)
}

fn resolved_path(path: &Path) -> Result<PathBuf> {
    match fs::canonicalize(path) {
        Ok(path) => Ok(path),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            if !absent(path)? {
                bail!("database path is a dangling symlink: {}", path.display());
            }
            Ok(
                fs::canonicalize(path.parent().context("database path has no parent")?)?
                    .join(path.file_name().context("database path has no filename")?),
            )
        }
        Err(error) => Err(error.into()),
    }
}

async fn verify_backup(path: &Path) -> Result<String> {
    let hash = backup::hash_backup(path)?;
    let mut db = backup::connect_backup(path).await?;
    let results: Vec<String> = sqlx::query_scalar("PRAGMA integrity_check")
        .fetch_all(&mut db)
        .await?;
    db.close().await?;
    if results.as_slice() != ["ok"] {
        bail!(
            "backup integrity check failed for {}: {results:?}",
            path.display()
        );
    }
    if backup::hash_backup(path)? != hash {
        bail!(
            "backup changed while it was being verified: {}",
            path.display()
        );
    }
    Ok(hash)
}

async fn prepare_restore(lease: &OfflineDataLease, directory: &Path) -> Result<RestoreJournal> {
    let data_dir = fs::canonicalize(&lease.config().data_dir)?;
    ensure_no_pending(&data_dir)?;
    let directory = fs::canonicalize(directory)?;
    let manifest: AccountCutoverBackup =
        serde_json::from_slice(&fs::read(directory.join("backup.json"))?)
            .context("failed to read account backup manifest")?;
    if !matches!(manifest.format_version, 1 | 2) {
        bail!("unsupported account backup format");
    }
    let grimoire_path = resolved_path(&lease.config().database_path())?;
    let haruspex_path = resolved_path(&data_dir.join(haruspex::sqlite::DEFAULT_DB_FILENAME))?;
    if manifest.source_grimoire != grimoire_path || manifest.source_haruspex != haruspex_path {
        bail!("backup was created for different database paths");
    }
    if destinations_alias(&grimoire_path, &haruspex_path)? {
        bail!("main and identity database paths resolve to the same file");
    }

    let grimoire_backup = directory.join("grimoire.db");
    let haruspex_backup = directory.join(haruspex::sqlite::DEFAULT_DB_FILENAME);
    let source_main = resolved_path(&grimoire_backup)?;
    let source_identity = resolved_path(&haruspex_backup)?;
    if aliases(&source_main, &grimoire_path)?
        || aliases(&source_main, &haruspex_path)?
        || (manifest.haruspex.is_some()
            && (aliases(&source_identity, &grimoire_path)?
                || aliases(&source_identity, &haruspex_path)?))
    {
        bail!("backup and destination must be different files");
    }
    let grimoire_hash = verify_backup(&grimoire_backup).await?;
    let haruspex_hash = if manifest.haruspex.is_some() {
        if aliases(&source_main, &source_identity)? {
            bail!("the main and identity backups are the same file");
        }
        Some(verify_backup(&haruspex_backup).await?)
    } else {
        if !absent(&haruspex_backup)? {
            bail!("backup manifest says the identity database was absent, but a file exists");
        }
        None
    };
    if manifest.format_version == 2
        && (manifest.grimoire_blake3.as_deref() != Some(grimoire_hash.as_str())
            || manifest.haruspex_blake3 != haruspex_hash)
    {
        bail!("account backup does not match its manifest");
    }

    // preserve the current databases before any restore writes, even when
    // the legacy account table has already been removed.
    let safety_backup = backup::backup_current_with_lease(lease, false).await?;
    let safety_grimoire_hash = verify_backup(&safety_backup.grimoire).await?;
    let safety_haruspex_hash = match &safety_backup.haruspex {
        Some(path) => Some(verify_backup(path).await?),
        None => None,
    };
    let journal = RestoreJournal {
        version: 1,
        backup_directory: directory,
        grimoire_path,
        haruspex_path,
        grimoire_hash,
        haruspex_hash,
        backup_has_checksums: manifest.format_version == 2,
        safety_backup,
        safety_grimoire_hash,
        safety_haruspex_hash,
        rolling_back: false,
    };
    crate::storage_migration::write_atomic(
        &data_dir.join(JOURNAL),
        &serde_json::to_vec_pretty(&journal)?,
        false,
    )?;
    Ok(journal)
}

async fn restore_file(source: &Path, destination: &Path, expected_hash: &str) -> Result<()> {
    if backup::hash_backup(source)? != expected_hash {
        bail!(
            "backup changed since the restore started: {}",
            source.display()
        );
    }
    if !destination.try_exists()? {
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        options.open(destination)?;
        backup::sync_directory(
            destination
                .parent()
                .context("database path has no parent")?,
        )?;
    }
    backup::copy_database(source, destination, false).await?;
    if backup::hash_backup(source)? != expected_hash {
        bail!("backup changed during restore: {}", source.display());
    }
    Ok(())
}

async fn remove_identity_database(path: &Path) -> Result<()> {
    if path.try_exists()? {
        let mut db = backup::connect(path, false).await?;
        let (busy, _, _): (i64, i64, i64) = sqlx::query_as("PRAGMA wal_checkpoint(TRUNCATE)")
            .fetch_one(&mut db)
            .await?;
        if busy != 0 {
            bail!("identity database is in use: {}", path.display());
        }
        let mode: String = sqlx::query_scalar("PRAGMA journal_mode = DELETE")
            .fetch_one(&mut db)
            .await?;
        if !mode.eq_ignore_ascii_case("delete") {
            bail!(
                "could not close the identity database WAL: {}",
                path.display()
            );
        }
        db.close().await?;
        ensure_no_rollback_journal(path)?;
        backup::remove_empty_sidecars(path)?;
        fs::remove_file(path)?;
    } else {
        ensure_no_rollback_journal(path)?;
        backup::remove_empty_sidecars(path)?;
    }
    backup::sync_directory(path.parent().context("database path has no parent")?)
}

fn ensure_no_rollback_journal(path: &Path) -> Result<()> {
    let mut journal = path.as_os_str().to_os_string();
    journal.push("-journal");
    let journal = PathBuf::from(journal);
    if !absent(&journal)? {
        bail!(
            "identity database has a SQLite journal: {}",
            journal.display()
        );
    }
    Ok(())
}

fn verify_restore_sources(lease: &OfflineDataLease, journal: &RestoreJournal) -> Result<()> {
    let data_dir = fs::canonicalize(&lease.config().data_dir)?;
    if journal.version != 1
        || resolved_path(&lease.config().database_path())? != journal.grimoire_path
        || resolved_path(&data_dir.join(haruspex::sqlite::DEFAULT_DB_FILENAME))?
            != journal.haruspex_path
    {
        bail!("restore journal does not match the current database configuration");
    }
    if destinations_alias(&journal.grimoire_path, &journal.haruspex_path)? {
        bail!("main and identity database paths resolve to the same file");
    }
    verify_source_set(
        journal,
        &journal.safety_backup.directory,
        &journal.safety_grimoire_hash,
        journal.safety_haruspex_hash.as_deref(),
    )
    .context("safety backup is unavailable or changed")?;
    if !journal.rolling_back {
        verify_source_set(
            journal,
            &journal.backup_directory,
            &journal.grimoire_hash,
            journal.haruspex_hash.as_deref(),
        )?;
    }
    Ok(())
}

fn verify_source_set(
    journal: &RestoreJournal,
    directory: &Path,
    main_hash: &str,
    identity_hash: Option<&str>,
) -> Result<()> {
    let main = directory.join("grimoire.db");
    let identity = directory.join(haruspex::sqlite::DEFAULT_DB_FILENAME);
    if aliases(&main, &journal.grimoire_path)?
        || aliases(&main, &journal.haruspex_path)?
        || (identity_hash.is_some()
            && (aliases(&main, &identity)?
                || aliases(&identity, &journal.grimoire_path)?
                || aliases(&identity, &journal.haruspex_path)?))
    {
        bail!("backup and destination must be different files");
    }
    // Check both sources before writing either destination.
    if backup::hash_backup(&main)? != main_hash
        || match identity_hash {
            Some(hash) => backup::hash_backup(&identity)? != hash,
            None => !absent(&identity)?,
        }
    {
        bail!("account backup changed since the restore started");
    }
    Ok(())
}

async fn apply_restore(
    lease: &OfflineDataLease,
    journal: RestoreJournal,
) -> Result<AccountCutoverRestore> {
    verify_restore_sources(lease, &journal)?;
    let data_dir = fs::canonicalize(&lease.config().data_dir)?;
    let (directory, main_hash, identity_hash) = journal.source();
    let main = directory.join("grimoire.db");
    let identity = directory.join(haruspex::sqlite::DEFAULT_DB_FILENAME);
    restore_file(&main, &journal.grimoire_path, main_hash).await?;
    match identity_hash {
        Some(hash) => restore_file(&identity, &journal.haruspex_path, hash).await?,
        None => remove_identity_database(&journal.haruspex_path).await?,
    }
    verify_restore_sources(lease, &journal)?;
    fs::remove_file(data_dir.join(JOURNAL))?;
    backup::sync_directory(&data_dir)?;
    Ok(AccountCutoverRestore {
        backup_directory: directory.to_path_buf(),
        safety_backup: journal.safety_backup,
        rolled_back: journal.rolling_back,
        source_has_checksums: journal.rolling_back || journal.backup_has_checksums,
    })
}

/// restore a backup or resume an interrupted restore. all applications and
/// external database users must stop before calling this function.
pub async fn restore_account_cutover(
    config_path: &Path,
    action: AccountRestoreAction,
) -> Result<AccountCutoverRestore> {
    let lease = crate::storage_migration::lock_offline_data(config_path)?;
    let journal_path = fs::canonicalize(&lease.config().data_dir)?.join(JOURNAL);
    let journal = match action {
        AccountRestoreAction::Restore(directory) => prepare_restore(&lease, &directory).await?,
        AccountRestoreAction::Resume | AccountRestoreAction::Rollback => {
            let mut journal: RestoreJournal =
                serde_json::from_slice(&fs::read(&journal_path).with_context(|| {
                    format!(
                        "no pending account restore found at {}",
                        journal_path.display()
                    )
                })?)?;
            if matches!(action, AccountRestoreAction::Rollback) && !journal.rolling_back {
                journal.rolling_back = true;
                verify_restore_sources(&lease, &journal)?;
                crate::storage_migration::write_atomic(
                    &journal_path,
                    &serde_json::to_vec_pretty(&journal)?,
                    true,
                )?;
            }
            journal
        }
    };
    apply_restore(&lease, journal).await.context(
        "account restore is incomplete; close all apps and resume with \
         restore-account-cutover --resume --confirm-overwrite, or use \
         --rollback --confirm-overwrite to return to the safety backup",
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode};
    use sqlx::Executor;
    use tempfile::TempDir;

    struct Fixture {
        dir: TempDir,
        config: PathBuf,
    }

    impl Fixture {
        fn new() -> Self {
            let dir = TempDir::new().unwrap();
            let config = dir.path().join("config.toml");
            let data_dir = toml::Value::String(dir.path().to_str().unwrap().to_string());
            fs::write(
                &config,
                format!(
                    "data_dir = {data_dir}\n[database]\nfilename = \"grimoire.db\"\n\
                     [media]\nmax_fs_file_size = 100\nsupported_audio_formats = [\"mp3\"]\n\
                     [musicbrainz]\nenabled = false\n[logging]\nlevel = \"warn\"\n"
                ),
            )
            .unwrap();
            Self { dir, config }
        }

        fn path(&self, name: &str) -> PathBuf {
            self.dir.path().join(name)
        }
    }

    async fn create_database(path: &Path, table: &str, value: &str) {
        let mut db = sqlx::SqliteConnection::connect_with(
            &SqliteConnectOptions::new()
                .filename(path)
                .create_if_missing(true)
                .journal_mode(SqliteJournalMode::Wal),
        )
        .await
        .unwrap();
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "CREATE TABLE {table} (value TEXT NOT NULL)"
        )))
        .execute(&mut db)
        .await
        .unwrap();
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "INSERT INTO {table} VALUES (?)"
        )))
        .bind(value)
        .execute(&mut db)
        .await
        .unwrap();
        db.close().await.unwrap();
    }

    async fn update(path: &Path, table: &str, value: &str) {
        let mut db = backup::connect(path, false).await.unwrap();
        sqlx::query(sqlx::AssertSqlSafe(format!("UPDATE {table} SET value = ?")))
            .bind(value)
            .execute(&mut db)
            .await
            .unwrap();
        db.close().await.unwrap();
    }

    async fn value(path: &Path, table: &str) -> String {
        let mut db = backup::connect(path, true).await.unwrap();
        let value = sqlx::query_scalar(sqlx::AssertSqlSafe(format!("SELECT value FROM {table}")))
            .fetch_one(&mut db)
            .await
            .unwrap();
        db.close().await.unwrap();
        value
    }

    #[tokio::test]
    async fn restore_saves_current_databases_and_preserves_blob_data() {
        let f = Fixture::new();
        create_database(&f.path("grimoire.db"), "user_accountz", "old").await;
        create_database(&f.path("haruspex.db"), "identityz", "old").await;
        fs::write(f.path("grimoire-blobdata.db"), b"blob data").unwrap();
        let backup = backup::backup_account_cutover(&f.config).await.unwrap();
        update(&f.path("grimoire.db"), "user_accountz", "new").await;
        update(&f.path("haruspex.db"), "identityz", "new").await;

        let result = restore_account_cutover(
            &f.config,
            AccountRestoreAction::Restore(backup.directory.clone()),
        )
        .await
        .unwrap();
        assert_eq!(value(&f.path("grimoire.db"), "user_accountz").await, "old");
        assert_eq!(value(&f.path("haruspex.db"), "identityz").await, "old");
        assert_eq!(
            value(&result.safety_backup.grimoire, "user_accountz").await,
            "new"
        );
        assert_eq!(
            value(result.safety_backup.haruspex.as_ref().unwrap(), "identityz").await,
            "new"
        );
        assert_eq!(
            fs::read(f.path("grimoire-blobdata.db")).unwrap(),
            b"blob data"
        );
        assert!(!f.path(JOURNAL).exists());
    }

    #[tokio::test]
    async fn interrupted_restore_blocks_startup_and_resumes_both_databases() {
        let f = Fixture::new();
        create_database(&f.path("grimoire.db"), "user_accountz", "old").await;
        create_database(&f.path("haruspex.db"), "identityz", "old").await;
        let backup = backup::backup_account_cutover(&f.config).await.unwrap();
        update(&f.path("grimoire.db"), "user_accountz", "new").await;
        update(&f.path("haruspex.db"), "identityz", "new").await;
        let lease = crate::storage_migration::lock_offline_data(&f.config).unwrap();
        let journal = prepare_restore(&lease, &backup.directory).await.unwrap();
        restore_file(
            &backup.grimoire,
            &journal.grimoire_path,
            &journal.grimoire_hash,
        )
        .await
        .unwrap();
        drop(lease);

        assert_eq!(value(&f.path("grimoire.db"), "user_accountz").await, "old");
        assert_eq!(value(&f.path("haruspex.db"), "identityz").await, "new");
        assert!(crate::storage_migration::prepare_startup(&f.config).is_err());
        assert!(backup::backup_account_cutover(&f.config).await.is_err());
        let destination = TempDir::new().unwrap();
        assert!(crate::storage_migration::schedule(
            &f.config,
            crate::storage_migration::Operation::SelectData,
            destination.path(),
            false,
            "move my storage",
        )
        .is_err());
        let before = fs::read(&f.config).unwrap();
        assert!(crate::upgrade::upgrade_config_and_migrate(&f.config)
            .await
            .is_err());
        assert_eq!(fs::read(&f.config).unwrap(), before);

        let result = restore_account_cutover(&f.config, AccountRestoreAction::Resume)
            .await
            .unwrap();
        assert_eq!(value(&f.path("grimoire.db"), "user_accountz").await, "old");
        assert_eq!(value(&f.path("haruspex.db"), "identityz").await, "old");
        assert_eq!(
            value(&result.safety_backup.grimoire, "user_accountz").await,
            "new"
        );
        assert!(!f.path(JOURNAL).exists());
    }

    #[tokio::test]
    async fn restore_of_absent_identity_retains_a_safety_copy() {
        let f = Fixture::new();
        create_database(&f.path("grimoire.db"), "user_accountz", "old").await;
        let backup = backup::backup_account_cutover(&f.config).await.unwrap();
        create_database(&f.path("haruspex.db"), "identityz", "new").await;

        let result = restore_account_cutover(
            &f.config,
            AccountRestoreAction::Restore(backup.directory.clone()),
        )
        .await
        .unwrap();
        assert!(!f.path("haruspex.db").exists());
        assert_eq!(
            value(result.safety_backup.haruspex.as_ref().unwrap(), "identityz").await,
            "new"
        );
    }

    #[tokio::test]
    async fn changed_backup_cannot_resume_and_keeps_startup_blocked() {
        let f = Fixture::new();
        create_database(&f.path("grimoire.db"), "user_accountz", "old").await;
        create_database(&f.path("haruspex.db"), "identityz", "old").await;
        let backup = backup::backup_account_cutover(&f.config).await.unwrap();
        update(&f.path("grimoire.db"), "user_accountz", "new").await;
        update(&f.path("haruspex.db"), "identityz", "new").await;
        let lease = crate::storage_migration::lock_offline_data(&f.config).unwrap();
        let journal = prepare_restore(&lease, &backup.directory).await.unwrap();
        restore_file(
            &backup.grimoire,
            &journal.grimoire_path,
            &journal.grimoire_hash,
        )
        .await
        .unwrap();
        drop(lease);
        update(backup.haruspex.as_ref().unwrap(), "identityz", "changed").await;

        assert!(
            restore_account_cutover(&f.config, AccountRestoreAction::Resume)
                .await
                .is_err()
        );
        assert!(crate::storage_migration::prepare_startup(&f.config).is_err());
        assert!(f.path(JOURNAL).exists());
        let result = restore_account_cutover(&f.config, AccountRestoreAction::Rollback)
            .await
            .unwrap();
        assert!(result.rolled_back);
        assert_eq!(value(&f.path("grimoire.db"), "user_accountz").await, "new");
        assert_eq!(value(&f.path("haruspex.db"), "identityz").await, "new");
        assert!(!f.path(JOURNAL).exists());
    }

    #[tokio::test]
    async fn restore_rejects_a_backup_from_another_installation() {
        let first = Fixture::new();
        let second = Fixture::new();
        create_database(&first.path("grimoire.db"), "user_accountz", "first").await;
        create_database(&second.path("grimoire.db"), "user_accountz", "second").await;
        let backup = backup::backup_account_cutover(&first.config).await.unwrap();

        assert!(restore_account_cutover(
            &second.config,
            AccountRestoreAction::Restore(backup.directory.clone())
        )
        .await
        .is_err());
        assert_eq!(
            value(&second.path("grimoire.db"), "user_accountz").await,
            "second"
        );
        assert!(!second.path(JOURNAL).exists());
    }

    #[tokio::test]
    async fn restore_refuses_open_applications_and_database_writers() {
        let f = Fixture::new();
        create_database(&f.path("grimoire.db"), "user_accountz", "old").await;
        let backup = backup::backup_account_cutover(&f.config).await.unwrap();
        let lock = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(f.path(".freqhole-storage.lock"))
            .unwrap();
        lock.try_lock_shared().unwrap();
        assert!(restore_account_cutover(
            &f.config,
            AccountRestoreAction::Restore(backup.directory.clone())
        )
        .await
        .is_err());
        drop(lock);

        let mut writer = backup::connect(&f.path("grimoire.db"), false)
            .await
            .unwrap();
        writer.execute("BEGIN IMMEDIATE").await.unwrap();
        assert!(restore_account_cutover(
            &f.config,
            AccountRestoreAction::Restore(backup.directory.clone())
        )
        .await
        .is_err());
        writer.execute("ROLLBACK").await.unwrap();
        assert!(!f.path(JOURNAL).exists());
    }

    #[tokio::test]
    async fn restore_rejects_a_hard_link_to_the_destination() {
        let f = Fixture::new();
        create_database(&f.path("grimoire.db"), "user_accountz", "old").await;
        let backup = backup::backup_account_cutover(&f.config).await.unwrap();
        fs::remove_file(&backup.grimoire).unwrap();
        fs::hard_link(f.path("grimoire.db"), &backup.grimoire).unwrap();

        assert!(restore_account_cutover(
            &f.config,
            AccountRestoreAction::Restore(backup.directory)
        )
        .await
        .is_err());
        assert_eq!(value(&f.path("grimoire.db"), "user_accountz").await, "old");
        assert!(!f.path(JOURNAL).exists());
    }

    #[tokio::test]
    async fn restore_checks_backup_manifest_digest_before_writing() {
        let f = Fixture::new();
        create_database(&f.path("grimoire.db"), "user_accountz", "old").await;
        let backup = backup::backup_account_cutover(&f.config).await.unwrap();
        update(&backup.grimoire, "user_accountz", "changed").await;
        update(&f.path("grimoire.db"), "user_accountz", "current").await;

        assert!(restore_account_cutover(
            &f.config,
            AccountRestoreAction::Restore(backup.directory)
        )
        .await
        .is_err());
        assert_eq!(
            value(&f.path("grimoire.db"), "user_accountz").await,
            "current"
        );
        assert!(!f.path(JOURNAL).exists());
    }

    #[tokio::test]
    async fn restore_rejects_an_unresolved_backup_journal() {
        let f = Fixture::new();
        create_database(&f.path("grimoire.db"), "user_accountz", "old").await;
        let backup = backup::backup_account_cutover(&f.config).await.unwrap();
        let journal = backup.directory.join("grimoire.db-journal");
        fs::write(&journal, b"unresolved").unwrap();

        assert!(restore_account_cutover(
            &f.config,
            AccountRestoreAction::Restore(backup.directory)
        )
        .await
        .is_err());
        assert_eq!(fs::read(journal).unwrap(), b"unresolved");
        assert_eq!(value(&f.path("grimoire.db"), "user_accountz").await, "old");
        assert!(!f.path(JOURNAL).exists());
    }

    #[tokio::test]
    async fn version_one_backups_can_still_be_restored() {
        let f = Fixture::new();
        create_database(&f.path("grimoire.db"), "user_accountz", "old").await;
        let backup = backup::backup_account_cutover(&f.config).await.unwrap();
        let manifest_path = backup.directory.join("backup.json");
        let mut manifest: serde_json::Value =
            serde_json::from_slice(&fs::read(&manifest_path).unwrap()).unwrap();
        manifest["format_version"] = 1.into();
        manifest.as_object_mut().unwrap().remove("grimoire_blake3");
        fs::write(manifest_path, serde_json::to_vec(&manifest).unwrap()).unwrap();
        update(&f.path("grimoire.db"), "user_accountz", "new").await;

        let report =
            restore_account_cutover(&f.config, AccountRestoreAction::Restore(backup.directory))
                .await
                .unwrap();
        assert!(!report.source_has_checksums);
        assert_eq!(value(&f.path("grimoire.db"), "user_accountz").await, "old");
    }

    #[tokio::test]
    async fn interrupted_rollback_resumes_the_safety_backup() {
        let f = Fixture::new();
        create_database(&f.path("grimoire.db"), "user_accountz", "old").await;
        create_database(&f.path("haruspex.db"), "identityz", "old").await;
        let backup = backup::backup_account_cutover(&f.config).await.unwrap();
        update(&f.path("grimoire.db"), "user_accountz", "new").await;
        update(&f.path("haruspex.db"), "identityz", "new").await;
        let lease = crate::storage_migration::lock_offline_data(&f.config).unwrap();
        let mut journal = prepare_restore(&lease, &backup.directory).await.unwrap();
        restore_file(
            &backup.grimoire,
            &journal.grimoire_path,
            &journal.grimoire_hash,
        )
        .await
        .unwrap();
        restore_file(
            backup.haruspex.as_ref().unwrap(),
            &journal.haruspex_path,
            journal.haruspex_hash.as_deref().unwrap(),
        )
        .await
        .unwrap();
        journal.rolling_back = true;
        crate::storage_migration::write_atomic(
            &f.path(JOURNAL),
            &serde_json::to_vec_pretty(&journal).unwrap(),
            true,
        )
        .unwrap();
        restore_file(
            &journal.safety_backup.grimoire,
            &journal.grimoire_path,
            &journal.safety_grimoire_hash,
        )
        .await
        .unwrap();
        drop(lease);

        assert!(crate::storage_migration::prepare_startup(&f.config).is_err());
        let result = restore_account_cutover(&f.config, AccountRestoreAction::Resume)
            .await
            .unwrap();
        assert!(result.rolled_back);
        assert_eq!(value(&f.path("grimoire.db"), "user_accountz").await, "new");
        assert_eq!(value(&f.path("haruspex.db"), "identityz").await, "new");
    }

    #[tokio::test]
    async fn rollback_with_changed_safety_backup_keeps_original_resume_available() {
        let f = Fixture::new();
        create_database(&f.path("grimoire.db"), "user_accountz", "old").await;
        let backup = backup::backup_account_cutover(&f.config).await.unwrap();
        update(&f.path("grimoire.db"), "user_accountz", "new").await;
        let lease = crate::storage_migration::lock_offline_data(&f.config).unwrap();
        let journal = prepare_restore(&lease, &backup.directory).await.unwrap();
        drop(lease);
        let saved = f.path("safety-copy.db");
        fs::copy(&journal.safety_backup.grimoire, &saved).unwrap();
        update(&journal.safety_backup.grimoire, "user_accountz", "changed").await;

        assert!(
            restore_account_cutover(&f.config, AccountRestoreAction::Rollback)
                .await
                .is_err()
        );
        assert!(
            restore_account_cutover(&f.config, AccountRestoreAction::Resume)
                .await
                .is_err()
        );
        fs::copy(saved, &journal.safety_backup.grimoire).unwrap();
        let result = restore_account_cutover(&f.config, AccountRestoreAction::Resume)
            .await
            .unwrap();
        assert!(!result.rolled_back);
        assert_eq!(value(&f.path("grimoire.db"), "user_accountz").await, "old");
    }
}
