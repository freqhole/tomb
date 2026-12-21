//! sqlite-backed `InviteStore`.

use async_trait::async_trait;
use sqlx::SqlitePool;
use uuid::Uuid;

use super::store::{InviteCode, InviteCodeType, InviteManagementStore, InviteStore};
use crate::acl::Role;
use crate::error::StoreError;
use crate::identity::DeviceNode;

mod admin;

pub struct SqliteInviteStore {
    pub(super) pool: SqlitePool,
}

impl SqliteInviteStore {
    pub fn new(pool: SqlitePool) -> Self {
        Self { pool }
    }

    /// redeem an account-link code and link the transport-authenticated device
    /// in one transaction. callers must authenticate the node and authorize
    /// the account link before supplying it.
    pub async fn redeem_account_link_device(
        &self,
        code: &str,
        device: DeviceNode,
        now: i64,
    ) -> Result<DeviceNode, StoreError> {
        let identity_id = device.identity_id;
        self.redeem_account_link(code, identity_id, Some(device), now)
            .await?
            .ok_or_else(|| StoreError::Conflict("linked device is missing".to_string()))
    }

    /// redeem an account-link code for its active target, optionally linking
    /// a transport-authenticated device in the same transaction.
    pub async fn redeem_account_link(
        &self,
        code: &str,
        identity_id: Uuid,
        device: Option<DeviceNode>,
        now: i64,
    ) -> Result<Option<DeviceNode>, StoreError> {
        if device
            .as_ref()
            .is_some_and(|device| device.deleted_at.is_some() || device.identity_id != identity_id)
        {
            return Err(StoreError::Conflict(
                "invalid account-link device".to_string(),
            ));
        }
        let mut tx = self.pool.begin().await?;
        let invite = redeem_on(&mut tx, code, identity_id, now).await?;
        if !invite.is_account_link() || invite.link_for_user_id != Some(identity_id) {
            return Err(StoreError::Conflict(
                "invalid account-link target".to_string(),
            ));
        }
        let active: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM identityz WHERE id = ?1 AND deleted_at IS NULL)",
        )
        .bind(identity_id.to_string())
        .fetch_one(&mut *tx)
        .await?;
        if !active {
            return Err(StoreError::Conflict(
                "account-link target is inactive".to_string(),
            ));
        }
        let linked = match device {
            Some(device) => Some(crate::identity::sqlite::add_device_on(&mut tx, device).await?),
            None => None,
        };
        tx.commit().await?;
        Ok(linked)
    }
}

#[derive(sqlx::FromRow)]
struct InviteRow {
    id: String,
    code: String,
    code_type: String,
    grants_role: String,
    link_for_user_id: Option<String>,
    link_expires_at: Option<i64>,
    created_at: i64,
    used_at: Option<i64>,
    used_by: Option<String>,
    is_active: i64,
    max_uses: i64,
    use_count: i64,
}

impl TryFrom<InviteRow> for InviteCode {
    type Error = StoreError;

    fn try_from(row: InviteRow) -> Result<Self, Self::Error> {
        Ok(InviteCode {
            id: Uuid::parse_str(&row.id)
                .map_err(|e| StoreError::Conflict(format!("invalid invite id: {e}")))?,
            code: row.code,
            code_type: InviteCodeType::parse(&row.code_type).ok_or_else(|| {
                StoreError::Conflict(format!("invalid invite code type: {}", row.code_type))
            })?,
            grants_role: Role::parse(&row.grants_role).ok_or_else(|| {
                StoreError::Conflict(format!("invalid grants_role: {}", row.grants_role))
            })?,
            link_for_user_id: row
                .link_for_user_id
                .map(|s| Uuid::parse_str(&s))
                .transpose()
                .map_err(|e| StoreError::Conflict(format!("invalid link_for_user_id: {e}")))?,
            link_expires_at: row.link_expires_at,
            created_at: row.created_at,
            used_at: row.used_at,
            used_by: row
                .used_by
                .map(|s| Uuid::parse_str(&s))
                .transpose()
                .map_err(|e| StoreError::Conflict(format!("invalid used_by: {e}")))?,
            is_active: row.is_active != 0,
            max_uses: row.max_uses,
            use_count: row.use_count,
        })
    }
}

