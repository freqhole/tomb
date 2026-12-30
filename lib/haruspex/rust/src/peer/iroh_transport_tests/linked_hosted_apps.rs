use serde_json::{json, Value};

use crate::{
    acl::{GrantStore, Resource, ResourcePolicy, Role, RoleGrant, Subject},
    api::knocks::{KnockEvents, KnockRequest},
    devices::{
        create_add_key, create_genesis, create_remove_key, DeviceOpStore, MemoryDeviceOpStore,
        NewDevice,
    },
    friend::{FriendDirection, FriendEdge},
    identity::{DeviceNode, Identity, IdentityStore},
    peer::{
        admin::{AdminResource, AdminResourceKind},
        Clock, DevicePlatform, PeerDeviceOptions, PeerSyncOptions, SystemClock,
    },
};

use super::*;

struct Events;
impl KnockEvents for Events {
    fn created(&self, _: &KnockRequest) {}
    fn accepted(&self, _: &KnockRequest) {}
}

async fn host_authority(
    name: &str,
    phone: &PeerKey,
    clock: Arc<dyn Clock>,
) -> Arc<SqliteAdminAuthority> {
    let pool = crate::sqlite::test_pool().await;
    let identities = SqliteIdentityStore::new(pool.clone());
    let id = uuid::Uuid::new_v4();
    identities
        .upsert_identity(Identity {
            id,
            username: Some(name.into()),
            created_at: 1,
            metadata: None,
            deleted_at: None,
        })
        .await
        .unwrap();
    identities
        .add_device(DeviceNode {
            identity_id: id,
            node_id: phone.canonical_text().unwrap(),
            instance_name: None,
            created_at: 1,
            last_seen_at: 1,
            deleted_at: None,
        })
        .await
        .unwrap();
    let app = Resource::app("wall");
    SqliteGrantStore::new(pool.clone())
        .grant(RoleGrant {
            subject: Subject::Identity { identity_id: id },
            resource: app.clone(),
            role: Role::Admin,
            granted_by: "seed".into(),
            granted_at: 1,
            expires_at: None,
            removed_at: None,
        })
        .await
        .unwrap();
    let authority = Arc::new(SqliteAdminAuthority::new(
        pool,
        vec![
            AdminResource {
                kind: AdminResourceKind::App,
                id: app.id.clone(),
            },
            AdminResource {
                kind: AdminResourceKind::App,
                id: "private".into(),
            },
            AdminResource {
                kind: AdminResourceKind::Hub,
                id: "hub".into(),
            },
        ],
        clock,
        Arc::new(Events),
        None,
        Vec::new(),
    ));
    authority
        .admission()
        .set_policy(&app, &ResourcePolicy::default())
        .await
        .unwrap();
    authority
        .admission()
        .set_policy(&Resource::app("private"), &ResourcePolicy::default())
        .await
        .unwrap();
    authority
}

async fn bridge_call(bridge: &PeerBridge, method: &str, params: Value) -> Value {
    tokio::time::timeout(
        Duration::from_secs(10),
        bridge.handle(json!({ "method": method, "params": params })),
    )
    .await
    .expect("bridge operation should finish")
}

async fn refuses_inventory(transport: &IrohTransport, host: &PeerKey, claimed_device: &PeerKey) {
    let stream = transport.dial(host).await.unwrap();
    stream.send(serde_json::to_vec(&json!({
        "type": "hello", "v": 1, "nodeId": claimed_device,
        "capabilities": { "browse": "knock", "features": { "device-sync": 7, "linked-hosted-apps": 1 } },
    })).unwrap()).await.unwrap();
    assert!(matches!(
        tokio::time::timeout(Duration::from_secs(5), stream.next_frame())
            .await
            .unwrap(),
        Ok(None) | Err(_)
    ));
    stream.close();
}

