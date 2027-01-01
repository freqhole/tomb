//! plumbing-level tests for `WebauthnCeremony` that don't require a real
//! webauthn authenticator ceremony (no virtual/software authenticator crate
//! is a dependency here - a real passkey ceremony is exercised manually via
//! a browser, not a simulated authenticator). these tests cover everything
//! around the crypto boundary: challenge persistence and its fields, nonce
//! single-use/expiry/kind-checking as seen through the ceremony layer, and
//! the error paths that don't require a valid signed credential response.

use uuid::Uuid;

use crate::challenge::sqlite::SqliteChallengeStore;
use crate::challenge::ChallengeKind;
use crate::challenge::ChallengeStore as _;
use crate::credential::sqlite::SqliteCredentialStore;
use crate::identity::sqlite::SqliteIdentityStore;
use crate::identity::Identity;
use crate::identity::IdentityStore as _;
use crate::sqlite::test_pool;

use super::ceremony::{RegisterStartArgs, WebauthnCeremony, WebauthnError};
use super::{PasskeyBackend, RegisteredPasskey};
use serde_json::{json, Value};

const RP_ID: &str = "localhost";
const RP_NAME: &str = "freqhole test";
const ORIGIN: &str = "https://localhost:8443";

#[cfg(test)]
mod completion {
    use super::*;
    use crate::acl::Role;
    use crate::credential::CredentialStore;
    use crate::invite::sqlite::SqliteInviteStore;
    use crate::invite::InviteCode;
    use crate::invite::InviteCodeType;
    use crate::invite::InviteStore;
    use crate::registration::completion::{
        finish_registration_with_backend, FinishRegistrationArgs, PendingRegistration,
        RegistrationAccountCompletion, RegistrationStore,
    };
    use crate::registration::sqlite::SqliteRegistrationStore;
    use crate::registration::RegistrationError;
    use async_trait::async_trait;

    struct Stores {
        pool: sqlx::SqlitePool,
        credentials: SqliteCredentialStore,
        challenges: SqliteChallengeStore,
        identities: SqliteIdentityStore,
        registrations: SqliteRegistrationStore,
        invites: SqliteInviteStore,
    }

    impl Stores {
        fn new(pool: sqlx::SqlitePool) -> Self {
            Self {
                credentials: SqliteCredentialStore::new(pool.clone()),
                challenges: SqliteChallengeStore::new(pool.clone()),
                identities: SqliteIdentityStore::new(pool.clone()),
                registrations: SqliteRegistrationStore::new(pool.clone()),
                invites: SqliteInviteStore::new(pool.clone()),
                pool,
            }
        }

        fn ceremony(&self) -> WebauthnCeremony<'_> {
            WebauthnCeremony {
                rp_id: RP_ID,
                rp_name: RP_NAME,
                credentials: &self.credentials,
                challenges: &self.challenges,
                identities: &self.identities,
            }
        }

        async fn start(&self, link: bool, invite_code: Option<&str>) -> (Uuid, String) {
            let identity_id = seed_identity(&self.identities).await;
            let (_, nonce) = self
                .ceremony()
                .register_start_with_backend(
                    &TestBackend,
                    ORIGIN,
                    RegisterStartArgs {
                        identity_id,
                        username: "alice",
                        is_account_link: link,
                        invite_code,
                        now: 100,
                        challenge_ttl_secs: 100,
                    },
                )
                .await
                .unwrap();
            (identity_id, nonce)
        }

        async fn invite(&self, target: Option<Uuid>, expires_at: Option<i64>) -> InviteCode {
            self.invites
                .create_invite(InviteCode {
                    id: Uuid::new_v4(),
                    code: "join".into(),
                    code_type: if target.is_some() {
                        InviteCodeType::AccountLink
                    } else {
                        InviteCodeType::Invite
                    },
                    grants_role: Role::Member,
                    link_for_user_id: target,
                    link_expires_at: expires_at,
                    created_at: 100,
                    used_at: None,
                    used_by: None,
                    is_active: true,
                    max_uses: 1,
                    use_count: 0,
                    resource: None,
                    recipient: None,
                })
                .await
                .unwrap()
        }