#[async_trait]
impl InviteStore for SqliteInviteStore {
    async fn create_invite(&self, invite: InviteCode) -> Result<InviteCode, StoreError> {
        let mut connection = self.pool.acquire().await?;
        create_on(&mut connection, &invite).await
    }

    async fn find_by_code(&self, code: &str) -> Result<Option<InviteCode>, StoreError> {
        let row: Option<InviteRow> = sqlx::query_as(
            r#"
            SELECT id, code, code_type, grants_role, link_for_user_id, link_expires_at,
                   created_at, used_at, used_by, is_active, max_uses, use_count
            FROM invite_codez WHERE code = ?1
            "#,
        )
        .bind(code)
        .fetch_optional(&self.pool)
        .await?;

        row.map(TryInto::try_into).transpose()
    }

    async fn redeem(&self, code: &str, used_by: Uuid, now: i64) -> Result<InviteCode, StoreError> {
        let mut tx = self.pool.begin().await?;
        let invite = redeem_on(&mut tx, code, used_by, now).await?;
        tx.commit().await?;
        Ok(invite)
    }

    async fn deactivate(&self, code: &str) -> Result<(), StoreError> {
        sqlx::query("UPDATE invite_codez SET is_active = 0 WHERE code = ?1")
            .bind(code)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    async fn list_active(&self) -> Result<Vec<InviteCode>, StoreError> {
        let rows: Vec<InviteRow> = sqlx::query_as(
            r#"
            SELECT id, code, code_type, grants_role, link_for_user_id, link_expires_at,
                   created_at, used_at, used_by, is_active, max_uses, use_count
            FROM invite_codez WHERE is_active = 1
            ORDER BY created_at ASC
            "#,
        )
        .fetch_all(&self.pool)
        .await?;

        rows.into_iter().map(TryInto::try_into).collect()
    }

    async fn list_all(&self) -> Result<Vec<InviteCode>, StoreError> {
        let rows: Vec<InviteRow> = sqlx::query_as(
            r#"
            SELECT id, code, code_type, grants_role, link_for_user_id, link_expires_at,
                   created_at, used_at, used_by, is_active, max_uses, use_count
            FROM invite_codez ORDER BY created_at DESC
            "#,
        )
        .fetch_all(&self.pool)
        .await?;

        rows.into_iter().map(TryInto::try_into).collect()
    }

    async fn deactivate_all_unused(&self) -> Result<u64, StoreError> {
        let result = sqlx::query(
            "UPDATE invite_codez SET is_active = 0 WHERE is_active = 1 AND use_count = 0",
        )
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected())
    }

    async fn update_grants_role(&self, code: &str, role: Role) -> Result<InviteCode, StoreError> {
        sqlx::query(
            "UPDATE invite_codez SET grants_role = ?1 WHERE code = ?2 AND is_active = 1 AND use_count = 0",
        )
        .bind(role.as_str())
        .bind(code)
        .execute(&self.pool)
        .await?;

        self.find_by_code(code).await?.ok_or(StoreError::NotFound)
    }
}

#[async_trait]
impl InviteManagementStore for SqliteInviteStore {
    async fn list_account_links(&self, identity_id: Uuid) -> Result<Vec<InviteCode>, StoreError> {
        let rows: Vec<InviteRow> = sqlx::query_as(
            r#"
            SELECT id, code, code_type, grants_role, link_for_user_id, link_expires_at,
                   created_at, used_at, used_by, is_active, max_uses, use_count
            FROM invite_codez
            WHERE link_for_user_id = ?1 AND code_type = 'account-link'
              AND is_active = 1 AND used_at IS NULL
            ORDER BY created_at DESC
            "#,
        )
        .bind(identity_id.to_string())
        .fetch_all(&self.pool)
        .await?;
        rows.into_iter().map(TryInto::try_into).collect()
    }