#[tokio::test]
async fn exact_host_inventory_and_admin_over_authenticated_iroh() {
    let root = Ed25519Signer::from_seed(&[72; 32]);
    let owner = root.key();
    let clock = Arc::new(SystemClock::new());
    let mut book = TestAddressBook::default();
    let mut peers = Vec::new();
    for (seed, name) in [
        (73, "home"),
        (74, "studio"),
        (75, "phone"),
        (76, "friend"),
        (77, "stranger"),
    ] {
        let signer = Arc::new(Ed25519Signer::from_seed(&[seed; 32]));
        let endpoint = endpoint(&[seed; 32]).await;
        book.0.insert(signer.key().clone(), direct_addr(&endpoint));
        peers.push((signer, endpoint, name));
    }
    let [home_key, studio_key, phone_key, friend_key, stranger_key] =
        std::array::from_fn(|i| peers[i].0.key().clone());
    let mut ops = vec![create_genesis(&root).unwrap()];
    for (signer, ..) in &peers[..3] {
        ops.push(
            create_add_key(
                owner,
                &root,
                NewDevice::Signer(signer),
                vec![ops.last().unwrap().id.clone()],
                clock.now(),
                None,
            )
            .unwrap(),
        );
    }
    let book = Arc::new(book);
    let mut bridges = Vec::new();
    let mut histories = Vec::new();
    let mut transports = Vec::new();
    for (index, (signer, endpoint, name)) in peers.into_iter().enumerate() {
        let key = signer.key().clone();
        let transport =
            Arc::new(IrohTransport::new(endpoint, key.clone(), Some(book.clone())).unwrap());
        transports.push(transport.clone());
        if index >= 3 {
            continue;
        }
        let store = Arc::new(MemorySocialStore::new(owner.clone()).unwrap());
        if index == 0 {
            let mut tx = store.begin().await.unwrap();
            tx.apply(SocialDelta {
                operations: vec![DeltaOperation::Upsert {
                    record: SocialRecord::FriendEdge(FriendEdge::new(
                        "test-friend",
                        Some(friend_key.clone()),
                        None,
                        FriendStatus::Accepted,
                        FriendDirection::Outbound,
                        clock.now().get(),
                    )),
                }],
                ..Default::default()
            })
            .await
            .unwrap();
            tx.commit().await.unwrap();
        }
        let mut options = PeerOptions::new(
            SenderProfile {
                name: name.into(),
                bio: None,
                avatar: None,
                accent: None,
            },
            store,
            transport,
            signer,
            clock.clone(),
            Arc::new(SeqIds::new(name)),
        );
        options.reachability = Reachability::Open;
        let history = Arc::new(MemoryDeviceOpStore::default());
        history.put(owner, &ops).await.unwrap();
        let mut devices = PeerDeviceOptions::new(owner.clone(), history.clone());
        devices.sync = Some(PeerSyncOptions::new(Vec::new(), DevicePlatform::Other));
        options.devices = Some(devices);
        histories.push(history);
        if index < 2 {
            host_authority(name, &phone_key, clock.clone())
                .await
                .bind(&mut options);
        }
        bridges.push(PeerBridge::new(PeerCore::open(options).unwrap()));
    }

    let phone = &bridges[2];
    let snapshot = bridge_call(phone, "snapshot", json!({})).await;
    assert_eq!(snapshot["value"]["access"]["joinedApps"], json!([]));
    let devices = snapshot["value"]["devices"]["history"]["set"]["devices"]
        .as_array()
        .unwrap();
    let inventory = |key: Value| bridge_call(phone, "linkedHostedApps", json!({ "device": key }));
    let admin = |route: &Value| {
        bridge_call(
            phone,
            "admin",
            json!({
                "authority": route["authority"],
                "resource": { "kind": "app", "id": route["app"] },
                "request": { "kind": "list_members" },
            }),
        )
    };
    let mut routes = Vec::new();
    for (key, name) in [(&home_key, "home"), (&studio_key, "studio")] {
        let row = devices.iter().find(|row| row["key"] == json!(key)).unwrap();
        assert_eq!(row["status"], "active");
        let reply = inventory(row["key"].clone()).await;
        assert_eq!(
            reply["value"],
            json!([
                { "authority": key, "app": "private" }, { "authority": key, "app": "wall" },
            ]),
            "{reply}"
        );
        assert_eq!(admin(&reply["value"][0]).await["error"]["code"], "failed");
        let route = reply["value"][1].clone();
        let members = admin(&route).await;
        assert_eq!(members["ok"], true, "{members}");
        assert_eq!(members["value"][0]["name"], name);
        routes.push(route);
    }
    assert_ne!(routes[0]["authority"], routes[1]["authority"]);
    for key in [&friend_key, &stranger_key] {
        assert_eq!(inventory(json!(key)).await["error"]["code"], "refused");
    }
    for transport in &transports[3..] {
        refuses_inventory(transport, &home_key, &phone_key).await;
    }

    let removed_phone = create_remove_key(
        owner,
        &root,
        &phone_key,
        vec![ops.last().unwrap().id.clone()],
        clock.now(),
    )
    .unwrap();
    histories[0].put(owner, &[removed_phone]).await.unwrap();
    refuses_inventory(&transports[2], &home_key, &phone_key).await;
    assert_eq!(admin(&routes[0]).await["error"]["code"], "failed");

    let removed_host = create_remove_key(
        owner,
        &root,
        &studio_key,
        vec![ops.last().unwrap().id.clone()],
        clock.now(),
    )
    .unwrap();
    histories[2].put(owner, &[removed_host]).await.unwrap();
    assert_eq!(
        inventory(json!(studio_key)).await["error"]["code"],
        "refused"
    );
    assert_eq!(admin(&routes[1]).await["error"]["code"], "failed");
}
