//! helpers around the embedded sqlx migrator: what is applied, what is
//! pending, and which foreign key violations exist. shared by the schema
//! runner in `database.rs` and the pre-migration backup.

use std::collections::BTreeSet;

use sqlx::migrate::Migrator;
use sqlx::{Row, SqliteConnection};

use crate::error::GrimoireResult;

/// the main database migrations, embedded at compile time.
pub(crate) static MIGRATOR: Migrator = sqlx::migrate!("../migrations");

/// where a database stands relative to a migrator.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MigrationState {
    /// highest applied migration version, or `None` for a database that has
    /// never had a migration applied (fresh file).
    pub applied: Option<i64>,
    /// highest version the binary knows about.
    pub target: i64,
}

impl MigrationState {
    /// a database that already holds applied migrations, so it holds user data
    /// worth protecting before anything else is applied to it.
    pub fn has_existing_data(&self) -> bool {
        self.applied.is_some()
    }

    /// true when the binary knows of migrations this database has not applied.
    pub fn is_pending(&self) -> bool {
        self.applied.is_none_or(|applied| applied < self.target)
    }

    /// true when the database has migrations this binary has never heard of,
    /// meaning it was written by a newer version of the app.
    pub fn is_newer_than_binary(&self) -> bool {
        self.applied.is_some_and(|applied| applied > self.target)
    }
}

/// read the applied/target migration versions for `migrator`.
pub async fn migration_state(
    connection: &mut SqliteConnection,
    migrator: &Migrator,
) -> GrimoireResult<MigrationState> {
    let target = migrator
        .iter()
        .filter(|migration| !migration.migration_type.is_down_migration())
        .map(|migration| migration.version)
        .max()
        .unwrap_or(0);
    let table = migrator.table_name.to_string();
    let has_table = sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*) FROM sqlite_schema WHERE type = 'table' AND name = ?",
    )
    .bind(&table)
    .fetch_one(&mut *connection)
    .await?
        > 0;
    if !has_table {
        return Ok(MigrationState {
            applied: None,
            target,
        });
    }
    // the table name comes from the migrator, never from user input
    let applied = sqlx::query_scalar::<_, Option<i64>>(sqlx::AssertSqlSafe(format!(
        "SELECT MAX(version) FROM \"{}\" WHERE success = 1",
        table.replace('"', "\"\"")
    )))
    .fetch_one(&mut *connection)
    .await?;
    Ok(MigrationState { applied, target })
}

/// one row of `PRAGMA foreign_key_check`: (child table, child rowid, parent
/// table, foreign key index).
pub type ForeignKeyViolation = (String, Option<i64>, String, i64);

/// every current foreign key violation in the database.
pub async fn foreign_key_violations(
    connection: &mut SqliteConnection,
) -> GrimoireResult<BTreeSet<ForeignKeyViolation>> {
    let rows = sqlx::query("PRAGMA foreign_key_check")
        .fetch_all(&mut *connection)
        .await?;
    let mut violations = BTreeSet::new();
    for row in rows {
        violations.insert((
            row.try_get::<String, _>(0)?,
            row.try_get::<Option<i64>, _>(1)?,
            row.try_get::<String, _>(2)?,
            row.try_get::<i64, _>(3)?,
        ));
    }
    Ok(violations)
}

#[cfg(test)]
mod tests {
    use super::*;
    use sqlx::sqlite::SqlitePoolOptions;
    use sqlx::Acquire;

    #[tokio::test]
    async fn fresh_database_is_pending_without_existing_data() {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        let mut connection = pool.acquire().await.unwrap();
        let state = migration_state(connection.acquire().await.unwrap(), &MIGRATOR)
            .await
            .unwrap();
        assert!(state.is_pending());
        assert!(!state.has_existing_data());
    }

    #[tokio::test]
    async fn migrated_database_is_current_and_a_newer_one_is_detected() {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        MIGRATOR.run(&pool).await.unwrap();
        let mut connection = pool.acquire().await.unwrap();
        let state = migration_state(&mut connection, &MIGRATOR).await.unwrap();
        assert!(state.has_existing_data());
        assert!(!state.is_pending());
        assert!(!state.is_newer_than_binary());

        sqlx::query("INSERT INTO _sqlx_migrations VALUES (999999, 'future', 1, 1, X'00', 1)")
            .execute(&mut *connection)
            .await
            .unwrap();
        let state = migration_state(&mut connection, &MIGRATOR).await.unwrap();
        assert!(state.is_newer_than_binary());
    }
}