    async fn deactivate_for_identity(
        &self,
        code: &str,
        identity_id: Uuid,
    ) -> Result<bool, StoreError> {
        let result = sqlx::query(
            "UPDATE invite_codez SET is_active = 0 WHERE code = ?1 AND link_for_user_id = ?2 AND is_active = 1",
        )
        .bind(code)
        .bind(identity_id.to_string())
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected() != 0)
    }
}

/// insert one invite on an existing connection or transaction.
pub(crate) async fn create_on(
    connection: &mut sqlx::SqliteConnection,
    invite: &InviteCode,
) -> Result<InviteCode, StoreError> {
    let row: InviteRow = sqlx::query_as(
        r#"
        INSERT INTO invite_codez (id, code, code_type, grants_role, link_for_user_id, link_expires_at, created_at, is_active, max_uses, use_count)
        VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 0)
        RETURNING id, code, code_type, grants_role, link_for_user_id, link_expires_at,
                  created_at, used_at, used_by, is_active, max_uses, use_count
        "#,
    )
    .bind(invite.id.to_string())
    .bind(&invite.code)
    .bind(invite.code_type.as_str())
    .bind(invite.grants_role.as_str())
    .bind(invite.link_for_user_id.map(|id| id.to_string()))
    .bind(invite.link_expires_at)
    .bind(invite.created_at)
    .bind(invite.is_active as i64)
    .bind(invite.max_uses)
    .fetch_one(connection)
    .await
    .map_err(|e| match e {
        sqlx::Error::Database(db_err) if db_err.is_unique_violation() => {
            StoreError::Conflict(format!("invite code {} already exists", invite.code))
        }
        e => e.into(),
    })?;

    row.try_into()
}

/// find an invite by its code on an existing connection or transaction.
pub(crate) async fn find_on(
    connection: &mut sqlx::SqliteConnection,
    code: &str,
) -> Result<Option<InviteCode>, StoreError> {
    let row: Option<InviteRow> = sqlx::query_as(
        r#"
        SELECT id, code, code_type, grants_role, link_for_user_id, link_expires_at,
               created_at, used_at, used_by, is_active, max_uses, use_count
        FROM invite_codez WHERE code = ?1
        "#,
    )
    .bind(code)
    .fetch_optional(connection)
    .await?;
    row.map(TryInto::try_into).transpose()
}

