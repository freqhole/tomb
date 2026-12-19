//! internal database module - single SQLite database connection
//! consumers use grimoire apis that handle connections internally
//!
//! startup flow:
//! 1. server/cli main calls `initialize()` once to open the pool
//! 2. `run_migrations()` applies migrations + recreates views
//! 3. all other code calls `connect()` which returns the singleton pool
//!
//! IMPORTANT: pools are singletons - created once, reused for all requests.
//! `connect_blob_data()` opens `blob_data.db` on demand rather than eagerly
//! at startup - the file and its table are only ever created by whichever
//! caller reaches for them first (historical data still lives there;
//! `blob_data`'s crud functions and the reliquary migration tooling are the
//! only remaining callers).

use sqlx::migrate::Migrator;
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
use sqlx::{Executor, SqlitePool};
use tokio::sync::OnceCell;

use crate::config::get_config;
use crate::error::{GrimoireError, GrimoireResult};
use crate::migration_state::MIGRATOR;

// singleton pools - initialized once, reused for all requests
static MAIN_POOL: OnceCell<SqlitePool> = OnceCell::const_new();
static BLOB_POOL: OnceCell<SqlitePool> = OnceCell::const_new();
static HARUSPEX_POOL: OnceCell<SqlitePool> = OnceCell::const_new();
static RELIQUARY_POOL: OnceCell<SqlitePool> = OnceCell::const_new();
static STORAGE_NODE: OnceCell<reliquary::StorageNode> = OnceCell::const_new();
static CHUNKED_IMPORT: OnceCell<reliquary::ChunkedImport> = OnceCell::const_new();
static TRANSFER_REGISTRY: OnceCell<std::sync::Arc<reliquary::gate::TransferRegistry>> =
    OnceCell::const_new();

// view SQL files embedded at compile time, in dependency order
// availability dependencies must exist before query views are recreated.
pub(crate) mod views {
    pub struct View {
        pub sql: &'static str,
    }

    pub const ALL: &[View] = &[
        View {
            sql: include_str!("../../migrations/views/library_source_availability.sql"),
        },
        View {
            sql: include_str!("../../migrations/views/library_container_availability.sql"),
        },
        View {
            sql: include_str!("../../migrations/views/artist_query_view.sql"),
        },
        View {
            sql: include_str!("../../migrations/views/album_query_view.sql"),
        },
        View {
            sql: include_str!("../../migrations/views/song_query_view.sql"),
        },
        View {
            sql: include_str!("../../migrations/views/playlist_query_view.sql"),
        },
        View {
            sql: include_str!("../../migrations/views/playlist_song_query_view.sql"),
        },
        View {
            sql: include_str!("../../migrations/views/video_query_view.sql"),
        },
    ];
}

/// initialize database - call ONCE at application startup (server/cli main).
/// pre-warms the singleton pool. migrations are NOT run here — call
/// `run_migrations()` explicitly at startup if needed.
pub async fn initialize() -> GrimoireResult<()> {
    let _pool = connect().await?;
    Ok(())
}

/// explicitly run migrations and setup views/blob_data
/// call this during setup wizard or when you need manual migration control
pub async fn run_migrations() -> GrimoireResult<()> {
    let pool = connect().await?;
    Box::pin(run_migrations_internal(&pool)).await
}

/// apply the main schema before initializing blob storage.
async fn run_migrations_internal(pool: &SqlitePool) -> GrimoireResult<()> {
    let config = get_config();
    // an existing library with pending migrations gets a safety copy first.
    // this has to precede every migration below, including the haruspex and
    // reliquary databases that are migrated when they are opened.
    // boxed: this future is large and would otherwise grow every caller's stack
    Box::pin(crate::backup::backup_before_migration(&config)).await?;
    run_schema_migrations(pool).await?;

    // create freqhole-blobz directory for iroh-blobs FsStore
    let blobz_path = config.freqhole_blobz_path();
    if !blobz_path.exists() {
        std::fs::create_dir_all(&blobz_path).map_err(|e| GrimoireError::ProcessingFailed {
            message: format!("failed to create freqhole-blobz directory: {}", e),
        })?;
        tracing::info!("created freqhole-blobz directory: {}", blobz_path.display());
    }

    // eagerly migrate blob storage alongside the main database.
    let step_start = std::time::Instant::now();
    let _reliquary_pool = connect_reliquary().await?;
    tracing::info!(elapsed_ms = %step_start.elapsed().as_millis(), "boot: reliquary db connected + migrated");

    Ok(())
}

pub(crate) async fn run_schema_migrations(pool: &SqlitePool) -> GrimoireResult<()> {
    run_schema_migrations_with_haruspex(pool, None).await
}

#[cfg(test)]
pub(crate) async fn run_schema_migrations_with_test_target(
    pool: &SqlitePool,
    haruspex_pool: &SqlitePool,
) -> GrimoireResult<()> {
    run_schema_migrations_with_haruspex(pool, Some(haruspex_pool)).await
}

