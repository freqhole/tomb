use super::*;
use crate::peer::PeerBridge;

async fn request(setup: &Setup, device: &PeerKey, app: &str) -> bool {
    let transport = setup.net.probe_transport_for(device.clone());
    let stream = transport.dial(&setup.key("agnes")).await.unwrap();
    stream
        .send(
            serde_json::to_vec(&json!({
                "type": "haruspex:app-leave-request", "v": 1, "requestId": "probe", "app": app,
            }))
            .unwrap(),
        )
        .await
        .unwrap();
    let reply = tokio::time::timeout(Duration::from_secs(2), stream.next_frame())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    stream.close();
    let reply: Value = serde_json::from_slice(&reply).unwrap();
    let left = reply["left"].as_bool().unwrap();
    assert_eq!(
        reply,
        json!({"type": "haruspex:app-leave-reply", "v": 1, "requestId": "probe", "app": app, "left": left})
    );
    left
}

#[tokio::test]
async fn app_access_keeps_offline_membership_but_reconciles_a_live_refusal() {
    let setup = Setup::new().await;
    let authority = setup.key("agnes");
    let sluggo = setup.key("sluggo");
    let other_host = setup.peer("nancy");
    let member =
        PeerCore::open(setup.peer_options("sluggo", setup.people["sluggo"].0.clone())).unwrap();
    for (host, resource, key, role) in [
        (setup.host(), wall(), authority.clone(), Role::Member),
        (&other_host, other(), setup.key("nancy"), Role::Viewer),
    ] {
        let app = resource.id.clone();
        let code = host
            .admin(resource)
            .await
            .unwrap()
            .generate_invites(options(role), None)
            .await
            .unwrap()
            .remove(0);
        assert_eq!(
            member
                .invites()
                .redeem(InviteInput::new(key, app, code))
                .await
                .unwrap(),
            InviteResult::Joined { role }
        );
    }
    let bridge = PeerBridge::new(member);
    let check = || {
        bridge.handle(json!({
            "method": "access_check_app", "params": { "authority": authority, "app": "wall" }
        }))
    };
    let snapshot = || bridge.handle(json!({"method": "snapshot", "params": {}}));
    assert_eq!(check().await, json!({ "ok": true, "value": "granted" }));
    assert!(request(&setup, &sluggo, "wall").await);
    setup.net.set_online(&authority, false);
    assert_eq!(check().await, json!({ "ok": true, "value": "unconfirmed" }));
    assert_eq!(
        snapshot().await["value"]["access"]["joinedApps"]
            .as_array()
            .unwrap()
            .len(),
        2
    );

    setup.net.set_online(&authority, true);
    let state = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let state = snapshot().await;
            if state["value"]["access"]["joinedApps"]
                .as_array()
                .unwrap()
                .len()
                == 1
            {
                break state;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("reconnect reconciles the removed app");
    assert_eq!(check().await, json!({ "ok": true, "value": "no_access" }));
    let joined = state["value"]["access"]["joinedApps"].as_array().unwrap();
    assert_eq!(joined.len(), 1);
    assert_eq!(joined[0]["app"], "other");
    assert!(setup.standing("sluggo").await.unwrap().removed_at.is_some());

    for device in [
        sluggo,
        setup.key("blocky"),
        Ed25519Signer::from_seed(&[45; 32]).key().clone(),
    ] {
        let transport = setup.net.probe_transport_for(device);
        let stream = transport.dial(&authority).await.unwrap();
        stream.send(serde_json::to_vec(&json!({
            "type": "haruspex:app-access-request", "v": 1, "requestId": "probe", "app": "wall",
        })).unwrap()).await.unwrap();
        let bytes = tokio::time::timeout(Duration::from_secs(2), stream.next_frame())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        stream.close();
        assert_eq!(
            serde_json::from_slice::<Value>(&bytes).unwrap(),
            json!({"type": "haruspex:app-access-reply", "v": 1, "requestId": "probe", "app": "wall", "hasAccess": false})
        );
    }
}

#[tokio::test]
async fn a_silent_authority_does_not_hold_back_other_joined_app_rechecks() {
    let setup = Setup::new().await;
    let (authority, silent, sluggo) = (setup.key("agnes"), setup.key("nancy"), setup.key("sluggo"));
    let other_host = setup.peer("nancy");
    let member =
        PeerCore::open(setup.peer_options("sluggo", setup.people["sluggo"].0.clone())).unwrap();
    for (host, resource, key, role) in [
        (setup.host(), wall(), authority.clone(), Role::Member),
        (&other_host, other(), silent.clone(), Role::Viewer),
    ] {
        let app = resource.id.clone();
        let code = host
            .admin(resource)
            .await
            .unwrap()
            .generate_invites(options(role), None)
            .await
            .unwrap()
            .remove(0);
        member
            .invites()
            .redeem(InviteInput::new(key, app, code))
            .await
            .unwrap();
    }
    // the silent authority is checked first, so a serial pass would never reach the other.
    let joined = member.joined_apps().await.unwrap();
    assert_eq!(joined[0].authority, silent);
    assert!(request(&setup, &sluggo, "wall").await);
    drop(other_host);
    let _silent = setup
        .net
        .transport_for(silent.clone())
        .on_stream(Arc::new(|_, stream| {
            Box::pin(async move {
                while let Ok(Some(_)) = stream.next_frame().await {}
                Ok(())
            })
        }));
    // coming back online rechecks every joined app.
    setup.net.set_online(&sluggo, false);
    setup.net.set_online(&sluggo, true);
    tokio::time::timeout(Duration::from_secs(2), async {
        while member.joined_apps().await.unwrap().len() != 1 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("the answering authority is reconciled while the silent one is pending");
    setup.clock.advance(5_000).unwrap();
    member.idle().await.unwrap();
    assert_eq!(member.joined_apps().await.unwrap(), joined[..1]);
}

#[tokio::test]
async fn app_leave_clears_only_the_confirmed_join_and_grant() {
    use crate::friend::{FriendDirection, FriendEdge, FriendStatus};
    use crate::social::{SocialRecordKind, SocialScope};

    let home = Setup::new().await;
    let mut away = Setup::new().await;
    drop(away.host.take());
    away.net = home.net.clone();
    away.host = Some(away.peer("nancy"));
    let client_options = home.peer_options("sluggo", home.people["sluggo"].0.clone());
    let member_key = home.key("sluggo");
    let authority = home.key("agnes");
    let away_key = away.key("nancy");
    let friendship = FriendEdge::new(
        "wall-friend",
        Some(authority.clone()),
        None,
        FriendStatus::Accepted,
        FriendDirection::Outbound,
        home.clock.now().get(),
    );
    let store = client_options.store.clone();
    let mut tx = store.begin().await.unwrap();
    tx.apply(SocialDelta {
        operations: vec![DeltaOperation::Upsert {
            record: SocialRecord::FriendEdge(friendship.clone()),
        }],
        ..SocialDelta::default()
    })
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let member = PeerCore::open(client_options).unwrap();

    let home_code = home.generate(options(Role::Member)).await;
    let away_code = away
        .peer("agnes")
        .admin(wall())
        .await
        .unwrap()
        .generate_invites(options(Role::Member), None)
        .await
        .unwrap()
        .remove(0);
    for (host, code) in [(&authority, home_code), (&away_key, away_code)] {
        assert_eq!(
            member
                .invites()
                .redeem(InviteInput::new(host.clone(), "wall".into(), code))
                .await
                .unwrap(),
            InviteResult::Joined { role: Role::Member }
        );
    }
    let initial = member.joined_apps().await.unwrap();
    assert_eq!(initial.len(), 2);
    let home_admin = home.standing("agnes").await.unwrap();
    let away_grant = away.standing("sluggo").await.unwrap();
    assert!(member.leave_app(&authority, "other").await.is_err());
    // the host commits on a stream whose confirmation the member facade never sees.
    assert!(request(&home, &member_key, "wall").await);
    let removed = home.standing("sluggo").await.unwrap();
    assert!(removed.removed_at.is_some());
    assert_eq!(member.joined_apps().await.unwrap(), initial);
    member.leave_app(&authority, "wall").await.unwrap();
    assert_eq!(
        member.joined_apps().await.unwrap(),
        initial
            .into_iter()
            .filter(|app| app.authority != authority)
            .collect::<Vec<_>>()
    );
    assert_eq!(away.standing("sluggo").await, Some(away_grant.clone()));
    assert_eq!(home.standing("agnes").await, Some(home_admin));
    let mut tx = store.begin().await.unwrap();
    let social = tx
        .load(&SocialScope {
            local_peer: member_key,
            peers: vec![authority.clone()],
            record_kinds: vec![SocialRecordKind::FriendEdge],
            group_ids: Vec::new(),
        })
        .await
        .unwrap();
    tx.rollback_checked().await.unwrap();
    assert_eq!(social.edges, vec![friendship]);
    assert_eq!(home.standing("sluggo").await, Some(removed));
    assert!(member.leave_app(&authority, "wall").await.is_err());

    // check an offline leave on the remaining authority so its reconnect check
    // can't race with the deliberately lost confirmation above.
    home.net.set_online(&away_key, false);
    assert_eq!(
        member
            .leave_app(&away_key, "wall")
            .await
            .unwrap_err()
            .to_string(),
        "app authority is unreachable"
    );
    assert_eq!(away.standing("sluggo").await, Some(away_grant));
    assert_eq!(member.joined_apps().await.unwrap()[0].authority, away_key);

    // the remaining authority's transport replies with the wrong app.
    drop(away.host.take());
    let transport = home.net.transport_for(away_key.clone());
    let _handler = transport.on_stream(Arc::new(|_, stream| {
        Box::pin(async move {
            let bytes = stream.next_frame().await?.unwrap();
            let value: Value = serde_json::from_slice(&bytes).unwrap();
            let reply = json!({
                "type": "haruspex:app-leave-reply",
                "v": 1,
                "requestId": value["requestId"],
                "app": "other",
                "left": true,
            });
            stream.send(serde_json::to_vec(&reply).unwrap()).await
        })
    }));
    home.net.set_online(&away_key, true);
    assert_eq!(
        member
            .leave_app(&away_key, "wall")
            .await
            .unwrap_err()
            .to_string(),
        "app leave was not confirmed"
    );
    assert_eq!(member.joined_apps().await.unwrap()[0].authority, away_key);
}

#[tokio::test]
async fn app_leave_refuses_missing_grants_protected_roles_and_revoked_devices() {
    let mut setup = Setup::new().await;
    let grants = SqliteGrantStore::new(setup.pool.clone());
    for (name, role) in [("zelda", Role::Root), ("sluggo", Role::Member)] {
        grants
            .grant(RoleGrant {
                subject: Subject::Identity {
                    identity_id: setup.people[name].1,
                },
                resource: Resource::app("shared"),
                role,
                granted_by: "test".into(),
                granted_at: 1,
                expires_at: None,
                removed_at: None,
            })
            .await
            .unwrap();
    }
    let root = &setup.people["sluggo"].0;
    let sibling = Ed25519Signer::from_seed(&[45; 32]);
    let genesis = create_genesis(root).unwrap();
    let add = create_add_key(
        root.key(),
        root,
        NewDevice::Signer(&sibling),
        vec![genesis.id.clone()],
        setup.clock.now(),
    )
    .unwrap();
    let devices = device_options(root.key(), &[genesis, add.clone()]).await;
    let node = sibling.key().canonical_text().unwrap();
    SqliteIdentityStore::new(setup.pool.clone())
        .add_device(DeviceNode {
            identity_id: setup.people["sluggo"].1,
            node_id: node,
            instance_name: None,
            created_at: 1,
            last_seen_at: 1,
            deleted_at: None,
        })
        .await
        .unwrap();
    drop(setup.host.take());
    let mut host = setup.peer_options("agnes", setup.people["agnes"].0.clone());
    // host directory owns its own identity; the member history is a held binding.
    host.devices = Some(PeerDeviceOptions::new(
        setup.key("agnes"),
        devices.ops.clone(),
    ));
    setup.authority.bind(&mut host);
    setup.host = Some(PeerCore::open(host).unwrap());

    for (device, app) in [
        (setup.key("fritzi"), "wall"),
        (setup.key("blocky"), "wall"),
        (setup.key("nancy"), "other"),
        (setup.key("zelda"), "shared"),
        (setup.key("sluggo"), "not-hosted"),
        (Ed25519Signer::from_seed(&[46; 32]).key().clone(), "wall"),
    ] {
        assert!(!request(&setup, &device, app).await, "{app}");
    }
    for (name, app, role) in [
        ("nancy", "other", Role::Admin),
        ("zelda", "shared", Role::Root),
    ] {
        assert_eq!(
            setup
                .authority
                .admission()
                .live_role(&Resource::app(app), &setup.key(name), setup.now())
                .await
                .unwrap(),
            Some(role)
        );
    }
    assert!(request(&setup, sibling.key(), "shared").await);
    let revoke = create_remove_key(
        root.key(),
        root,
        sibling.key(),
        vec![add.id],
        setup.clock.now(),
    )
    .unwrap();
    devices
        .ops
        .add(root.key(), &[revoke], &devices.limits)
        .await
        .unwrap();
    assert!(!request(&setup, sibling.key(), "wall").await);
    assert!(setup.standing("sluggo").await.unwrap().removed_at.is_none());
    assert!(request(&setup, root.key(), "wall").await);
}
