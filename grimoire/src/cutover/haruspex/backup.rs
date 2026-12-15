//! coordinated backups for the account cutover.

use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use sqlx::sqlite::SqliteConnectOptions;
use sqlx::{Connection, Executor, SqliteConnection};
use uuid::Uuid;

#[derive(Debug, Serialize, Deserialize)]
pub struct AccountCutoverBackup {
    pub format_version: u8,
    pub created_at: i64,
    pub source_grimoire: PathBuf,
    pub source_haruspex: PathBuf,
    pub directory: PathBuf,
    pub grimoire: PathBuf,
    pub haruspex: Option<PathBuf>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grimoire_blake3: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub haruspex_blake3: Option<String>,
}

pub(super) async fn connect(path: &Path, read_only: bool) -> Result<SqliteConnection> {
    let options = SqliteConnectOptions::new()
        .filename(path)
        .read_only(read_only)
        .create_if_missing(false)
        .busy_timeout(Duration::from_secs(2));
    SqliteConnection::connect_with(&options)
        .await
        .with_context(|| format!("failed to open database {}", path.display()))
}

pub(super) async fn connect_backup(path: &Path) -> Result<SqliteConnection> {
    let options = SqliteConnectOptions::new()
        .filename(path)
        .read_only(true)
        .immutable(true)
        .create_if_missing(false);
    SqliteConnection::connect_with(&options)
        .await
        .with_context(|| format!("failed to open backup {}", path.display()))
}

pub(super) fn hash_backup(path: &Path) -> Result<String> {
    let metadata = fs::symlink_metadata(path)
        .with_context(|| format!("backup file is unavailable: {}", path.display()))?;
    if !metadata.file_type().is_file() {
        bail!("backup is not a regular file: {}", path.display());
    }
    for suffix in ["-wal", "-shm", "-journal"] {
        let mut sidecar = path.as_os_str().to_os_string();
        sidecar.push(suffix);
        match fs::symlink_metadata(PathBuf::from(sidecar)) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
            Ok(_) => bail!("backup has a SQLite sidecar: {}", path.display()),
        }
    }
    let mut file = File::open(path)?;
    let mut hash = blake3::Hasher::new();
    let mut buffer = [0; 128 * 1024];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hash.update(&buffer[..read]);
    }
    Ok(hash.finalize().to_hex().to_string())
}

async fn require_table(connection: &mut SqliteConnection, table: &str, path: &Path) -> Result<()> {
    let exists = sqlx::query_scalar!(
        r#"SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?) AS "exists!: bool""#,
        table
    )
    .fetch_one(connection)
    .await?;
    if !exists {
        bail!("database {} does not contain {table}", path.display());
    }
    Ok(())
}

async fn snapshot(source: &Path, destination: &Path) -> Result<()> {
    copy_database(source, destination, true).await
}

pub(super) async fn copy_database(source: &Path, destination: &Path, create: bool) -> Result<()> {
    let source = source.to_path_buf();
    let destination = destination.to_path_buf();
    tokio::task::spawn_blocking(move || -> Result<()> {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?;
        runtime.block_on(async {
            if create {
                fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(&destination)?;
            }
            let mut reader = if create {
                connect(&source, true).await?
            } else {
                connect_backup(&source).await?
            };
            let mut writer = connect(&destination, false).await?;
            {
                let mut source_handle = reader.lock_handle().await?;
                let mut destination_handle = writer.lock_handle().await?;
                // SAFETY: sqlx locks both handles until backup_finish returns;
                // neither pointer nor the backup handle escapes this block.
                let (step, finish) = unsafe {
                    let backup = libsqlite3_sys::sqlite3_backup_init(
                        destination_handle.as_raw_handle().as_ptr(),
                        c"main".as_ptr(),
                        source_handle.as_raw_handle().as_ptr(),
                        c"main".as_ptr(),
                    );
                    if backup.is_null() {
                        bail!(
                            "failed to initialize SQLite backup (error {})",
                            libsqlite3_sys::sqlite3_errcode(
                                destination_handle.as_raw_handle().as_ptr()
                            )
                        );
                    }
                    let step = libsqlite3_sys::sqlite3_backup_step(backup, -1);
                    let finish = libsqlite3_sys::sqlite3_backup_finish(backup);
                    (step, finish)
                };
                if step != libsqlite3_sys::SQLITE_DONE || finish != libsqlite3_sys::SQLITE_OK {
                    bail!("SQLite backup failed (step {step}, finish {finish})");
                }
            }
            reader.close().await?;
            let (busy, _, _): (i64, i64, i64) = sqlx::query_as("PRAGMA wal_checkpoint(TRUNCATE)")
                .fetch_one(&mut writer)
                .await?;
            if busy != 0 {
                bail!("failed to checkpoint the SQLite backup");
            }
            writer.close().await?;

            let mut backup = connect(&destination, true).await?;
            let results: Vec<String> = sqlx::query_scalar("PRAGMA integrity_check")
                .fetch_all(&mut backup)
                .await?;
            if results.as_slice() != ["ok"] {
                bail!(
                    "backup integrity check failed for {}: {results:?}",
                    destination.display()
                );
            }
            backup.close().await?;
            if create {
                remove_empty_sidecars(&destination)?;
            }
            fs::OpenOptions::new()
                .write(true)
                .open(destination)?
                .sync_all()?;
            Ok(())
        })
    })
    .await
    .context("SQLite backup worker failed")?
}