pub(crate) async fn redeem_on(
    connection: &mut sqlx::SqliteConnection,
    code: &str,
    used_by: Uuid,
    now: i64,
) -> Result<InviteCode, StoreError> {
    let used_by_str = used_by.to_string();
    let row: Option<InviteRow> = sqlx::query_as(
        r#"
        UPDATE invite_codez
        SET used_at = COALESCE(used_at, ?1),
            used_by = COALESCE(used_by, ?2),
            use_count = use_count + 1
        WHERE code = ?3
          AND is_active = 1
          AND (max_uses <= 0 OR use_count < max_uses)
          AND (link_expires_at IS NULL OR link_expires_at >= ?1)
        RETURNING id, code, code_type, grants_role, link_for_user_id, link_expires_at,
                  created_at, used_at, used_by, is_active, max_uses, use_count
        "#,
    )
    .bind(now)
    .bind(&used_by_str)
    .bind(code)
    .fetch_optional(&mut *connection)
    .await?;
    let invite: InviteCode = row
        .ok_or_else(|| {
            StoreError::Conflict("invite code is invalid or has no uses remaining".to_string())
        })?
        .try_into()?;
    sqlx::query(
        "INSERT INTO invite_code_redemptionz (id, invite_id, used_by, used_at) VALUES (?1, ?2, ?3, ?4)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(invite.id.to_string())
    .bind(used_by_str)
    .bind(now)
    .execute(connection)
    .await?;
    Ok(invite)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sqlite::test_pool;

    async fn store() -> SqliteInviteStore {
        SqliteInviteStore::new(test_pool().await)
    }

    async fn seed_identity(store: &SqliteInviteStore, id: Uuid) {
        let id_str = id.to_string();
        sqlx::query("INSERT INTO identityz (id, created_at) VALUES (?1, ?2)")
            .bind(&id_str)
            .bind(100)
            .execute(&store.pool)
            .await
            .unwrap();
    }

    fn invite(code: &str) -> InviteCode {
        InviteCode {
            id: Uuid::new_v4(),
            code: code.to_string(),
            code_type: InviteCodeType::Invite,
            grants_role: Role::Member,
            link_for_user_id: None,
            link_expires_at: None,
            created_at: 100,
            used_at: None,
            used_by: None,
            is_active: true,
            max_uses: 1,
            use_count: 0,
        }
    }

    #[tokio::test]
    async fn create_then_find_round_trips() {
        let store = store().await;
        let created = store.create_invite(invite("AAAA-BBBB")).await.unwrap();

        let fetched = store.find_by_code("AAAA-BBBB").await.unwrap().unwrap();
        assert_eq!(fetched, created);
    }

    #[tokio::test]
    async fn find_by_code_missing_returns_none() {
        let store = store().await;
        assert!(store.find_by_code("nope").await.unwrap().is_none());
    }

    #[tokio::test]
    async fn duplicate_code_is_rejected() {
        let store = store().await;
        store.create_invite(invite("AAAA-BBBB")).await.unwrap();

        let err = store.create_invite(invite("AAAA-BBBB")).await.unwrap_err();
        assert!(matches!(err, StoreError::Conflict(_)));
    }

    #[tokio::test]
    async fn redeem_stamps_used_at_and_used_by() {
        let store = store().await;
        store.create_invite(invite("AAAA-BBBB")).await.unwrap();
        let redeemer = Uuid::new_v4();
        seed_identity(&store, redeemer).await;

        let used = store.redeem("AAAA-BBBB", redeemer, 200).await.unwrap();

        assert_eq!(used.used_at, Some(200));
        assert_eq!(used.used_by, Some(redeemer));
        assert_eq!(used.use_count, 1);
        assert!(!used.is_valid_for_use(300));
    }

    #[tokio::test]
    async fn multi_use_invite_can_be_redeemed_by_several_devices() {
        let store = store().await;
        let mut i = invite("FAMI-LYPI");
        i.max_uses = 3;
        store.create_invite(i).await.unwrap();
        let first = Uuid::new_v4();
        let second = Uuid::new_v4();
        seed_identity(&store, first).await;
        seed_identity(&store, second).await;

        let after_first = store.redeem("FAMI-LYPI", first, 200).await.unwrap();
        assert_eq!(after_first.use_count, 1);
        assert_eq!(after_first.used_by, Some(first));
        assert!(after_first.is_valid_for_use(300));

        let after_second = store.redeem("FAMI-LYPI", second, 300).await.unwrap();
        assert_eq!(after_second.use_count, 2);
        // the legacy singular columns still reflect the FIRST redemption only.
        assert_eq!(after_second.used_by, Some(first));
        assert!(after_second.is_valid_for_use(400));
    }

    #[tokio::test]
    async fn multi_use_invite_becomes_invalid_once_quota_reached() {
        let store = store().await;
        let mut i = invite("QUOT-A123");
        i.max_uses = 1;
        store.create_invite(i).await.unwrap();
        let redeemer = Uuid::new_v4();
        seed_identity(&store, redeemer).await;

        let used = store.redeem("QUOT-A123", redeemer, 200).await.unwrap();
        assert!(!used.is_valid_for_use(300));
    }

    #[tokio::test]
    async fn concurrent_redemptions_cannot_exceed_single_use_quota() {
        let store = store().await;
        store.create_invite(invite("RACE-CODE")).await.unwrap();
        let first = Uuid::new_v4();
        let second = Uuid::new_v4();
        seed_identity(&store, first).await;
        seed_identity(&store, second).await;

        let (first_result, second_result) = tokio::join!(
            store.redeem("RACE-CODE", first, 200),
            store.redeem("RACE-CODE", second, 200)
        );

        assert_eq!(first_result.is_ok() as u8 + second_result.is_ok() as u8, 1);
        assert!(matches!(
            first_result.and(second_result),
            Err(StoreError::Conflict(_))
        ));
        let invite = store.find_by_code("RACE-CODE").await.unwrap().unwrap();
        assert_eq!(invite.use_count, 1);
        let (redemptions,): (i64,) = sqlx::query_as("SELECT COUNT(*) FROM invite_code_redemptionz")
            .fetch_one(&store.pool)
            .await
            .unwrap();
        assert_eq!(redemptions, 1);
    }

    #[tokio::test]
    async fn expired_account_link_cannot_be_redeemed() {
        let store = store().await;
        let target = Uuid::new_v4();
        let redeemer = Uuid::new_v4();
        seed_identity(&store, target).await;
        seed_identity(&store, redeemer).await;
        let mut code = invite("OLD-LINK");
        code.code_type = InviteCodeType::AccountLink;
        code.link_for_user_id = Some(target);
        code.link_expires_at = Some(199);
        store.create_invite(code).await.unwrap();

        let result = store.redeem("OLD-LINK", redeemer, 200).await;

        assert!(matches!(result, Err(StoreError::Conflict(_))));
        let invite = store.find_by_code("OLD-LINK").await.unwrap().unwrap();
        assert_eq!(invite.use_count, 0);
    }

    #[tokio::test]
    async fn redemption_agrees_with_shared_invite_availability() {
        let store = store().await;
        let redeemer = Uuid::new_v4();
        seed_identity(&store, redeemer).await;

        for (code, expiry, active, limit, now, attempts) in [
            ("at-expiry", Some(200), true, 1, 200, 2),
            ("past-expiry", Some(200), true, 1, 201, 1),
            ("inactive", None, false, 1, 200, 1),
            ("unlimited", None, true, -1, 200, 2),
        ] {
            let mut item = invite(code);
            item.link_expires_at = expiry;
            item.is_active = active;
            item.max_uses = limit;
            store.create_invite(item).await.unwrap();

            for _ in 0..attempts {
                let current = store.find_by_code(code).await.unwrap().unwrap();
                let result = store.redeem(code, redeemer, now).await;
                if current.is_valid_for_use(now) {
                    assert!(result.is_ok(), "{code}: {result:?}");
                } else {
                    assert!(matches!(result, Err(StoreError::Conflict(_))), "{code}");
                }
            }
        }
    }

    #[tokio::test]
    async fn account_link_device_is_atomic_and_single_use() {
        let store = store().await;
        let target = Uuid::new_v4();
        let other = Uuid::new_v4();
        seed_identity(&store, target).await;
        seed_identity(&store, other).await;
        let mut code = invite("LINK-DEVICE");
        code.code_type = InviteCodeType::AccountLink;
        code.link_for_user_id = Some(target);
        code.link_expires_at = Some(300);
        store.create_invite(code).await.unwrap();

        let device = |identity_id, node_id: &str| DeviceNode {
            identity_id,
            node_id: node_id.to_string(),
            instance_name: None,
            created_at: 200,
            last_seen_at: 200,
            deleted_at: None,
        };
        store.create_invite(invite("REGULAR")).await.unwrap();
        assert!(store
            .redeem_account_link_device("REGULAR", device(target, "regular"), 200)
            .await
            .is_err());
        assert_eq!(
            store
                .find_by_code("REGULAR")
                .await
                .unwrap()
                .unwrap()
                .use_count,
            0
        );
        let identities = crate::identity::sqlite::SqliteIdentityStore::new(store.pool.clone());
        use crate::identity::IdentityStore;
        identities
            .add_device(device(other, "occupied"))
            .await
            .unwrap();

        for invalid in [device(other, "wrong-target"), device(target, "occupied")] {
            assert!(store
                .redeem_account_link_device("LINK-DEVICE", invalid, 200)
                .await
                .is_err());
            assert_eq!(
                store
                    .find_by_code("LINK-DEVICE")
                    .await
                    .unwrap()
                    .unwrap()
                    .use_count,
                0
            );
        }
        assert!(store
            .redeem_account_link_device("LINK-DEVICE", device(target, "expired"), 301)
            .await
            .is_err());
        assert_eq!(
            store
                .find_by_code("LINK-DEVICE")
                .await
                .unwrap()
                .unwrap()
                .use_count,
            0
        );
        assert!(identities
            .resolve_device("wrong-target")
            .await
            .unwrap()
            .is_none());
        assert!(identities
            .resolve_device("expired")
            .await
            .unwrap()
            .is_none());
        sqlx::query("UPDATE identityz SET deleted_at = 199 WHERE id = ?1")
            .bind(target.to_string())
            .execute(&store.pool)
            .await
            .unwrap();
        assert!(store
            .redeem_account_link_device("LINK-DEVICE", device(target, "inactive"), 200)
            .await
            .is_err());
        assert_eq!(
            store
                .find_by_code("LINK-DEVICE")
                .await
                .unwrap()
                .unwrap()
                .use_count,
            0
        );
        sqlx::query("UPDATE identityz SET deleted_at = NULL WHERE id = ?1")
            .bind(target.to_string())
            .execute(&store.pool)
            .await
            .unwrap();
        let (first, second) = tokio::join!(
            store.redeem_account_link_device("LINK-DEVICE", device(target, "first"), 200),
            store.redeem_account_link_device("LINK-DEVICE", device(target, "second"), 200)
        );
        assert_eq!(first.is_ok() as u8 + second.is_ok() as u8, 1);
        let nodes = identities.devices_for_identity(target).await.unwrap();
        assert_eq!(nodes.len(), 1);
        assert_eq!(
            store
                .find_by_code("LINK-DEVICE")
                .await
                .unwrap()
                .unwrap()
                .use_count,
            1
        );
    }

    #[tokio::test]
    async fn account_link_without_device_checks_target_and_consumes_once() {
        let store = store().await;
        let target = Uuid::new_v4();
        let other = Uuid::new_v4();
        seed_identity(&store, target).await;
        seed_identity(&store, other).await;
        let mut code = invite("ACCOUNT-LINK");
        code.code_type = InviteCodeType::AccountLink;
        code.link_for_user_id = Some(target);
        code.link_expires_at = Some(300);
        store.create_invite(code).await.unwrap();

        let wrong_device = DeviceNode {
            identity_id: other,
            node_id: "wrong-identity".to_string(),
            instance_name: None,
            created_at: 200,
            last_seen_at: 200,
            deleted_at: None,
        };
        assert!(store
            .redeem_account_link("ACCOUNT-LINK", target, Some(wrong_device), 200)
            .await
            .is_err());
        assert!(store
            .redeem_account_link("ACCOUNT-LINK", other, None, 200)
            .await
            .is_err());
        sqlx::query("UPDATE identityz SET deleted_at = 199 WHERE id = ?1")
            .bind(target.to_string())
            .execute(&store.pool)
            .await
            .unwrap();
        assert!(store
            .redeem_account_link("ACCOUNT-LINK", target, None, 200)
            .await
            .is_err());
        assert_eq!(
            store
                .find_by_code("ACCOUNT-LINK")
                .await
                .unwrap()
                .unwrap()
                .use_count,
            0
        );
        sqlx::query("UPDATE identityz SET deleted_at = NULL WHERE id = ?1")
            .bind(target.to_string())
            .execute(&store.pool)
            .await
            .unwrap();
        assert!(store
            .redeem_account_link("ACCOUNT-LINK", target, None, 200)
            .await
            .unwrap()
            .is_none());
        assert!(store
            .redeem_account_link("ACCOUNT-LINK", target, None, 200)
            .await
            .is_err());
    }

    #[tokio::test]
    async fn deactivate_flips_is_active() {
        let store = store().await;
        store.create_invite(invite("AAAA-BBBB")).await.unwrap();
        store.deactivate("AAAA-BBBB").await.unwrap();

        let fetched = store.find_by_code("AAAA-BBBB").await.unwrap().unwrap();
        assert!(!fetched.is_active);
        assert!(!fetched.is_valid_for_use(1000));
    }

    #[tokio::test]
    async fn list_active_excludes_deactivated_codes() {
        let store = store().await;
        store.create_invite(invite("AAAA-BBBB")).await.unwrap();
        store.create_invite(invite("CCCC-DDDD")).await.unwrap();
        store.deactivate("CCCC-DDDD").await.unwrap();

        let active = store.list_active().await.unwrap();
        assert_eq!(active.len(), 1);
        assert_eq!(active[0].code, "AAAA-BBBB");
    }

    #[tokio::test]
    async fn identity_scoped_invite_management_preserves_visibility_and_ownership() {
        let store = store().await;
        let owner = Uuid::new_v4();
        let other = Uuid::new_v4();
        seed_identity(&store, owner).await;
        seed_identity(&store, other).await;

        for (code, target, created, kind, active, expiry) in [
            (
                "expired",
                owner,
                100,
                InviteCodeType::AccountLink,
                true,
                Some(1),
            ),
            (
                "recent",
                owner,
                200,
                InviteCodeType::AccountLink,
                true,
                None,
            ),
            ("used", owner, 300, InviteCodeType::AccountLink, true, None),
            (
                "inactive",
                owner,
                400,
                InviteCodeType::AccountLink,
                false,
                None,
            ),
            ("other", other, 500, InviteCodeType::AccountLink, true, None),
            ("regular", owner, 600, InviteCodeType::Invite, true, None),
        ] {
            let mut item = invite(code);
            item.link_for_user_id = Some(target);
            item.created_at = created;
            item.code_type = kind;
            item.is_active = active;
            item.link_expires_at = expiry;
            store.create_invite(item).await.unwrap();
        }
        store.redeem("used", owner, 700).await.unwrap();
        let visible = store.list_account_links(owner).await.unwrap();
        assert_eq!(
            visible
                .iter()
                .map(|item| item.code.as_str())
                .collect::<Vec<_>>(),
            vec!["recent", "expired"]
        );
        assert!(!store
            .deactivate_for_identity("recent", other)
            .await
            .unwrap());
        assert!(!store
            .deactivate_for_identity("inactive", owner)
            .await
            .unwrap());
        assert!(store
            .deactivate_for_identity("regular", owner)
            .await
            .unwrap());
        assert!(store
            .deactivate_for_identity("recent", owner)
            .await
            .unwrap());
        assert!(!store
            .deactivate_for_identity("recent", owner)
            .await
            .unwrap());

        sqlx::query("UPDATE invite_codez SET link_for_user_id = ?1 WHERE code = 'expired'")
            .bind(other.to_string())
            .execute(&store.pool)
            .await
            .unwrap();
        assert!(!store
            .deactivate_for_identity("expired", owner)
            .await
            .unwrap());
        assert!(
            store
                .find_by_code("expired")
                .await
                .unwrap()
                .unwrap()
                .is_active
        );
    }

    #[tokio::test]
    async fn account_link_round_trips_link_fields() {
        let store = store().await;
        let target = Uuid::new_v4();
        seed_identity(&store, target).await;
        let mut i = invite("LINK-CODE");
        i.code_type = InviteCodeType::AccountLink;
        i.link_for_user_id = Some(target);
        i.link_expires_at = Some(9999);
        store.create_invite(i).await.unwrap();

        let fetched = store.find_by_code("LINK-CODE").await.unwrap().unwrap();
        assert!(fetched.is_account_link());
        assert_eq!(fetched.link_for_user_id, Some(target));
        assert_eq!(fetched.link_expires_at, Some(9999));
    }
}