        async fn finish(
            &self,
            accounts: &dyn RegistrationAccountCompletion,
            nonce: &str,
            now: i64,
        ) -> Result<crate::credential::Credential, RegistrationError> {
            finish_registration_with_backend(
                &self.ceremony(),
                &TestBackend,
                &self.registrations,
                &self.invites,
                accounts,
                FinishRegistrationArgs {
                    origin: ORIGIN,
                    nonce,
                    response: json!("valid"),
                    node_id: Some("device"),
                    now,
                    retry_ttl_secs: 100,
                },
            )
            .await
        }
    }

    struct AppAccounts<'a> {
        pool: &'a sqlx::SqlitePool,
        fail_before: bool,
        fail_after: bool,
    }

    #[async_trait]
    impl RegistrationAccountCompletion for AppAccounts<'_> {
        async fn complete_account(
            &self,
            pending: &PendingRegistration,
            _: Option<&InviteCode>,
        ) -> Result<Option<Value>, RegistrationError> {
            if self.fail_before {
                return Err(RegistrationError::AccountLookup(
                    "account store unavailable".into(),
                ));
            }
            sqlx::query(
                "INSERT INTO accountz (id, username) VALUES (?1, ?2) ON CONFLICT(id) DO NOTHING",
            )
            .bind(pending.credential.identity_id.to_string())
            .bind(&pending.username)
            .execute(self.pool)
            .await
            .map_err(crate::error::StoreError::from)?;
            if self.fail_after {
                return Err(RegistrationError::AccountLookup(
                    "interrupted after account commit".into(),
                ));
            }
            Ok(Some(json!({"account_id": pending.credential.identity_id})))
        }
    }

    async fn app_pool() -> sqlx::SqlitePool {
        let pool = sqlx::SqlitePool::connect("sqlite::memory:").await.unwrap();
        create_accounts(&pool).await;
        pool
    }

    async fn create_accounts(pool: &sqlx::SqlitePool) {
        sqlx::query("CREATE TABLE accountz (id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE)")
            .execute(pool)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn account_failures_leave_no_active_passkey_or_device_and_can_retry() {
        for fail_before in [true, false] {
            let stores = Stores::new(test_pool().await);
            let app = app_pool().await;
            stores.invite(None, None).await;
            let (identity_id, nonce) = stores.start(false, Some("join")).await;
            let failing = AppAccounts {
                pool: &app,
                fail_before,
                fail_after: !fail_before,
            };
            assert!(matches!(
                stores.finish(&failing, &nonce, 101).await,
                Err(RegistrationError::AccountLookup(_))
            ));
            assert!(stores
                .credentials
                .list_for_identity(identity_id)
                .await
                .unwrap()
                .is_empty());
            assert!(stores
                .identities
                .devices_for_identity(identity_id)
                .await
                .unwrap()
                .is_empty());
            assert_eq!(
                stores
                    .invites
                    .find_by_code("join")
                    .await
                    .unwrap()
                    .unwrap()
                    .use_count,
                0
            );
            assert!(stores
                .registrations
                .pending(&nonce, 102)
                .await
                .unwrap()
                .is_some());

            let accounts = AppAccounts {
                pool: &app,
                fail_before: false,
                fail_after: false,
            };
            let saved = stores.finish(&accounts, &nonce, 102).await.unwrap();
            assert_eq!(saved.identity_id, identity_id);
            assert_eq!(
                stores
                    .invites
                    .find_by_code("join")
                    .await
                    .unwrap()
                    .unwrap()
                    .use_count,
                1
            );
            assert!(stores
                .registrations
                .pending(&nonce, 102)
                .await
                .unwrap()
                .is_none());
            let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM accountz")
                .fetch_one(&app)
                .await
                .unwrap();
            assert_eq!(count, 1);
            assert!(matches!(
                stores.finish(&accounts, &nonce, 103).await,
                Err(RegistrationError::Webauthn(WebauthnError::InvalidChallenge))
            ));
            for identity in [Some((identity_id, "alice")), None] {
                let (_, login_nonce) = stores
                    .ceremony()
                    .login_start_with_backend(&TestBackend, ORIGIN, identity, 104, 100)
                    .await
                    .unwrap();
                let authenticated = stores
                    .ceremony()
                    .login_finish_with_backend(
                        &TestBackend,
                        ORIGIN,
                        &login_nonce,
                        json!("valid"),
                        None,
                        105,
                    )
                    .await
                    .unwrap();
                assert_eq!(authenticated.identity_id, identity_id);
            }
        }
    }

    #[tokio::test]
    async fn completion_rejects_identity_change_during_account_check() {
        struct ChangingAccount<'a>(&'a SqliteIdentityStore, u8);
        #[async_trait]
        impl RegistrationAccountCompletion for ChangingAccount<'_> {
            async fn complete_account(
                &self,
                pending: &PendingRegistration,
                _: Option<&InviteCode>,
            ) -> Result<Option<Value>, RegistrationError> {
                let mut identity = self
                    .0
                    .get_identity(pending.credential.identity_id)
                    .await?
                    .unwrap();
                match self.1 {
                    0 => identity.metadata = Some(json!({"new": true})),
                    1 => identity.metadata = Some(json!({"grimoire_user_id": "different"})),
                    _ => identity.deleted_at = Some(101),
                }
                self.0.upsert_identity(identity).await?;
                Ok(Some(json!({"stale": true})))
            }
        }

        for change in 0..3 {
            let stores = Stores::new(test_pool().await);
            let identity_id = seed_identity(&stores.identities).await;
            stores.invite(Some(identity_id), None).await;
            let (_, nonce) = stores
                .ceremony()
                .register_start_with_backend(
                    &TestBackend,
                    ORIGIN,
                    RegisterStartArgs {
                        identity_id,
                        username: "alice",
                        is_account_link: true,
                        invite_code: Some("join"),
                        now: 100,
                        challenge_ttl_secs: 100,
                    },
                )
                .await
                .unwrap();
            assert!(matches!(
                stores
                    .finish(&ChangingAccount(&stores.identities, change), &nonce, 101)
                    .await,
                Err(RegistrationError::InvalidCompletion)
            ));
            let identity = stores
                .identities
                .get_identity(identity_id)
                .await
                .unwrap()
                .unwrap();
            match change {
                0 => assert_eq!(identity.metadata, Some(json!({"new": true}))),
                1 => assert_eq!(
                    identity.metadata,
                    Some(json!({"grimoire_user_id": "different"}))
                ),
                _ => assert_eq!(identity.deleted_at, Some(101)),
            }
            assert!(stores
                .credentials
                .list_for_identity(identity_id)
                .await
                .unwrap()
                .is_empty());
            assert!(stores
                .identities
                .devices_for_identity(identity_id)
                .await
                .unwrap()
                .is_empty());
            assert_eq!(
                stores
                    .invites
                    .find_by_code("join")
                    .await
                    .unwrap()
                    .unwrap()
                    .use_count,
                0
            );
            assert!(stores
                .registrations
                .pending(&nonce, 102)
                .await
                .unwrap()
                .is_some());
        }
    }

    #[tokio::test]
    async fn retry_survives_both_database_restarts_and_checks_transport_and_response() {
        let tmp = tempfile::tempdir().unwrap();
        let auth_path = tmp.path().join("auth.db");
        let app_options = sqlx::sqlite::SqliteConnectOptions::new()
            .filename(tmp.path().join("app.db"))
            .create_if_missing(true);
        let stores = Stores::new(crate::sqlite::open_at(&auth_path).await.unwrap());
        let app = sqlx::SqlitePool::connect_with(app_options.clone())
            .await
            .unwrap();
        create_accounts(&app).await;
        let (_, nonce) = stores.start(false, None).await;
        assert!(stores
            .finish(
                &AppAccounts {
                    pool: &app,
                    fail_before: false,
                    fail_after: true
                },
                &nonce,
                101,
            )
            .await
            .is_err());
        stores.pool.close().await;
        app.close().await;
        drop(stores);
        let stores = Stores::new(crate::sqlite::open_at(&auth_path).await.unwrap());
        let app = sqlx::SqlitePool::connect_with(app_options).await.unwrap();
        let accounts = AppAccounts {
            pool: &app,
            fail_before: false,
            fail_after: false,
        };
        for (origin, response, node_id) in [
            ("https://other.example", json!("valid"), Some("device")),
            (ORIGIN, json!("changed"), Some("device")),
            (ORIGIN, json!("valid"), Some("other-device")),
            (ORIGIN, json!("valid"), None),
        ] {
            assert!(matches!(
                finish_registration_with_backend(
                    &stores.ceremony(),
                    &TestBackend,
                    &stores.registrations,
                    &stores.invites,
                    &accounts,
                    FinishRegistrationArgs {
                        origin,
                        nonce: &nonce,
                        response,
                        node_id,
                        now: 102,
                        retry_ttl_secs: 100
                    },
                )
                .await,
                Err(RegistrationError::InvalidCompletion)
            ));
        }
        stores.finish(&accounts, &nonce, 102).await.unwrap();
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM accountz")
            .fetch_one(&app)
            .await
            .unwrap();
        assert_eq!(count, 1);
    }

    #[tokio::test]
    async fn expired_completion_and_invite_cannot_activate_an_account_link_passkey() {
        for expire_completion in [true, false] {
            let stores = Stores::new(test_pool().await);
            let app = app_pool().await;
            let (identity_id, nonce) = stores.start(true, Some("join")).await;
            stores
                .invite(
                    Some(identity_id),
                    if expire_completion { None } else { Some(102) },
                )
                .await;
            let mut old = crate::credential::Credential {
                id: String::new(),
                identity_id,
                credential_id: b"old".to_vec(),
                credential_data: json!({"opaque": true}),
                name: None,
                created_at: 100,
                last_used_at: None,
                deleted_at: None,
            };
            old = stores.credentials.add_credential(old).await.unwrap();
            assert!(stores
                .finish(
                    &AppAccounts {
                        pool: &app,
                        fail_before: true,
                        fail_after: false
                    },
                    &nonce,
                    101,
                )
                .await
                .is_err());
            let now = if expire_completion { 202 } else { 103 };
            assert!(stores
                .finish(
                    &AppAccounts {
                        pool: &app,
                        fail_before: false,
                        fail_after: false
                    },
                    &nonce,
                    now,
                )
                .await
                .is_err());
            assert_eq!(
                stores
                    .credentials
                    .list_for_identity(identity_id)
                    .await
                    .unwrap(),
                vec![old]
            );
            assert_eq!(
                stores
                    .invites
                    .find_by_code("join")
                    .await
                    .unwrap()
                    .unwrap()
                    .use_count,
                0
            );
            assert!(stores
                .identities
                .devices_for_identity(identity_id)
                .await
                .unwrap()
                .is_empty());
        }
    }

    #[tokio::test]
    async fn device_conflict_rolls_back_invite_activation_and_retains_completion() {
        let stores = Stores::new(test_pool().await);
        let app = app_pool().await;
        stores.invite(None, None).await;
        let (identity_id, nonce) = stores.start(false, Some("join")).await;
        let other = Uuid::new_v4();
        stores
            .identities
            .upsert_identity(Identity {
                id: other,
                username: Some("other".into()),
                created_at: 100,
                metadata: None,
                deleted_at: None,
            })
            .await
            .unwrap();
        stores
            .identities
            .add_device(crate::identity::DeviceNode {
                identity_id: other,
                node_id: "device".into(),
                instance_name: None,
                created_at: 100,
                last_seen_at: 100,
                deleted_at: None,
            })
            .await
            .unwrap();
        assert!(matches!(
            stores
                .finish(
                    &AppAccounts {
                        pool: &app,
                        fail_before: false,
                        fail_after: false
                    },
                    &nonce,
                    101
                )
                .await,
            Err(RegistrationError::Store(
                crate::error::StoreError::Conflict(_)
            ))
        ));
        assert!(stores
            .credentials
            .list_for_identity(identity_id)
            .await
            .unwrap()
            .is_empty());
        assert_eq!(
            stores
                .invites
                .find_by_code("join")
                .await
                .unwrap()
                .unwrap()
                .use_count,
            0
        );
        assert!(stores
            .registrations
            .pending(&nonce, 101)
            .await
            .unwrap()
            .is_some());
        assert_eq!(
            stores
                .identities
                .resolve_device("device")
                .await
                .unwrap()
                .unwrap()
                .identity_id,
            other
        );
    }

    #[tokio::test]
    async fn invalid_credential_response_never_stages_or_creates_an_account() {
        let stores = Stores::new(test_pool().await);
        let app = app_pool().await;
        let (identity_id, nonce) = stores.start(false, None).await;
        assert!(matches!(
            finish_registration_with_backend(
                &stores.ceremony(),
                &TestBackend,
                &stores.registrations,
                &stores.invites,
                &AppAccounts {
                    pool: &app,
                    fail_before: false,
                    fail_after: false
                },
                FinishRegistrationArgs {
                    origin: ORIGIN,
                    nonce: &nonce,
                    response: json!("invalid"),
                    node_id: None,
                    now: 101,
                    retry_ttl_secs: 100,
                },
            )
            .await,
            Err(RegistrationError::Webauthn(
                WebauthnError::InvalidCredential(_)
            ))
        ));
        assert!(stores
            .registrations
            .pending(&nonce, 101)
            .await
            .unwrap()
            .is_none());
        assert!(stores
            .credentials
            .list_for_identity(identity_id)
            .await
            .unwrap()
            .is_empty());
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM accountz")
            .fetch_one(&app)
            .await
            .unwrap();
        assert_eq!(count, 0);
    }
}

