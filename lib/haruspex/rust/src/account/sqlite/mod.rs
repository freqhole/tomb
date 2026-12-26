use async_trait::async_trait;
use sqlx::{SqliteConnection, SqlitePool};
use uuid::Uuid;

use super::{Account, AccountQuery, AccountStore};
use crate::acl::Role;
use crate::error::StoreError;

pub(crate) mod admin;

pub struct SqliteAccountStore {
    pub(super) pool: SqlitePool,
}

impl SqliteAccountStore {
    pub fn new(pool: SqlitePool) -> Self {
        Self { pool }
    }
}

#[derive(sqlx::FromRow)]
struct AccountRow {
    id: String,
    username: Option<String>,
    created_at: i64,
    metadata: Option<String>,
    deleted_at: Option<i64>,
    role: String,
}

impl TryFrom<AccountRow> for Account {
    type Error = StoreError;

    fn try_from(row: AccountRow) -> Result<Self, Self::Error> {
        Ok(Self {
            id: Uuid::parse_str(&row.id)
                .map_err(|e| StoreError::Conflict(format!("invalid identity id: {e}")))?,
            username: row
                .username
                .ok_or_else(|| StoreError::Conflict("account has no username".to_string()))?,
            role: Role::parse(&row.role)
                .ok_or_else(|| StoreError::Conflict(format!("invalid role: {}", row.role)))?,
            created_at: row.created_at,
            deleted_at: row.deleted_at,
            metadata: row.metadata.map(|m| serde_json::from_str(&m)).transpose()?,
        })
    }
}

// an account is an identity with an instance grant. the grant resource id is
// empty, matching `Resource::instance()`.
pub(crate) const SELECT: &str =
    "SELECT i.id, i.username, i.created_at, i.metadata, i.deleted_at, g.role \
    FROM identityz i \
    JOIN role_grantz g ON g.subject_kind = 'identity' AND g.subject_id = i.id \
        AND g.resource_kind = 'instance' AND g.resource_id = ''";

pub(super) const UPSERT_GRANT: &str = "INSERT INTO role_grantz \
    (id, subject_kind, subject_id, resource_kind, resource_id, role, granted_by, granted_at, expires_at) \
    VALUES (?1, 'identity', ?2, 'instance', '', ?3, ?4, ?5, NULL) \
    ON CONFLICT(subject_kind, subject_id, resource_kind, resource_id) DO UPDATE SET \
        role = excluded.role, granted_by = excluded.granted_by, \
        granted_at = excluded.granted_at, expires_at = NULL";

fn conflict_on_duplicate(error: sqlx::Error) -> StoreError {
    match error {
        sqlx::Error::Database(db) if db.is_unique_violation() => {
            StoreError::Conflict("account id or username already exists".to_string())
        }
        error => error.into(),
    }
}

impl SqliteAccountStore {
    async fn account(&self, id: Uuid) -> Result<Account, StoreError> {
        self.get(id).await?.ok_or(StoreError::NotFound)
    }
}

/// read one account on an existing connection or transaction.
pub(crate) async fn get_on(
    connection: &mut SqliteConnection,
    id: Uuid,
) -> Result<Option<Account>, StoreError> {
    let row: Option<AccountRow> =
        sqlx::query_as(sqlx::AssertSqlSafe(format!("{SELECT} WHERE i.id = ?1")))
            .bind(id.to_string())
            .fetch_optional(connection)
            .await?;
    row.map(TryInto::try_into).transpose()
}

/// the oldest active root account on an existing connection or transaction.
pub(super) async fn first_root_on(
    connection: &mut SqliteConnection,
) -> Result<Option<Account>, StoreError> {
    let row: Option<AccountRow> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "{SELECT} WHERE g.role = 'root' AND i.deleted_at IS NULL \
         ORDER BY i.created_at ASC, i.id LIMIT 1"
    )))
    .fetch_optional(connection)
    .await?;
    row.map(TryInto::try_into).transpose()
}

#[async_trait]
impl AccountStore for SqliteAccountStore {
    async fn create(&self, account: Account, granted_by: &str) -> Result<Account, StoreError> {
        let metadata = account
            .metadata
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        sqlx::query(
            "INSERT INTO identityz (id, username, created_at, metadata, deleted_at) VALUES (?1, ?2, ?3, ?4, ?5)",
        )
        .bind(account.id.to_string())
        .bind(&account.username)
        .bind(account.created_at)
        .bind(&metadata)
        .bind(account.deleted_at)
        .execute(&mut *tx)
        .await
        .map_err(conflict_on_duplicate)?;
        sqlx::query(UPSERT_GRANT)
            .bind(Uuid::new_v4().to_string())
            .bind(account.id.to_string())
            .bind(account.role.as_str())
            .bind(granted_by)
            .bind(account.created_at)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(account)
    }

    async fn get(&self, id: Uuid) -> Result<Option<Account>, StoreError> {
        let mut connection = self.pool.acquire().await?;
        get_on(&mut connection, id).await
    }