async fn run_schema_migrations_with_haruspex(
    pool: &SqlitePool,
    test_target: Option<&SqlitePool>,
) -> GrimoireResult<()> {
    // accounts moved from grimoire to haruspex: migrations up to this one still
    // have the legacy account tables, and the one after drops them. the cutover
    // runs in between, so a database from any older release goes through it.
    const LAST_MIGRATION_WITH_ACCOUNT_TABLES: i64 = 101;
    // boxed so these large futures live on the heap, not in the caller's stack
    // frame (debug builds inline nested futures; tests run on small stacks).
    Box::pin(run_migrator_to(
        pool,
        &MIGRATOR,
        views::ALL,
        Some(LAST_MIGRATION_WITH_ACCOUNT_TABLES),
    ))
    .await?;
    Box::pin(carry_accounts_to_haruspex(pool, test_target)).await?;
    Box::pin(run_migrator_to(pool, &MIGRATOR, views::ALL, None)).await
}

/// move legacy accounts into haruspex before their tables are dropped.
async fn carry_accounts_to_haruspex(
    pool: &SqlitePool,
    test_target: Option<&SqlitePool>,
) -> GrimoireResult<()> {
    let has_accounts = crate::cutover::haruspex::has_legacy_accounts(pool).await?;
    let has_knocks = crate::cutover::haruspex::has_legacy_knocks(pool).await?;
    if !has_accounts && !has_knocks {
        return Ok(());
    }
    tracing::info!("moving accounts from grimoire to haruspex");
    let haruspex = match test_target {
        Some(pool) => pool.clone(),
        None => connect_haruspex().await?,
    };
    let report = crate::cutover::haruspex::run_account_cutover(pool, &haruspex)
        .await
        .map_err(|error| match error {
            error @ GrimoireError::KnockCutoverBlocked { .. } => error,
            error => GrimoireError::ProcessingFailed {
                message: format!(
                    "could not move accounts to haruspex; nothing was dropped and the next start \
                     will retry. restore the backup in the backups directory if this keeps failing: {error}"
                ),
            },
        })?;
    if !report.is_clean() {
        tracing::warn!(
            unresolved = report.unresolved_user_refs.len(),
            unexpected_knock_status = report.unexpected_knock_status.len(),
            "account move skipped rows that referenced accounts that do not exist"
        );
    }
    tracing::info!(
        accounts = report.identities.examined,
        rewritten_columns = report.rewritten_references.len(),
        "moved accounts to haruspex"
    );
    Ok(())
}

/// apply `migrator` and recreate `view_scripts`, with foreign key checking
/// handled as described below. split out from [`run_schema_migrations`] so
/// tests can exercise the runner with their own migrations.
#[cfg(test)]
pub(crate) async fn run_migrator(
    pool: &SqlitePool,
    migrator: &Migrator,
    view_scripts: &[views::View],
) -> GrimoireResult<()> {
    run_migrator_to(pool, migrator, view_scripts, None).await
}

/// like [`run_migrator`], stopping after migration `target` when one is given.
pub(crate) async fn run_migrator_to(
    pool: &SqlitePool,
    migrator: &Migrator,
    view_scripts: &[views::View],
    target: Option<i64>,
) -> GrimoireResult<()> {
    let mut connection = pool.acquire().await?;
    // sqlite ignores `PRAGMA foreign_keys` inside a transaction, and every
    // migration runs inside one. so enforcement has to be switched off here,
    // before BEGIN, for table rebuilds (rename, copy, drop) to be safe: with
    // enforcement on, dropping a parent table fires ON DELETE CASCADE on its
    // children and rewrites their foreign keys to point at the renamed table.
    // the check inside `migrate_in_transaction` replaces the enforcement.
    connection.execute("PRAGMA foreign_keys = OFF").await?;
    let migrated = migrate_in_transaction(&mut connection, migrator, view_scripts, target).await;
    // the transaction (if any) is already finished or rolled back here, so
    // this pragma takes effect before the connection goes back to the pool.
    // migrations may opt into legacy_alter_table for a rename; it is a
    // connection flag that a rollback does not undo.
    let restored = connection
        .execute("PRAGMA legacy_alter_table = OFF; PRAGMA foreign_keys = ON")
        .await;
    if restored.is_err() {
        drop(connection.detach());
    }
    migrated?;
    restored?;
    Ok(())
}