async fn ceremony_stores() -> (
    SqliteCredentialStore,
    SqliteChallengeStore,
    SqliteIdentityStore,
) {
    let pool = test_pool().await;
    (
        SqliteCredentialStore::new(pool.clone()),
        SqliteChallengeStore::new(pool.clone()),
        SqliteIdentityStore::new(pool),
    )
}

async fn seed_identity(identities: &SqliteIdentityStore) -> Uuid {
    let id = Uuid::new_v4();
    identities
        .upsert_identity(Identity {
            id,
            username: Some("alice".to_string()),
            created_at: 100,
            metadata: None,
            deleted_at: None,
        })
        .await
        .unwrap();
    id
}

struct TestBackend;

impl PasskeyBackend for TestBackend {
    fn start_registration(
        &self,
        _: &str,
        _: Uuid,
        _: &str,
        excluded: &[Value],
    ) -> Result<(Value, String), WebauthnError> {
        Ok((json!({"excluded": excluded}), "registration".into()))
    }

    fn finish_registration(
        &self,
        _: &str,
        credential: Value,
        state: &str,
    ) -> Result<RegisteredPasskey, WebauthnError> {
        assert_eq!(state, "registration");
        if credential != json!("valid") {
            return Err(WebauthnError::InvalidCredential("rejected".into()));
        }
        Ok(RegisteredPasskey {
            credential_id: vec![1, 2],
            credential_data: json!({"opaque": true}),
        })
    }