pub(super) fn remove_empty_sidecars(database: &Path) -> Result<()> {
    for suffix in ["-wal", "-shm"] {
        let mut path = database.as_os_str().to_os_string();
        path.push(suffix);
        let path = PathBuf::from(path);
        let metadata = match fs::symlink_metadata(&path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error.into()),
        };
        if !metadata.file_type().is_file() || (suffix == "-wal" && metadata.len() != 0) {
            bail!(
                "backup has an unexpected SQLite sidecar: {}",
                path.display()
            );
        }
        fs::remove_file(path)?;
    }
    Ok(())
}

fn create_private_directory(path: &Path) -> Result<()> {
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(path)?;
    Ok(())
}

pub(super) fn sync_directory(path: &Path) -> Result<()> {
    #[cfg(unix)]
    File::open(path)?.sync_all()?;
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

fn require_absent(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.into()),
        Ok(_) => bail!("identity database appeared during the backup; retry"),
    }
}

/// back up the two account-cutover databases without opening app pools or
/// running schema migrations. all applications and external writers must stop.
pub async fn backup_account_cutover(config_path: &Path) -> Result<AccountCutoverBackup> {
    let lease = crate::storage_migration::lock_offline_data(config_path)?;
    backup_with_lease(&lease).await
}

pub(crate) async fn backup_with_lease(
    lease: &crate::storage_migration::OfflineDataLease,
) -> Result<AccountCutoverBackup> {
    crate::cutover::haruspex::restore::ensure_no_pending(lease.config().data_dir.as_path())?;
    backup_current_with_lease(lease, true).await
}