async fn migrate_in_transaction(
    connection: &mut sqlx::SqliteConnection,
    migrator: &Migrator,
    view_scripts: &[views::View],
    target: Option<i64>,
) -> GrimoireResult<()> {
    // temporary boot-timing instrumentation (see slow-tauri-boot investigation) —
    // logs elapsed ms per step so a slow boot can be narrowed down without guessing.
    let step_start = std::time::Instant::now();
    let state = crate::migration_state::migration_state(connection, migrator).await?;
    if state.is_newer_than_binary() {
        return Err(GrimoireError::ProcessingFailed {
            message: format!(
                "this database was migrated to version {} by a newer freqhole; this build only knows version {}. upgrade freqhole before opening it",
                state.applied.unwrap_or_default(),
                state.target
            ),
        });
    }
    // pre-existing violations (for example a row orphaned long ago) must not
    // block an upgrade; only violations introduced by this run are an error.
    let violations_before = if state.is_pending() && state.has_existing_data() {
        Some(crate::migration_state::foreign_key_violations(connection).await?)
    } else {
        None
    };
    let mut transaction = sqlx::Connection::begin_with(connection, "BEGIN IMMEDIATE").await?;

    // drop all views BEFORE running migrations.
    //
    // why: migrations that rebuild a table (e.g. CREATE _new + DROP old +
    // RENAME) cannot run while a view references the old table on stricter
    // sqlite builds (notably the older sqlite shipped with android). dropping
    // the views up front removes the dependency; they are recreated below
    // from the embedded view scripts after migrations finish.
    //
    // keep drops, migrations and recreation in one transaction: validation
    // failures must preserve existing views, and readers must not see the gap.
    //
    // we query sqlite_schema instead of only dropping views::ALL so legacy
    // views (for example old taxonomy views like `genre_query_view`) cannot
    // block table rebuild migrations.
    let existing_views = sqlx::query_scalar!(
        r#"SELECT name AS "name!" FROM sqlite_schema
           WHERE type = 'view' AND name NOT LIKE 'sqlite_%'"#,
    )
    .fetch_all(&mut *transaction)
    .await?;

    for view_name in existing_views {
        let escaped = view_name.replace('"', "\"\"");
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "DROP VIEW IF EXISTS \"{}\";",
            escaped
        )))
        .execute(&mut *transaction)
        .await?;
    }
    tracing::info!(elapsed_ms = %step_start.elapsed().as_millis(), "boot: dropped existing views");

    // run migrations
    let step_start = std::time::Instant::now();
    if let Err(error) = migrator.run_direct(target, &mut *transaction, false).await {
        return Err(match error {
            sqlx::migrate::MigrateError::VersionMismatch(version) => {
                GrimoireError::MigrationChecksumMismatch { version }
            }
            other => other.into(),
        });
    }
    tracing::info!(elapsed_ms = %step_start.elapsed().as_millis(), "boot: sqlx migrate! done");

    if let Some(before) = violations_before {
        let after = crate::migration_state::foreign_key_violations(&mut transaction).await?;
        let introduced: Vec<_> = after.difference(&before).collect();
        if let Some((table, rowid, parent, _)) = introduced.first() {
            return Err(GrimoireError::MigrationForeignKeyViolations {
                count: introduced.len(),
                sample: format!("{table} row {rowid:?} -> missing {parent} row"),
            });
        }
    }

    // recreate views in dependency order. each .sql has DROP IF EXISTS +
    // CREATE, so we use Executor::execute on the raw &str which runs all
    // statements in the script (sqlx::query() only runs the first).
    let step_start = std::time::Instant::now();
    for view in view_scripts {
        transaction.execute(view.sql).await?;
    }
    transaction.commit().await?;
    tracing::info!(elapsed_ms = %step_start.elapsed().as_millis(), "boot: recreated views");

    Ok(())
}

/// connect to the main grimoire database
/// returns a clone of the singleton pool (cheap - just Arc clone)
/// PRAGMAs are only run once on first connection
pub(crate) async fn connect() -> GrimoireResult<SqlitePool> {
    let pool = MAIN_POOL
        .get_or_try_init(|| async { create_main_pool().await })
        .await?;
    Ok(pool.clone())
}

/// internal: create and configure the main database pool
async fn create_main_pool() -> GrimoireResult<SqlitePool> {
    let config = get_config();
    let db_path = config.database_path();

    // Check that database file exists
    if !db_path.exists() {
        return Err(GrimoireError::DatabaseNotFound(format!(
            "Database file does not exist: {}\n\
             Run: grimoire config init",
            db_path.display()
        )));
    }

    // built via SqliteConnectOptions (not a hand-formatted "sqlite:{path}"
    // string) so windows paths (drive letters, backslashes) parse correctly.
    let connect_options = SqliteConnectOptions::new()
        .filename(&db_path)
        .create_if_missing(true);
    let pool = SqlitePoolOptions::new()
        .max_connections(config.database.max_connections)
        .acquire_timeout(std::time::Duration::from_secs(
            config.database.acquire_timeout_seconds,
        ))
        .idle_timeout(std::time::Duration::from_secs(
            config.database.idle_timeout_seconds,
        ))
        .connect_with(connect_options)
        .await?;

    // Configure SQLite settings via PRAGMA statements (runs ONCE)
    sqlx::query("PRAGMA journal_mode = WAL")
        .execute(&pool)
        .await?;
    sqlx::query("PRAGMA synchronous = NORMAL")
        .execute(&pool)
        .await?;
    sqlx::query("PRAGMA foreign_keys = ON")
        .execute(&pool)
        .await?;

    tracing::debug!("database pool initialized: {}", db_path.display());
    Ok(pool)
}