    fn start_authentication(
        &self,
        _: &str,
        credentials: &[Value],
    ) -> Result<(Value, String), WebauthnError> {
        assert_eq!(credentials, &[json!({"opaque": true})]);
        Ok((json!("targeted"), "targeted".into()))
    }

    fn start_discoverable_authentication(&self, _: &str) -> Result<(Value, String), WebauthnError> {
        Ok((json!("discoverable"), "discoverable".into()))
    }

    fn credential_id(&self, credential: &Value) -> Result<Vec<u8>, WebauthnError> {
        if credential == &json!("valid") {
            Ok(vec![1, 2])
        } else {
            Err(WebauthnError::InvalidCredential("rejected".into()))
        }
    }

    fn finish_authentication(
        &self,
        _: &str,
        credential: Value,
        state: &str,
    ) -> Result<Vec<u8>, WebauthnError> {
        assert_eq!(state, "targeted");
        self.credential_id(&credential)
    }

    fn finish_discoverable_authentication(
        &self,
        _: &str,
        credential: Value,
        state: &str,
        stored_credential: Value,
    ) -> Result<Vec<u8>, WebauthnError> {
        assert_eq!(state, "discoverable");
        assert_eq!(stored_credential, json!({"opaque": true}));
        self.credential_id(&credential)
    }
}

