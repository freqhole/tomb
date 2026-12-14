use grimoire::admin_dispatch;
use grimoire::offal::Caller;
use grimoire::users::{CreateUserRequest, UserRole, UserService};
use haruspex::stores::{IdentityStore, InviteStore};
use serde_json::json;

#[tokio::test]
async fn peer_trust_never_links_by_name_or_targets_root() {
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
    let identities = haruspex::sqlite::SqliteIdentityStore::new(pool.clone());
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
    identities.upsert_identity(existing).await.unwrap();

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
    let invites = haruspex::sqlite::SqliteInviteStore::new(pool);
    invites
        .create_invite(haruspex::stores::InviteCode {
            id: uuid::Uuid::new_v4(),
            code: "alternate-link".into(),
            code_type: haruspex::stores::InviteCodeType::AccountLink,
            grants_role: haruspex::stores::Role::Member,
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

    assert!(service.delete_user(&alice.id, &root).await.success);
    let deleted_nodes = service
        .get_user_peer_nodes(&alice.id, true)
        .await
        .data
        .unwrap();
    assert_eq!(deleted_nodes.len(), 1);
    assert!(deleted_nodes[0].deleted_at.is_some());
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
}