/// connect to the blob_data database (separate file for raw binary storage)
/// returns a clone of the singleton pool (cheap - just Arc clone)
pub(crate) async fn connect_blob_data() -> GrimoireResult<SqlitePool> {
    let pool = BLOB_POOL
        .get_or_try_init(|| async { create_blob_pool().await })
        .await?;
    Ok(pool.clone())
}

/// internal: create and configure the blob_data database pool
async fn create_blob_pool() -> GrimoireResult<SqlitePool> {
    let config = get_config();
    let db_path = config.blob_data_path();

    // create file if it doesn't exist - same SqliteConnectOptions approach
    // as create_main_pool (a hand-formatted "sqlite:{path}" string breaks on
    // windows paths).
    let connect_options = SqliteConnectOptions::new()
        .filename(&db_path)
        .create_if_missing(true);
    let pool = SqlitePoolOptions::new()
        .max_connections(config.database.max_connections)
        .acquire_timeout(std::time::Duration::from_secs(
            config.database.acquire_timeout_seconds,
        ))
        .idle_timeout(std::time::Duration::from_secs(
            config.database.idle_timeout_seconds,
        ))
        .connect_with(connect_options)
        .await?;

    // configure SQLite settings (runs ONCE)
    sqlx::query("PRAGMA journal_mode = WAL")
        .execute(&pool)
        .await?;
    sqlx::query("PRAGMA synchronous = NORMAL")
        .execute(&pool)
        .await?;

    // ensure the table exists: this pool is now opened lazily, on demand,
    // by whichever caller reaches for blob_data first (historical reads,
    // or the reliquary migration tooling) rather than eagerly at every
    // boot, so table creation has to happen here instead of at migration
    // time.
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS blob_data (
            id TEXT PRIMARY KEY,
            data BLOB NOT NULL
        )",
    )
    .execute(&pool)
    .await?;

    tracing::debug!("blob_data pool initialized: {}", db_path.display());
    Ok(pool)
}

/// connect to haruspex's own sqlite database (`haruspex.db`, a sibling of
/// grimoire's own database file under `data_dir`). haruspex owns this
/// database's schema and migrations entirely - `haruspex::sqlite::open` runs
/// them on first connect, so this pool is ready to use as soon as it's
/// returned. returns a clone of the singleton pool (cheap - just Arc clone).
pub async fn connect_haruspex() -> GrimoireResult<SqlitePool> {
    let pool = HARUSPEX_POOL
        .get_or_try_init(|| async { create_haruspex_pool().await })
        .await?;
    Ok(pool.clone())
}

pub async fn haruspex_pool() -> Result<SqlitePool, haruspex::error::StoreError> {
    connect_haruspex().await.map_err(|error| {
        haruspex::error::StoreError::Conflict(format!(
            "failed to open the haruspex database: {error}"
        ))
    })
}

/// internal: open (and migrate) haruspex's database under grimoire's data dir
async fn create_haruspex_pool() -> GrimoireResult<SqlitePool> {
    let config = get_config();
    haruspex::sqlite::open(&config.data_dir)
        .await
        .map_err(|e| GrimoireError::ProcessingFailed {
            message: format!("failed to open haruspex database: {e}"),
        })
}

/// connect to reliquary's own sqlite database (`reliquary.db` by default, a
/// sibling of grimoire's own database file under `data_dir`). reliquary owns
/// this database's schema and migrations entirely - `reliquary::db::open_at`
/// runs them on first connect, so this pool is ready to use as soon as it's
/// returned. returns a clone of the singleton pool (cheap - just Arc clone).
pub(crate) async fn connect_reliquary() -> GrimoireResult<SqlitePool> {
    let pool = RELIQUARY_POOL
        .get_or_try_init(|| async { create_reliquary_pool().await })
        .await?;
    Ok(pool.clone())
}

/// internal: open (and migrate) reliquary's database at its configured path
async fn create_reliquary_pool() -> GrimoireResult<SqlitePool> {
    let step_start = std::time::Instant::now();
    let config = get_config();
    let result = reliquary::db::open_at(&config.reliquary_db_path())
        .await
        .map_err(|e| GrimoireError::ProcessingFailed {
            message: format!("failed to open reliquary database: {e}"),
        });
    tracing::info!(elapsed_ms = %step_start.elapsed().as_millis(), "boot: reliquary::db::open_at done");
    result
}