#[tokio::test]
async fn provider_neutral_backend_drives_registration_and_both_login_flows() {
    let (credentials, challenges, identities) = ceremony_stores().await;
    let identity_id = seed_identity(&identities).await;
    let ceremony = WebauthnCeremony {
        rp_id: RP_ID,
        rp_name: RP_NAME,
        credentials: &credentials,
        challenges: &challenges,
        identities: &identities,
    };
    let args = || RegisterStartArgs {
        identity_id,
        username: "alice",
        is_account_link: true,
        invite_code: Some("invite"),
        now: 1000,
        challenge_ttl_secs: 100,
    };
    let (_, nonce) = ceremony
        .register_start_with_backend(&TestBackend, ORIGIN, args())
        .await
        .unwrap();
    let outcome = ceremony
        .register_finish_with_backend(
            &TestBackend,
            ORIGIN,
            &nonce,
            json!("valid"),
            Some("device"),
            1001,
        )
        .await
        .unwrap();
    assert!(outcome.is_account_link);
    assert_eq!(outcome.invite_code.as_deref(), Some("invite"));
    assert_eq!(outcome.credential.credential_id, vec![1, 2]);
    assert_eq!(
        identities
            .devices_for_identity(identity_id)
            .await
            .unwrap()
            .len(),
        1
    );
    assert!(matches!(
        ceremony
            .register_finish_with_backend(&TestBackend, ORIGIN, &nonce, json!("valid"), None, 1002)
            .await,
        Err(WebauthnError::InvalidChallenge)
    ));

    let (challenge, _) = ceremony
        .register_start_with_backend(&TestBackend, ORIGIN, args())
        .await
        .unwrap();
    assert_eq!(challenge["excluded"], json!([{"opaque": true}]));
    for identity in [Some((identity_id, "alice")), None] {
        let (_, nonce) = ceremony
            .login_start_with_backend(&TestBackend, ORIGIN, identity, 1010, 100)
            .await
            .unwrap();
        let outcome = ceremony
            .login_finish_with_backend(&TestBackend, ORIGIN, &nonce, json!("valid"), None, 1011)
            .await
            .unwrap();
        assert_eq!(outcome.identity_id, identity_id);
    }
    use crate::credential::CredentialStore as _;
    assert_eq!(
        credentials
            .get_credential(&[1, 2])
            .await
            .unwrap()
            .unwrap()
            .last_used_at,
        Some(1011)
    );

    let (_, nonce) = ceremony
        .login_start_with_backend(&TestBackend, ORIGIN, None, 1010, 100)
        .await
        .unwrap();
    assert!(matches!(
        ceremony
            .login_finish_with_backend(
                &TestBackend,
                ORIGIN,
                &nonce,
                json!("bad"),
                Some("not-linked"),
                1011
            )
            .await,
        Err(WebauthnError::InvalidCredential(_))
    ));
    assert_eq!(
        identities
            .devices_for_identity(identity_id)
            .await
            .unwrap()
            .len(),
        1
    );

    let (_, nonce) = ceremony
        .register_start_with_backend(&TestBackend, ORIGIN, args())
        .await
        .unwrap();
    assert!(matches!(
        ceremony
            .register_finish_with_backend(&TestBackend, ORIGIN, &nonce, json!("bad"), None, 1001)
            .await,
        Err(WebauthnError::InvalidCredential(_))
    ));
    assert_eq!(
        credentials
            .list_for_identity(identity_id)
            .await
            .unwrap()
            .len(),
        1
    );
}

