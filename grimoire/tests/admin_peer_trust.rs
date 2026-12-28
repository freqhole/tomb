use grimoire::admin_dispatch;
use grimoire::offal::auth::users as profile;
use grimoire::offal::Caller;
use grimoire::response::GrimoireResponse;
use grimoire::users::{CreateUserRequest, UserRole};
use haruspex::identity::{DeviceManagementStore, IdentityStore};
use serde_json::{json, Value};

/// run one admin command as `caller`.
async fn run(caller: &Caller, command: &str, args: Value) -> GrimoireResponse<Value> {
    admin_dispatch::handle(command, args, caller).await
}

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

    let root = grimoire::users::provision::bootstrap_root_user("freqroot")
        .await
        .data
        .unwrap();
    let alice = grimoire::users::provision::register_user(&CreateUserRequest {
        username: "alice".to_string(),
        role: Some(UserRole::Admin),
        invite_code: None,
    })
    .await
    .data
    .unwrap();
    assert!(
        grimoire::users::provision::register_user(&CreateUserRequest {
            username: "otheradmin".to_string(),
            role: Some(UserRole::Admin),
            invite_code: None,
        })
        .await
        .success
    );
    let caller = Caller::new(&root.id, &root.username, UserRole::Root);
    let first = "a".repeat(64);
    let second = "b".repeat(64);

    assert!(grimoire::users::lookup::peer_user(&first)
        .await
        .unwrap()
        .is_none());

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
        .any(|error| error.error_type == "username_taken"));
    assert!(grimoire::users::lookup::get_user_by_node_id(&first)
        .await
        .data
        .is_none());
    assert!(run(
        &caller,
        "peers_list_for_user",
        json!({ "user_id": alice.id })
    )
    .await
    .data
    .unwrap()
    .as_array()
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
                .contains("devices cannot be assigned to the root account")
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
    assert_eq!(
        grimoire::users::lookup::peer_user(&first)
            .await
            .unwrap()
            .unwrap()
            .id,
        id
    );
    let retried = admin_dispatch::handle(
        "peers_allow",
        json!({ "node_id": first, "username": "alice", "role": "admin" }),
        &caller,
    )
    .await;
    assert!(retried.success, "{:?}", retried.errors);
    assert_eq!(retried.data.unwrap()["user_id"], id);
    assert_eq!(
        grimoire::users::lookup::get_user_by_node_id(&first)
            .await
            .data
            .unwrap()
            .role,
        UserRole::Viewer
    );
    assert!(
        run(
            &caller,
            "peers_remove",
            json!({ "user_id": id, "node_id": first })
        )
        .await
        .success
    );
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
        .any(|error| error.error_type == "node_already_registered"));
    assert!(grimoire::users::lookup::get_user_by_username("unusedname")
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
        grimoire::users::lookup::get_user_by_node_id(&second)
            .await
            .data
            .unwrap()
            .id,
        alice.id
    );

    let peer = |command: &'static str, user: &str| {
        run(
            &caller,
            command,
            json!({ "user_id": user, "node_id": second }),
        )
    };
    assert!(peer("peers_remove", &root.id).await.success);
    assert!(peer("users_hard_delete_peer_node", &root.id).await.success);
    assert_eq!(
        grimoire::users::lookup::get_user_by_node_id(&second)
            .await
            .data
            .unwrap()
            .id,
        alice.id
    );
    assert!(peer("peers_remove", &alice.id).await.success);
    assert!(peer("peers_restore", &root.id).await.success);
    assert!(grimoire::users::lookup::get_user_by_node_id(&second)
        .await
        .data
        .is_none());
    assert!(peer("peers_restore", &alice.id).await.success);
    assert_eq!(
        grimoire::users::lookup::get_user_by_node_id(&second)
            .await
            .data
            .unwrap()
            .id,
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
    let alice_caller = Caller::new(&alice.id, &alice.username, alice.role);
    let root_caller = Caller::new(&root.id, &root.username, root.role);
    let link = run(
        &caller,
        "users_generate_account_link",
        json!({ "user_id": alice.id }),
    )
    .await;
    let code = link.data.unwrap()["code"].as_str().unwrap().to_string();
    let own_invites = |who: &Caller| {
        let who = who.clone();
        async move {
            let listed = profile::list_own_invites(&who, json!(null)).await;
            listed.data.unwrap().as_array().unwrap().len()
        }
    };
    assert_eq!(own_invites(&alice_caller).await, 1);
    let revoke = |who: &Caller| {
        let who = who.clone();
        let code = code.clone();
        async move {
            profile::revoke_own_invite(&who, json!({ "code": code }))
                .await
                .success
        }
    };
    assert!(!revoke(&root_caller).await);
    assert!(revoke(&alice_caller).await);
    assert!(!revoke(&alice_caller).await);
    assert_eq!(own_invites(&alice_caller).await, 0);

    let pool = haruspex::sqlite::open(temp.path()).await.unwrap();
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
        grimoire::users::devices::add_peer_node(&alice.id, &second, None)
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
        grimoire::users::lookup::get_user_by_api_key("identity-test-key")
            .await
            .success
    );
    let mut deleted = existing.clone();
    deleted.deleted_at = Some(42);
    identities.upsert_identity(deleted.clone()).await.unwrap();
    assert!(
        !grimoire::users::devices::add_peer_node(&alice.id, &second, None)
            .await
            .success
    );
    assert!(grimoire::users::lookup::get_user_by_node_id(&second)
        .await
        .data
        .is_none());
    assert!(
        grimoire::users::lookup::get_user_by_api_key("identity-test-key")
            .await
            .data
            .is_none()
    );
    assert_eq!(
        identities.get_identity(device.identity_id).await.unwrap(),
        Some(deleted)
    );
    // box account lifecycle futures to keep this large test within the default thread stack.
    assert!(
        Box::pin(run(
            &caller,
            "users_restore",
            json!({ "user_id": alice.id })
        ))
        .await
        .success
    );
    assert_eq!(
        identities.get_identity(device.identity_id).await.unwrap(),
        Some(existing)
    );
    assert!(grimoire::users::lookup::get_user_by_node_id(&second)
        .await
        .data
        .is_some());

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
    let deletion = Box::pin(run(&caller, "users_delete", json!({ "user_id": alice.id }))).await;
    assert!(deletion.success, "{:?}", deletion.errors);
    let deleted_nodes = run(
        &caller,
        "peers_list_for_user",
        json!({ "user_id": alice.id, "include_deleted": true }),
    )
    .await
    .data
    .unwrap();
    assert_eq!(deleted_nodes.as_array().unwrap().len(), 2);
    assert!(identities
        .get_identity(device.identity_id)
        .await
        .unwrap()
        .unwrap()
        .deleted_at
        .is_some());
    assert_eq!(
        identities
            .resolve_device(&second)
            .await
            .unwrap()
            .unwrap()
            .deleted_at,
        None
    );
    assert!(grimoire::users::lookup::get_user_by_node_id(&second)
        .await
        .data
        .is_none());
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
        assert!(
            response
                .errors
                .iter()
                .any(|error| error.title == "that account is deleted"),
            "{command}: {:?}",
            response.errors
        );
    }

    let deleted_at = identities
        .get_identity(device.identity_id)
        .await
        .unwrap()
        .unwrap()
        .deleted_at;
    assert!(
        Box::pin(run(&caller, "users_delete", json!({ "user_id": alice.id })))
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
        Box::pin(run(
            &caller,
            "users_restore",
            json!({ "user_id": alice.id })
        ))
        .await
        .success
    );
    assert_eq!(
        grimoire::users::lookup::get_user_by_node_id(&second)
            .await
            .data
            .unwrap()
            .id,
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
}
