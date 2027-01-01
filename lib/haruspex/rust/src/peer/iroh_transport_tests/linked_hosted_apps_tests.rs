use serde_json::{json, Value};
use sqlx::SqlitePool;

use crate::{
    acl::{
        Caller, GrantStore, Resource, ResourceHost, ResourceKnockPolicy, ResourcePolicy, Role,
        RoleGrant, Subject,
    },
    api::knocks::{KnockEvents, KnockRequest},
    devices::{
        create_add_key, create_genesis, create_remove_key,
        link::{ExistingDevicePhase, NewDevicePhase},
        DeviceOpStore, MemoryDeviceOpStore, NewDevice,
    },
    friend::{FriendDirection, FriendEdge},
    identity::{DeviceNode, Identity, IdentityStore},
    knock::{
        sqlite::SqliteKnockStore, KnockScope, KnockStatus, KnockStore, MemoryKnockStore,
        StrongAssertion, StrongAuthorizationError, StrongAuthorizer, StrongProof,
    },
    peer::{
        admin::{AdminResource, AdminResourceKind},
        Clock, DevicePlatform, LinkHost, LinkHostOptions, LinkOfferOptions, PeerDeviceOptions,
        PeerSyncOptions, SystemClock,
    },
};

use super::*;

async fn connected_peers(
    cast: &[(u8, &'static str)],
) -> Vec<(Arc<Ed25519Signer>, Arc<IrohTransport>, &'static str)> {
    let mut book = TestAddressBook::default();
    let mut peers = Vec::new();
    for &(seed, name) in cast {
        let signer = Arc::new(Ed25519Signer::from_seed(&[seed; 32]));
        let endpoint = endpoint(&[seed; 32]).await;
        book.0.insert(signer.key().clone(), direct_addr(&endpoint));
        peers.push((signer, endpoint, name));
    }
    let book = Arc::new(book);
    peers
        .into_iter()
        .map(|(signer, endpoint, name)| {
            let transport =
                IrohTransport::new(endpoint, signer.key().clone(), Some(book.clone())).unwrap();
            (signer, Arc::new(transport), name)
        })
        .collect()
}

struct Events;
impl KnockEvents for Events {
    fn created(&self, _: &KnockRequest) {}
    fn accepted(&self, _: &KnockRequest) {}
}

struct DemoteOnProof(SqliteGrantStore);

#[async_trait::async_trait]
impl StrongAuthorizer for DemoteOnProof {
    async fn require_strong(
        &self,
        caller: &Caller,
        operation: &str,
        assertion: Option<&StrongAssertion>,
    ) -> Result<StrongProof, StrongAuthorizationError> {
        let assertion = assertion.ok_or(StrongAuthorizationError::MissingProof)?;
        self.0
            .grant(RoleGrant {
                subject: Subject::Identity {
                    identity_id: caller.identity_id.unwrap(),
                },
                resource: Resource::app("wall"),
                role: Role::Member,
                granted_by: "test-demotion".into(),
                granted_at: 1,
                expires_at: None,
                removed_at: None,
            })
            .await
            .unwrap();
        Ok(StrongProof {
            operation: operation.to_owned(),
            proof: assertion.proof.clone(),
        })
    }
}

async fn host_authority(
    name: &str,
    identity: &PeerKey,
    clock: Arc<dyn Clock>,
) -> (Arc<SqliteAdminAuthority>, SqlitePool) {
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
            node_id: identity.canonical_text().unwrap(),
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
        pool.clone(),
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
        Some(Arc::new(DemoteOnProof(SqliteGrantStore::new(pool.clone())))),
        Vec::new(),
    ));
    authority
        .admission()
        .set_policy(
            &app,
            &ResourcePolicy {
                knock: ResourceKnockPolicy::Anyone,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    authority
        .admission()
        .set_policy(&Resource::app("private"), &ResourcePolicy::default())
        .await
        .unwrap();
    (authority, pool)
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
    let peers = connected_peers(&[
        (73, "home"),
        (74, "studio"),
        (75, "phone"),
        (76, "friend"),
        (77, "stranger"),
    ])
    .await;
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
            )
            .unwrap(),
        );
    }
    let mut bridges = Vec::new();
    let mut histories = Vec::new();
    for (index, (signer, transport, name)) in peers.iter().take(3).enumerate() {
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
                name: (*name).into(),
                bio: None,
                avatar: None,
                accent: None,
            },
            store,
            transport.clone(),
            signer.clone(),
            clock.clone(),
            Arc::new(SeqIds::new(*name)),
        );
        options.reachability = Reachability::Open;
        let history = Arc::new(MemoryDeviceOpStore::default());
        history.put(owner, &ops).await.unwrap();
        let mut devices = PeerDeviceOptions::new(owner.clone(), history.clone());
        devices.sync = Some(PeerSyncOptions::new(Vec::new(), DevicePlatform::Other));
        options.devices = Some(devices);
        histories.push(history);
        if index < 2 {
            host_authority(name, owner, clock.clone())
                .await
                .0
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
    for (_, transport, _) in &peers[3..] {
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
    refuses_inventory(&peers[2].1, &home_key, &phone_key).await;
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

async fn genesis(signer: &Ed25519Signer) -> Arc<MemoryDeviceOpStore> {
    let history = Arc::new(MemoryDeviceOpStore::default());
    history
        .put(signer.key(), &[create_genesis(signer).unwrap()])
        .await
        .unwrap();
    history
}

#[tokio::test]
async fn fresh_link_can_approve_at_only_the_selected_authority() {
    let clock = Arc::new(SystemClock::new());
    let ports = connected_peers(&[
        (82, "nancy"),
        (83, "phone"),
        (84, "studio"),
        (85, "visitor"),
        (86, "other"),
    ])
    .await;
    let key = |index: usize| ports[index].0.key();
    let (home_key, phone_key, studio_key) = (key(0), key(1), key(2));
    let profile = |index: usize| SenderProfile {
        name: ports[index].2.into(),
        bio: None,
        avatar: None,
        accent: None,
    };
    let store = |identity: &PeerKey| Arc::new(MemorySocialStore::new(identity.clone()).unwrap());
    let sync = || Some(PeerSyncOptions::new(Vec::new(), DevicePlatform::Other));
    let options = |index: usize, history: Arc<MemoryDeviceOpStore>| {
        let (signer, transport, name) = &ports[index];
        let mut options = PeerOptions::new(
            profile(index),
            store(signer.key()),
            transport.clone(),
            signer.clone(),
            clock.clone(),
            Arc::new(SeqIds::new(*name)),
        );
        options.reachability = Reachability::Open;
        let mut devices = PeerDeviceOptions::new(signer.key().clone(), history);
        devices.sync = sync();
        options.devices = Some(devices);
        options.knock_store = Some(Arc::new(MemoryKnockStore::default()));
        options
    };
    let home_history = genesis(&ports[0].0).await;
    let (home_host, home_db) = host_authority("nancy", home_key, clock.clone()).await;
    let mut home_options = options(0, home_history.clone());
    home_host.bind(&mut home_options);
    let home = PeerCore::open(home_options).unwrap();
    let (studio_host, studio_db) = host_authority("studio", studio_key, clock.clone()).await;
    let mut studio_options = options(2, genesis(&ports[2].0).await);
    studio_host.bind(&mut studio_options);
    let _studio = PeerCore::open(studio_options).unwrap();

    let mut intake = LinkHost::open(LinkHostOptions::new(
        ports[1].1.clone(),
        ports[1].0.clone(),
        clock.clone(),
        Arc::new(MemoryDeviceOpStore::default()),
    ))
    .unwrap();
    let (offer, new) = intake.open_offer(LinkOfferOptions::default()).unwrap();
    let existing = home.link_new_device(&offer, None).unwrap();
    let (local_host, local_db) = host_authority("local", home_key, clock.clone()).await;
    let phone = tokio::time::timeout(Duration::from_secs(10), async {
        new.subscribe()
            .wait_for(|state| state.phase == NewDevicePhase::ComparingCode)
            .await
            .unwrap();
        existing
            .subscribe()
            .wait_for(|state| state.phase == ExistingDevicePhase::ComparingCode)
            .await
            .unwrap();
        assert!(new.confirm(true));
        assert!(existing.confirm(true));
        existing
            .subscribe()
            .wait_for(|state| state.phase == ExistingDevicePhase::Done)
            .await
            .unwrap();
        PeerCore::open_from_link(
            &mut intake,
            profile(1),
            store(home_key),
            Arc::new(SeqIds::new("phone")),
            |options| {
                options.devices.as_mut().unwrap().sync = sync();
                options.reachability = Reachability::Open;
                local_host.bind(options);
            },
        )
        .await
        .unwrap()
    })
    .await
    .expect("fresh device link should complete");

    let visitor = PeerCore::open(options(3, genesis(&ports[3].0).await)).unwrap();
    let other = PeerCore::open(options(4, genesis(&ports[4].0).await)).unwrap();
    let scope = KnockScope::Resource {
        resource_id: "wall".into(),
        requested_role: Some(Role::Member),
    };
    for authority in [home_key, studio_key] {
        visitor
            .access()
            .knock_for_app("wall", authority, scope.clone(), "may i join?".into())
            .await
            .unwrap();
    }
    // this transport key is a sibling, so its ack names the logical identity.
    // the local pending row, not the caller's ack, is the decoy oracle.
    let _ = visitor
        .access()
        .knock_for_app("wall", phone_key, scope.clone(), "may i join?".into())
        .await;
    other
        .access()
        .knock_for_app("wall", home_key, scope, "may i join too?".into())
        .await
        .unwrap();
    let ids = SqliteIdentityStore::new(home_db.clone());
    let phone_node = phone_key.canonical_text().unwrap();
    let home_node = home_key.canonical_text().unwrap();
    let visitor_node = key(3).canonical_text().unwrap();
    let other_node = key(4).canonical_text().unwrap();
    assert!(ids.resolve_device(&phone_node).await.unwrap().is_none());
    let actor = ids
        .resolve_device(&home_node)
        .await
        .unwrap()
        .unwrap()
        .identity_id;
    let host_knocks = SqliteKnockStore::new(home_db.clone());
    let rows = host_knocks.list_pending().await.unwrap();
    let row_id = |node: &str| rows.iter().find(|row| row.node_id == node).unwrap().id;
    let (target, untouched) = (row_id(&visitor_node), row_id(&other_node));
    let phone = PeerBridge::new(phone);
    let visitor = PeerBridge::new(visitor);
    let routes = bridge_call(&phone, "linkedHostedApps", json!({"device": home_key})).await;
    let route = &routes["value"][1];
    assert_eq!(route, &json!({"authority": home_key, "app": "wall"}));
    let decide = |bridge, id, decision, proof| {
        bridge_call(
            bridge,
            "admin",
            json!({
                "authority": route["authority"],
                "resource": {"kind": "app", "id": route["app"]},
                "request": {"kind": "decide", "id": id, "decision": decision, "proof": proof}
            }),
        )
    };
    let app = Resource::app("wall");
    let grants = SqliteGrantStore::new(home_db.clone());
    let original = grants
        .grants_on(app.clone())
        .await
        .unwrap()
        .into_iter()
        .find(|grant| grant.subject == Subject::Identity { identity_id: actor })
        .unwrap();
    let accept = || json!({"kind": "accept", "role": "member"});
    assert_eq!(
        decide(&visitor, target, accept(), Value::Null).await["error"]["code"],
        "failed"
    );
    let elevated = decide(
        &phone,
        target,
        json!({"kind": "accept", "role": "admin"}),
        json!({"proof": "demote before commit"}),
    )
    .await;
    assert_eq!(elevated["error"]["code"], "failed");
    assert_eq!(
        home_host
            .admission()
            .live_role(&app, home_key, clock.now().get() / 1000)
            .await
            .unwrap(),
        Some(Role::Member)
    );
    assert_eq!(
        decide(&phone, target, accept(), Value::Null).await["error"]["code"],
        "failed"
    );
    assert_eq!(host_knocks.list_pending().await.unwrap().len(), 2);
    grants.grant(original).await.unwrap();
    let reply = decide(&phone, target, accept(), Value::Null).await;
    assert_eq!(reply["ok"], true, "{reply}");

    let accepted = host_knocks.get_knock(target).await.unwrap().unwrap();
    assert_eq!(accepted.status, KnockStatus::Accepted);
    assert_eq!(accepted.processed_by.as_deref(), Some(phone_node.as_str()));
    assert_eq!(
        home_host
            .admission()
            .standing(&app, key(3))
            .await
            .unwrap()
            .unwrap()
            .granted_by,
        phone_node
    );
    assert!(ids.resolve_device(&phone_node).await.unwrap().is_none());
    assert!(home_host
        .admission()
        .standing(&Resource::app("private"), key(3))
        .await
        .unwrap()
        .is_none());
    for (host, db) in [(local_host, local_db), (studio_host, studio_db)] {
        assert_eq!(
            SqliteKnockStore::new(db)
                .list_pending()
                .await
                .unwrap()
                .len(),
            1
        );
        assert!(host
            .admission()
            .standing(&app, key(3))
            .await
            .unwrap()
            .is_none());
    }

    // the host has the signed removal while the phone still has the route.
    let history = home_history.list(home_key).await.unwrap();
    let set = crate::devices::derive_device_set(home_key, &history).unwrap();
    let removed =
        create_remove_key(home_key, &ports[0].0, phone_key, set.heads, clock.now()).unwrap();
    home_history.put(home_key, &[removed]).await.unwrap();
    assert_eq!(
        decide(&phone, untouched, accept(), Value::Null).await["error"]["code"],
        "failed"
    );
    assert_eq!(
        host_knocks
            .get_knock(untouched)
            .await
            .unwrap()
            .unwrap()
            .status,
        KnockStatus::Pending
    );
    assert!(home_host
        .admission()
        .standing(&app, key(4))
        .await
        .unwrap()
        .is_none());
}
