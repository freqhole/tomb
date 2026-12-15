//! coordinated backups for the account cutover.

use std::fs;
use std::path::{Path, PathBuf};

pub(super) use crate::backup::snapshot::{
    connect, connect_backup, copy_database, hash_backup, remove_empty_sidecars, sync_directory,
};
use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use sqlx::{Executor, SqliteConnection};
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
    use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode};
    use sqlx::Connection;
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