#[tokio::test]
async fn login_rejects_identity_deleted_after_challenge_without_linking_device() {
    use crate::credential::Credential;
    use crate::credential::CredentialStore;

    let (credentials, challenges, identities) = ceremony_stores().await;
    let identity_id = seed_identity(&identities).await;
    credentials
        .add_credential(Credential {
            id: String::new(),
            identity_id,
            credential_id: vec![1, 2],
            credential_data: json!({"opaque": true}),
            name: None,
            created_at: 1000,
            last_used_at: None,
            deleted_at: None,
        })
        .await
        .unwrap();
    let ceremony = WebauthnCeremony {
        rp_id: RP_ID,
        rp_name: RP_NAME,
        credentials: &credentials,
        challenges: &challenges,
        identities: &identities,
    };
    let mut nonces = Vec::new();
    for target in [Some((identity_id, "alice")), None] {
        let (_, nonce) = ceremony
            .login_start_with_backend(&TestBackend, ORIGIN, target, 1010, 100)
            .await
            .unwrap();
        nonces.push(nonce);
    }

    let mut identity = identities.get_identity(identity_id).await.unwrap().unwrap();
    identity.deleted_at = Some(1011);
    identities.upsert_identity(identity).await.unwrap();
    for nonce in nonces {
        assert!(matches!(
            ceremony
                .login_finish_with_backend(
                    &TestBackend,
                    ORIGIN,
                    &nonce,
                    json!("valid"),
                    Some("device"),
                    1012
                )
                .await,
            Err(WebauthnError::AuthenticationFailed)
        ));
    }
    assert!(identities
        .devices_for_identity(identity_id)
        .await
        .unwrap()
        .is_empty());
    assert_eq!(
        credentials
            .get_credential(&[1, 2])
            .await
            .unwrap()
            .unwrap()
            .last_used_at,
        None
    );
}