pub(super) async fn backup_current_with_lease(
    lease: &crate::storage_migration::OfflineDataLease,
    require_legacy_tables: bool,
) -> Result<AccountCutoverBackup> {
    let config = lease.config();
    let data_dir = fs::canonicalize(&config.data_dir)?;
    let grimoire = config.database_path();
    let haruspex = data_dir.join(haruspex::sqlite::DEFAULT_DB_FILENAME);
    let grimoire_path = fs::canonicalize(&grimoire)
        .with_context(|| format!("main database is unavailable: {}", grimoire.display()))?;
    let haruspex_path = match fs::symlink_metadata(&haruspex) {
        Ok(_) => Some(fs::canonicalize(&haruspex).with_context(|| {
            format!("identity database is unavailable: {}", haruspex.display())
        })?),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => return Err(error.into()),
    };
    if haruspex_path.as_ref() == Some(&grimoire_path) {
        bail!("main and identity database paths resolve to the same file");
    }

    let mut grimoire_lock = connect(&grimoire_path, false).await?;
    grimoire_lock
        .execute("BEGIN IMMEDIATE")
        .await
        .with_context(|| format!("main database is in use: {}", grimoire_path.display()))?;
    if require_legacy_tables {
        require_table(&mut grimoire_lock, "user_accountz", &grimoire_path).await?;
    }
    let mut haruspex_lock = match &haruspex_path {
        Some(path) => {
            let mut connection = connect(path, false).await?;
            connection
                .execute("BEGIN IMMEDIATE")
                .await
                .with_context(|| format!("identity database is in use: {}", path.display()))?;
            if require_legacy_tables {
                require_table(&mut connection, "identityz", path).await?;
            }
            Some(connection)
        }
        None => None,
    };
    if haruspex_path.is_none() {
        require_absent(&haruspex)?;
    }

    let root = data_dir.join("account-cutover-backups");
    fs::create_dir_all(&root)?;
    let directory = root.join(Uuid::new_v4().to_string());
    create_private_directory(&directory)?;
    let mut report = AccountCutoverBackup {
        format_version: 2,
        created_at: time::OffsetDateTime::now_utc().unix_timestamp(),
        source_grimoire: grimoire_path.clone(),
        source_haruspex: haruspex_path.clone().unwrap_or_else(|| haruspex.clone()),
        grimoire: directory.join("grimoire.db"),
        haruspex: haruspex_path
            .as_ref()
            .map(|_| directory.join(haruspex::sqlite::DEFAULT_DB_FILENAME)),
        grimoire_blake3: None,
        haruspex_blake3: None,
        directory,
    };
    let result: Result<()> = async {
        snapshot(&grimoire_path, &report.grimoire).await?;
        if let (Some(source), Some(destination)) = (&haruspex_path, &report.haruspex) {
            snapshot(source, destination).await?;
        }
        if haruspex_path.is_none() {
            require_absent(&haruspex)?;
        }
        Ok(())
    }
    .await;
    if let Some(connection) = &mut haruspex_lock {
        connection.execute("ROLLBACK").await?;
    }
    grimoire_lock.execute("ROLLBACK").await?;
    result.with_context(|| {
        format!(
            "account backup did not complete; partial files may remain in {}",
            report.directory.display()
        )
    })?;
    report.grimoire_blake3 = Some(hash_backup(&report.grimoire)?);
    report.haruspex_blake3 = report.haruspex.as_deref().map(hash_backup).transpose()?;
    let manifest = report.directory.join("backup.json");
    crate::storage_migration::write_atomic(&manifest, &serde_json::to_vec_pretty(&report)?, false)?;
    sync_directory(&root)?;
    sync_directory(&data_dir)?;
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;
    use sqlx::sqlite::SqliteJournalMode;
    use tempfile::TempDir;

    fn config(dir: &TempDir) -> PathBuf {
        let path = dir.path().join("config.toml");
        let data_dir = toml::Value::String(dir.path().to_str().unwrap().to_string());
        fs::write(
            &path,
            format!(
                "data_dir = {data_dir}\n[database]\nfilename = \"grimoire.db\"\n\
                 [media]\nmax_fs_file_size = 100\nsupported_audio_formats = [\"mp3\"]\n\
                 [musicbrainz]\nenabled = false\n[logging]\nlevel = \"warn\"\n"
            ),
        )
        .unwrap();
        path
    }

    async fn database(path: &Path, table: &str) -> SqliteConnection {
        let options = SqliteConnectOptions::new()
            .filename(path)
            .create_if_missing(true)
            .journal_mode(SqliteJournalMode::Wal);
        let mut connection = SqliteConnection::connect_with(&options).await.unwrap();
        connection
            .execute("PRAGMA wal_autocheckpoint = 0")
            .await
            .unwrap();
        let statement = format!("CREATE TABLE {table} (value TEXT NOT NULL)");
        connection
            .execute(sqlx::AssertSqlSafe(statement))
            .await
            .unwrap();
        let statement = format!("INSERT INTO {table} VALUES ('deleted'), ('from-wal')");
        connection
            .execute(sqlx::AssertSqlSafe(statement))
            .await
            .unwrap();
        let statement = format!("DELETE FROM {table} WHERE value = 'deleted'");
        connection
            .execute(sqlx::AssertSqlSafe(statement))
            .await
            .unwrap();
        connection
    }

    #[tokio::test]
    async fn backup_includes_wal_data_and_excludes_blob_storage() {
        let dir = TempDir::new().unwrap();
        let config = config(&dir);
        let _main = database(&dir.path().join("grimoire.db"), "user_accountz").await;
        let _identity = database(&dir.path().join("haruspex.db"), "identityz").await;
        fs::write(
            dir.path().join("grimoire-blobdata.db"),
            b"not part of backup",
        )
        .unwrap();

        let report = backup_account_cutover(&config).await.unwrap();
        let mut files: Vec<_> = fs::read_dir(&report.directory)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        files.sort();
        assert_eq!(files, ["backup.json", "grimoire.db", "haruspex.db"]);
        for (path, table) in [
            (&report.grimoire, "user_accountz"),
            (report.haruspex.as_ref().unwrap(), "identityz"),
        ] {
            let mut connection = connect(path, true).await.unwrap();
            let sql = format!("SELECT rowid, value FROM {table}");
            let (rowid, value): (i64, String) = sqlx::query_as(sqlx::AssertSqlSafe(sql))
                .fetch_one(&mut connection)
                .await
                .unwrap();
            assert_eq!(rowid, 2);
            assert_eq!(value, "from-wal");
        }
        let manifest: serde_json::Value =
            serde_json::from_slice(&fs::read(report.directory.join("backup.json")).unwrap())
                .unwrap();
        assert_eq!(manifest["format_version"], 2);
        assert_eq!(
            manifest["source_grimoire"],
            fs::canonicalize(dir.path().join("grimoire.db"))
                .unwrap()
                .to_str()
                .unwrap()
        );
        assert_eq!(
            manifest["source_haruspex"],
            fs::canonicalize(dir.path().join("haruspex.db"))
                .unwrap()
                .to_str()
                .unwrap()
        );
        assert!(!report.directory.join("grimoire-blobdata.db").exists());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&report.directory)
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o077,
                0
            );
        }
    }

    #[tokio::test]
    async fn backup_records_an_absent_identity_database() {
        let dir = TempDir::new().unwrap();
        let config = config(&dir);
        let _main = database(&dir.path().join("grimoire.db"), "user_accountz").await;
        let report = backup_account_cutover(&config).await.unwrap();
        assert!(report.haruspex.is_none());
        assert!(!dir.path().join("haruspex.db").exists());
    }

    #[tokio::test]
    async fn backup_keeps_the_offline_lease_until_its_owner_releases_it() {
        let dir = TempDir::new().unwrap();
        let config = config(&dir);
        let _main = database(&dir.path().join("grimoire.db"), "user_accountz").await;
        let lease = crate::storage_migration::lock_offline_data(&config).unwrap();
        backup_with_lease(&lease).await.unwrap();

        let app_lock = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(dir.path().join(".freqhole-storage.lock"))
            .unwrap();
        assert!(app_lock.try_lock_shared().is_err());
        drop(lease);
        app_lock.try_lock_shared().unwrap();
    }

    #[tokio::test]
    async fn backup_refuses_active_apps_and_database_writers() {
        let dir = TempDir::new().unwrap();
        let config = config(&dir);
        let mut main = database(&dir.path().join("grimoire.db"), "user_accountz").await;
        let mut identity = database(&dir.path().join("haruspex.db"), "identityz").await;
        let lock = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(dir.path().join(".freqhole-storage.lock"))
            .unwrap();
        lock.try_lock_shared().unwrap();
        assert!(backup_account_cutover(&config).await.is_err());
        drop(lock);

        main.execute("BEGIN IMMEDIATE").await.unwrap();
        let error = backup_account_cutover(&config).await.unwrap_err();
        assert!(error.to_string().contains("database is in use"));
        assert!(!dir.path().join("account-cutover-backups").exists());
        main.execute("ROLLBACK").await.unwrap();

        identity.execute("BEGIN IMMEDIATE").await.unwrap();
        let error = backup_account_cutover(&config).await.unwrap_err();
        assert!(error.to_string().contains("identity database is in use"));
        main.execute("BEGIN IMMEDIATE").await.unwrap();
        main.execute("ROLLBACK").await.unwrap();
        identity.execute("ROLLBACK").await.unwrap();
    }

    #[tokio::test]
    async fn backup_refuses_an_unrelated_identity_database() {
        let dir = TempDir::new().unwrap();
        let config = config(&dir);
        let _main = database(&dir.path().join("grimoire.db"), "user_accountz").await;
        let _unrelated = database(&dir.path().join("haruspex.db"), "other").await;
        let error = backup_account_cutover(&config).await.unwrap_err();
        assert!(error.to_string().contains("does not contain identityz"));
        assert!(!dir.path().join("account-cutover-backups").exists());
    }

    #[tokio::test]
    async fn backup_refuses_a_pending_storage_move() {
        let dir = TempDir::new().unwrap();
        let config = config(&dir);
        fs::write(config.with_extension("toml.storage-move.json"), b"pending").unwrap();
        let error = backup_account_cutover(&config).await.unwrap_err();
        assert!(error.to_string().contains("storage move is pending"));
        assert!(!dir.path().join("account-cutover-backups").exists());
    }

    #[test]
    fn backup_does_not_remove_a_nonempty_wal() {
        let dir = TempDir::new().unwrap();
        let database = dir.path().join("backup.db");
        let wal = dir.path().join("backup.db-wal");
        fs::write(&wal, b"uncheckpointed").unwrap();
        assert!(remove_empty_sidecars(&database).is_err());
        assert_eq!(fs::read(wal).unwrap(), b"uncheckpointed");
    }
}
