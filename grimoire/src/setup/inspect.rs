//! read-only inspection of a prospective setup directory.

use std::path::{Path, PathBuf};

use serde::Serialize;
use sqlx::sqlite::SqliteConnectOptions;
use sqlx::{Connection, SqliteConnection};

use crate::error::GrimoireResult;
use crate::users::models::{AuthError, AuthResult};

#[derive(Debug, Clone, Serialize)]
pub struct DatabaseReport {
    pub users: Option<i64>,
    pub songs: Option<i64>,
    pub highest_migration: Option<i64>,
    pub counts_unavailable: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct DataDirReport {
    pub canonical_data_dir: PathBuf,
    pub config_file: bool,
    pub grimoire_db: Option<DatabaseReport>,
    pub haruspex_db: bool,
    pub reliquary_db: bool,
    pub identity_key: bool,
    pub blob_storage: bool,
    pub backups: Vec<PathBuf>,
    pub backup_exclusion: &'static str,
}

impl DataDirReport {
    pub fn is_empty(&self) -> bool {
        !self.config_file
            && self.grimoire_db.is_none()
            && !self.haruspex_db
            && !self.reliquary_db
            && !self.identity_key
            && !self.blob_storage
            && self.backups.is_empty()
    }
}

pub(super) fn canonical_data_dir(path: &Path) -> std::io::Result<PathBuf> {
    let absolute = std::path::absolute(path)?;
    let mut existing = absolute.as_path();
    let mut missing = Vec::new();
    loop {
        match std::fs::canonicalize(existing) {
            Ok(mut resolved) => {
                for part in missing.iter().rev() {
                    resolved.push(part);
                }
                return Ok(resolved);
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                let name = existing.file_name().ok_or(error)?;
                missing.push(name.to_os_string());
                existing = existing.parent().ok_or_else(|| {
                    std::io::Error::new(
                        std::io::ErrorKind::NotFound,
                        "data directory has no parent",
                    )
                })?;
            }
            Err(error) => return Err(error),
        }
    }
}

fn has_wal(path: &Path) -> std::io::Result<bool> {
    let mut name = path.as_os_str().to_os_string();
    name.push("-wal");
    match std::fs::metadata(PathBuf::from(name)) {
        Ok(metadata) => Ok(metadata.len() > 0),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
    }
}

async fn table_exists(connection: &mut SqliteConnection, table: &str) -> GrimoireResult<bool> {
    Ok(sqlx::query_scalar::<_, i64>(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?)",
    )
    .bind(table)
    .fetch_one(connection)
    .await?
        != 0)
}

async fn inspect_database(path: &Path) -> GrimoireResult<DatabaseReport> {
    let unavailable = || DatabaseReport {
        users: None,
        songs: None,
        highest_migration: None,
        counts_unavailable: true,
    };
    if has_wal(path)? {
        return Ok(unavailable());
    }
    let options = SqliteConnectOptions::new()
        .filename(path)
        .read_only(true)
        .immutable(true)
        .create_if_missing(false);
    let mut db = SqliteConnection::connect_with(&options).await?;
    let users = if table_exists(&mut db, "user_accountz").await? {
        Some(
            sqlx::query_scalar("SELECT COUNT(*) FROM user_accountz")
                .fetch_one(&mut db)
                .await?,
        )
    } else {
        None
    };
    let songs = if table_exists(&mut db, "songz").await? {
        Some(
            sqlx::query_scalar("SELECT COUNT(*) FROM songz")
                .fetch_one(&mut db)
                .await?,
        )
    } else {
        None
    };
    let highest_migration = if table_exists(&mut db, "_sqlx_migrations").await? {
        sqlx::query_scalar("SELECT MAX(version) FROM _sqlx_migrations WHERE success = 1")
            .fetch_one(&mut db)
            .await?
    } else {
        None
    };
    db.close().await?;
    if has_wal(path)? {
        return Ok(unavailable());
    }
    Ok(DatabaseReport {
        users,
        songs,
        highest_migration,
        counts_unavailable: false,
    })
}

async fn inspect_users(path: &Path) -> GrimoireResult<Option<i64>> {
    if has_wal(path)? {
        return Ok(None);
    }
    let options = SqliteConnectOptions::new()
        .filename(path)
        .read_only(true)
        .immutable(true)
        .create_if_missing(false);
    let mut db = SqliteConnection::connect_with(&options).await?;
    let users = if table_exists(&mut db, "identityz").await?
        && table_exists(&mut db, "role_grantz").await?
    {
        Some(
            sqlx::query_scalar(
                "SELECT COUNT(DISTINCT i.id) FROM identityz i JOIN role_grantz g \
             ON g.subject_kind = 'identity' AND g.subject_id = i.id \
             WHERE g.resource_kind = 'instance' AND g.resource_id = ''",
            )
            .fetch_one(&mut db)
            .await?,
        )
    } else {
        None
    };
    db.close().await?;
    if has_wal(path)? {
        return Ok(None);
    }
    Ok(users)
}

/// inspect the active root account without creating files or running migrations.
/// returns `None` when the account database or its current WAL cannot be inspected.
pub async fn inspect_root_user(data_dir: &Path) -> AuthResult<Option<bool>> {
    use haruspex::account::{sqlite::SqliteAccountStore, AccountStore};

    let path = data_dir.join(haruspex::sqlite::DEFAULT_DB_FILENAME);
    if !path
        .try_exists()
        .map_err(|error| AuthError::Database(error.to_string()))?
        || has_wal(&path).map_err(|error| AuthError::Database(error.to_string()))?
    {
        return Ok(None);
    }
    let options = SqliteConnectOptions::new()
        .filename(&path)
        .read_only(true)
        .immutable(true)
        .create_if_missing(false);
    let pool = sqlx::sqlite::SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(options)
        .await?;
    let mut connection = pool.acquire().await?;
    let available = table_exists(&mut connection, "identityz").await?
        && table_exists(&mut connection, "role_grantz").await?;
    drop(connection);
    let root = if available {
        Some(
            SqliteAccountStore::new(pool.clone())
                .first_root()
                .await?
                .is_some(),
        )
    } else {
        None
    };
    pool.close().await;
    if has_wal(&path).map_err(|error| AuthError::Database(error.to_string()))? {
        return Ok(None);
    }
    Ok(root)
}