#[tokio::test]
async fn register_start_persists_a_challenge_with_the_right_fields() {
    let (credentials, challenges, identities) = ceremony_stores().await;
    let identity_id = seed_identity(&identities).await;
    let ceremony = WebauthnCeremony {
        rp_id: RP_ID,
        rp_name: RP_NAME,
        credentials: &credentials,
        challenges: &challenges,
        identities: &identities,
    };

    let (_ccr, nonce) = ceremony
        .register_start(
            ORIGIN,
            RegisterStartArgs {
                identity_id,
                username: "alice",
                is_account_link: false,
                invite_code: Some("invite-abc"),
                now: 1000,
                challenge_ttl_secs: 900,
            },
        )
        .await
        .unwrap();

    // register_start's own ChallengeStore::save consumed the row already
    // via `take` inside register_finish only - so read it back directly to
    // assert on the fields without consuming it via a full finish call.
    let taken = challenges
        .take(&nonce, ChallengeKind::Registration, 1000)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(taken.identity_id, Some(identity_id));
    assert_eq!(taken.username.as_deref(), Some("alice"));
    assert!(!taken.is_account_link);
    assert_eq!(taken.invite_code.as_deref(), Some("invite-abc"));
}

#[tokio::test]
async fn register_start_account_link_flag_round_trips() {
    let (credentials, challenges, identities) = ceremony_stores().await;
    let identity_id = seed_identity(&identities).await;
    let ceremony = WebauthnCeremony {
        rp_id: RP_ID,
        rp_name: RP_NAME,
        credentials: &credentials,
        challenges: &challenges,
        identities: &identities,
    };

    let (_ccr, nonce) = ceremony
        .register_start(
            ORIGIN,
            RegisterStartArgs {
                identity_id,
                username: "alice",
                is_account_link: true,
                invite_code: None,
                now: 1000,
                challenge_ttl_secs: 900,
            },
        )
        .await
        .unwrap();

    let taken = challenges
        .take(&nonce, ChallengeKind::Registration, 1000)
        .await
        .unwrap()
        .unwrap();
    assert!(taken.is_account_link);
    assert_eq!(taken.invite_code, None);
}

#[tokio::test]
async fn register_finish_rejects_an_unknown_nonce() {
    let (credentials, challenges, identities) = ceremony_stores().await;
    let ceremony = WebauthnCeremony {
        rp_id: RP_ID,
        rp_name: RP_NAME,
        credentials: &credentials,
        challenges: &challenges,
        identities: &identities,
    };

    let err = ceremony
        .register_finish(ORIGIN, "no-such-nonce", serde_json::json!({}), None, 1000)
        .await
        .unwrap_err();
    assert!(matches!(err, WebauthnError::InvalidChallenge));
}

#[tokio::test]
async fn register_finish_rejects_a_malformed_credential_body() {
    let (credentials, challenges, identities) = ceremony_stores().await;
    let identity_id = seed_identity(&identities).await;
    let ceremony = WebauthnCeremony {
        rp_id: RP_ID,
        rp_name: RP_NAME,
        credentials: &credentials,
        challenges: &challenges,
        identities: &identities,
    };

    let (_ccr, nonce) = ceremony
        .register_start(
            ORIGIN,
            RegisterStartArgs {
                identity_id,
                username: "alice",
                is_account_link: false,
                invite_code: None,
                now: 1000,
                challenge_ttl_secs: 900,
            },
        )
        .await
        .unwrap();

    let err = ceremony
        .register_finish(
            ORIGIN,
            &nonce,
            serde_json::json!({"not": "a credential"}),
            None,
            1001,
        )
        .await
        .unwrap_err();
    assert!(matches!(err, WebauthnError::InvalidCredential(_)));
}

