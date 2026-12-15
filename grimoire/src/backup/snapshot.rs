//! sqlite file primitives shared by every backup flow: consistent copies via
//! the sqlite online backup api, integrity checks and content hashes.

use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{bail, Context, Result};
use sqlx::sqlite::SqliteConnectOptions;
use sqlx::{Connection, SqliteConnection};

pub(crate) async fn connect(path: &Path, read_only: bool) -> Result<SqliteConnection> {
    let options = SqliteConnectOptions::new()
        .filename(path)
        .read_only(read_only)
        .create_if_missing(false)
        .busy_timeout(Duration::from_secs(2));
    SqliteConnection::connect_with(&options)
        .await
        .with_context(|| format!("failed to open database {}", path.display()))
}

pub(crate) async fn connect_backup(path: &Path) -> Result<SqliteConnection> {
    let options = SqliteConnectOptions::new()
        .filename(path)
        .read_only(true)
        .immutable(true)
        .create_if_missing(false);
    SqliteConnection::connect_with(&options)
        .await
        .with_context(|| format!("failed to open backup {}", path.display()))
}

pub(crate) fn hash_backup(path: &Path) -> Result<String> {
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

pub(crate) async fn copy_database(source: &Path, destination: &Path, create: bool) -> Result<()> {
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

pub(crate) fn remove_empty_sidecars(database: &Path) -> Result<()> {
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

pub(crate) fn sync_directory(path: &Path) -> Result<()> {
    #[cfg(unix)]
    File::open(path)?.sync_all()?;
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}
