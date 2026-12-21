//! registration preparation shared by HTTP and P2P callers. preparing an
//! identity does not admit it or consume an invite. account/credential
//! completion is a separate operation.

use async_trait::async_trait;
use thiserror::Error;
use uuid::Uuid;

use crate::error::StoreError;
use crate::identity::Identity;
use crate::identity::IdentityCompareAndSetStore;
use crate::invite::InviteStore;

#[derive(Debug, Error)]
pub enum RegistrationError {
    #[error("invalid invite code")]
    InvalidInvite,
    #[error("username already exists")]
    UsernameExists,
    #[error("username '{provided}' does not match account-link target user '{expected}'")]
    UsernameMismatch { provided: String, expected: String },
    #[error("failed to look up registration account: {0}")]
    AccountLookup(String),
    #[error("failed to prepare identity: {0}")]
    Store(#[from] StoreError),
    #[cfg(feature = "webauthn")]
    #[error(transparent)]
    Webauthn(#[from] crate::webauthn::WebauthnError),
    #[error("invalid or expired registration completion")]
    InvalidCompletion,
    #[error(transparent)]
    InvalidUsername(#[from] InvalidUsername),
}

#[derive(Debug, Error)]
#[error("{reason}")]
pub struct InvalidUsername {
    pub reason: &'static str,
}

/// the account username rules extracted from grimoire's user service.
pub fn validate_username(username: &str) -> Result<(), InvalidUsername> {
    let reason = if username.is_empty() {
        "username cannot be empty"
    } else if username.len() < 2 {
        "username must be at least 2 characters"
    } else if username.len() > 50 {
        "username must be less than 50 characters"
    } else if !username
        .chars()
        .all(|character| character.is_ascii_alphanumeric() || character == '_' || character == '-')
    {
        "username can only contain letters, numbers, underscore, and hyphen"
    } else if username.starts_with('_') || username.starts_with('-') {
        "username cannot start with underscore or hyphen"
    } else if username.ends_with('_') || username.ends_with('-') {
        "username cannot end with underscore or hyphen"
    } else {
        return Ok(());
    };
    Err(InvalidUsername { reason })
}

/// app account lookup seam while consumers retain their own account IDs.
/// implementations return the current identity with the account's username,
/// without persisting it. failed lookups must not mean "available".
#[async_trait]
pub trait RegistrationAccounts: Send + Sync {
    fn new_identity(&self, username: &str, now: i64) -> Identity {
        Identity {
            id: Uuid::new_v4(),
            username: Some(username.to_string()),
            created_at: now,
            metadata: None,
            deleted_at: None,
        }
    }

    async fn username_exists(&self, username: &str) -> Result<bool, RegistrationError>;
    async fn account_for_identity(
        &self,
        identity_id: Uuid,
        now: i64,
    ) -> Result<Option<Identity>, RegistrationError>;
}

pub struct PreparedRegistration {
    pub identity_id: Uuid,
    pub is_account_link: bool,
}

pub async fn prepare_registration(
    identities: &dyn IdentityCompareAndSetStore,
    invites: &dyn InviteStore,
    accounts: &dyn RegistrationAccounts,
    username: &str,
    invite_code: Option<&str>,
    now: i64,
) -> Result<PreparedRegistration, RegistrationError> {
    if let Some(code) = invite_code {
        let invite = invites
            .find_by_code(code)
            .await?
            .filter(|invite| invite.is_valid_for_use(now))
            .ok_or(RegistrationError::InvalidInvite)?;
        if invite.is_account_link() {
            let target = invite
                .link_for_user_id
                .ok_or(RegistrationError::InvalidInvite)?;
            let current = identities
                .get_identity(target)
                .await?
                .filter(|identity| identity.deleted_at.is_none())
                .ok_or(RegistrationError::InvalidInvite)?;
            let account = accounts
                .account_for_identity(target, now)
                .await?
                .ok_or(RegistrationError::InvalidInvite)?;
            if account.id != target || account.deleted_at.is_some() {
                return Err(RegistrationError::InvalidInvite);
            }
            let expected = account
                .username
                .as_deref()
                .ok_or(RegistrationError::InvalidInvite)?;
            if expected != username {
                return Err(RegistrationError::UsernameMismatch {
                    provided: username.to_string(),
                    expected: expected.to_string(),
                });
            }
            if account.created_at != current.created_at || account.metadata != current.metadata {
                return Err(StoreError::Conflict(
                    "identity changed while preparing registration; retry".to_string(),
                )
                .into());
            }
            let mut updated = current.clone();
            updated.username = account.username;
            if !identities
                .compare_and_set_identity(Some(&current), updated)
                .await?
            {
                return Err(StoreError::Conflict(
                    "identity changed while preparing registration; retry".to_string(),
                )
                .into());
            }
            return Ok(PreparedRegistration {
                identity_id: target,
                is_account_link: true,
            });
        }
    }

    validate_username(username)?;
    if accounts.username_exists(username).await? {
        return Err(RegistrationError::UsernameExists);
    }
    let mut pending = accounts.new_identity(username, now);
    pending.username = None;
    let identity_id = pending.id;
    if !identities.compare_and_set_identity(None, pending).await? {
        return Err(StoreError::Conflict(
            "registration identity already exists; retry".to_string(),
        )
        .into());
    }
    Ok(PreparedRegistration {
        identity_id,
        is_account_link: false,
    })
}

pub mod completion;
mod identity;
pub mod sqlite;

pub use sqlite::accounts;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acl::Role;
    use crate::identity::sqlite::SqliteIdentityStore;
    use crate::identity::IdentityStore;
    use crate::invite::sqlite::SqliteInviteStore;
    use crate::invite::InviteCode;
    use crate::invite::InviteCodeType;
    use crate::sqlite::test_pool;

    #[test]
    fn username_rules() {
        for valid in ["user123", "test_user", "user-name", "ab"] {
            assert!(validate_username(valid).is_ok(), "{valid}");
        }
        for invalid in [
            "",
            "a",
            "_user",
            "user_",
            "-user",
            "user-",
            "user@name",
            &"a".repeat(51),
        ] {
            assert!(validate_username(invalid).is_err(), "{invalid}");
        }
    }

    #[derive(Default)]
    struct Accounts {
        existing: Vec<Identity>,
        unavailable: bool,
    }

    #[async_trait]
    impl RegistrationAccounts for Accounts {
        async fn username_exists(&self, username: &str) -> Result<bool, RegistrationError> {
            if self.unavailable {
                return Err(RegistrationError::AccountLookup("unavailable".to_string()));
            }
            Ok(self
                .existing
                .iter()
                .any(|account| account.username.as_deref() == Some(username)))
        }

        async fn account_for_identity(
            &self,
            identity_id: Uuid,
            _now: i64,
        ) -> Result<Option<Identity>, RegistrationError> {
            if self.unavailable {
                return Err(RegistrationError::AccountLookup("unavailable".to_string()));
            }
            Ok(self
                .existing
                .iter()
                .find(|account| account.id == identity_id)
                .cloned())
        }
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

    fn account() -> Identity {
        Identity {
            id: Uuid::new_v4(),
            username: Some("alice".to_string()),
            created_at: 100,
            metadata: Some(serde_json::json!({ "app_user_id": "legacy" })),
            deleted_at: None,
        }
    }

    #[tokio::test]
    async fn prepares_new_identity_without_consuming_invite_or_granting_access() {
        let pool = test_pool().await;
        let identities = SqliteIdentityStore::new(pool.clone());
        let invites = SqliteInviteStore::new(pool.clone());
        invites.create_invite(invite("join")).await.unwrap();
        let prepared = prepare_registration(
            &identities,
            &invites,
            &Accounts::default(),
            "alice",
            Some("join"),
            101,
        )
        .await
        .unwrap();

        assert!(!prepared.is_account_link);
        let identity = identities
            .get_identity(prepared.identity_id)
            .await
            .unwrap()
            .unwrap();
        assert!(identity.username.is_none());
        assert!(identity.metadata.is_none());
        assert_eq!(
            invites
                .find_by_code("join")
                .await
                .unwrap()
                .unwrap()
                .use_count,
            0
        );
        let grants: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM role_grantz")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(grants, 0);
    }

    #[tokio::test]
    async fn account_link_retains_identity_and_metadata_and_rejects_username_mismatch() {
        let pool = test_pool().await;
        let identities = SqliteIdentityStore::new(pool.clone());
        let invites = SqliteInviteStore::new(pool);
        let existing = account();
        identities.upsert_identity(existing.clone()).await.unwrap();
        let mut code = invite("link");
        code.code_type = InviteCodeType::AccountLink;
        code.link_for_user_id = Some(existing.id);
        invites.create_invite(code).await.unwrap();
        let accounts = Accounts {
            existing: vec![existing.clone()],
            unavailable: false,
        };

        assert!(matches!(
            prepare_registration(
                &identities,
                &invites,
                &Accounts::default(),
                "alice",
                Some("link"),
                101,
            )
            .await,
            Err(RegistrationError::InvalidInvite)
        ));
        assert!(matches!(
            prepare_registration(&identities, &invites, &accounts, "bob", Some("link"), 101).await,
            Err(RegistrationError::UsernameMismatch { .. })
        ));
        let prepared =
            prepare_registration(&identities, &invites, &accounts, "alice", Some("link"), 101)
                .await
                .unwrap();
        assert!(prepared.is_account_link);
        assert_eq!(prepared.identity_id, existing.id);
        assert_eq!(
            identities.get_identity(existing.id).await.unwrap().unwrap(),
            existing
        );
    }

    #[tokio::test]
    async fn account_link_rejects_a_different_or_deleted_account_identity() {
        struct WrongAccount(Identity);
        #[async_trait]
        impl RegistrationAccounts for WrongAccount {
            async fn username_exists(&self, _: &str) -> Result<bool, RegistrationError> {
                Ok(false)
            }
            async fn account_for_identity(
                &self,
                _: Uuid,
                _: i64,
            ) -> Result<Option<Identity>, RegistrationError> {
                Ok(Some(self.0.clone()))
            }
        }

        let pool = test_pool().await;
        let identities = SqliteIdentityStore::new(pool.clone());
        let invites = SqliteInviteStore::new(pool);
        let target = account();
        identities.upsert_identity(target.clone()).await.unwrap();
        let mut code = invite("link");
        code.code_type = InviteCodeType::AccountLink;
        code.link_for_user_id = Some(target.id);
        invites.create_invite(code).await.unwrap();

        let mut wrong = account();
        assert_ne!(wrong.id, target.id);
        for invalid in [wrong.clone(), {
            wrong.id = target.id;
            wrong.deleted_at = Some(100);
            wrong
        }] {
            assert!(matches!(
                prepare_registration(
                    &identities,
                    &invites,
                    &WrongAccount(invalid),
                    "alice",
                    Some("link"),
                    101
                )
                .await,
                Err(RegistrationError::InvalidInvite)
            ));
        }
        assert_eq!(
            identities.get_identity(target.id).await.unwrap(),
            Some(target)
        );
        assert_eq!(
            invites
                .find_by_code("link")
                .await
                .unwrap()
                .unwrap()
                .use_count,
            0
        );
    }

    #[tokio::test]
    async fn account_link_does_not_overwrite_concurrent_identity_changes() {
        struct RacingAccount {
            store: SqliteIdentityStore,
            original: Identity,
            replacement: Identity,
        }
        #[async_trait]
        impl RegistrationAccounts for RacingAccount {
            async fn username_exists(&self, _: &str) -> Result<bool, RegistrationError> {
                Ok(false)
            }
            async fn account_for_identity(
                &self,
                _: Uuid,
                _: i64,
            ) -> Result<Option<Identity>, RegistrationError> {
                self.store.upsert_identity(self.replacement.clone()).await?;
                Ok(Some(self.original.clone()))
            }
        }

        for deleted in [false, true] {
            let pool = test_pool().await;
            let identities = SqliteIdentityStore::new(pool.clone());
            let invites = SqliteInviteStore::new(pool.clone());
            let original = account();
            identities.upsert_identity(original.clone()).await.unwrap();
            let mut code = invite("link");
            code.code_type = InviteCodeType::AccountLink;
            code.link_for_user_id = Some(original.id);
            invites.create_invite(code).await.unwrap();
            let mut replacement = original.clone();
            if deleted {
                replacement.deleted_at = Some(102);
            } else {
                replacement.metadata = Some(serde_json::json!({"updated": true}));
            }
            let accounts = RacingAccount {
                store: SqliteIdentityStore::new(pool),
                original: original.clone(),
                replacement: replacement.clone(),
            };
            assert!(matches!(
                prepare_registration(&identities, &invites, &accounts, "alice", Some("link"), 103)
                    .await,
                Err(RegistrationError::Store(StoreError::Conflict(_)))
            ));
            assert_eq!(
                identities.get_identity(original.id).await.unwrap(),
                Some(replacement)
            );
            assert_eq!(
                invites
                    .find_by_code("link")
                    .await
                    .unwrap()
                    .unwrap()
                    .use_count,
                0
            );
        }
    }

    #[tokio::test]
    async fn new_registration_does_not_replace_an_existing_identity() {
        struct ReusedId(Identity);
        #[async_trait]
        impl RegistrationAccounts for ReusedId {
            fn new_identity(&self, _: &str, _: i64) -> Identity {
                self.0.clone()
            }
            async fn username_exists(&self, _: &str) -> Result<bool, RegistrationError> {
                Ok(false)
            }
            async fn account_for_identity(
                &self,
                _: Uuid,
                _: i64,
            ) -> Result<Option<Identity>, RegistrationError> {
                Ok(None)
            }
        }
        let pool = test_pool().await;
        let identities = SqliteIdentityStore::new(pool.clone());
        let invites = SqliteInviteStore::new(pool);
        let original = account();
        identities.upsert_identity(original.clone()).await.unwrap();
        assert!(matches!(
            prepare_registration(
                &identities,
                &invites,
                &ReusedId(original.clone()),
                "bob",
                None,
                101
            )
            .await,
            Err(RegistrationError::Store(StoreError::Conflict(_)))
        ));
        assert_eq!(
            identities.get_identity(original.id).await.unwrap(),
            Some(original)
        );
    }

    #[tokio::test]
    async fn rejects_unusable_invites_and_missing_account_link_targets() {
        let pool = test_pool().await;
        let identities = SqliteIdentityStore::new(pool.clone());
        let invites = SqliteInviteStore::new(pool);
        let mut inactive = invite("inactive");
        inactive.is_active = false;
        let mut expired = invite("expired");
        expired.link_expires_at = Some(100);
        let exhausted = invite("exhausted");
        let mut no_target = invite("no-target");
        no_target.code_type = InviteCodeType::AccountLink;
        for code in [inactive, expired, exhausted, no_target] {
            invites.create_invite(code).await.unwrap();
        }
        let redeemer = identities.upsert_identity(account()).await.unwrap();
        invites.redeem("exhausted", redeemer.id, 101).await.unwrap();
        for code in ["missing", "inactive", "expired", "exhausted", "no-target"] {
            assert!(
                matches!(
                    prepare_registration(
                        &identities,
                        &invites,
                        &Accounts::default(),
                        "alice",
                        Some(code),
                        101
                    )
                    .await,
                    Err(RegistrationError::InvalidInvite)
                ),
                "{code}"
            );
        }
    }

    #[tokio::test]
    async fn rejects_existing_username_but_supports_service_admitted_no_invite_registration() {
        let pool = test_pool().await;
        let identities = SqliteIdentityStore::new(pool.clone());
        let invites = SqliteInviteStore::new(pool);
        let accounts = Accounts {
            existing: vec![account()],
            unavailable: false,
        };
        assert!(matches!(
            prepare_registration(&identities, &invites, &accounts, "alice", None, 101).await,
            Err(RegistrationError::UsernameExists)
        ));
        let prepared = prepare_registration(&identities, &invites, &accounts, "bob", None, 101)
            .await
            .unwrap();
        assert!(!prepared.is_account_link);
        assert!(identities
            .get_identity(prepared.identity_id)
            .await
            .unwrap()
            .unwrap()
            .username
            .is_none());
    }

    #[tokio::test]
    async fn account_lookup_failure_does_not_create_pending_identity() {
        let pool = test_pool().await;
        let identities = SqliteIdentityStore::new(pool.clone());
        let invites = SqliteInviteStore::new(pool.clone());
        let accounts = Accounts {
            existing: vec![],
            unavailable: true,
        };
        assert!(matches!(
            prepare_registration(&identities, &invites, &accounts, "alice", None, 101).await,
            Err(RegistrationError::AccountLookup(_))
        ));
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM identityz")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(count, 0);
    }

    #[tokio::test]
    async fn abandoned_preparation_does_not_reserve_the_username() {
        let pool = test_pool().await;
        let identities = SqliteIdentityStore::new(pool.clone());
        let invites = SqliteInviteStore::new(pool);
        let accounts = Accounts::default();
        let first = prepare_registration(&identities, &invites, &accounts, "alice", None, 100)
            .await
            .unwrap();
        let retried = prepare_registration(&identities, &invites, &accounts, "alice", None, 101)
            .await
            .unwrap();
        assert_ne!(first.identity_id, retried.identity_id);
        for identity_id in [first.identity_id, retried.identity_id] {
            assert!(identities
                .get_identity(identity_id)
                .await
                .unwrap()
                .unwrap()
                .username
                .is_none());
        }
    }
}
