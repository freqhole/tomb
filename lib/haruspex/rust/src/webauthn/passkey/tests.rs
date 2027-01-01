use super::*;
use crate::account::ManagedAccountStore;
use crate::acl::Role;
use crate::invite::{InviteCode, InviteCodeType, InviteStore};

const ORIGIN: PasskeyOrigin<'static> = PasskeyOrigin {
    origin: "https://example.test",
    rp_id: "example.test",
};

async fn service() -> (PasskeyService, SqlitePool, Account) {
    let pool = crate::sqlite::test_pool().await;
    let accounts = SqliteAccountStore::new(pool.clone());
    let alice = accounts
        .create_account("alice", Role::Member, 2)
        .await
        .unwrap();
    (PasskeyService::new(pool.clone(), "test", 900), pool, alice)
}

fn request(username: &str, policy: RegistrationPolicy) -> RegisterStart<'_> {
    RegisterStart {
        username,
        invite_code: None,
        node_id: None,
        policy,
    }
}

#[tokio::test]
async fn open_registration_starts_for_a_new_name_but_not_a_taken_one() {
    let (service, _, _) = service().await;
    let (challenge, nonce) = service
        .register_start(ORIGIN, request("bob", RegistrationPolicy::Open), 10)
        .await
        .unwrap();
    assert!(challenge.is_object());
    assert!(!nonce.is_empty());
    let refused = service
        .register_start(ORIGIN, request("alice", RegistrationPolicy::Open), 10)
        .await
        .unwrap_err();
    assert!(matches!(refused, PasskeyError::Registration(_)));
    assert!(refused.is_client_error());
}

#[tokio::test]
async fn invite_only_registration_needs_a_code_or_a_trusted_linked_node() {
    let (service, pool, alice) = service().await;
    let policy = RegistrationPolicy::InviteOnly {
        node_is_trusted: false,
    };
    assert!(matches!(
        service
            .register_start(ORIGIN, request("bob", policy), 10)
            .await,
        Err(PasskeyError::InviteRequired)
    ));

    let node = "a".repeat(64);
    SqliteDeviceStore::new(pool.clone())
        .link_device(alice.id, &node, None, 5)
        .await
        .unwrap();
    let trusted = RegistrationPolicy::InviteOnly {
        node_is_trusted: true,
    };
    let with_node = |username| RegisterStart {
        node_id: Some(node.as_str()),
        ..request(username, trusted)
    };
    assert!(matches!(
        service.register_start(ORIGIN, with_node("bob"), 10).await,
        Err(PasskeyError::NodeUsernameMismatch)
    ));
    service
        .register_start(ORIGIN, with_node("alice"), 10)
        .await
        .unwrap();

    let other_node = "b".repeat(64);
    let stranger = RegisterStart {
        node_id: Some(other_node.as_str()),
        ..request("alice", trusted)
    };
    assert!(matches!(
        service.register_start(ORIGIN, stranger, 10).await,
        Err(PasskeyError::NodeNotLinked)
    ));
}

#[tokio::test]
async fn an_invite_code_starts_a_registration_and_a_bad_one_is_refused() {
    let (service, pool, _) = service().await;
    SqliteInviteStore::new(pool)
        .create_invite(InviteCode {
            id: Uuid::new_v4(),
            code: "good".into(),
            code_type: InviteCodeType::Invite,
            grants_role: Role::Member,
            link_for_user_id: None,
            link_expires_at: None,
            created_at: 1,
            used_at: None,
            used_by: None,
            is_active: true,
            max_uses: 1,
            use_count: 0,
            resource: None,
            recipient: None,
        })
        .await
        .unwrap();
    let policy = RegistrationPolicy::InviteOnly {
        node_is_trusted: false,
    };
    let with_code = |code| RegisterStart {
        invite_code: Some(code),
        ..request("bob", policy)
    };
    service
        .register_start(ORIGIN, with_code("good"), 10)
        .await
        .unwrap();
    assert!(matches!(
        service.register_start(ORIGIN, with_code("bad"), 10).await,
        Err(PasskeyError::Registration(_))
    ));
}

#[tokio::test]
async fn login_start_targets_active_accounts_only() {
    let (service, pool, alice) = service().await;
    service.login_start(ORIGIN, None, 10).await.unwrap();
    service.login_start(ORIGIN, Some(""), 10).await.unwrap();
    assert!(matches!(
        service.login_start(ORIGIN, Some("nobody"), 10).await,
        Err(PasskeyError::AuthenticationFailed)
    ));
    let root = SqliteAccountStore::new(pool.clone())
        .bootstrap_root("freqroot", 1)
        .await
        .unwrap();
    SqliteAccountStore::new(pool)
        .delete_as(root.id, alice.id, 20)
        .await
        .unwrap();
    assert!(matches!(
        service.login_start(ORIGIN, Some("alice"), 21).await,
        Err(PasskeyError::AuthenticationFailed)
    ));
}

#[tokio::test]
async fn finishing_with_an_unknown_nonce_is_an_invalid_nonce() {
    let (service, _, _) = service().await;
    let credential = serde_json::json!({});
    assert!(matches!(
        service
            .login_finish(ORIGIN, "nope", credential.clone(), None, 10)
            .await,
        Err(PasskeyError::InvalidNonce)
    ));
    assert!(matches!(
        service
            .register_finish(ORIGIN, "nope", credential, None, 10)
            .await,
        Err(PasskeyError::InvalidNonce)
    ));
}

#[test]
fn every_message_key_has_a_fluent_message() {
    let catalog = include_str!("../../../i18n/en-US/haruspex.ftl");
    for error in [
        PasskeyError::InvalidNonce,
        PasskeyError::AuthenticationFailed,
        PasskeyError::InvalidCredential(String::new()),
        PasskeyError::InviteRequired,
        PasskeyError::NodeNotLinked,
        PasskeyError::NodeUsernameMismatch,
        PasskeyError::Registration(String::new()),
        PasskeyError::Internal(String::new()),
    ] {
        let key = error.message_key();
        assert!(
            catalog
                .lines()
                .any(|line| line.starts_with(&format!("{key} = "))),
            "missing fluent message {key}"
        );
    }
}