/// the shared iroh-blobs storage node (fs_store + gc-protection), backed by
/// reliquary's blobz metadata store. lazily initialized on first use, like
/// every other pool in this file.
pub(crate) async fn storage_node() -> GrimoireResult<&'static reliquary::StorageNode> {
    STORAGE_NODE
        .get_or_try_init(|| async {
            let step_start = std::time::Instant::now();
            let reliquary_pool = connect_reliquary().await?;
            let config = get_config();
            let blobz: std::sync::Arc<dyn reliquary::blobz::BlobStore> = std::sync::Arc::new(
                reliquary::blobz::SqliteBlobStore::new(reliquary_pool, &config.data_dir),
            );
            let result = reliquary::StorageNode::init_local(
                &config.data_dir,
                blobz,
                reliquary::StorageNodeOptions::default(),
            )
            .await
            .map_err(|e| GrimoireError::ProcessingFailed {
                message: format!("failed to initialize storage node: {}", e),
            });
            tracing::info!(elapsed_ms = %step_start.elapsed().as_millis(), "boot: StorageNode::init_local done (first call, lazily triggered)");
            result
        })
        .await
}

/// cleanly shut down the shared storage node's blob store, flushing pending
/// writes. only for the process's exit path - the store can't be reopened,
/// so every later blob operation fails. does nothing if the node was never
/// initialized (no point booting it just to close it).
pub async fn shutdown_storage_node() {
    let Some(node) = STORAGE_NODE.get() else {
        return;
    };
    match node.shutdown().await {
        Ok(()) => tracing::info!("storage node shut down"),
        Err(e) => tracing::warn!(error = %e, "storage node shutdown failed"),
    }
}

/// the shared chunked-upload session tracker: bytes accumulate into a temp
/// file across multiple calls (e.g. one http/ipc request per chunk), then
/// get adopted into the storage node's blobz store once the upload
/// completes. lazily initialized on first use, like every other singleton
/// in this file.
pub(crate) async fn chunked_import() -> &'static reliquary::ChunkedImport {
    CHUNKED_IMPORT
        .get_or_init(|| async {
            reliquary::ChunkedImport::new(get_config().temp_dir().join("uploads"))
        })
        .await
}

/// this node's live registry of OUTGOING blob transfers (this node serving
/// a blob to a peer over iroh-blobs) - fed by `federation::transport::
/// endpoint`'s `build_gated_blobs_events` wiring, read by the
/// `p2p_get_active_transfers` tauri command. mirrors midden's wasm-side
/// `get_active_transfers()`. lazily
/// initialized on first use, like every other singleton in this file.
pub(crate) async fn transfer_registry() -> std::sync::Arc<reliquary::gate::TransferRegistry> {
    TRANSFER_REGISTRY
        .get_or_init(|| async { reliquary::gate::TransferRegistry::new() })
        .await
        .clone()
}

#[cfg(test)]
mod tests {
    use super::*;
    use sqlx::sqlite::SqliteJournalMode;

    const PARENT_AND_CHILD: &str = "CREATE TABLE parent (id INTEGER PRIMARY KEY, name TEXT);
         CREATE TABLE child (
             id INTEGER PRIMARY KEY,
             parent_id INTEGER NOT NULL REFERENCES parent(id) ON DELETE CASCADE
         );";

    // a migrator built from files written to a temp dir, newest last.
    async fn migrator_from(files: &[(&str, &str)]) -> (tempfile::TempDir, Migrator) {
        let directory = tempfile::tempdir().unwrap();
        for (name, sql) in files {
            std::fs::write(directory.path().join(name), sql).unwrap();
        }
        let migrator = Migrator::new(directory.path()).await.unwrap();
        (directory, migrator)
    }

