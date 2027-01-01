use std::borrow::Cow;
use std::fs;
use std::path::{Path, PathBuf};

use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions};
use sqlx::SqlitePool;
use tempfile::TempDir;

use super::*;
use crate::config::{create_config, read_config_from_file};

struct Fixture {
    _temp: TempDir,
    config: GrimoireConfig,
    config_path: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(temp.path()).unwrap();
        let data_dir = root.join("data");
        fs::create_dir(&data_dir).unwrap();
        let config_path = root.join("freqhole-config.toml");
        create_config(Some(config_path.clone()), Some(data_dir), false).unwrap();
        let mut config = read_config_from_file(&config_path).unwrap();
        config.loaded_from = Some(config_path.clone());
        Self {
            _temp: temp,
            config,
            config_path,
        }
    }

    fn data_dir(&self) -> &Path {
        &self.config.data_dir
    }

    async fn open(path: &Path) -> SqlitePool {
        SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(
                SqliteConnectOptions::new()
                    .filename(path)
                    .create_if_missing(true)
                    .journal_mode(SqliteJournalMode::Wal),
            )
            .await
            .unwrap()
    }

    // a library with every file a backup cares about. `main_below` leaves the
    // main database at an older migration, as before an upgrade.
    async fn populate(&self, main_below: Option<i64>) {
        let pool = Self::open(&self.config.database_path()).await;
        let mut migrator = sqlx::migrate!("../migrations");
        if let Some(below) = main_below {
            migrator.migrations = Cow::Owned(
                migrator
                    .iter()
                    .filter(|m| m.version < below)
                    .cloned()
                    .collect(),
            );
        }
        crate::database::run_migrator(&pool, &migrator, crate::database::views::ALL)
            .await
            .unwrap();
        sqlx::query("INSERT INTO media_blobz (id) VALUES ('blob0001')")
            .execute(&pool)
            .await
            .unwrap();
        pool.close().await;
        haruspex::sqlite::open(self.data_dir())
            .await
            .unwrap()
            .close()
            .await;
        reliquary::db::open_at(&self.config.reliquary_db_path())
            .await
            .unwrap()
            .close()
            .await;
        fs::write(self.data_dir().join("iroh-identity.key"), b"secret key").unwrap();
    }

    async fn blob_count(&self) -> i64 {
        let pool = Self::open(&self.config.database_path()).await;
        let count = sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM media_blobz")
            .fetch_one(&pool)
            .await
            .unwrap();
        pool.close().await;
        count
    }

    async fn add_blob(&self, id: &str) {
        let pool = Self::open(&self.config.database_path()).await;
        sqlx::query("INSERT INTO media_blobz (id) VALUES (?)")
            .bind(id)
            .execute(&pool)
            .await
            .unwrap();
        pool.close().await;
    }
}

fn manual() -> BackupOptions {
    BackupOptions {
        kind: BackupKind::Manual,
        include_blob_data: false,
    }
}

#[tokio::test]
async fn backup_holds_databases_config_and_identity_key_with_matching_hashes() {
    let f = Fixture::new();
    f.populate(None).await;
    let blob_data = Fixture::open(&f.config.blob_data_path()).await;
    sqlx::query("CREATE TABLE blob_data (id TEXT)")
        .execute(&blob_data)
        .await
        .unwrap();
    blob_data.close().await;

    let summary = create_backup(&f.config, manual()).await.unwrap();

    let roles: Vec<_> = summary.manifest.entries.iter().map(|e| e.role).collect();
    assert_eq!(
        roles,
        vec![
            BackupRole::Grimoire,
            BackupRole::Haruspex,
            BackupRole::Reliquary,
            BackupRole::Config,
            BackupRole::IrohIdentity,
        ]
    );
    for entry in &summary.manifest.entries {
        let path = summary.directory.join(&entry.name);
        assert_eq!(hash_file(&path).unwrap(), entry.blake3);
    }
    let main = &summary.manifest.entries[0];
    assert_eq!(
        main.migration_version,
        Some(MIGRATOR.iter().last().unwrap().version)
    );
    assert!(summary
        .manifest
        .not_included
        .iter()
        .any(|note| note.contains("grimoire-blobdata.db")));
    assert_eq!(list_backups(&f.config).len(), 1);

    let with_blob_data = create_backup(
        &f.config,
        BackupOptions {
            kind: BackupKind::Manual,
            include_blob_data: true,
        },
    )
    .await
    .unwrap();
    assert!(with_blob_data
        .manifest
        .entries
        .iter()
        .any(|e| e.role == BackupRole::BlobData));
}