#[tokio::test]
async fn register_finish_rejects_an_expired_nonce() {
    let (credentials, challenges, identities) = ceremony_stores().await;
    let identity_id = seed_identity(&identities).await;
    let ceremony = WebauthnCeremony {
        rp_id: RP_ID,
        rp_name: RP_NAME,
        credentials: &credentials,
        challenges: &challenges,
        identities: &identities,
    };

    let (_ccr, nonce) = ceremony
        .register_start(
            ORIGIN,
            RegisterStartArgs {
                identity_id,
                username: "alice",
                is_account_link: false,
                invite_code: None,
                now: 1000,
                challenge_ttl_secs: 900,
            },
        )
        .await
        .unwrap();

    // 1000 + 900 = 1900 is the expiry; 2000 is past it.
    let err = ceremony
        .register_finish(ORIGIN, &nonce, serde_json::json!({}), None, 2000)
        .await
        .unwrap_err();
    assert!(matches!(err, WebauthnError::InvalidChallenge));
}

#[tokio::test]
async fn login_start_targeted_rejects_an_identity_with_no_credentials() {
    let (credentials, challenges, identities) = ceremony_stores().await;
    let identity_id = seed_identity(&identities).await;
    let ceremony = WebauthnCeremony {
        rp_id: RP_ID,
        rp_name: RP_NAME,
        credentials: &credentials,
        challenges: &challenges,
        identities: &identities,
    };

    let err = ceremony
        .login_start(ORIGIN, Some((identity_id, "alice")), 1000, 900)
        .await
        .unwrap_err();
    assert!(matches!(err, WebauthnError::NoCredentials));
}

#[tokio::test]
async fn login_start_discoverable_persists_a_challenge_with_no_identity() {
    let (credentials, challenges, identities) = ceremony_stores().await;
    let ceremony = WebauthnCeremony {
        rp_id: RP_ID,
        rp_name: RP_NAME,
        credentials: &credentials,
        challenges: &challenges,
        identities: &identities,
    };

    let (_rcr, nonce) = ceremony.login_start(ORIGIN, None, 1000, 900).await.unwrap();

    let taken = challenges
        .take(&nonce, ChallengeKind::DiscoverableAuthentication, 1000)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(taken.identity_id, None);
    assert_eq!(taken.username, None);
}

#[tokio::test]
async fn login_finish_rejects_an_unknown_nonce_under_either_kind() {
    let (credentials, challenges, identities) = ceremony_stores().await;
    let ceremony = WebauthnCeremony {
        rp_id: RP_ID,
        rp_name: RP_NAME,
        credentials: &credentials,
        challenges: &challenges,
        identities: &identities,
    };

    let err = ceremony
        .login_finish(ORIGIN, "no-such-nonce", serde_json::json!({}), None, 1000)
        .await
        .unwrap_err();
    assert!(matches!(err, WebauthnError::InvalidChallenge));
}

#[tokio::test]
async fn login_finish_tries_the_discoverable_kind_when_targeted_kind_does_not_match() {
    let (credentials, challenges, identities) = ceremony_stores().await;
    let ceremony = WebauthnCeremony {
        rp_id: RP_ID,
        rp_name: RP_NAME,
        credentials: &credentials,
        challenges: &challenges,
        identities: &identities,
    };

    // a discoverable-flow nonce; login_finish's targeted `take` attempt
    // should miss (kind mismatch, row left in place) and fall through to
    // the discoverable `take`, which should find it - then fail later on
    // the malformed credential body, proving it got that far rather than
    // stopping at InvalidChallenge.
    let (_rcr, nonce) = ceremony.login_start(ORIGIN, None, 1000, 900).await.unwrap();

    let err = ceremony
        .login_finish(
            ORIGIN,
            &nonce,
            serde_json::json!({"not": "a credential"}),
            None,
            1001,
        )
        .await
        .unwrap_err();
    assert!(matches!(err, WebauthnError::InvalidCredential(_)));
}
