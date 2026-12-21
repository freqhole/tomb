//! the activation transaction shares the existing credential, invite and
//! device write primitives; staged completions are not usable for login.

use async_trait::async_trait;
use serde_json::Value;
use sqlx::SqlitePool;

use super::completion::{PendingRegistration, RegistrationStore};
use crate::credential::Credential;
use crate::identity::{DeviceNode, Identity};
use crate::invite::InviteCode;
use crate::registration::RegistrationError;

use crate::credential::sqlite::insert_credential;
use crate::identity::sqlite::{add_device_on, IdentityRow};
use crate::invite::sqlite::redeem_on;

pub mod accounts;

pub struct SqliteRegistrationStore {
    pool: SqlitePool,
}

impl SqliteRegistrationStore {
    pub fn new(pool: SqlitePool) -> Self {
        Self { pool }
    }
    async fn activate_inner(
        &self,
        nonce: &str,
        expected_identity: Option<&Identity>,
        metadata: Option<Value>,
        expected_invite: Option<&InviteCode>,
        now: i64,
    ) -> Result<Credential, RegistrationError> {
        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(crate::error::StoreError::from)?;
        let json: Option<String> = sqlx::query_scalar(
            "DELETE FROM registration_completionz WHERE nonce = ?1 AND expires_at >= ?2 RETURNING pending_json",
        )
        .bind(nonce)
        .bind(now)
        .fetch_optional(&mut *tx)
        .await
        .map_err(crate::error::StoreError::from)?;
        let pending: PendingRegistration =
            serde_json::from_str(&json.ok_or(RegistrationError::InvalidCompletion)?)
                .map_err(crate::error::StoreError::from)?;
        let identity_id = pending.credential.identity_id.to_string();
        if let Some(expected) = expected_identity {
            let row: Option<IdentityRow> = sqlx::query_as(
                "SELECT id, username, created_at, metadata, deleted_at FROM identityz WHERE id = ?1",
            )
            .bind(&identity_id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(crate::error::StoreError::from)?;
            let current: Option<Identity> = row
                .map(TryInto::try_into)
                .transpose()
                .map_err(RegistrationError::Store)?;
            if current.as_ref() != Some(expected) {
                return Err(RegistrationError::InvalidCompletion);
            }
        }
        let updated = sqlx::query(
            "UPDATE identityz SET username = ?3, metadata = COALESCE(?1, metadata) WHERE id = ?2 AND (username IS NULL OR username = ?3) AND deleted_at IS NULL",
        )
        .bind(metadata.map(|value| serde_json::to_string(&value))
            .transpose().map_err(crate::error::StoreError::from)?)
        .bind(&identity_id)
        .bind(&pending.username)
        .execute(&mut *tx)
        .await
        .map_err(|error| match error {
            sqlx::Error::Database(ref database) if database.is_unique_violation() => {
                RegistrationError::UsernameExists
            }
            error => RegistrationError::Store(error.into()),
        })?;
        if updated.rows_affected() != 1 {
            return Err(RegistrationError::InvalidCompletion);
        }
        match (pending.invite_code.as_deref(), expected_invite) {
            (Some(code), Some(expected)) if code == expected.code => {
                let redeemed = redeem_on(&mut tx, code, pending.credential.identity_id, now)
                    .await
                    .map_err(|error| match error {
                        crate::error::StoreError::Conflict(_) => RegistrationError::InvalidInvite,
                        error => RegistrationError::Store(error),
                    })?;
                if redeemed.id != expected.id
                    || redeemed.grants_role != expected.grants_role
                    || redeemed.is_account_link() != pending.is_account_link
                    || (pending.is_account_link
                        && redeemed.link_for_user_id != Some(pending.credential.identity_id))
                {
                    return Err(RegistrationError::InvalidInvite);
                }
            }
            (None, None) => {}
            _ => return Err(RegistrationError::InvalidInvite),
        }
        let credential = insert_credential(&mut tx, pending.credential).await?;
        if let Some(node_id) = pending.node_id {
            add_device_on(
                &mut tx,
                DeviceNode {
                    identity_id: credential.identity_id,
                    node_id,
                    instance_name: Some("passkey registration".to_string()),
                    created_at: now,
                    last_seen_at: now,
                    deleted_at: None,
                },
            )
            .await?;
        }
        tx.commit().await.map_err(crate::error::StoreError::from)?;
        Ok(credential)
    }
}

#[async_trait]
impl RegistrationStore for SqliteRegistrationStore {
    async fn stage(&self, pending: &PendingRegistration) -> Result<(), RegistrationError> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(crate::error::StoreError::from)?;
        let identity_is_active: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM identityz WHERE id = ?1 AND deleted_at IS NULL)",
        )
        .bind(pending.credential.identity_id.to_string())
        .fetch_one(&mut *tx)
        .await
        .map_err(crate::error::StoreError::from)?;
        if !identity_is_active {
            return Err(RegistrationError::InvalidCompletion);
        }
        sqlx::query("DELETE FROM registration_completionz WHERE expires_at < ?1")
            .bind(pending.credential.created_at)
            .execute(&mut *tx)
            .await
            .map_err(crate::error::StoreError::from)?;
        sqlx::query(
            "INSERT INTO registration_completionz (nonce, pending_json, expires_at) VALUES (?1, ?2, ?3)",
        )
        .bind(&pending.nonce)
        .bind(serde_json::to_string(pending).map_err(crate::error::StoreError::from)?)
        .bind(pending.expires_at)
        .execute(&mut *tx)
        .await
        .map_err(crate::error::StoreError::from)?;
        tx.commit().await.map_err(crate::error::StoreError::from)?;
        Ok(())
    }

    async fn pending(
        &self,
        nonce: &str,
        now: i64,
    ) -> Result<Option<PendingRegistration>, RegistrationError> {
        let json: Option<String> = sqlx::query_scalar(
            "SELECT pending_json FROM registration_completionz WHERE nonce = ?1 AND expires_at >= ?2",
        )
        .bind(nonce)
        .bind(now)
        .fetch_optional(&self.pool)
        .await
        .map_err(crate::error::StoreError::from)?;
        json.map(|json| serde_json::from_str(&json).map_err(crate::error::StoreError::from))
            .transpose()
            .map_err(RegistrationError::from)
    }

    async fn activate(
        &self,
        nonce: &str,
        metadata: Option<Value>,
        expected_invite: Option<&InviteCode>,
        now: i64,
    ) -> Result<Credential, RegistrationError> {
        self.activate_inner(nonce, None, metadata, expected_invite, now)
            .await
    }

    async fn activate_checked(
        &self,
        nonce: &str,
        expected_identity: &Identity,
        metadata: Option<Value>,
        expected_invite: Option<&InviteCode>,
        now: i64,
    ) -> Result<Credential, RegistrationError> {
        self.activate_inner(
            nonce,
            Some(expected_identity),
            metadata,
            expected_invite,
            now,
        )
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acl::Role;
    use crate::identity::sqlite::SqliteIdentityStore;
    use crate::identity::Identity;
    use crate::identity::IdentityStore;
    use crate::invite::sqlite::SqliteInviteStore;
    use crate::invite::InviteCodeType;
    use crate::invite::InviteStore;
    use crate::sqlite::test_pool;
    use serde_json::json;
    use uuid::Uuid;

    async fn stage(
        pool: &SqlitePool,
        registrations: &SqliteRegistrationStore,
        username: &str,
    ) -> PendingRegistration {
        let identity_id = Uuid::new_v4();
        SqliteIdentityStore::new(pool.clone())
            .upsert_identity(Identity {
                id: identity_id,
                username: None,
                created_at: 100,
                metadata: None,
                deleted_at: None,
            })
            .await
            .unwrap();
        let pending = PendingRegistration {
            nonce: Uuid::new_v4().to_string(),
            origin: "https://localhost".into(),
            response: json!("signed"),
            node_id: Some(username.into()),
            credential: Credential {
                id: String::new(),
                identity_id,
                credential_id: username.as_bytes().to_vec(),
                credential_data: json!({"opaque": true}),
                name: None,
                created_at: 101,
                last_used_at: None,
                deleted_at: None,
            },
            username: username.into(),
            is_account_link: false,
            invite_code: Some("join".into()),
            expires_at: 200,
        };
        registrations.stage(&pending).await.unwrap();
        pending
    }

    async fn invite(invites: &SqliteInviteStore) -> InviteCode {
        invites
            .create_invite(InviteCode {
                id: Uuid::new_v4(),
                code: "join".into(),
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
            })
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn deleted_identity_cannot_stage_a_registration_retry() {
        let pool = test_pool().await;
        let registrations = SqliteRegistrationStore::new(pool.clone());
        let identities = SqliteIdentityStore::new(pool.clone());
        let mut pending = stage(&pool, &registrations, "alice").await;
        let mut identity = identities
            .get_identity(pending.credential.identity_id)
            .await
            .unwrap()
            .unwrap();
        identity.deleted_at = Some(102);
        identities.upsert_identity(identity).await.unwrap();
        pending.nonce = "retry".into();
        assert!(matches!(
            registrations.stage(&pending).await,
            Err(RegistrationError::InvalidCompletion)
        ));
        identities
            .hard_delete_identity(pending.credential.identity_id)
            .await
            .unwrap();
        assert!(matches!(
            registrations.stage(&pending).await,
            Err(RegistrationError::InvalidCompletion)
        ));
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM registration_completionz")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(count, 0);
    }

    #[tokio::test]
    async fn concurrent_activation_uses_single_invite_once_and_retains_loser_for_recovery() {
        let pool = test_pool().await;
        let registrations = SqliteRegistrationStore::new(pool.clone());
        let invites = SqliteInviteStore::new(pool.clone());
        let code = invite(&invites).await;
        let alice = stage(&pool, &registrations, "alice").await;
        let bob = stage(&pool, &registrations, "bob").await;
        let identities = SqliteIdentityStore::new(pool.clone());
        let alice_identity = identities
            .get_identity(alice.credential.identity_id)
            .await
            .unwrap()
            .unwrap();
        let bob_identity = identities
            .get_identity(bob.credential.identity_id)
            .await
            .unwrap()
            .unwrap();
        let (a, b) = tokio::join!(
            registrations.activate_checked(&alice.nonce, &alice_identity, None, Some(&code), 102),
            registrations.activate_checked(&bob.nonce, &bob_identity, None, Some(&code), 102),
        );
        assert_ne!(a.is_ok(), b.is_ok());
        assert_eq!(
            invites
                .find_by_code("join")
                .await
                .unwrap()
                .unwrap()
                .use_count,
            1
        );
        let counts: (i64, i64, i64, i64) = sqlx::query_as(
            "SELECT (SELECT COUNT(*) FROM credentialz), (SELECT COUNT(*) FROM device_nodez), (SELECT COUNT(*) FROM invite_code_redemptionz), (SELECT COUNT(*) FROM registration_completionz)",
        ).fetch_one(&pool).await.unwrap();
        assert_eq!(counts, (1, 1, 1, 1));
        let loser = if a.is_ok() { &bob } else { &alice };
        assert!(registrations
            .pending(&loser.nonce, 103)
            .await
            .unwrap()
            .is_some());
    }

    #[tokio::test]
    async fn changed_invite_role_rolls_back_activation_and_metadata_update() {
        let pool = test_pool().await;
        let registrations = SqliteRegistrationStore::new(pool.clone());
        let invites = SqliteInviteStore::new(pool.clone());
        let code = invite(&invites).await;
        let pending = stage(&pool, &registrations, "alice").await;
        invites
            .update_grants_role("join", Role::Viewer)
            .await
            .unwrap();
        assert!(matches!(
            registrations
                .activate(
                    &pending.nonce,
                    Some(json!({"linked": true})),
                    Some(&code),
                    102
                )
                .await,
            Err(RegistrationError::InvalidInvite)
        ));
        assert_eq!(
            invites
                .find_by_code("join")
                .await
                .unwrap()
                .unwrap()
                .use_count,
            0
        );
        let identity = SqliteIdentityStore::new(pool)
            .get_identity(pending.credential.identity_id)
            .await
            .unwrap()
            .unwrap();
        assert!(identity.metadata.is_none());
        assert!(registrations
            .pending(&pending.nonce, 103)
            .await
            .unwrap()
            .is_some());
    }

    #[tokio::test]
    async fn checked_activation_rejects_changed_identity_and_keeps_retry_state() {
        let pool = test_pool().await;
        let registrations = SqliteRegistrationStore::new(pool.clone());
        let invites = SqliteInviteStore::new(pool.clone());
        let identities = SqliteIdentityStore::new(pool.clone());
        let code = invite(&invites).await;
        let pending = stage(&pool, &registrations, "alice").await;
        let original = identities
            .get_identity(pending.credential.identity_id)
            .await
            .unwrap()
            .unwrap();
        let mut current = original.clone();
        current.metadata = Some(json!({"new": true}));
        identities.upsert_identity(current.clone()).await.unwrap();

        assert!(matches!(
            registrations
                .activate_checked(
                    &pending.nonce,
                    &original,
                    Some(json!({"old": true})),
                    Some(&code),
                    102,
                )
                .await,
            Err(RegistrationError::InvalidCompletion)
        ));
        assert_eq!(
            identities.get_identity(original.id).await.unwrap(),
            Some(current.clone())
        );
        assert!(registrations
            .pending(&pending.nonce, 102)
            .await
            .unwrap()
            .is_some());
        assert_eq!(
            invites
                .find_by_code("join")
                .await
                .unwrap()
                .unwrap()
                .use_count,
            0
        );
        let counts: (i64, i64) = sqlx::query_as(
            "SELECT (SELECT COUNT(*) FROM credentialz), (SELECT COUNT(*) FROM device_nodez)",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(counts, (0, 0));

        registrations
            .activate_checked(&pending.nonce, &current, None, Some(&code), 103)
            .await
            .unwrap();
        assert_eq!(
            identities
                .get_identity(original.id)
                .await
                .unwrap()
                .unwrap()
                .metadata,
            current.metadata
        );
        assert!(registrations
            .pending(&pending.nonce, 104)
            .await
            .unwrap()
            .is_none());
    }

    #[tokio::test]
    async fn username_is_claimed_only_by_successful_activation() {
        let pool = test_pool().await;
        let registrations = SqliteRegistrationStore::new(pool.clone());
        let invites = SqliteInviteStore::new(pool.clone());
        let code = invite(&invites).await;
        let first = stage(&pool, &registrations, "alice").await;
        let second = stage(&pool, &registrations, "alice").await;
        registrations
            .activate(&first.nonce, None, Some(&code), 102)
            .await
            .unwrap();
        assert!(matches!(
            registrations
                .activate(&second.nonce, None, Some(&code), 103)
                .await,
            Err(RegistrationError::UsernameExists)
        ));
        let identities = SqliteIdentityStore::new(pool);
        assert_eq!(
            identities
                .get_identity(first.credential.identity_id)
                .await
                .unwrap()
                .unwrap()
                .username
                .as_deref(),
            Some("alice")
        );
        assert!(identities
            .get_identity(second.credential.identity_id)
            .await
            .unwrap()
            .unwrap()
            .username
            .is_none());
        assert!(registrations
            .pending(&second.nonce, 103)
            .await
            .unwrap()
            .is_some());
        assert_eq!(
            invites
                .find_by_code("join")
                .await
                .unwrap()
                .unwrap()
                .use_count,
            1
        );
    }
}