/// inspect existing data without creating files or running migrations.
pub async fn inspect_data_dir(
    config_path: &Path,
    data_dir: &Path,
) -> GrimoireResult<DataDirReport> {
    let canonical_data_dir = canonical_data_dir(data_dir)?;
    let config_file = config_path.try_exists()?;
    let grimoire_path = data_dir.join("grimoire.db");
    let mut grimoire_db = if grimoire_path.try_exists()? {
        Some(inspect_database(&grimoire_path).await?)
    } else {
        None
    };
    let haruspex_path = data_dir.join("haruspex.db");
    let haruspex_db = haruspex_path.try_exists()?;
    if let Some(report) = &mut grimoire_db {
        if report.users.is_none() && !report.counts_unavailable && haruspex_db {
            report.users = inspect_users(&haruspex_path).await?;
        }
    }
    let mut backups = Vec::new();
    let config_parent = config_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    for path in [config_parent.join("backups"), data_dir.join("backups")] {
        if path.try_exists()? && !backups.contains(&path) {
            backups.push(path);
        }
    }
    if config_parent.try_exists()? {
        let name = config_path
            .file_name()
            .unwrap_or_default()
            .to_string_lossy();
        let prefix = format!("{name}.bak");
        for entry in std::fs::read_dir(config_parent)? {
            let entry = entry?;
            if entry.file_name().to_string_lossy().starts_with(&prefix) {
                backups.push(entry.path());
            }
        }
        backups.sort();
        backups.dedup();
    }
    Ok(DataDirReport {
        canonical_data_dir,
        config_file,
        grimoire_db,
        haruspex_db,
        reliquary_db: data_dir.join("reliquary.db").try_exists()?,
        identity_key: data_dir.join("iroh-identity.key").try_exists()?,
        blob_storage: data_dir.join("freqhole-blobz").try_exists()?,
        backups,
        backup_exclusion: "backups do not include media files or blob storage",
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn root_inspection_is_read_only_and_respects_active_root_grants() {
        let directory = tempfile::tempdir().unwrap();
        assert_eq!(inspect_root_user(directory.path()).await.unwrap(), None);
        assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 0);

        let path = directory.path().join(haruspex::sqlite::DEFAULT_DB_FILENAME);
        let options = SqliteConnectOptions::new()
            .filename(&path)
            .create_if_missing(true);
        let mut db = SqliteConnection::connect_with(&options).await.unwrap();
        sqlx::query("CREATE TABLE old_schema (id INTEGER)")
            .execute(&mut db)
            .await
            .unwrap();
        db.close().await.unwrap();
        let before = std::fs::read(&path).unwrap();
        assert_eq!(inspect_root_user(directory.path()).await.unwrap(), None);
        assert_eq!(std::fs::read(&path).unwrap(), before);
        assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 1);

        let mut db = SqliteConnection::connect_with(&options).await.unwrap();
        for statement in [
            "CREATE TABLE identityz (id TEXT, username TEXT, created_at INTEGER, metadata TEXT, deleted_at INTEGER)",
            "CREATE TABLE role_grantz (subject_kind TEXT, subject_id TEXT, resource_kind TEXT, resource_id TEXT, role TEXT)",
            "INSERT INTO identityz VALUES ('00000000-0000-0000-0000-000000000001', 'member', 1, NULL, NULL)",
            "INSERT INTO role_grantz VALUES ('identity', '00000000-0000-0000-0000-000000000001', 'instance', '', 'admin')",
        ] {
            sqlx::query(statement).execute(&mut db).await.unwrap();
        }
        db.close().await.unwrap();
        let before = std::fs::read(&path).unwrap();
        assert_eq!(
            inspect_root_user(directory.path()).await.unwrap(),
            Some(false)
        );
        assert_eq!(std::fs::read(&path).unwrap(), before);
        assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 1);

        let mut db = SqliteConnection::connect_with(&options).await.unwrap();
        sqlx::query("UPDATE role_grantz SET role = 'root'")
            .execute(&mut db)
            .await
            .unwrap();
        db.close().await.unwrap();
        let before = std::fs::read(&path).unwrap();
        assert_eq!(
            inspect_root_user(directory.path()).await.unwrap(),
            Some(true)
        );
        assert_eq!(std::fs::read(&path).unwrap(), before);
        assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 1);

        let mut db = SqliteConnection::connect_with(&options).await.unwrap();
        sqlx::query("UPDATE identityz SET deleted_at = 2")
            .execute(&mut db)
            .await
            .unwrap();
        db.close().await.unwrap();
        let before = std::fs::read(&path).unwrap();
        assert_eq!(
            inspect_root_user(directory.path()).await.unwrap(),
            Some(false)
        );
        assert_eq!(std::fs::read(&path).unwrap(), before);

        let wal = directory.path().join("haruspex.db-wal");
        std::fs::write(&wal, b"uncheckpointed").unwrap();
        assert_eq!(inspect_root_user(directory.path()).await.unwrap(), None);
        assert_eq!(std::fs::read(&path).unwrap(), before);
        assert_eq!(std::fs::read(&wal).unwrap(), b"uncheckpointed");
    }
}
