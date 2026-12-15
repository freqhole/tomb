use grimoire::admin_dispatch;
use grimoire::offal::Caller;
use grimoire::users::{CreateUserRequest, UserRole, UserService};
use haruspex::credential::CredentialStore;
use haruspex::identity::{DeviceManagementStore, IdentityStore};
use haruspex::invite::InviteStore;
use serde_json::json;

// debug-build futures in this scenario are large, and the default 2 MiB test
// thread stack is marginal for them. run on a thread with room to spare.
#[test]
fn peer_trust_never_links_by_name_or_targets_root() {
    std::thread::Builder::new()
        .stack_size(32 * 1024 * 1024)
        .spawn(|| {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(peer_trust_scenario())
        })
        .unwrap()
        .join()
        .unwrap();
}

async fn peer_trust_scenario() {
    let temp = tempfile::tempdir().expect("create isolated data directory");
    let config = format!(
        r#"data_dir = "{}"
[database]
filename = "grimoire.db"
[media]
max_fs_file_size = 104857600
supported_audio_formats = ["mp3", "flac"]
[musicbrainz]
enabled = false
[logging]
level = "warn"
"#,
        temp.path().display()
    );
    let config_path = temp.path().join("freqhole-config.toml");
    std::fs::write(&config_path, config).expect("write config");
    std::fs::write(temp.path().join("grimoire.db"), b"").expect("create database");
    grimoire::config::init_config(Some(config_path)).expect("init config");
    grimoire::database::run_migrations()
        .await
        .expect("run migrations");

    let service = UserService::new();
    let root = service.bootstrap_root_user("freqroot").await.data.unwrap();
    let alice = service
        .register_user(&CreateUserRequest {
            username: "alice".to_string(),
            role: Some(UserRole::Admin),
            invite_code: None,
        })
        .await
        .data
        .unwrap();
    let caller = Caller::new(&root.id, &root.username, UserRole::Root);
    let first = "a".repeat(64);
    let second = "b".repeat(64);

    let duplicate = admin_dispatch::handle(
        "peers_allow",
        json!({ "node_id": first, "username": "alice", "role": "viewer" }),
        &caller,
    )
    .await;
    assert!(!duplicate.success);
    assert!(duplicate
        .errors
        .iter()
        .any(|error| error.error_type == "user_already_exists"));
    assert!(service.get_user_by_node_id(&first).await.data.is_none());
    assert!(service
        .get_user_peer_nodes(&alice.id, false)
        .await
        .data
        .unwrap()
        .is_empty());

    for (command, args) in [
        (
            "peers_allow",
            json!({ "node_id": first, "user_id": root.id }),
        ),
        (
            "users_add_peer_node",
            json!({ "node_id": first, "user_id": root.id }),
        ),
        (
            "peers_reassign_user",
            json!({ "node_id": first, "user_id": root.id }),
        ),
    ] {
        let response = admin_dispatch::handle(command, args, &caller).await;
        assert!(!response.success, "{command} allowed root assignment");
        assert!(response.errors.iter().any(|error| {
            error
                .detail
                .contains("cannot assign peers to the root user")
        }));
    }

    let created = admin_dispatch::handle(
        "peers_allow",
        json!({ "node_id": first, "username": "other", "role": "viewer" }),
        &caller,
    )
    .await;
    assert!(created.success, "{:?}", created.errors);
    let id = created.data.unwrap()["user_id"]
        .as_str()
        .unwrap()
        .to_string();
    let retried = admin_dispatch::handle(
        "peers_allow",
        json!({ "node_id": first, "username": "alice", "role": "admin" }),
        &caller,
    )
    .await;
    assert!(retried.success, "{:?}", retried.errors);
    assert_eq!(retried.data.unwrap()["user_id"], id);
    assert_eq!(
        service.get_user_by_node_id(&first).await.data.unwrap().role,
        UserRole::Viewer
    );
    assert!(service.remove_peer_node(&id, &first).await.success);
    let removed = admin_dispatch::handle(
        "peers_allow",
        json!({ "node_id": first, "username": "unusedname" }),
        &caller,
    )
    .await;
    assert!(!removed.success);
    assert!(removed
        .errors
        .iter()
        .any(|error| error.error_type == "peer_node_already_registered"));
    assert!(service
        .get_user_by_username("unusedname")
        .await
        .data
        .is_none());

    let explicit = admin_dispatch::handle(
        "users_add_peer_node",
        json!({ "node_id": second, "user_id": alice.id }),
        &caller,
    )
    .await;
    assert!(explicit.success, "{:?}", explicit.errors);
    assert_eq!(
        service.get_user_by_node_id(&second).await.data.unwrap().id,
        alice.id
    );

    assert!(service.remove_peer_node(&root.id, &second).await.success);
    assert!(
        service
            .hard_delete_peer_node(&root.id, &second)
            .await
            .success
    );
    assert_eq!(
        service.get_user_by_node_id(&second).await.data.unwrap().id,
        alice.id
    );
    assert!(service.remove_peer_node(&alice.id, &second).await.success);
    assert!(service.restore_peer_node(&root.id, &second).await.success);
    assert!(service.get_user_by_node_id(&second).await.data.is_none());
    assert!(service.restore_peer_node(&alice.id, &second).await.success);
    assert_eq!(
        service.get_user_by_node_id(&second).await.data.unwrap().id,
        alice.id
    );

    let wordlist_path = temp.path().join("words.txt");
    std::fs::write(&wordlist_path, "apple\nbanana\npear\n").unwrap();
    let initialized = grimoire::wordlist::management::initialize_wordlist(
        &grimoire::wordlist::management::WordlistConfig {
            file_path: wordlist_path.to_string_lossy().into_owned(),
            min_words: 3,
            min_word_length: 3,
            max_word_length: 12,
        },
    );
    assert!(initialized.success, "{:?}", initialized.errors);
    let invite = service
        .create_account_link_code_internal(&alice.id)
        .await
        .data
        .unwrap();
    assert_eq!(
        service
            .list_own_invite_codes(&alice.id)
            .await
            .data
            .unwrap()
            .len(),
        1
    );
    assert!(
        !service
            .revoke_own_invite_code(&invite.code, &root.id)
            .await
            .success
    );
    assert!(
        service
            .revoke_own_invite_code(&invite.code, &alice.id)
            .await
            .success
    );
    assert!(
        !service
            .revoke_own_invite_code(&invite.code, &alice.id)
            .await
            .success
    );
    assert!(service
        .list_own_invite_codes(&alice.id)
        .await
        .data
        .unwrap()
        .is_empty());

    let pool = haruspex::sqlite::open(temp.path()).await.unwrap();
    let alternate_id = uuid::Uuid::new_v4();
    let identities = haruspex::identity::sqlite::SqliteIdentityStore::new(pool.clone());
    let device = identities.resolve_device(&second).await.unwrap().unwrap();
    let mut existing = identities
        .get_identity(device.identity_id)
        .await
        .unwrap()
        .unwrap();
    existing.metadata = Some(json!({"grimoire_user_id": alice.id, "extra": {"keep": true}}));
    identities.upsert_identity(existing.clone()).await.unwrap();
    assert!(
        service
            .add_peer_node(&alice.id, &second, None)
            .await
            .success
    );
    assert_eq!(
        identities
            .get_identity(device.identity_id)
            .await
            .unwrap()
            .unwrap()
            .metadata,
        existing.metadata
    );
    identities
        .set_api_key(device.identity_id, Some("identity-test-key".to_string()))
        .await
        .unwrap();
    assert!(
        service
            .get_user_by_api_key("identity-test-key")
            .await
            .success
    );
    let mut deleted = existing.clone();
    deleted.deleted_at = Some(42);
    identities.upsert_identity(deleted.clone()).await.unwrap();
    assert!(
        !service
            .add_peer_node(&alice.id, &second, None)
            .await
            .success
    );
    assert!(service.get_user_by_node_id(&second).await.data.is_none());
    assert!(service
        .get_user_by_api_key("identity-test-key")
        .await
        .data
        .is_none());
    assert_eq!(
        identities.get_identity(device.identity_id).await.unwrap(),
        Some(deleted)
    );
    // box account lifecycle futures to keep this large test within the default thread stack.
    assert!(
        Box::pin(service.restore_user(&alice.id, &root))
            .await
            .success
    );
    assert_eq!(
        identities.get_identity(device.identity_id).await.unwrap(),
        Some(existing)
    );
    assert!(service.get_user_by_node_id(&second).await.data.is_some());

    identities
        .upsert_identity(haruspex::identity::Identity {
            id: alternate_id,
            username: None,
            created_at: 1,
            metadata: Some(json!({"grimoire_user_id": alice.id})),
            deleted_at: None,
        })
        .await
        .unwrap();
    identities
        .set_api_key(alternate_id, Some("alternate-identity-key".into()))
        .await
        .unwrap();
    identities
        .add_device(haruspex::identity::DeviceNode {
            identity_id: alternate_id,
            node_id: "d".repeat(64),
            instance_name: None,
            created_at: 1,
            last_seen_at: 1,
            deleted_at: None,
        })
        .await
        .unwrap();
    assert!(
        !service
            .get_user_by_api_key("alternate-identity-key")
            .await
            .success
    );
    assert!(!service.get_user_by_node_id(&"d".repeat(64)).await.success);
    let invites = haruspex::invite::sqlite::SqliteInviteStore::new(pool.clone());
    invites
        .create_invite(haruspex::invite::InviteCode {
            id: uuid::Uuid::new_v4(),
            code: "alternate-link".into(),
            code_type: haruspex::invite::InviteCodeType::AccountLink,
            grants_role: haruspex::acl::Role::Member,
            link_for_user_id: Some(alternate_id),
            link_expires_at: None,
            created_at: 1,
            used_at: None,
            used_by: None,
            is_active: true,
            max_uses: 1,
            use_count: 0,
        })
        .await
        .unwrap();
    assert!(service
        .list_own_invite_codes(&alice.id)
        .await
        .data
        .unwrap()
        .is_empty());
    assert!(
        service
            .revoke_own_invite_code("alternate-link", &alice.id)
            .await
            .success
    );
    assert!(
        !invites
            .find_by_code("alternate-link")
            .await
            .unwrap()
            .unwrap()
            .is_active
    );

    let previously_removed = "e".repeat(64);
    identities
        .add_device(haruspex::identity::DeviceNode {
            identity_id: device.identity_id,
            node_id: previously_removed.clone(),
            instance_name: None,
            created_at: 1,
            last_seen_at: 1,
            deleted_at: None,
        })
        .await
        .unwrap();
    identities
        .remove_owned_device(device.identity_id, &previously_removed, 1)
        .await
        .unwrap();
    assert!(
        Box::pin(service.delete_user(&alice.id, &root))
            .await
            .success
    );
    let deleted_nodes = service
        .get_user_peer_nodes(&alice.id, true)
        .await
        .data
        .unwrap();
    assert_eq!(deleted_nodes.len(), 2);
    assert_eq!(
        identities
            .get_identity(device.identity_id)
            .await
            .unwrap()
            .unwrap()
            .deleted_at
            .is_some(),
        true
    );
    assert_eq!(
        identities
            .resolve_device(&second)
            .await
            .unwrap()
            .unwrap()
            .deleted_at,
        None
    );
    assert!(service.get_user_by_node_id(&second).await.data.is_none());
    for (command, args) in [
        (
            "peers_allow",
            json!({ "node_id": second, "user_id": alice.id }),
        ),
        (
            "users_add_peer_node",
            json!({ "node_id": second, "user_id": alice.id }),
        ),
        (
            "peers_reassign_user",
            json!({ "node_id": second, "user_id": alice.id }),
        ),
    ] {
        let response = admin_dispatch::handle(command, args, &caller).await;
        assert!(
            !response.success,
            "{command} allowed deleted user assignment"
        );
        assert!(response.errors.iter().any(|error| {
            error
                .detail
                .contains("cannot assign peers to a deleted user")
        }));
    }

    let deleted_at = identities
        .get_identity(device.identity_id)
        .await
        .unwrap()
        .unwrap()
        .deleted_at;
    assert!(
        Box::pin(service.delete_user(&alice.id, &root))
            .await
            .success
    );
    assert_eq!(
        identities
            .get_identity(device.identity_id)
            .await
            .unwrap()
            .unwrap()
            .deleted_at,
        deleted_at
    );
    assert!(
        Box::pin(service.restore_user(&alice.id, &root))
            .await
            .success
    );
    assert_eq!(
        service.get_user_by_node_id(&second).await.data.unwrap().id,
        alice.id
    );
    assert_eq!(
        identities
            .resolve_device(&previously_removed)
            .await
            .unwrap()
            .unwrap()
            .deleted_at,
        Some(1)
    );

    let owner = service
        .register_user(&CreateUserRequest {
            username: "mapping-owner".to_string(),
            role: Some(UserRole::Member),
            invite_code: None,
        })
        .await
        .data
        .unwrap();
    let node = "c".repeat(64);
    assert!(service.add_peer_node(&owner.id, &node, None).await.success);
    let device = identities.resolve_device(&node).await.unwrap().unwrap();
    let credentials = haruspex::credential::sqlite::SqliteCredentialStore::new(pool);
    let credential = credentials
        .add_credential(haruspex::credential::Credential {
            id: String::new(),
            identity_id: device.identity_id,
            credential_id: b"mapping-owner-passkey".to_vec(),
            credential_data: json!({}),
            name: Some("original".into()),
            created_at: 1,
            last_used_at: None,
            deleted_at: None,
        })
        .await
        .unwrap();
    let mut conflicting = identities
        .get_identity(device.identity_id)
        .await
        .unwrap()
        .unwrap();
    conflicting.metadata = Some(json!({"grimoire_user_id": "different-account"}));
    identities
        .upsert_identity(conflicting.clone())
        .await
        .unwrap();

    let webauthn = grimoire::users::WebAuthnService::new();
    assert!(!service.get_user_peer_nodes(&owner.id, true).await.success);
    assert!(!service.list_own_invite_codes(&owner.id).await.success);
    let restricted_caller = Caller::new(&owner.id, &owner.username, UserRole::Viewer);
    let acl_response =
        grimoire::offal::music::songs::bulk_delete(&restricted_caller, json!({})).await;
    assert!(!acl_response.success);
    assert!(acl_response
        .errors
        .iter()
        .any(|error| error.detail.contains("expected account mapping")));
    assert!(!service.remove_peer_node(&owner.id, &node).await.success);
    assert!(!service.restore_peer_node(&owner.id, &node).await.success);
    assert!(
        !service
            .hard_delete_peer_node(&owner.id, &node)
            .await
            .success
    );
    assert!(!webauthn.list_credentials_meta(&owner.id).await.success);
    assert!(
        !webauthn
            .update_passkey_name(&credential.id, &owner.id, Some("wrong"))
            .await
            .success
    );
    assert!(
        !webauthn
            .delete_credential(&credential.id, &owner.id)
            .await
            .success
    );
    assert!(!service.delete_user(&owner.id, &root).await.success);
    assert!(
        !Box::pin(service.restore_user(&owner.id, &root))
            .await
            .success
    );
    assert!(!service.hard_delete_user(&owner.id, &root).await.success);
    assert!(service.get_user(&owner.id).await.data.is_some());
    assert_eq!(
        identities.resolve_device(&node).await.unwrap(),
        Some(device)
    );
    assert_eq!(
        credentials
            .get_credential(b"mapping-owner-passkey")
            .await
            .unwrap(),
        Some(credential)
    );
    assert_eq!(
        identities.get_identity(conflicting.id).await.unwrap(),
        Some(conflicting)
    );
}