    async fn find_by_username(&self, username: &str) -> Result<Option<Account>, StoreError> {
        let row: Option<AccountRow> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
            "{SELECT} WHERE i.username = ?1"
        )))
        .bind(username)
        .fetch_optional(&self.pool)
        .await?;
        row.map(TryInto::try_into).transpose()
    }

    async fn find_by_metadata_text(
        &self,
        key: &str,
        value: &str,
    ) -> Result<Option<Account>, StoreError> {
        let row: Option<AccountRow> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
            "{SELECT}, json_each(i.metadata) AS item \
             WHERE json_valid(i.metadata) AND json_type(i.metadata) = 'object' \
             AND item.key = ?1 AND item.type = 'text' AND item.value = ?2 \
             ORDER BY i.created_at ASC LIMIT 1"
        )))
        .bind(key)
        .bind(value)
        .fetch_optional(&self.pool)
        .await?;
        row.map(TryInto::try_into).transpose()
    }

    async fn list(&self, query: &AccountQuery) -> Result<Vec<Account>, StoreError> {
        let rows: Vec<AccountRow> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
            "{SELECT} WHERE (?1 IS NULL OR i.username LIKE ?1) AND (?2 IS NULL OR g.role = ?2) \
             AND (?3 = 1 OR i.deleted_at IS NULL) \
             ORDER BY i.created_at DESC, i.id LIMIT COALESCE(?4, -1) OFFSET COALESCE(?5, 0)"
        )))
        .bind(query.username_contains.as_ref().map(|u| format!("%{u}%")))
        .bind(query.role.map(|role| role.as_str()))
        .bind(query.include_deleted)
        .bind(query.limit.map(i64::from))
        .bind(query.offset.map(i64::from))
        .fetch_all(&self.pool)
        .await?;
        rows.into_iter().map(TryInto::try_into).collect()
    }

    async fn first_root(&self) -> Result<Option<Account>, StoreError> {
        let mut connection = self.pool.acquire().await?;
        first_root_on(&mut connection).await
    }

    async fn set_role(
        &self,
        identity_id: Uuid,
        role: Role,
        granted_by: &str,
        now: i64,
    ) -> Result<(), StoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let exists: bool =
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM identityz WHERE id = ?1)")
                .bind(identity_id.to_string())
                .fetch_one(&mut *tx)
                .await?;
        if !exists {
            return Err(StoreError::NotFound);
        }
        sqlx::query(UPSERT_GRANT)
            .bind(Uuid::new_v4().to_string())
            .bind(identity_id.to_string())
            .bind(role.as_str())
            .bind(granted_by)
            .bind(now)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(())
    }

    async fn rename(&self, id: Uuid, username: &str) -> Result<Account, StoreError> {
        let changed = sqlx::query(
            "UPDATE identityz SET username = ?1 WHERE id = ?2 AND EXISTS \
             (SELECT 1 FROM role_grantz WHERE subject_kind = 'identity' AND subject_id = ?2 \
              AND resource_kind = 'instance' AND resource_id = '')",
        )
        .bind(username)
        .bind(id.to_string())
        .execute(&self.pool)
        .await
        .map_err(conflict_on_duplicate)?;
        if changed.rows_affected() == 0 {
            return Err(StoreError::NotFound);
        }
        self.account(id).await
    }

    async fn patch_metadata(
        &self,
        id: Uuid,
        patch: serde_json::Value,
    ) -> Result<Account, StoreError> {
        if !patch.is_object() {
            return Err(StoreError::Conflict(
                "metadata patch must be a json object".to_string(),
            ));
        }
        let changed = sqlx::query(
            "UPDATE identityz SET metadata = json_patch(COALESCE(metadata, '{}'), ?1) WHERE id = ?2 \
             AND EXISTS (SELECT 1 FROM role_grantz WHERE subject_kind = 'identity' AND subject_id = ?2 \
              AND resource_kind = 'instance' AND resource_id = '')",
        )
        .bind(patch.to_string())
        .bind(id.to_string())
        .execute(&self.pool)
        .await?;
        if changed.rows_affected() == 0 {
            return Err(StoreError::NotFound);
        }
        self.account(id).await
    }

    async fn set_deleted_at(
        &self,
        id: Uuid,
        deleted_at: Option<i64>,
    ) -> Result<Account, StoreError> {
        let changed = sqlx::query(
            "UPDATE identityz SET deleted_at = CASE WHEN ?1 IS NULL THEN NULL \
             ELSE COALESCE(deleted_at, ?1) END WHERE id = ?2 AND EXISTS \
             (SELECT 1 FROM role_grantz WHERE subject_kind = 'identity' AND subject_id = ?2 \
              AND resource_kind = 'instance' AND resource_id = '')",
        )
        .bind(deleted_at)
        .bind(id.to_string())
        .execute(&self.pool)
        .await?;
        if changed.rows_affected() == 0 {
            return Err(StoreError::NotFound);
        }
        self.account(id).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn account(username: &str, role: Role, created_at: i64) -> Account {
        Account {
            id: Uuid::new_v4(),
            username: username.to_string(),
            role,
            created_at,
            deleted_at: None,
            metadata: None,
        }
    }

    #[tokio::test]
    async fn create_lookup_rename_role_and_soft_delete() {
        let store = SqliteAccountStore::new(crate::sqlite::test_pool().await);
        let root = store
            .create(account("freqroot", Role::Root, 1), "setup")
            .await
            .unwrap();
        let alice = store
            .create(account("alice", Role::Member, 2), "setup")
            .await
            .unwrap();
        assert_eq!(store.first_root().await.unwrap(), Some(root.clone()));
        assert_eq!(store.get(alice.id).await.unwrap(), Some(alice.clone()));
        assert_eq!(
            store.find_by_username("alice").await.unwrap(),
            Some(alice.clone())
        );

        assert!(matches!(
            store
                .create(account("alice", Role::Viewer, 3), "setup")
                .await,
            Err(StoreError::Conflict(_))
        ));
        assert!(matches!(
            store.rename(alice.id, "freqroot").await,
            Err(StoreError::Conflict(_))
        ));
        assert_eq!(
            store.rename(alice.id, "alicia").await.unwrap().username,
            "alicia"
        );

        store
            .set_role(alice.id, Role::Admin, "admin", 10)
            .await
            .unwrap();
        assert_eq!(
            store.get(alice.id).await.unwrap().unwrap().role,
            Role::Admin
        );
        assert!(matches!(
            store
                .set_role(Uuid::new_v4(), Role::Admin, "admin", 10)
                .await,
            Err(StoreError::NotFound)
        ));

        let deleted = store.set_deleted_at(alice.id, Some(20)).await.unwrap();
        assert_eq!(deleted.deleted_at, Some(20));
        // deleting again keeps the first timestamp; restoring clears it.
        assert_eq!(
            store
                .set_deleted_at(alice.id, Some(30))
                .await
                .unwrap()
                .deleted_at,
            Some(20)
        );
        assert_eq!(
            store
                .set_deleted_at(alice.id, None)
                .await
                .unwrap()
                .deleted_at,
            None
        );
    }

    #[tokio::test]
    async fn list_filters_and_pages_newest_first_and_ignores_non_accounts() {
        let pool = crate::sqlite::test_pool().await;
        let store = SqliteAccountStore::new(pool.clone());
        for (name, role, at) in [
            ("alice", Role::Member, 1),
            ("bob", Role::Viewer, 2),
            ("carol", Role::Member, 3),
        ] {
            store.create(account(name, role, at), "t").await.unwrap();
        }
        let carol = store.find_by_username("carol").await.unwrap().unwrap();
        store.set_deleted_at(carol.id, Some(9)).await.unwrap();
        // a peer identity with no instance grant is not an account.
        sqlx::query("INSERT INTO identityz (id, username, created_at) VALUES (?1, 'peer', 5)")
            .bind(Uuid::new_v4().to_string())
            .execute(&pool)
            .await
            .unwrap();

        let names =
            |accounts: Vec<Account>| accounts.into_iter().map(|a| a.username).collect::<Vec<_>>();
        let all = AccountQuery::default();
        assert_eq!(names(store.list(&all).await.unwrap()), ["bob", "alice"]);
        let with_deleted = AccountQuery {
            include_deleted: true,
            ..Default::default()
        };
        assert_eq!(
            names(store.list(&with_deleted).await.unwrap()),
            ["carol", "bob", "alice"]
        );
        let members = AccountQuery {
            role: Some(Role::Member),
            ..Default::default()
        };
        assert_eq!(names(store.list(&members).await.unwrap()), ["alice"]);
        let search = AccountQuery {
            username_contains: Some("o".into()),
            ..Default::default()
        };
        assert_eq!(names(store.list(&search).await.unwrap()), ["bob"]);
        let page = AccountQuery {
            limit: Some(1),
            offset: Some(1),
            ..Default::default()
        };
        assert_eq!(names(store.list(&page).await.unwrap()), ["alice"]);
    }

    #[tokio::test]
    async fn metadata_patch_and_lookup() {
        let store = SqliteAccountStore::new(crate::sqlite::test_pool().await);
        let alice = store
            .create(account("alice", Role::Member, 1), "t")
            .await
            .unwrap();
        store
            .patch_metadata(alice.id, serde_json::json!({"external_id": "abc"}))
            .await
            .unwrap();
        let patched = store
            .patch_metadata(alice.id, serde_json::json!({"avatar_url": "u"}))
            .await
            .unwrap();
        assert_eq!(
            patched.metadata,
            Some(serde_json::json!({"external_id": "abc", "avatar_url": "u"}))
        );
        assert_eq!(
            store
                .find_by_metadata_text("external_id", "abc")
                .await
                .unwrap()
                .map(|a| a.id),
            Some(alice.id)
        );
        assert!(store
            .find_by_metadata_text("external_id", "x")
            .await
            .unwrap()
            .is_none());
    }
}