#[tokio::test]
async fn pre_migration_backup_only_happens_for_an_existing_library_with_pending_migrations() {
    let f = Fixture::new();
    assert!(backup_before_migration(&f.config).await.unwrap().is_none());

    f.populate(None).await;
    assert!(
        backup_before_migration(&f.config).await.unwrap().is_none(),
        "nothing is pending"
    );

    let upgrading = Fixture::new();
    upgrading.populate(Some(100)).await;
    let summary = backup_before_migration(&upgrading.config)
        .await
        .unwrap()
        .expect("pending migrations need a backup");
    assert_eq!(summary.manifest.kind, BackupKind::PreMigration);
    assert_eq!(summary.manifest.entries[0].migration_version, Some(99));

    let mut off = Fixture::new();
    off.populate(Some(100)).await;
    off.config.backup.keep_pre_migration = 0;
    assert!(backup_before_migration(&off.config)
        .await
        .unwrap()
        .is_none());
}

#[tokio::test]
async fn retention_keeps_the_newest_backups_and_never_touches_manual_ones() {
    let mut f = Fixture::new();
    f.populate(Some(100)).await;
    f.config.backup.keep_pre_migration = 2;
    create_backup(&f.config, manual()).await.unwrap();
    for _ in 0..4 {
        backup_before_migration(&f.config).await.unwrap();
    }
    let pre_migration = |config: &GrimoireConfig| {
        list_backups(config)
            .into_iter()
            .filter(|b| b.manifest.kind == BackupKind::PreMigration)
            .count()
    };
    assert_eq!(pre_migration(&f.config), 2);
    assert_eq!(
        list_backups(&f.config)
            .iter()
            .filter(|b| b.manifest.kind == BackupKind::Manual)
            .count(),
        1
    );

    // lowering to 0 or -1 never deletes anything
    f.config.backup.keep_pre_migration = -1;
    assert_eq!(prune_pre_migration_backups(&f.config).unwrap(), 0);
    f.config.backup.keep_pre_migration = 0;
    assert_eq!(prune_pre_migration_backups(&f.config).unwrap(), 0);
    assert_eq!(pre_migration(&f.config), 2);
}

#[tokio::test]
async fn unfinished_backups_are_not_listed() {
    let f = Fixture::new();
    f.populate(None).await;
    // a directory without a manifest, as left by a crash mid-backup
    fs::create_dir_all(
        f.config
            .backup_dir()
            .join("manual")
            .join("20200101-000000-v0.0.0"),
    )
    .unwrap();
    assert!(list_backups(&f.config).is_empty());
}

#[tokio::test]
async fn backups_default_to_the_data_dir_and_never_overwrite_existing_files() {
    let f = Fixture::new();
    f.populate(None).await;
    assert_eq!(f.config.backup_dir(), f.data_dir().join("backups"));

    // something already sitting in the backup directory, and a backup
    // directory occupying the name the next backup would pick
    let manual_dir = f.config.backup_dir().join("manual");
    fs::create_dir_all(&manual_dir).unwrap();
    fs::write(manual_dir.join("notes.txt"), b"keep me").unwrap();
    let first = create_backup(&f.config, manual()).await.unwrap();
    let before = fs::read(first.directory.join("grimoire.db")).unwrap();

    let mut directories = vec![first.directory.clone()];
    for _ in 0..3 {
        directories.push(create_backup(&f.config, manual()).await.unwrap().directory);
    }
    let mut unique = directories.clone();
    unique.sort();
    unique.dedup();
    assert_eq!(unique.len(), 4, "every backup gets its own directory");
    assert_eq!(fs::read(manual_dir.join("notes.txt")).unwrap(), b"keep me");
    assert_eq!(
        fs::read(first.directory.join("grimoire.db")).unwrap(),
        before
    );
}

