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
            resource: None,
            recipient: None,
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