    async fn memory_pool() -> SqlitePool {
        SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn rebuilding_a_parent_table_keeps_children_and_foreign_keys() {
        let pool = memory_pool().await;
        let (_first_dir, first) = migrator_from(&[("001_create.sql", PARENT_AND_CHILD)]).await;
        run_migrator(&pool, &first, &[]).await.unwrap();
        sqlx::query("INSERT INTO parent VALUES (1, 'a')")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO child VALUES (1, 1)")
            .execute(&pool)
            .await
            .unwrap();

        // the rebuild recipe from the sqlite docs: create the new table, copy,
        // drop the old one, then rename the new one into place. with
        // enforcement on, the drop would cascade-delete the child.
        let (_second_dir, second) = migrator_from(&[
            ("001_create.sql", PARENT_AND_CHILD),
            (
                "002_rebuild.sql",
                "CREATE TABLE parent_new (id INTEGER PRIMARY KEY, name TEXT NOT NULL DEFAULT '');
                 INSERT INTO parent_new (id, name) SELECT id, name FROM parent;
                 DROP TABLE parent;
                 ALTER TABLE parent_new RENAME TO parent;",
            ),
        ])
        .await;
        run_migrator(&pool, &second, &[]).await.unwrap();

        let children = sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM child")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(children, 1);
        let referenced = sqlx::query_scalar::<_, String>(
            r#"SELECT "table" FROM pragma_foreign_key_list('child')"#,
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(referenced, "parent");
        let enforcing = sqlx::query_scalar::<_, i64>("PRAGMA foreign_keys")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(enforcing, 1, "enforcement is restored after migrating");
    }

    #[tokio::test]
    async fn renaming_a_parent_out_of_the_way_is_caught_before_it_commits() {
        let pool = memory_pool().await;
        let (_first_dir, first) = migrator_from(&[("001_create.sql", PARENT_AND_CHILD)]).await;
        run_migrator(&pool, &first, &[]).await.unwrap();
        // renaming the old parent first makes sqlite repoint the child at the
        // renamed table, which is then dropped. the foreign key check catches
        // the dangling reference and rolls back.
        let (_second_dir, second) = migrator_from(&[
            ("001_create.sql", PARENT_AND_CHILD),
            (
                "002_rebuild.sql",
                "ALTER TABLE parent RENAME TO parent_old;
                 CREATE TABLE parent (id INTEGER PRIMARY KEY, name TEXT);
                 DROP TABLE parent_old;",
            ),
        ])
        .await;
        sqlx::query("INSERT INTO parent VALUES (1, 'a')")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO child VALUES (1, 1)")
            .execute(&pool)
            .await
            .unwrap();
        let error = run_migrator(&pool, &second, &[]).await.unwrap_err();
        assert!(matches!(
            error,
            GrimoireError::MigrationForeignKeyViolations { .. }
        ));
        let parents = sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM parent")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(parents, 1, "rolled back");
    }

    #[tokio::test]
    async fn migration_that_introduces_a_dangling_reference_is_rolled_back() {
        let pool = memory_pool().await;
        let (_first_dir, first) = migrator_from(&[("001_create.sql", PARENT_AND_CHILD)]).await;
        run_migrator(&pool, &first, &[]).await.unwrap();
        // a violation that already exists must not block the upgrade
        sqlx::query("PRAGMA foreign_keys = OFF")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO child VALUES (1, 99)")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("PRAGMA foreign_keys = ON")
            .execute(&pool)
            .await
            .unwrap();
        let (_ok_dir, harmless) = migrator_from(&[
            ("001_create.sql", PARENT_AND_CHILD),
            ("002_noop.sql", "CREATE TABLE unrelated (id INTEGER);"),
        ])
        .await;
        run_migrator(&pool, &harmless, &[]).await.unwrap();

        let (_bad_dir, bad) = migrator_from(&[
            ("001_create.sql", PARENT_AND_CHILD),
            ("002_noop.sql", "CREATE TABLE unrelated (id INTEGER);"),
            (
                "003_bad.sql",
                "INSERT INTO parent VALUES (1, 'a');
                 INSERT INTO child VALUES (2, 42);",
            ),
        ])
        .await;
        let error = run_migrator(&pool, &bad, &[]).await.unwrap_err();
        assert!(
            matches!(
                error,
                GrimoireError::MigrationForeignKeyViolations { count: 1, .. }
            ),
            "unexpected error: {error:?}"
        );
        let applied = sqlx::query_scalar::<_, i64>("SELECT MAX(version) FROM _sqlx_migrations")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(applied, 2, "the failed migration is not recorded");
        let parents = sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM parent")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(parents, 0, "the failed migration's writes are rolled back");
        let enforcing = sqlx::query_scalar::<_, i64>("PRAGMA foreign_keys")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(enforcing, 1, "enforcement is restored after a failure");
    }

    #[tokio::test]
    async fn edited_applied_migration_reports_its_version() {
        let pool = memory_pool().await;
        let (_first_dir, first) = migrator_from(&[("001_create.sql", PARENT_AND_CHILD)]).await;
        run_migrator(&pool, &first, &[]).await.unwrap();
        let (_edited_dir, edited) = migrator_from(&[(
            "001_create.sql",
            "-- edited\nCREATE TABLE other (id INTEGER);",
        )])
        .await;
        let error = run_migrator(&pool, &edited, &[]).await.unwrap_err();
        assert!(matches!(
            error,
            GrimoireError::MigrationChecksumMismatch { version: 1 }
        ));
    }

    const USER_FK_TABLES: [&str; 8] = [
        "user_favoritez",
        "user_ratingz",
        "listen_sessionz",
        "playback_progressz",
        "playback_sessionz",
        "feed_eventz",
        "music_play_eventz",
        "play_eventz",
    ];

    // table, index and trigger definitions for the tables migration 101
    // rebuilds, with the account foreign keys and formatting stripped so the
    // before and after schemas can be compared.
    async fn normalized_schema(pool: &SqlitePool) -> Vec<(String, String)> {
        let mut schema = Vec::new();
        for table in USER_FK_TABLES {
            let rows = sqlx::query_as::<_, (String, String, String)>(
                "SELECT type, name, sql FROM sqlite_schema WHERE tbl_name = ? AND sql IS NOT NULL",
            )
            .bind(table)
            .fetch_all(pool)
            .await
            .unwrap();
            for (kind, name, sql) in rows {
                let flat = sql
                    .split_whitespace()
                    .collect::<Vec<_>>()
                    .join(" ")
                    .replace('"', "")
                    .to_lowercase()
                    .replace(", foreign key (user_id) references user_accountz(id)", "")
                    .replace(" references user_accountz(id) on delete cascade", "")
                    .replace(" references user_accountz(id)", "");
                schema.push((format!("{kind} {name}"), flat));
            }
        }
        schema.sort();
        schema
    }

    #[tokio::test]
    async fn migration_101_drops_user_foreign_keys_and_changes_nothing_else() {
        let pool = memory_pool().await;
        let mut before = sqlx::migrate!("../migrations");
        before.migrations = std::borrow::Cow::Owned(
            before
                .iter()
                .filter(|migration| migration.version < 101)
                .cloned()
                .collect(),
        );
        run_migrator(&pool, &before, views::ALL).await.unwrap();
        for statement in [
            "INSERT INTO user_accountz (id, username) VALUES ('u1', 'alice')",
            "INSERT INTO user_favoritez (user_id, target_type, target_id) VALUES ('u1', 'song', 's1')",
            "INSERT INTO user_ratingz (user_id, target_type, target_id, rating) VALUES ('u1', 'song', 's1', 5)",
            "INSERT INTO listen_sessionz (user_id, session_type, label) VALUES ('u1', 'song', 'l')",
            "INSERT INTO playback_progressz (user_id, entity_type, entity_id) VALUES ('u1', 'song', 's1')",
            "INSERT INTO playback_sessionz (id, user_id, session_type, label) VALUES ('ps1', 'u1', 'song', 'l')",
            "INSERT INTO feed_eventz (feed_type, session_id, created_by_user_id, created_by_username, title)
             VALUES ('session', 'ps1', 'u1', 'alice', 't')",
            "INSERT INTO music_play_eventz (user_id) VALUES ('u1')",
            "INSERT INTO play_eventz (user_id) VALUES ('u1')",
        ] {
            sqlx::query(statement).execute(&pool).await.unwrap();
        }
        let schema_before = normalized_schema(&pool).await;

        // stop at 101: the cutover and the drop of the account tables come after.
        run_migrator_to(&pool, &MIGRATOR, views::ALL, Some(101))
            .await
            .unwrap();

        for table in USER_FK_TABLES {
            let rows = sqlx::query_scalar::<_, i64>(sqlx::AssertSqlSafe(format!(
                "SELECT COUNT(*) FROM {table}"
            )))
            .fetch_one(&pool)
            .await
            .unwrap();
            assert_eq!(rows, 1, "{table} kept its row");
            let account_keys = sqlx::query_scalar::<_, i64>(
                r#"SELECT COUNT(*) FROM pragma_foreign_key_list(?) WHERE "table" = 'user_accountz'"#,
            )
            .bind(table)
            .fetch_one(&pool)
            .await
            .unwrap();
            assert_eq!(account_keys, 0, "{table} still references user_accountz");
        }
        let schema_after = normalized_schema(&pool).await;
        assert_eq!(schema_after.len(), schema_before.len());
        for (before, after) in schema_before.iter().zip(&schema_after) {
            assert_eq!(before, after);
        }
        let session_key = sqlx::query_scalar::<_, String>(
            r#"SELECT "table" FROM pragma_foreign_key_list('feed_eventz') WHERE "from" = 'session_id'"#,
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(session_key, "playback_sessionz");

        // the row survives deleting its account now that nothing cascades
        sqlx::query("DELETE FROM user_accountz WHERE id = 'u1'")
            .execute(&pool)
            .await
            .unwrap();
        let favorites = sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM user_favoritez")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(favorites, 1);
    }

    #[tokio::test]
    async fn schema_migration_future_is_send() {
        fn assert_send(_: impl Send) {}
        let pool = SqlitePoolOptions::new()
            .connect_lazy("sqlite::memory:")
            .unwrap();
        assert_send(run_schema_migrations(&pool));
    }

    #[tokio::test]
    async fn startup_applies_pending_migrations_with_existing_data_and_views() {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        let mut previous = sqlx::migrate!("../migrations");
        previous.migrations = std::borrow::Cow::Owned(
            previous
                .iter()
                .filter(|migration| migration.version < 98)
                .cloned()
                .collect(),
        );
        previous.run(&pool).await.unwrap();
        sqlx::query!("INSERT INTO media_blobz (id) VALUES ('blob0001')")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query!(
            "INSERT INTO songz (id, media_blob_id, title) VALUES ('song0001', 'blob0001', 'retained')"
        )
        .execute(&pool)
        .await
        .unwrap();
        pool.execute("CREATE VIEW legacy_song_view AS SELECT id FROM songz")
            .await
            .unwrap();
        run_schema_migrations(&pool).await.unwrap();
        assert_eq!(
            sqlx::query_scalar!(
                r#"SELECT song_title AS "title!" FROM song_query_view WHERE song_id = 'song0001'"#
            )
            .fetch_one(&pool)
            .await
            .unwrap(),
            "retained"
        );
        assert_eq!(
            sqlx::query_scalar!("SELECT COUNT(*) FROM library_sourcez")
                .fetch_one(&pool)
                .await
                .unwrap(),
            0
        );
    }

    #[tokio::test]
    async fn concurrent_readers_keep_views_during_startup() {
        let directory = tempfile::tempdir().unwrap();
        let pool = SqlitePoolOptions::new()
            .max_connections(2)
            .connect_with(
                SqliteConnectOptions::new()
                    .filename(directory.path().join("schema.db"))
                    .create_if_missing(true)
                    .journal_mode(SqliteJournalMode::Wal),
            )
            .await
            .unwrap();
        run_schema_migrations(&pool).await.unwrap();
        let names = sqlx::query_scalar!(
            r#"SELECT name AS "name!" FROM sqlite_schema WHERE type = 'view' ORDER BY name"#
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        tokio::join!(
            async {
                for _ in 0..5 {
                    run_schema_migrations(&pool).await.unwrap();
                }
            },
            async {
                for _ in 0..100 {
                    for name in &names {
                        let escaped = name.replace('"', "\"\"");
                        sqlx::query(sqlx::AssertSqlSafe(format!(
                            "SELECT * FROM \"{escaped}\" LIMIT 0"
                        )))
                        .execute(&pool)
                        .await
                        .unwrap();
                    }
                }
            }
        );
        pool.close().await;
    }

    #[tokio::test]
    async fn failed_migration_validation_preserves_existing_views() {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        run_schema_migrations(&pool).await.unwrap();
        let original = sqlx::query!(
            r#"SELECT name AS "name!", sql AS "sql!" FROM sqlite_schema
               WHERE type = 'view' ORDER BY name"#
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        sqlx::query!("UPDATE _sqlx_migrations SET checksum = X'00' WHERE version = 98")
            .execute(&pool)
            .await
            .unwrap();
        assert!(run_schema_migrations(&pool).await.is_err());
        for view in original {
            let restored = sqlx::query_scalar!(
                r#"SELECT sql AS "sql!" FROM sqlite_schema WHERE type = 'view' AND name = ?"#,
                view.name
            )
            .fetch_one(&pool)
            .await
            .unwrap();
            assert_eq!(restored, view.sql);
            let name = view.name.replace('"', "\"\"");
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "SELECT * FROM \"{name}\" LIMIT 0"
            )))
            .execute(&pool)
            .await
            .unwrap();
        }
    }

    #[tokio::test]
    async fn startup_restores_all_views_idempotently() {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        // views live in migrations/views/, never in numbered migrations
        sqlx::migrate!("../migrations").run(&pool).await.unwrap();
        let from_migrations = sqlx::query_scalar!(
            r#"SELECT COUNT(*) AS "count!: i64" FROM sqlite_schema WHERE type = 'view'"#
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(from_migrations, 0);

        run_schema_migrations(&pool).await.unwrap();
        let original = sqlx::query!(
            r#"SELECT name AS "name!", sql AS "sql!" FROM sqlite_schema
               WHERE type = 'view' ORDER BY name"#
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        for _ in 0..3 {
            run_schema_migrations(&pool).await.unwrap();
            for view in &original {
                let restored = sqlx::query_scalar!(
                    r#"SELECT sql AS "sql!" FROM sqlite_schema WHERE type = 'view' AND name = ?"#,
                    view.name
                )
                .fetch_one(&pool)
                .await
                .unwrap();
                assert_eq!(restored, view.sql, "{}", view.name);
            }
            let names = sqlx::query_scalar!(
                r#"SELECT name AS "name!" FROM sqlite_schema WHERE type = 'view' ORDER BY name"#
            )
            .fetch_all(&pool)
            .await
            .unwrap();
            assert_eq!(names.len(), 14);
            for name in names {
                let escaped = name.replace('"', "\"\"");
                sqlx::query(sqlx::AssertSqlSafe(format!(
                    "SELECT * FROM \"{escaped}\" LIMIT 0"
                )))
                .execute(&pool)
                .await
                .unwrap();
            }
        }
    }
}