#[tokio::test]
async fn dry_run_reports_without_changing_anything() {
    let f = Fixture::new();
    f.populate(None).await;
    let summary = create_backup(&f.config, manual()).await.unwrap();
    f.add_blob("blob0002").await;

    let plan = restore_backup(
        &f.config,
        &summary.directory,
        RestoreOptions {
            dry_run: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    assert!(plan.dry_run);
    assert!(plan.safety_backup.is_none());
    assert!(plan.actions.iter().all(|a| a.overwrites_existing));
    assert!(plan.actions.iter().all(|a| a.role != BackupRole::Config));
    assert_eq!(f.blob_count().await, 2);
    assert_eq!(list_backups(&f.config).len(), 1);
}

#[tokio::test]
async fn restore_requires_confirmation_then_restores_and_saves_the_current_files() {
    let f = Fixture::new();
    f.populate(None).await;
    let summary = create_backup(&f.config, manual()).await.unwrap();
    f.add_blob("blob0002").await;
    fs::write(f.data_dir().join("iroh-identity.key"), b"replacement key").unwrap();

    let unconfirmed =
        restore_backup(&f.config, &summary.directory, RestoreOptions::default()).await;
    assert!(matches!(
        unconfirmed,
        Err(GrimoireError::RestoreRefused { .. })
    ));
    assert_eq!(f.blob_count().await, 2);

    let plan = restore_backup(
        &f.config,
        &summary.directory,
        RestoreOptions {
            confirm_overwrite: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    assert_eq!(f.blob_count().await, 1);
    assert_eq!(
        fs::read(f.data_dir().join("iroh-identity.key")).unwrap(),
        b"secret key"
    );
    let safety = plan.safety_backup.expect("current files are saved first");
    assert_eq!(safety.manifest.kind, BackupKind::PreRestore);
    assert!(f.config_path.exists());
}

#[tokio::test]
async fn partial_backup_restores_identity_and_saves_the_replaced_key() {
    let f = Fixture::new();
    let key = f.data_dir().join("iroh-identity.key");
    fs::write(&key, b"original key").unwrap();
    let mut source_config = f.config.clone();
    source_config.loaded_from = None;
    let summary = create_backup(&source_config, manual()).await.unwrap();
    assert_eq!(summary.manifest.entries.len(), 1);
    assert_eq!(summary.manifest.entries[0].role, BackupRole::IrohIdentity);

    fs::write(&key, b"replacement key").unwrap();
    let plan = restore_backup(
        &f.config,
        &summary.directory,
        RestoreOptions {
            confirm_overwrite: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    assert_eq!(fs::read(&key).unwrap(), b"original key");
    assert!(plan.warnings.iter().any(|w| w.contains("partial backup")));
    let safety = plan.safety_backup.unwrap();
    assert_eq!(
        fs::read(safety.directory.join("iroh-identity.key")).unwrap(),
        b"replacement key"
    );
}

#[tokio::test]
async fn restore_refuses_a_newer_or_damaged_backup() {
    let f = Fixture::new();
    f.populate(None).await;
    let summary = create_backup(&f.config, manual()).await.unwrap();
    let options = RestoreOptions {
        dry_run: true,
        ..Default::default()
    };

    let mut manifest = read_manifest(&summary.directory).unwrap();
    manifest.entries[0].migration_version = Some(999_999);
    fs::write(
        summary.directory.join(MANIFEST_NAME),
        serde_json::to_vec(&manifest).unwrap(),
    )
    .unwrap();
    let newer = restore_backup(&f.config, &summary.directory, options).await;
    assert!(
        matches!(&newer, Err(GrimoireError::RestoreRefused { message }) if message.contains("newer")),
        "{newer:?}"
    );

    manifest.entries[0].migration_version = Some(1);
    fs::write(
        summary.directory.join(MANIFEST_NAME),
        serde_json::to_vec(&manifest).unwrap(),
    )
    .unwrap();
    let older = restore_backup(&f.config, &summary.directory, options)
        .await
        .unwrap();
    assert!(older.warnings.iter().any(|w| w.contains("upgraded")));

    fs::write(summary.directory.join("iroh-identity.key"), b"tampered").unwrap();
    let damaged = restore_backup(&f.config, &summary.directory, options).await;
    assert!(
        matches!(&damaged, Err(GrimoireError::RestoreRefused { message }) if message.contains("damaged")),
        "{damaged:?}"
    );
}
