//! app-resource invites: the admin session and the inbound inspect and redeem
//! path, against the sqlite authority a host binds to its peers.

use std::{collections::HashMap, sync::Arc, time::Duration};

use serde_json::json;
use sqlx::SqlitePool;

use crate::{
    acl::{
        sqlite::SqliteGrantStore, GrantStore, Resource, ResourceHost, ResourceKnockPolicy,
        ResourcePolicy, RoleGrant, Subject,
    },
    devices::{
        create_add_key, create_genesis, create_remove_key, DeviceOp, MemoryDeviceOpStore, NewDevice,
    },
    identity::{sqlite::SqliteIdentityStore, DeviceNode, Ed25519Signer, Identity, IdentityStore},
    inbox::{
        read_model::{InboxEntryState, InboxListOptions},
        AppPatch, AppVisibility,
    },
    invite::{
        sqlite::SqliteInviteStore, AppInviteStatus, InviteCode, InviteCodeType,
        InviteManagementError, InviteStore, ManagedInviteStore, NewResourceInvite,
    },
    knock::{
        sqlite::SqliteKnockStore, KnockDirection, KnockScope, KnockStatus, KnockStore,
        MemoryKnockStore,
    },
    peer::{Clock, InviteInput, InviteResult, PeerCore, PeerDeviceOptions, PeerOptions, Transport},
    protocol::{CoreMessage, FriendzMessage, InviteOp, WireKnockScope},
    record::Ext,
    social::{
        DeltaOperation, MemorySocialStore, ProfileAudience, ProfileDisclosureRule, ProfileField,
        Reachability, RequestId, SenderProfile, SocialDelta, SocialPolicy, SocialRecord,
        UnixMillis, REQUEST_PROFILE_KEY,
    },
    sqlite::admin::SqliteAdminAuthority,
    testing::peer::{LoopbackNetwork, ManualClock, SeqIds},
};

use super::*;

mod app_leave;

struct Events;
impl crate::api::knocks::KnockEvents for Events {
    fn created(&self, _: &crate::api::knocks::KnockRequest) {}
    fn accepted(&self, _: &crate::api::knocks::KnockRequest) {}
}

/// agnes admins `wall` and hosts the peer invitees dial; nancy admins
/// `other` only; sluggo is a member of `wall`; fritzi and zelda are strangers
/// with registered identities; blocky is blocked and remy removed on `wall`.
const PEOPLE: [(&str, Option<(&str, Role)>); 7] = [
    ("agnes", Some(("wall", Role::Admin))),
    ("nancy", Some(("other", Role::Admin))),
    ("sluggo", Some(("wall", Role::Member))),
    ("fritzi", None),
    ("zelda", None),
    ("blocky", Some(("wall", Role::Blocked))),
    ("remy", Some(("wall", Role::Viewer))),
];

struct Setup {
    pool: SqlitePool,
    net: LoopbackNetwork,
    clock: Arc<ManualClock>,
    authority: Arc<SqliteAdminAuthority>,
    people: HashMap<&'static str, (Arc<Ed25519Signer>, Uuid)>,
    host: Option<PeerCore>,
    host_store: Arc<MemorySocialStore>,
}

fn wall() -> AdminResource {
    AdminResource {
        kind: AdminResourceKind::App,
        id: "wall".into(),
    }
}

fn other() -> AdminResource {
    AdminResource {
        kind: AdminResourceKind::App,
        id: "other".into(),
    }
}

fn hub() -> AdminResource {
    AdminResource {
        kind: AdminResourceKind::Hub,
        id: "wall".into(),
    }
}

fn options(role: Role) -> AdminInviteOptions {
    AdminInviteOptions {
        role,
        count: None,
        word_count: None,
        expires_hours: None,
        uses: None,
        recipient: None,
    }
}

#[tokio::test]
async fn remote_admin_uses_live_app_authority_on_the_authenticated_stream() {
    use crate::{
        api::wire_id,
        peer::Stream,
        protocol::{decode_with_registry, kinds::admin, RegisteredMessage},
    };

    fn request(command: Value) -> Value {
        json!({
            "type": "haruspex:admin-request", "v": 1, "method": "admin",
            "params": { "resource": wall(), "request": command },
        })
    }

    async fn exchange(stream: &dyn Stream, request: Value) -> Vec<u8> {
        stream
            .send(serde_json::to_vec(&request).unwrap())
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(2), stream.next_frame())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
    }

    async fn result(stream: &dyn Stream, command: Value) -> Value {
        let reply = exchange(stream, request(command)).await;
        let decoded =
            decode_with_registry(serde_json::from_slice(&reply).unwrap(), admin::KINDS).unwrap();
        let RegisteredMessage::Registered(admin::AdminMessage::Reply {
            result: admin::AdminResult::Ok { value },
            ..
        }) = decoded
        else {
            panic!("expected a successful reply, got {decoded:?}");
        };
        value
    }

    let scenario: Value = serde_json::from_str(include_str!(
        "../../../fixtures/scenarios/admin/remote-admin.json"
    ))
    .unwrap();
    let setup = Setup::new().await;
    let linked = Arc::new(Ed25519Signer::from_seed(&[45; 32]));
    let linked_node = linked.key().canonical_text().unwrap();
    let identities = SqliteIdentityStore::new(setup.pool.clone());
    identities
        .add_device(DeviceNode {
            identity_id: setup.people["nancy"].1,
            node_id: linked_node.clone(),
            instance_name: None,
            created_at: 1,
            last_seen_at: 1,
            deleted_at: None,
        })
        .await
        .unwrap();

    let host = setup.host().admin(wall()).await.unwrap();
    let nancy = wire_id(setup.people["nancy"].1);
    let sluggo = wire_id(setup.people["sluggo"].1);
    let grants = SqliteGrantStore::new(setup.pool.clone());
    for resource in [Resource::app("wall"), Resource::instance()] {
        grants
            .grant(RoleGrant {
                subject: Subject::Identity {
                    identity_id: setup.people["nancy"].1,
                },
                resource,
                role: Role::Admin,
                granted_by: "seed".into(),
                granted_at: 1,
                expires_at: None,
                removed_at: None,
            })
            .await
            .unwrap();
    }
    PeerAdmin::open(
        setup.authority.clone(),
        linked.key().clone(),
        setup.clock.clone(),
        hub(),
        None,
    )
    .await
    .unwrap()
    .list_invites(false)
    .await
    .unwrap();

    let pending = Uuid::new_v4();
    let requester = setup.key("fritzi");
    SqliteKnockStore::new(setup.pool.clone())
        .create_knock_with_id(
            pending,
            &requester.canonical_text().unwrap(),
            KnockDirection::Inbound,
            KnockScope::Resource {
                resource_id: "wall".into(),
                requested_role: Some(Role::Member),
            },
            "may i join?".into(),
            setup.now(),
            0,
            Some(json!({ "app": "wall", "identity": requester })),
        )
        .await
        .unwrap();

    let transport = Arc::new(setup.net.transport_for(linked.key().clone()));
    let mut remote_options = setup.peer_options("nancy", linked);
    remote_options.transport = transport.clone();
    let _remote = PeerCore::open(remote_options).unwrap();
    let stream = transport.dial(&setup.key("agnes")).await.unwrap();
    let list = json!({ "kind": "list_members" });
    let rows = result(stream.as_ref(), list.clone()).await;
    assert!(rows
        .as_array()
        .unwrap()
        .iter()
        .any(|row| row["id"] == nancy && row["role"] == "admin"));
    let rows = result(stream.as_ref(), json!({ "kind": "list_requests" })).await;
    assert_eq!(rows[0]["id"], pending.to_string());
    // a second admin sees only "new" or "also uses another app" (d45).
    assert_eq!(
        rows[0]["trust"],
        json!({
            "requesterIdentity": requester, "friend": false, "otherApps": [],
            "newIdentity": false, "mutualFriends": [], "otherApp": false, "limited": true,
        })
    );
    result(
        stream.as_ref(),
        json!({
            "kind": "decide", "id": pending, "decision": { "kind": "accept", "role": "member" },
        }),
    )
    .await;
    let admitted = setup.standing("fritzi").await.unwrap();
    assert_eq!(admitted.role, Role::Member);
    assert_eq!(admitted.granted_by, linked_node);
    assert_eq!(
        result(stream.as_ref(), json!({ "kind": "list_requests" })).await,
        json!([])
    );

    let code = setup.generate(options(Role::Member)).await;
    let invite = result(
        stream.as_ref(),
        json!({ "kind": "invite_payload", "code": code }),
    )
    .await;
    assert_eq!(invite["nodeId"], json!(setup.key("agnes")));
    result(
        stream.as_ref(),
        json!({ "kind": "change_role", "id": sluggo, "role": "viewer" }),
    )
    .await;
    assert_eq!(setup.standing("sluggo").await.unwrap().role, Role::Viewer);

    let mut refused = request(list.clone());
    refused["method"] = json!("removeDevice");
    let unavailable = exchange(stream.as_ref(), refused).await;
    assert_eq!(
        serde_json::from_slice::<Value>(&unavailable).unwrap(),
        scenario["unavailable"]
    );
    assert_eq!(
        exchange(
            stream.as_ref(),
            request(json!({
                "kind": "change_role", "id": sluggo, "role": "root"
            }))
        )
        .await,
        unavailable
    );

    for patch in scenario["refused"].as_array().unwrap() {
        let mut frame = request(list.clone());
        frame
            .as_object_mut()
            .unwrap()
            .extend(patch.as_object().unwrap().clone());
        assert_eq!(
            exchange(stream.as_ref(), frame).await,
            unavailable,
            "{patch}"
        );
    }
    let mut nested = request(list.clone());
    nested["params"]["authority"] = json!(setup.key("zelda"));
    assert_eq!(exchange(stream.as_ref(), nested).await, unavailable);
    assert_eq!(
        setup
            .net
            .dial_count(&setup.key("agnes"), &setup.key("zelda")),
        0
    );

    let nonadmin = setup
        .net
        .transport_for(setup.key("sluggo"))
        .dial(&setup.key("agnes"))
        .await
        .unwrap();
    let edit = request(json!({ "kind": "change_role", "id": sluggo, "role": "admin" }));
    let mut forged = edit.clone();
    forged["params"]["actor"] = json!(setup.key("nancy"));
    assert_eq!(exchange(nonadmin.as_ref(), forged).await, unavailable);
    assert_eq!(exchange(nonadmin.as_ref(), edit).await, unavailable);
    assert_eq!(setup.standing("sluggo").await.unwrap().role, Role::Viewer);

    host.change_member_role(&nancy, Role::Member, None)
        .await
        .unwrap();
    assert_eq!(
        exchange(stream.as_ref(), request(list.clone())).await,
        unavailable
    );
    host.change_member_role(&nancy, Role::Admin, None)
        .await
        .unwrap();
    result(stream.as_ref(), list.clone()).await;
    identities.remove_device(&linked_node).await.unwrap();
    assert_eq!(
        exchange(stream.as_ref(), request(list.clone())).await,
        unavailable
    );
    let primary = setup
        .net
        .transport_for(setup.key("nancy"))
        .dial(&setup.key("agnes"))
        .await
        .unwrap();
    result(primary.as_ref(), list.clone()).await;
    host.remove_member(&nancy, None).await.unwrap();
    assert_eq!(exchange(primary.as_ref(), request(list)).await, unavailable);
    let mut last_admin = request(json!({ "kind": "remove", "id": nancy }));
    last_admin["params"]["resource"] = json!(other());
    assert_eq!(exchange(primary.as_ref(), last_admin).await, unavailable);
    assert_eq!(
        setup
            .authority
            .admission()
            .standing(&Resource::app("other"), &setup.key("nancy"))
            .await
            .unwrap()
            .unwrap()
            .role,
        Role::Admin
    );
    primary.close();
    nonadmin.close();
    stream.close();
}

#[tokio::test]
async fn remote_admin_bridge_routes_same_app_to_exact_hosts_as_the_phone() {
    use crate::{api::wire_id, peer::PeerBridge};

    let mut home = Setup::new().await;
    let mut away = Setup::new().await;
    drop(away.host.take());
    away.net = home.net.clone();
    away.host = Some(away.peer("nancy"));

    let root = home.people["agnes"].0.clone();
    let phone = Arc::new(Ed25519Signer::from_seed(&[45; 32]));
    let node = phone.key().canonical_text().unwrap();
    for site in [&home, &away] {
        SqliteIdentityStore::new(site.pool.clone())
            .add_device(DeviceNode {
                identity_id: site.people["agnes"].1,
                node_id: node.clone(),
                instance_name: None,
                created_at: 1,
                last_seen_at: 1,
                deleted_at: None,
            })
            .await
            .unwrap();
    }
    let genesis = create_genesis(&root).unwrap();
    let add = create_add_key(
        root.key(),
        &root,
        NewDevice::Signer(&phone),
        vec![genesis.id.clone()],
        home.clock.now(),
    )
    .unwrap();
    let devices = device_options(root.key(), &[genesis, add]).await;
    drop(home.host.take());
    let mut host = home.peer_options("agnes", root.clone());
    host.devices = Some(devices.clone());
    home.authority.bind(&mut host);
    home.host = Some(PeerCore::open(host).unwrap());

    let mut client = home.peer_options("phone", phone.clone());
    client.store = Arc::new(MemorySocialStore::new(root.key().clone()).unwrap());
    client.devices = Some(devices);
    home.authority.bind(&mut client);
    let bridge = PeerBridge::new(PeerCore::open(client).unwrap());
    let home_key = home.key("agnes");
    let away_key = away.key("nancy");
    let list = json!({"kind": "list_members"});
    assert_eq!(
        admin_call(&bridge, "wall", json!({"kind": "open"})).await["ok"],
        true
    );
    let local = admin_call(&bridge, "wall", list.clone()).await;
    assert_eq!(local["ok"], true);
    assert!(bridge
        .handle(json!({"method": "administeredResources", "params": {}}))
        .await["value"]
        .as_array()
        .unwrap()
        .contains(&json!(wall())));

    let call = |params: Value| bridge.handle(json!({"method": "admin", "params": params}));
    for (authority, resource, request) in [
        (json!(home_key), json!(wall()), json!({"kind": "open"})),
        (json!(home_key), json!(hub()), list.clone()),
        (
            json!(home_key),
            json!({"kind": "app", "id": ""}),
            list.clone(),
        ),
        (
            json!(home_key),
            json!(wall()),
            json!({"kind": "administeredResources"}),
        ),
        (
            json!(home_key),
            json!(wall()),
            json!({"kind": "list_members", "authority": away_key}),
        ),
        (Value::Null, json!(wall()), list.clone()),
        (json!("bad key"), json!(wall()), list.clone()),
    ] {
        let reply =
            call(json!({"authority": authority, "resource": resource, "request": request})).await;
        assert_eq!(reply["error"]["code"], "bad_request", "{reply}");
    }
    assert!(home.net.dials_from(phone.key()).is_empty());

    let routed = |authority: &PeerKey, request: Value| {
        call(json!({"authority": authority, "resource": wall(), "request": request}))
    };
    let expiry = json!({"kind": "request_expiry"});
    let capability = json!({"ok": true, "value": "absolute"});
    assert_eq!(
        admin_call(&bridge, "wall", expiry.clone()).await,
        capability
    );
    assert_eq!(routed(&home_key, expiry.clone()).await, capability);

    let tap = home.net.tap();
    assert_eq!(routed(&home_key, list.clone()).await, local);
    let remote = routed(&away_key, list.clone()).await;
    assert_eq!(remote["ok"], true);
    let sluggo = wire_id(away.people["sluggo"].1);
    assert!(remote["value"]
        .as_array()
        .unwrap()
        .iter()
        .any(|row| row["id"] == sluggo));
    assert_ne!(remote, local);

    let change = json!({"kind": "change_role", "id": sluggo, "role": "viewer"});
    assert_eq!(routed(&away_key, change.clone()).await["ok"], true);
    assert_eq!(away.standing("sluggo").await.unwrap().role, Role::Viewer);
    assert_eq!(home.standing("sluggo").await.unwrap().role, Role::Member);
    SqliteIdentityStore::new(away.pool.clone())
        .remove_device(&node)
        .await
        .unwrap();
    assert_eq!(routed(&away_key, expiry).await["error"]["code"], "failed");
    assert_eq!(
        home.net.dials_from(phone.key()),
        HashMap::from([(home_key, 2), (away_key, 3)])
    );
    let frames = tap.lock().unwrap();
    let requests: Vec<Value> = frames
        .iter()
        .filter_map(|frame| {
            let value: Value = serde_json::from_slice(frame).ok()?;
            (value["type"] == "haruspex:admin-request").then_some(value)
        })
        .collect();
    assert_eq!(requests.len(), 4);
    assert_eq!(
        requests[2]["params"],
        json!({"resource": wall(), "request": change})
    );
}

#[tokio::test]
async fn remote_admin_bridge_fails_closed_on_the_first_reply_and_does_not_retry() {
    use crate::peer::PeerBridge;

    let mut setup = Setup::new().await;
    let bridge = PeerBridge::new(setup.host.take().unwrap());
    let caller = setup.key("agnes");
    let target = setup.key("zelda");
    let transport = setup.net.transport_for(target.clone());
    let write = json!({"kind": "change_role", "id": "target", "role": "viewer"});
    let call = |write: Value| {
        bridge.handle(json!({
            "method": "admin",
            "params": {"authority": target, "resource": wall(), "request": write}
        }))
    };
    let unavailable = json!({
        "ok": false,
        "error": {"code": "failed", "message": "remote administration unavailable"}
    });
    let invoke = || tokio::time::timeout(Duration::from_secs(2), call(write.clone()));
    assert_eq!(invoke().await.unwrap(), unavailable);
    assert_eq!(setup.net.dial_count(&caller, &target), 1);

    let oversized = "x".repeat(16 * 1024 * 1024);
    assert_eq!(
        call(json!({"kind": "remove", "id": oversized})).await,
        unavailable
    );
    assert_eq!(setup.net.dial_count(&caller, &target), 1);

    let responses = [
        Some(b"{".to_vec()),
        Some(
            serde_json::to_vec(&json!({
                "type": "haruspex:admin-reply", "v": 2, "result": {"status": "ok", "value": null}
            }))
            .unwrap(),
        ),
        Some(
            serde_json::to_vec(&json!({
                "type": "haruspex:admin-reply", "v": 1, "result": {"status": "unavailable"}
            }))
            .unwrap(),
        ),
        Some(vec![b' '; 16 * 1024 * 1024 + 1]),
        None,
    ];
    for (index, response) in responses.into_iter().enumerate() {
        let expected = caller.clone();
        let registration = transport.on_stream(Arc::new(move |from, stream| {
            let response = response.clone();
            assert_eq!(from, expected);
            Box::pin(async move {
                assert!(stream.next_frame().await?.is_some());
                if let Some(response) = response {
                    stream.send(response).await?;
                    assert!(stream.next_frame().await?.is_none());
                } else {
                    stream.close();
                }
                Ok(())
            })
        }));
        assert_eq!(invoke().await.unwrap(), unavailable);
        assert_eq!(setup.net.dial_count(&caller, &target), index + 2);
        setup.net.settle().await.unwrap();
        registration.cancel();
    }

    let received = Arc::new(tokio::sync::Notify::new());
    let registration = transport.on_stream(Arc::new({
        let received = received.clone();
        move |_, stream| {
            let received = received.clone();
            Box::pin(async move {
                assert!(stream.next_frame().await?.is_some());
                received.notify_one();
                assert!(stream.next_frame().await?.is_none());
                Ok(())
            })
        }
    }));
    let (reply, ()) = tokio::join!(invoke(), async {
        tokio::time::timeout(Duration::from_secs(2), received.notified())
            .await
            .unwrap();
        setup.clock.advance(10_000).unwrap();
    });
    assert_eq!(reply.unwrap(), unavailable);
    assert_eq!(setup.net.dial_count(&caller, &target), 7);
    setup.net.settle().await.unwrap();
    registration.cancel();

    // the four received failures already used four slots in the shared per-device budget.
    let registration = transport.on_stream(Arc::new(|_, stream| {
        Box::pin(async move {
            assert!(stream.next_frame().await?.is_some());
            stream.send(br#"{"type":"haruspex:admin-reply","v":1,"result":{"status":"ok","value":null}}"#.to_vec()).await?;
            assert!(stream.next_frame().await?.is_none());
            Ok(())
        })
    }));
    for _ in 0..15 {
        assert_eq!(invoke().await.unwrap(), json!({"ok": true, "value": null}));
    }
    assert_eq!(call(json!({"kind": "request_expiry"})).await, unavailable);
    assert_eq!(invoke().await.unwrap(), unavailable);
    assert_eq!(setup.net.dial_count(&caller, &target), 24);
    setup.net.settle().await.unwrap();
    registration.cancel();
}

async fn admin_call(
    bridge: &crate::peer::PeerBridge,
    resource: &str,
    request: serde_json::Value,
) -> serde_json::Value {
    bridge
        .handle(json!({
            "method": "admin",
            "params": { "resource": { "kind": "app", "id": resource }, "request": request },
        }))
        .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AdminScenario {
    name: String,
    options: serde_json::Value,
    bound: bool,
    max_uses: i64,
    change_to: Role,
}

#[tokio::test]
async fn admin_invite_bridge_shared_scenarios() {
    use crate::{
        inbox::AppRelay,
        peer::{AppRegistration, PeerBridge},
    };

    let setup = Setup::new().await;
    let mut app = AppRegistration::new("wall", "the wall");
    app.relay = Some(AppRelay::new(setup.key("zelda")));
    setup.host().apps().register(app).await.unwrap();
    let bridge = PeerBridge::new(setup.peer("agnes"));
    let other_admin = PeerBridge::new(setup.peer("nancy"));
    let member = PeerBridge::new(setup.peer("sluggo"));
    let scenarios: Vec<AdminScenario> =
        serde_json::from_str(include_str!("../../../fixtures/invites/admin.json")).unwrap();
    for scenario in scenarios {
        let recipient = setup.key("fritzi").canonical_text().unwrap();
        let expires_hours = scenario.options["expiresHours"].as_i64();
        let original_role = scenario.options["role"].clone();
        let mut options = scenario.options;
        if scenario.bound {
            options["recipient"] = json!(recipient);
        }
        let generate = json!({"kind": "generate_invites", "options": options});
        let generated = admin_call(&bridge, "wall", generate.clone()).await;
        assert_eq!(generated["ok"], true, "{}", scenario.name);
        let code = generated["value"][0].as_str().unwrap();
        let list = json!({"kind": "list_invites"});
        let payload = json!({"kind": "invite_payload", "code": code});
        let change =
            json!({"kind": "change_invite_role", "code": code, "role": scenario.change_to});
        let revoke = json!({"kind": "revoke_invite", "code": code});
        for caller in [&other_admin, &member] {
            for request in [&generate, &list, &payload, &change, &revoke] {
                assert_eq!(
                    admin_call(caller, "wall", request.clone()).await["error"]["code"],
                    "not_admin"
                );
            }
        }
        for request in [&payload, &change, &revoke] {
            assert_eq!(
                admin_call(&other_admin, "other", request.clone()).await["error"]["code"],
                "not_found"
            );
        }
        let listed = admin_call(&bridge, "wall", list.clone()).await;
        let row = listed["value"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["code"] == code)
            .unwrap();
        assert_eq!(row["status"], "available");
        assert_eq!(row["role"], original_role);
        assert_eq!(row["uses"], 0);
        assert_eq!(row["maxUses"], scenario.max_uses);
        assert_eq!(
            row["recipient"].as_str(),
            scenario.bound.then_some(recipient.as_str())
        );
        assert_eq!(
            row["expiresAt"].as_i64(),
            expires_hours.map(|n| (setup.now() + n * 3600) * 1000)
        );
        assert_eq!(
            admin_call(&bridge, "wall", payload.clone()).await["value"],
            json!({
                "kind": "invite", "nodeId": setup.key("agnes"), "resourceId": "wall",
                "code": code, "title": "the wall", "relayHints": [setup.key("zelda")],
                "inviter": { "name": "agnes", "key": setup.key("agnes") },
            }),
        );
        assert_eq!(admin_call(&bridge, "wall", change).await["ok"], true);
        assert_eq!(admin_call(&bridge, "wall", revoke).await["ok"], true);
        let listed = admin_call(&bridge, "wall", list).await;
        let row = listed["value"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["code"] == code)
            .unwrap();
        assert_eq!(row["status"], "revoked");
        assert_eq!(row["role"], json!(scenario.change_to));
        assert_eq!(
            admin_call(&bridge, "wall", payload).await["error"]["code"],
            "not_found"
        );
    }
}

#[tokio::test]
async fn admin_projects_knock_trust_and_only_discloses_administered_apps() {
    use crate::{
        friend::{FriendDirection, FriendEdge, FriendStatus},
        peer::PeerBridge,
        social::{DeltaOperation, SocialDelta, SocialRecord, SocialStore},
    };

    let setup = Setup::new().await;
    let mut tx = setup.host_store.begin().await.unwrap();
    tx.apply(SocialDelta {
        operations: vec![DeltaOperation::Upsert {
            record: SocialRecord::FriendEdge(FriendEdge::new(
                "trust-friend",
                Some(setup.key("sluggo")),
                None,
                FriendStatus::Accepted,
                FriendDirection::Inbound,
                1,
            )),
        }],
        ..SocialDelta::default()
    })
    .await
    .unwrap();
    tx.commit().await.unwrap();

    let grants = SqliteGrantStore::new(setup.pool.clone());
    for (person, app, role) in [
        ("agnes", "shared", Role::Admin),
        ("fritzi", "shared", Role::Viewer),
        ("fritzi", "other", Role::Admin),
        ("zelda", "other", Role::Viewer),
    ] {
        grants
            .grant(RoleGrant {
                subject: Subject::Identity {
                    identity_id: setup.people[person].1,
                },
                resource: Resource::app(app),
                role,
                granted_by: "fixture".into(),
                granted_at: 1,
                expires_at: None,
                removed_at: None,
            })
            .await
            .unwrap();
    }

    let knocks = SqliteKnockStore::new(setup.pool.clone());
    let linked_device = Ed25519Signer::from_seed(&[100; 32])
        .key()
        .canonical_text()
        .unwrap();
    SqliteIdentityStore::new(setup.pool.clone())
        .add_device(DeviceNode {
            identity_id: setup.people["fritzi"].1,
            node_id: linked_device.clone(),
            instance_name: None,
            created_at: 1,
            last_seen_at: 1,
            deleted_at: None,
        })
        .await
        .unwrap();
    let mut expected = Vec::new();
    for (name, app, friend, other_apps, new_identity) in [
        ("sluggo", "wall", true, json!([]), false),
        (
            "fritzi",
            "wall",
            false,
            json!([{"app": "shared", "role": "viewer"}]),
            false,
        ),
        ("zelda", "wall", false, json!([]), true),
        ("zelda", "other", false, json!([]), true),
    ] {
        let identity = setup.key(name);
        let node = if name == "fritzi" {
            linked_device.clone()
        } else {
            identity.canonical_text().unwrap()
        };
        let id = Uuid::new_v4();
        knocks
            .create_knock_with_id(
                id,
                &node,
                KnockDirection::Inbound,
                KnockScope::Resource {
                    resource_id: app.into(),
                    requested_role: Some(Role::Admin),
                },
                "let me in".into(),
                setup.now(),
                0,
                Some(json!({ "app": app, "identity": identity, "trust": { "friend": true } })),
            )
            .await
            .unwrap();
        if app == "wall" {
            expected.push((
                id.to_string(),
                node,
                json!({
                    "requesterIdentity": identity, "friend": friend,
                    "otherApps": other_apps, "newIdentity": new_identity,
                    "mutualFriends": [], "otherApp": other_apps != json!([]),
                    "limited": false,
                }),
            ));
        }
    }
    let bridge = PeerBridge::new(setup.peer("agnes"));
    let requests = admin_call(&bridge, "wall", json!({"kind": "list_requests"})).await;
    let snapshot = bridge
        .handle(json!({"method": "snapshot", "params": {}}))
        .await;
    for rows in [&requests["value"], &snapshot["value"]["access"]["knocksIn"]] {
        let rows = rows.as_array().unwrap();
        assert_eq!(rows.len(), expected.len());
        for (id, node, trust) in &expected {
            let row = rows.iter().find(|row| row["id"] == *id).unwrap();
            assert_eq!(row["nodeId"], *node);
            assert_eq!(row["trust"], *trust);
        }
    }
    let member = PeerBridge::new(setup.peer("sluggo"));
    let snapshot = member
        .handle(json!({"method": "snapshot", "params": {}}))
        .await;
    assert_eq!(snapshot["value"]["access"]["knocksIn"], json!([]));
}

impl Setup {
    async fn new() -> Self {
        let pool = crate::sqlite::test_pool().await;
        let identities = SqliteIdentityStore::new(pool.clone());
        let grants = SqliteGrantStore::new(pool.clone());
        let net = LoopbackNetwork::default();
        let clock = Arc::new(ManualClock::new(UnixMillis::new(2_000_000).unwrap()));
        let mut people = HashMap::new();
        for (index, (name, grant)) in PEOPLE.into_iter().enumerate() {
            let signer = Arc::new(Ed25519Signer::from_seed(&[index as u8 + 1; 32]));
            let id = Uuid::new_v4();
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
                    node_id: signer.key().canonical_text().unwrap(),
                    instance_name: None,
                    created_at: 1,
                    last_seen_at: 1,
                    deleted_at: None,
                })
                .await
                .unwrap();
            if let Some((app, role)) = grant {
                grants
                    .grant(RoleGrant {
                        subject: Subject::Identity { identity_id: id },
                        resource: Resource::app(app),
                        role,
                        granted_by: "seed".into(),
                        granted_at: 1,
                        expires_at: None,
                        removed_at: (name == "remy").then_some(1),
                    })
                    .await
                    .unwrap();
            }
            people.insert(name, (signer, id));
        }
        let authority = Arc::new(SqliteAdminAuthority::new(
            pool.clone(),
            vec![
                wall(),
                other(),
                hub(),
                AdminResource {
                    kind: AdminResourceKind::App,
                    id: "shared".into(),
                },
            ],
            clock.clone(),
            Arc::new(Events),
            None,
            Vec::new(),
        ));
        for app in ["wall", "other", "shared"] {
            authority
                .admission()
                .set_policy(&Resource::app(app), &ResourcePolicy::default())
                .await
                .unwrap();
        }
        let host_store = Arc::new(MemorySocialStore::new(people["agnes"].0.key().clone()).unwrap());
        let mut setup = Self {
            pool,
            net,
            clock,
            authority,
            people,
            host: None,
            host_store,
        };
        setup.host = Some(setup.peer("agnes"));
        setup
    }

    fn host(&self) -> &PeerCore {
        self.host.as_ref().unwrap()
    }

    fn peer(&self, name: &str) -> PeerCore {
        let signer = self.people[name].0.clone();
        let mut options = self.peer_options(name, signer);
        self.authority.bind(&mut options);
        PeerCore::open(options).unwrap()
    }

    fn peer_options(&self, name: &str, signer: Arc<Ed25519Signer>) -> PeerOptions {
        let key = signer.key().clone();
        PeerOptions::new(
            SenderProfile {
                name: name.into(),
                bio: None,
                avatar: None,
                accent: None,
            },
            if name == "agnes" {
                self.host_store.clone()
            } else {
                Arc::new(MemorySocialStore::new(key.clone()).unwrap())
            },
            Arc::new(self.net.transport_for(key)),
            signer,
            self.clock.clone(),
            Arc::new(SeqIds::new(name)),
        )
    }

    fn key(&self, name: &str) -> PeerKey {
        self.people[name].0.key().clone()
    }

    fn now(&self) -> i64 {
        self.clock.now().get() / 1000
    }

    async fn generate(&self, options: AdminInviteOptions) -> String {
        let admin = self.host().admin(wall()).await.unwrap();
        let mut codes = admin.generate_invites(options, None).await.unwrap();
        assert_eq!(codes.len(), 1);
        codes.remove(0)
    }

    async fn row(&self, code: &str) -> InviteCode {
        SqliteInviteStore::new(self.pool.clone())
            .list_for_resource_as(self.people["agnes"].1, &Resource::app("wall"), self.now())
            .await
            .unwrap()
            .into_iter()
            .find(|row| row.code == code)
            .unwrap()
    }

    async fn standing(&self, name: &str) -> Option<RoleGrant> {
        self.authority
            .admission()
            .standing(&Resource::app("wall"), &self.key(name))
            .await
            .unwrap()
    }

    /// an invitee's request over the wire, answered on the same stream.
    async fn ask(
        &self,
        name: &str,
        op: InviteOp,
        resource_id: &str,
        code: &str,
    ) -> (AppInviteStatus, Option<Role>, bool) {
        let reply = self.ask_bytes(name, op, resource_id, code).await;
        let FriendzMessage::Core(CoreMessage::InviteReply {
            request_id,
            status,
            role,
            resource_id: answered,
            bound,
            ..
        }) = serde_json::from_slice(&reply).unwrap()
        else {
            panic!("expected an invite reply");
        };
        assert_eq!(
            (request_id.as_str(), answered.as_str()),
            ("r1", resource_id)
        );
        (status, role, bound)
    }

    async fn ask_bytes(&self, name: &str, op: InviteOp, resource_id: &str, code: &str) -> Vec<u8> {
        let reply = self
            .ask_device(self.key(name), "agnes", op, resource_id, code, None)
            .await;
        let raw = String::from_utf8(reply.clone()).unwrap();
        assert!(!raw.contains(code), "a reply must never echo the code");
        reply
    }

    async fn ask_device(
        &self,
        device: PeerKey,
        host: &str,
        op: InviteOp,
        resource_id: &str,
        code: &str,
        authority: Option<Vec<DeviceOp>>,
    ) -> Vec<u8> {
        let ext = authority.as_ref().map(|_| {
            let mut ext = Ext::new();
            ext.set(REQUEST_PROFILE_KEY, json!({"name": "unverified card"}));
            ext
        });
        self.exchange(
            device,
            host,
            CoreMessage::InviteRequest {
                v: 1,
                request_id: "r1".into(),
                op,
                resource_id: resource_id.into(),
                code: code.into(),
                authority,
                ext,
            },
        )
        .await
        .unwrap()
    }

    async fn exchange(&self, device: PeerKey, host: &str, message: CoreMessage) -> Option<Vec<u8>> {
        let stream = self
            .net
            .transport_for(device)
            .dial(&self.key(host))
            .await
            .unwrap();
        stream
            .send(serde_json::to_vec(&FriendzMessage::Core(message)).unwrap())
            .await
            .unwrap();
        let reply = tokio::time::timeout(Duration::from_secs(2), stream.next_frame())
            .await
            .unwrap()
            .unwrap();
        stream.close();
        reply
    }
}

#[tokio::test]
async fn hosted_apps_follow_the_authenticated_friend_profile_and_knock_gate() {
    use crate::{
        peer::{AppRegistration, PeerBridge, ProfilePatch, PEER_CORE_APP},
        record::{Envelope, Enveloped},
        social::{
            AppGrantBody, DeltaOperation, Scope, ScopedVerb, SocialDelta, SocialRecord,
            SocialStore, Verb,
        },
    };

    let setup = Setup::new().await;
    let host = setup.host();
    let mut sluggo = setup.peer_options("sluggo", setup.people["sluggo"].0.clone());
    sluggo.knock_store = Some(Arc::new(MemoryKnockStore::default()));
    let fritzi = setup.peer_options("fritzi", setup.people["fritzi"].0.clone());
    for store in [
        &*setup.host_store as &dyn SocialStore,
        &*sluggo.store,
        &*fritzi.store,
    ] {
        let grant = Enveloped::new(
            Envelope::new("peer-core-friends-grant", 1).unwrap(),
            AppGrantBody::new(
                PEER_CORE_APP,
                [Verb::Read, Verb::Write]
                    .into_iter()
                    .map(|verb| {
                        ScopedVerb::new(
                            Scope::Dataset {
                                name: "friends".into(),
                            },
                            verb,
                        )
                    })
                    .collect(),
                1,
                None,
            ),
        )
        .unwrap();
        let mut tx = store.begin().await.unwrap();
        tx.apply(SocialDelta {
            operations: vec![DeltaOperation::Upsert {
                record: SocialRecord::AppGrant(grant),
            }],
            ..SocialDelta::default()
        })
        .await
        .unwrap();
        tx.commit().await.unwrap();
    }
    let sluggo = PeerCore::open(sluggo).unwrap();
    let fritzi = PeerCore::open(fritzi).unwrap();
    host.set_reachability(Reachability::Open).await.unwrap();
    for (id, name, visibility) in [
        ("wall", "the wall", AppVisibility::Public),
        ("other", "not advertised", AppVisibility::InviteOnly),
        ("unhosted", "local registration only", AppVisibility::Public),
    ] {
        let mut app = AppRegistration::new(id, name);
        app.visibility = Some(visibility);
        host.apps().register(app).await.unwrap();
    }

    async fn befriend(a: &PeerCore, b: &PeerCore, setup: &Setup, from: &str, to: &str) {
        let from = setup.key(from);
        a.add_friend(setup.key(to), None).await.unwrap();
        setup.net.settle().await.unwrap();
        let snapshot = b.snapshot().await.unwrap();
        let request = snapshot
            .social
            .pending_requests
            .iter()
            .find(|request| request.body.from.key == from)
            .unwrap();
        b.accept_request(&from, &RequestId::new(&request.envelope.id).unwrap())
            .await
            .unwrap();
        setup.net.settle().await.unwrap();
    }

    let profile = |from: &str, to: &'static str| {
        let device = setup.key(from);
        let setup = &setup;
        async move {
            let reply = setup
                .exchange(device, to, CoreMessage::ProfileRequest { v: 1 })
                .await
                .unwrap();
            let reply: Value = serde_json::from_slice(&reply).unwrap();
            assert_eq!(reply["type"], "profile-response");
            reply["ext"]["haruspex.hosted-apps"].clone()
        }
    };
    assert!(profile("fritzi", "agnes").await.is_null());
    befriend(&sluggo, host, &setup, "sluggo", "agnes").await;
    let apps = json!([{ "id": "wall", "name": "the wall" }]);
    assert_eq!(
        profile("sluggo", "agnes").await,
        json!({ "v": 1, "apps": apps })
    );

    let bridge = PeerBridge::new(sluggo);
    let host_key = setup.key("agnes");
    let host_text = host_key.canonical_text().unwrap();
    let observe = |expected: Value| {
        let bridge = &bridge;
        let host = &host_text;
        async move {
            tokio::time::timeout(Duration::from_secs(2), async {
                loop {
                    let snapshot = bridge.snapshot().await.unwrap();
                    if snapshot["friendHostedApps"][host] == expected {
                        assert!(
                            snapshot["friendProfileExt"][host]["haruspex.hosted-apps"].is_null()
                        );
                        break;
                    }
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap()
        }
    };
    host.profile_update(ProfilePatch::default()).await.unwrap();
    observe(apps).await;

    let resource = Resource::app("wall");
    setup
        .authority
        .admission()
        .set_policy(
            &resource,
            &ResourcePolicy {
                knock: ResourceKnockPolicy::Anyone,
                ..ResourcePolicy::default()
            },
        )
        .await
        .unwrap();
    let admin = host.admin(wall()).await.unwrap();
    admin
        .remove_member(&setup.people["sluggo"].1.to_string(), None)
        .await
        .unwrap();
    assert!(setup.standing("sluggo").await.unwrap().removed_at.is_some());
    let asked = bridge
        .handle(json!({
            "method": "access_knock",
            "params": {
                "to": host_text,
                "app": "wall",
                "scope": { "kind": "resource", "resourceId": "wall", "requestedRole": "member" },
                "message": "may i rejoin?",
            },
        }))
        .await;
    assert_eq!(asked["ok"], true, "{asked}");
    let request = admin.list_requests(false).await.unwrap().remove(0);
    assert_eq!(request.message, "may i rejoin?");
    assert!(setup.standing("sluggo").await.unwrap().removed_at.is_some());
    admin
        .decide_request(
            &request.id,
            AdminRequestDecision::Accept {
                role: Role::Member,
                expires_at: None,
            },
            None,
        )
        .await
        .unwrap();
    let grant = setup.standing("sluggo").await.unwrap();
    assert_eq!(grant.role, Role::Member);
    assert!(grant.removed_at.is_none());
    host.apps()
        .update(
            resource.id.clone(),
            AppPatch {
                visibility: Some(AppVisibility::InviteOnly),
                ..AppPatch::default()
            },
        )
        .await
        .unwrap();
    host.profile_update(ProfilePatch::default()).await.unwrap();
    observe(Value::Null).await;
    assert!(profile("sluggo", "agnes").await.is_null());

    for from in ["sluggo", "fritzi"] {
        let device = setup.key(from);
        let node_id = device.canonical_text().unwrap();
        assert!(setup
            .exchange(
                device,
                "agnes",
                CoreMessage::KnockRequest {
                    v: 1,
                    knock_id: "request-wall".into(),
                    node_id,
                    username: None,
                    message: "may i join?".into(),
                    scope: WireKnockScope::from_store(KnockScope::Resource {
                        resource_id: resource.id.clone(),
                        requested_role: Some(Role::Member),
                    }),
                    app: Some(resource.id.clone()),
                    ext: None,
                    authority: None,
                },
            )
            .await
            .is_none());
    }
    assert!(host
        .admin(wall())
        .await
        .unwrap()
        .list_requests(false)
        .await
        .unwrap()
        .is_empty());

    let invite = setup.generate(options(Role::Member)).await;
    assert_eq!(
        fritzi
            .invites()
            .redeem(InviteInput::new(host_key, resource.id, invite))
            .await
            .unwrap(),
        InviteResult::Joined { role: Role::Member },
    );
    assert_eq!(fritzi.joined_apps().await.unwrap()[0].app, "wall");
    assert!(fritzi.snapshot().await.unwrap().social.edges.is_empty());
    befriend(&fritzi, host, &setup, "fritzi", "agnes").await;
    assert!(profile("agnes", "fritzi").await.is_null());
}

async fn device_options(identity: &PeerKey, ops: &[DeviceOp]) -> PeerDeviceOptions {
    let options =
        PeerDeviceOptions::new(identity.clone(), Arc::new(MemoryDeviceOpStore::default()));
    let admission = options
        .ops
        .add(identity, ops, &options.limits)
        .await
        .unwrap();
    assert!(admission.invalid.is_empty() && admission.refused.is_empty());
    options
}

async fn share_request_profile(options: &mut PeerOptions, fields: Vec<ProfileField>) {
    options.identity.bio = Some("𝄞\"\\\n".repeat(499) + "𝄞\"\\𝄞");
    options.identity.avatar = Some(format!("blake3:{}", "ab".repeat(32)));
    options.identity.accent = Some(23);
    let mut policy = SocialPolicy::default();
    policy.profile.disclosure = vec![ProfileDisclosureRule {
        audience: ProfileAudience::Stranger,
        fields,
    }];
    let mut tx = options.store.begin().await.unwrap();
    tx.apply(SocialDelta {
        operations: vec![DeltaOperation::Upsert {
            record: SocialRecord::SocialPolicy(policy),
        }],
        ..SocialDelta::default()
    })
    .await
    .unwrap();
    tx.commit().await.unwrap();
}

#[tokio::test]
async fn signed_unknown_person_redeems_over_peer_admission() {
    let setup = Setup::new().await;
    let nancy = &setup.people["nancy"].0;
    let mut host = setup.peer_options("nancy", nancy.clone());
    let host_devices = device_options(nancy.key(), &[create_genesis(nancy).unwrap()]).await;
    host.devices = Some(host_devices.clone());
    setup.authority.bind(&mut host);
    let host = PeerCore::open(host).unwrap();
    let admin = host.admin(other()).await.unwrap();
    let invite = admin
        .generate_invites(options(Role::Member), None)
        .await
        .unwrap()
        .remove(0);
    let guest = Arc::new(Ed25519Signer::from_seed(&[41; 32]));
    let genesis = create_genesis(&guest).unwrap();
    let mut client = setup.peer_options("guest", guest.clone());
    client.devices = Some(device_options(guest.key(), std::slice::from_ref(&genesis)).await);
    use ProfileField::{Accent, Avatar, Bio, Name};
    share_request_profile(&mut client, vec![Name, Avatar, Bio, Accent]).await;
    let bio = client.identity.bio.clone().unwrap();
    let client = PeerCore::open(client).unwrap();
    let input = || InviteInput::new(nancy.key().clone(), "other".into(), invite.clone());
    let identities = SqliteIdentityStore::new(setup.pool.clone());
    let key = guest.key().canonical_text().unwrap();
    assert!(identities.resolve_device(&key).await.unwrap().is_none());
    assert_eq!(
        client.invites().inspect(input()).await.unwrap(),
        InviteResult::Unavailable
    );

    let mut invalid = genesis.clone();
    invalid.signature.value.clear();
    let unrelated = Ed25519Signer::from_seed(&[42; 32]);
    for (carrier, op, code, proof) in [
        (
            guest.key(),
            InviteOp::Inspect,
            invite.as_str(),
            genesis.clone(),
        ),
        (guest.key(), InviteOp::Redeem, invite.as_str(), invalid),
        (
            unrelated.key(),
            InviteOp::Redeem,
            invite.as_str(),
            genesis.clone(),
        ),
        (guest.key(), InviteOp::Redeem, "missing_app_code", genesis),
    ] {
        let reply = setup
            .ask_device(
                carrier.clone(),
                "nancy",
                op,
                "other",
                code,
                Some(vec![proof]),
            )
            .await;
        let reply: serde_json::Value = serde_json::from_slice(&reply).unwrap();
        assert_eq!(reply["status"], "unavailable");
        assert!(identities.resolve_device(&key).await.unwrap().is_none());
        assert!(host_devices.ops.list(guest.key()).await.unwrap().is_empty());
    }
    let mut ext = Ext::new();
    ext.set(REQUEST_PROFILE_KEY, json!({"name": "proof-free card"}));
    let reply = setup
        .exchange(
            setup.key("fritzi"),
            "nancy",
            CoreMessage::InviteRequest {
                v: 1,
                request_id: "inspect-card".into(),
                op: InviteOp::Inspect,
                resource_id: "other".into(),
                code: invite.clone(),
                authority: None,
                ext: Some(ext),
            },
        )
        .await
        .unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&reply).unwrap()["status"],
        "unavailable"
    );
    assert!(setup
        .authority
        .admission()
        .invite_join_notifications(nancy.key(), setup.now())
        .await
        .unwrap()
        .is_empty());
    assert_eq!(
        client.invites().redeem(input()).await.unwrap(),
        InviteResult::Joined { role: Role::Member }
    );
    // the redeem carried a signed intent the host verified and kept one outcome for.
    let ledger: Vec<(String, String, i64)> =
        sqlx::query_as("SELECT app, op, full_text FROM admission_ledger")
            .fetch_all(&setup.pool)
            .await
            .unwrap();
    assert_eq!(ledger, vec![("other".to_owned(), "redeem".to_owned(), 1)]);
    let member = identities.resolve_device(&key).await.unwrap().unwrap();
    assert!(admin
        .list_members(Default::default())
        .await
        .unwrap()
        .iter()
        .any(|row| row.id == crate::api::wire_id(member.identity_id) && row.name == "guest"));
    let grants = SqliteGrantStore::new(setup.pool.clone())
        .grants_for(Subject::Identity {
            identity_id: member.identity_id,
        })
        .await
        .unwrap();
    assert_eq!(grants.len(), 1);
    assert_eq!(
        (&grants[0].resource, grants[0].role),
        (&Resource::app("other"), Role::Member)
    );
    let joined = client.joined_apps().await.unwrap();
    assert_eq!(joined.len(), 1);
    assert_eq!(
        (&joined[0].authority, joined[0].app.as_str()),
        (nancy.key(), "other")
    );
    assert!(client.snapshot().await.unwrap().social.edges.is_empty());
    assert!(host.snapshot().await.unwrap().social.edges.is_empty());
    let inbox = host.inbox().list(Default::default()).await.unwrap();
    let notice = inbox
        .items
        .iter()
        .find(|row| row.kind == "admin-event")
        .unwrap();
    let from = notice.from.as_ref().unwrap();
    assert_eq!(&from.id, guest.key());
    assert_eq!(from.name, "guest");
    assert_eq!(
        serde_json::to_value(&from.profile).unwrap(),
        json!({
            "name": "guest", "bio": bio,
            "avatar": format!("blake3:{}", "ab".repeat(32)), "accent": 23,
        })
    );
    assert!(setup
        .authority
        .admission()
        .invite_join_notifications(&setup.key("agnes"), setup.now())
        .await
        .unwrap()
        .is_empty());
}

#[tokio::test]
async fn signed_unknown_sibling_requests_access_and_stale_proof_is_refused() {
    let setup = Setup::new().await;
    let nancy = &setup.people["nancy"].0;
    let mut host = setup.peer_options("nancy", nancy.clone());
    let host_devices = device_options(nancy.key(), &[create_genesis(nancy).unwrap()]).await;
    host.devices = Some(host_devices.clone());
    setup.authority.bind(&mut host);
    let host = PeerCore::open(host).unwrap();
    let app = Resource::app("other");
    setup
        .authority
        .admission()
        .set_policy(
            &app,
            &ResourcePolicy {
                knock: ResourceKnockPolicy::Anyone,
                ..ResourcePolicy::default()
            },
        )
        .await
        .unwrap();
    let admin = host.admin(other()).await.unwrap();
    let root = Ed25519Signer::from_seed(&[43; 32]);
    let sibling = Arc::new(Ed25519Signer::from_seed(&[44; 32]));
    let genesis = create_genesis(&root).unwrap();
    let add = create_add_key(
        root.key(),
        &root,
        NewDevice::Signer(&sibling),
        vec![genesis.id.clone()],
        setup.clock.now(),
    )
    .unwrap();
    let ops = [genesis, add.clone()];
    let mut client = setup.peer_options("guest", sibling.clone());
    client.store = Arc::new(MemorySocialStore::new(root.key().clone()).unwrap());
    client.devices = Some(device_options(root.key(), &ops).await);
    client.knock_store = Some(Arc::new(MemoryKnockStore::default()));
    share_request_profile(&mut client, vec![ProfileField::Bio]).await;
    let bio = client.identity.bio.clone().unwrap();
    let client = PeerCore::open(client).unwrap();
    let scope = KnockScope::Resource {
        resource_id: app.id.clone(),
        requested_role: Some(Role::Member),
    };
    let mut ext = Ext::new();
    ext.set(REQUEST_PROFILE_KEY, json!({"name": "unverified card"}));
    assert!(setup
        .exchange(
            setup.key("agnes"),
            "nancy",
            CoreMessage::KnockRequest {
                v: 1,
                knock_id: "wrong-carrier".into(),
                node_id: root.key().canonical_text().unwrap(),
                username: None,
                message: "may i join?".into(),
                scope: WireKnockScope::from_store(scope.clone()),
                app: Some(app.id.clone()),
                ext: Some(ext),
                authority: Some(ops.to_vec()),
            },
        )
        .await
        .is_none());
    assert!(admin.list_requests(false).await.unwrap().is_empty());
    let message = "𝄞\"\\\n".repeat(249) + "𝄞\"\\𝄞";
    assert!(client
        .access()
        .knock_for_app(&app.id, nancy.key(), scope.clone(), message.clone() + "x")
        .await
        .is_err());
    assert!(setup
        .exchange(
            sibling.key().clone(),
            "nancy",
            CoreMessage::KnockRequest {
                v: 1,
                knock_id: "oversized-intro".into(),
                node_id: root.key().canonical_text().unwrap(),
                username: None,
                message: message.clone() + "x",
                scope: WireKnockScope::from_store(scope.clone()),
                app: Some(app.id.clone()),
                ext: None,
                authority: Some(ops.to_vec()),
            },
        )
        .await
        .is_none());
    let sent = client
        .access()
        .knock_for_app(&app.id, nancy.key(), scope, message.clone())
        .await
        .unwrap();
    let pending = admin.list_requests(false).await.unwrap();
    assert_eq!(pending.len(), 1);
    let request = &pending[0];
    assert_eq!(request.name, "");
    assert_eq!(request.message, message);
    // a linked device signed the request for its identity; the host verified it and kept it.
    let ledger: Vec<(String, String, String)> =
        sqlx::query_as("SELECT app, op, request_id FROM admission_ledger")
            .fetch_all(&setup.pool)
            .await
            .unwrap();
    assert_eq!(
        ledger,
        vec![(app.id.clone(), "knock".to_owned(), sent.to_string())]
    );
    let expected = json!({"name": "", "bio": bio, "avatar": null, "accent": null});
    assert_eq!(serde_json::to_value(&request.profile).unwrap(), expected);
    let trust = request.trust.as_ref().unwrap();
    assert_eq!(&trust.requester_identity, root.key());
    assert!(trust.new_identity && !trust.friend);
    assert_eq!(
        setup
            .authority
            .admission()
            .standing(&app, root.key())
            .await
            .unwrap(),
        None
    );
    admin
        .decide_request(
            &request.id,
            AdminRequestDecision::Accept {
                role: Role::Member,
                expires_at: None,
            },
            None,
        )
        .await
        .unwrap();

    let grant = setup
        .authority
        .admission()
        .standing(&app, root.key())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(grant.role, Role::Member);
    assert_eq!(
        setup
            .authority
            .admission()
            .standing(&app, sibling.key())
            .await
            .unwrap(),
        Some(grant)
    );
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let joined = client.joined_apps().await.unwrap();
            if let Some(joined) = joined.first() {
                assert_eq!((&joined.authority, &joined.app), (nancy.key(), &app.id));
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    let sent = sent.to_string();
    let notice = client
        .inbox()
        .list(InboxListOptions::default())
        .await
        .unwrap()
        .items
        .into_iter()
        .find(|item| item.kind == "knock-outcome" && item.target.id == sent)
        .expect("exact app request gets an outcome in the requester's inbox");
    assert_eq!(notice.state, InboxEntryState::Unread);
    assert_eq!(&notice.from.unwrap().id, nancy.key());
    assert_eq!(notice.summary.key, "inbox-notification-access-outcome");
    assert!(client.snapshot().await.unwrap().social.edges.is_empty());
    assert!(host.snapshot().await.unwrap().social.edges.is_empty());
    let available = admin
        .generate_invites(options(Role::Member), None)
        .await
        .unwrap()
        .remove(0);
    let removed = create_remove_key(
        root.key(),
        &root,
        sibling.key(),
        vec![add.id],
        setup.clock.now(),
    )
    .unwrap();
    let stored = host_devices
        .ops
        .add(root.key(), &[removed], &host_devices.limits)
        .await
        .unwrap();
    assert_eq!(stored.accepted.len(), 1);
    let reply = setup
        .ask_device(
            sibling.key().clone(),
            "nancy",
            InviteOp::Redeem,
            &app.id,
            &available,
            Some(ops.into()),
        )
        .await;
    let reply: serde_json::Value = serde_json::from_slice(&reply).unwrap();
    assert_eq!(reply["status"], "unavailable");
    let bridge = crate::peer::PeerBridge::new(host);
    let snapshot = bridge.snapshot().await.unwrap();
    assert_eq!(snapshot["access"]["knocksIn"][0]["profile"], expected);
}

const UNAVAILABLE: (AppInviteStatus, Option<Role>, bool) =
    (AppInviteStatus::Unavailable, None, false);

#[derive(Clone, Default)]
struct CapturedLogs(Arc<std::sync::Mutex<Vec<u8>>>);

impl std::io::Write for CapturedLogs {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

#[derive(Deserialize)]
struct ClientScenario {
    name: String,
    state: String,
    steps: Vec<ClientStep>,
}

#[derive(Deserialize)]
struct ClientStep {
    op: String,
    status: String,
    uses: i64,
    receipts: i64,
}

#[tokio::test]
async fn invite_client_shared_scenarios() {
    use crate::peer::{InviteInput, PeerBridge};
    let logs = CapturedLogs::default();
    let writer = logs.clone();
    let _logging = tracing::subscriber::set_default(
        tracing_subscriber::fmt()
            .with_ansi(false)
            .with_max_level(tracing::Level::TRACE)
            .with_writer(move || writer.clone())
            .finish(),
    );
    let scenarios: Vec<ClientScenario> =
        serde_json::from_str(include_str!("../../../fixtures/invites/client.json")).unwrap();
    for scenario in scenarios {
        let setup = Setup::new().await;
        let code = setup.generate(options(Role::Viewer)).await;
        match scenario.state.as_str() {
            "used_up" => {
                sqlx::query("UPDATE invite_codez SET use_count = 1 WHERE code = ?")
                    .bind(&code)
                    .execute(&setup.pool)
                    .await
                    .unwrap();
            }
            "expired" => {
                sqlx::query("UPDATE invite_codez SET link_expires_at = ? WHERE code = ?")
                    .bind(setup.now() - 1)
                    .bind(&code)
                    .execute(&setup.pool)
                    .await
                    .unwrap();
            }
            "revoked" => {
                setup
                    .host()
                    .admin(wall())
                    .await
                    .unwrap()
                    .revoke_invite(&code, None)
                    .await
                    .unwrap();
            }
            "wrong_resource" => {
                sqlx::query("UPDATE invite_codez SET resource = 'app:other' WHERE code = ?")
                    .bind(&code)
                    .execute(&setup.pool)
                    .await
                    .unwrap();
            }
            "not_for_you" => {
                sqlx::query("UPDATE invite_codez SET recipient = ? WHERE code = ?")
                    .bind(setup.key("zelda").canonical_text().unwrap())
                    .bind(&code)
                    .execute(&setup.pool)
                    .await
                    .unwrap();
            }
            "unreachable" => setup.net.set_online(&setup.key("agnes"), false),
            _ => {}
        }
        let client = setup.peer(if scenario.state == "blocked" {
            "blocky"
        } else {
            "fritzi"
        });
        let bridge = PeerBridge::new(client);
        for step in scenario.steps {
            let input = InviteInput::new(setup.key("agnes"), "wall".into(), code.clone());
            assert!(!format!("{input:?}").contains(&code));
            let reply = bridge
                .handle(json!({
                    "method": format!("invites_{}", step.op), "params": input,
                }))
                .await;
            assert_eq!(reply["ok"], true, "{}: {reply}", scenario.name);
            assert_eq!(reply["value"]["status"], step.status, "{}", scenario.name);
            if matches!(step.status.as_str(), "available" | "joined") {
                assert_eq!(reply["value"]["role"], "viewer");
            }
            assert!(!reply.to_string().contains(&code));
            let uses: i64 = sqlx::query_scalar("SELECT use_count FROM invite_codez WHERE code = ?")
                .bind(&code)
                .fetch_one(&setup.pool)
                .await
                .unwrap();
            let receipts: i64 =
                sqlx::query_scalar("SELECT COUNT(*) FROM invite_join_notificationz")
                    .fetch_one(&setup.pool)
                    .await
                    .unwrap();
            assert_eq!(
                (uses, receipts),
                (step.uses, step.receipts),
                "{}",
                scenario.name
            );
            if step.status == "joined" {
                let apps = bridge.handle(json!({"method": "listApps"})).await;
                assert_eq!(apps["value"]["value"][0]["id"], "wall", "{apps}");
                let inbox = setup.host().inbox().list(Default::default()).await.unwrap();
                let joins: Vec<_> = inbox
                    .items
                    .iter()
                    .filter(|row| row.kind == "admin-event")
                    .collect();
                assert_eq!(joins.len(), 1);
                assert_eq!(joins[0].summary.values["name"], "fritzi");
                assert_eq!(joins[0].summary.values["role"], "viewer");
                assert!(joins[0].from.as_ref().unwrap().profile.is_none());
                assert!(!serde_json::to_string(&joins).unwrap().contains(&code));
                let id = joins[0].id.clone();
                setup
                    .host()
                    .inbox()
                    .set_state(&id, crate::peer::InboxEntryState::Read)
                    .await
                    .unwrap();
                assert_eq!(
                    setup
                        .host()
                        .inbox()
                        .list(Default::default())
                        .await
                        .unwrap()
                        .items
                        .iter()
                        .find(|row| row.id == id)
                        .unwrap()
                        .state,
                    crate::peer::InboxEntryState::Read
                );
            }
            assert_eq!(
                bridge.handle(json!({"method": "outboxList"})).await["value"]["items"],
                json!([])
            );
            assert!(!String::from_utf8(logs.0.lock().unwrap().clone())
                .unwrap()
                .contains(&code));
        }
    }
}

#[tokio::test]
async fn invite_notification_is_atomic_private_and_admin_scoped() {
    use crate::peer::InviteInput;
    let setup = Setup::new().await;
    let code = setup.generate(options(Role::Viewer)).await;
    let client = setup.peer("fritzi");
    let input = || InviteInput::new(setup.key("agnes"), "wall".into(), code.clone());
    sqlx::query(
        "CREATE TRIGGER reject_invite_grant BEFORE INSERT ON role_grantz
        BEGIN SELECT RAISE(ABORT, 'fixture rejected grant'); END",
    )
    .execute(&setup.pool)
    .await
    .unwrap();
    assert!(setup
        .authority
        .admission()
        .redeem_invite(
            &Resource::app("wall"),
            &code,
            &setup.key("fritzi"),
            setup.now(),
        )
        .await
        .is_err());
    assert_eq!(setup.row(&code).await.use_count, 0);
    let receipts: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM invite_join_notificationz")
        .fetch_one(&setup.pool)
        .await
        .unwrap();
    assert_eq!(receipts, 0);
    sqlx::query("DROP TRIGGER reject_invite_grant")
        .execute(&setup.pool)
        .await
        .unwrap();
    sqlx::query(
        "CREATE TRIGGER reject_invite_notification BEFORE INSERT ON invite_join_notificationz
        BEGIN SELECT RAISE(ABORT, 'fixture rejected notification'); END",
    )
    .execute(&setup.pool)
    .await
    .unwrap();
    assert!(setup
        .authority
        .admission()
        .redeem_invite(
            &Resource::app("wall"),
            &code,
            &setup.key("fritzi"),
            setup.now(),
        )
        .await
        .is_err());
    assert_eq!(setup.row(&code).await.use_count, 0);
    assert!(setup.standing("fritzi").await.is_none());
    sqlx::query("DROP TRIGGER reject_invite_notification")
        .execute(&setup.pool)
        .await
        .unwrap();
    client.invites().redeem(input()).await.unwrap();
    client.invites().redeem(input()).await.unwrap();
    let host = setup.authority.admission();
    assert!(host
        .invite_join_notifications(&setup.key("nancy"), setup.now())
        .await
        .unwrap()
        .is_empty());
    assert!(host
        .invite_join_notifications(&setup.key("fritzi"), setup.now())
        .await
        .unwrap()
        .is_empty());
    let persisted: String = sqlx::query_scalar(
        "SELECT id || app || redeemer || role || created_at || recipients FROM invite_join_notificationz",
    ).fetch_one(&setup.pool).await.unwrap();
    assert!(!persisted.contains(&code));
    assert_eq!(
        host.invite_join_notifications(&setup.key("agnes"), setup.now())
            .await
            .unwrap()
            .len(),
        1
    );
    assert!(host
        .invite_join_notifications(&setup.key("agnes"), setup.now() + 30 * 86_400)
        .await
        .unwrap()
        .is_empty());
    sqlx::query(
        "UPDATE role_grantz SET removed_at = ? WHERE subject_id = ? AND resource_id = 'wall'",
    )
    .bind(setup.now())
    .bind(setup.people["agnes"].1.to_string())
    .execute(&setup.pool)
    .await
    .unwrap();
    assert!(host
        .invite_join_notifications(&setup.key("agnes"), setup.now())
        .await
        .unwrap()
        .is_empty());
}

#[tokio::test]
async fn invite_notifications_snapshot_admins_and_bound_retention() {
    let setup = Setup::new().await;
    let grants = SqliteGrantStore::new(setup.pool.clone());
    grants
        .grant(RoleGrant {
            subject: Subject::Identity {
                identity_id: setup.people["nancy"].1,
            },
            resource: Resource::app("wall"),
            role: Role::Admin,
            granted_by: "fixture".into(),
            granted_at: 1,
            expires_at: None,
            removed_at: None,
        })
        .await
        .unwrap();
    sqlx::query(
        "WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 1005)
        INSERT INTO invite_join_notificationz (id, app, redeemer, role, created_at, recipients)
        SELECT 'seed-' || n, 'wall', ?1, 'viewer', ?2, '[]' FROM seq",
    )
    .bind(setup.key("zelda").canonical_text().unwrap())
    .bind(setup.now() - 1)
    .execute(&setup.pool)
    .await
    .unwrap();
    let code = setup.generate(options(Role::Viewer)).await;
    setup.ask("fritzi", InviteOp::Redeem, "wall", &code).await;
    let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM invite_join_notificationz")
        .fetch_one(&setup.pool)
        .await
        .unwrap();
    assert_eq!(count, 1000);
    let host = setup.authority.admission();
    assert_eq!(
        host.invite_join_notifications(&setup.key("nancy"), setup.now())
            .await
            .unwrap()
            .len(),
        1
    );
    grants
        .grant(RoleGrant {
            subject: Subject::Identity {
                identity_id: setup.people["sluggo"].1,
            },
            resource: Resource::app("wall"),
            role: Role::Admin,
            granted_by: "fixture".into(),
            granted_at: 1,
            expires_at: None,
            removed_at: None,
        })
        .await
        .unwrap();
    assert!(host
        .invite_join_notifications(&setup.key("sluggo"), setup.now())
        .await
        .unwrap()
        .is_empty());
    setup.clock.advance(31 * 86_400_000).unwrap();
    let code = setup.generate(options(Role::Viewer)).await;
    setup.ask("zelda", InviteOp::Redeem, "wall", &code).await;
    let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM invite_join_notificationz")
        .fetch_one(&setup.pool)
        .await
        .unwrap();
    assert_eq!(count, 1, "old receipts are pruned on redemption");
}

#[tokio::test]
async fn invite_unavailable_reply_bytes_preserve_the_privacy_boundary() {
    let setup = Setup::new().await;
    let code = setup.generate(options(Role::Viewer)).await;
    let mut replies = Vec::new();
    for op in [InviteOp::Inspect, InviteOp::Redeem] {
        replies.push(setup.ask_bytes("blocky", op, "wall", &code).await);
        sqlx::query("UPDATE invite_codez SET recipient = ? WHERE code = ?")
            .bind(setup.key("zelda").canonical_text().unwrap())
            .bind(&code)
            .execute(&setup.pool)
            .await
            .unwrap();
        replies.push(setup.ask_bytes("fritzi", op, "wall", &code).await);
        sqlx::query(
            "UPDATE invite_codez SET recipient = NULL, resource = 'app:other' WHERE code = ?",
        )
        .bind(&code)
        .execute(&setup.pool)
        .await
        .unwrap();
        replies.push(setup.ask_bytes("fritzi", op, "wall", &code).await);
        sqlx::query("UPDATE invite_codez SET resource = 'app:wall' WHERE code = ?")
            .bind(&code)
            .execute(&setup.pool)
            .await
            .unwrap();
    }
    assert!(replies.windows(2).all(|pair| pair[0] == pair[1]));
}

#[tokio::test]
async fn admin_generates_lists_revokes_and_changes_app_invites() {
    let setup = Setup::new().await;
    let admin = setup.host().admin(wall()).await.unwrap();
    let code = setup
        .generate(AdminInviteOptions {
            uses: Some(3),
            expires_hours: Some(2),
            ..options(Role::Viewer)
        })
        .await;
    assert!((16..=128).contains(&code.len()));
    assert!(code
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'));
    let listed = admin.list_invites(false).await.unwrap();
    let invite = listed.iter().find(|invite| invite.code == code).unwrap();
    assert_eq!(
        serde_json::to_value(invite).unwrap(),
        json!({
            "code": code, "role": "viewer", "active": true,
            "expiresAt": (setup.now() + 7200) * 1000, "uses": 0, "maxUses": 3,
            "resource": "wall", "status": "available",
        })
    );
    assert_eq!(admin.share_invite_text(&code).await.unwrap(), code);

    admin
        .change_invite_role(&code, Role::Member, None)
        .await
        .unwrap();
    assert_eq!(setup.row(&code).await.grants_role, Role::Member);

    let bound = setup
        .generate(AdminInviteOptions {
            recipient: Some(setup.key("fritzi").canonical_text().unwrap()),
            ..options(Role::Member)
        })
        .await;
    let row = setup.row(&bound).await;
    assert_eq!((row.max_uses, row.recipient.is_some()), (1, true));

    admin.revoke_invite(&code, None).await.unwrap();
    let listed = admin.list_invites(false).await.unwrap();
    let revoked = listed.iter().find(|invite| invite.code == code).unwrap();
    assert_eq!(
        (revoked.status, revoked.active),
        (Some(AppInviteStatus::Revoked), false)
    );
    assert!(admin
        .list_invites(true)
        .await
        .unwrap()
        .iter()
        .all(|invite| invite.code != code));

    // a used invite keeps its role.
    let used = setup.generate(options(Role::Viewer)).await;
    setup.ask("fritzi", InviteOp::Redeem, "wall", &used).await;
    assert!(admin
        .change_invite_role(&used, Role::Member, None)
        .await
        .is_err());
    assert_eq!(setup.row(&used).await.grants_role, Role::Viewer);
}

#[tokio::test]
async fn no_path_issues_admin_or_blocked() {
    let setup = Setup::new().await;
    let admin = setup.host().admin(wall()).await.unwrap();
    for role in [Role::Admin, Role::Root, Role::Blocked] {
        assert!(matches!(
            admin.generate_invites(options(role), None).await,
            Err(AdminError::InvalidRole)
        ));
    }
    let code = setup.generate(options(Role::Viewer)).await;
    for role in [Role::Admin, Role::Root, Role::Blocked] {
        assert!(matches!(
            admin.change_invite_role(&code, role, None).await,
            Err(AdminError::InvalidRole)
        ));
    }
    let store = SqliteInviteStore::new(setup.pool.clone());
    for role in [Role::Admin, Role::Blocked] {
        let invite = NewResourceInvite {
            grants_role: role,
            expires_hours: None,
            max_uses: 1,
            recipient: None,
        };
        assert!(store
            .create_for_resource_as(
                setup.people["agnes"].1,
                &Resource::app("wall"),
                &invite,
                &["a-direct-store-code-1234".into()],
                setup.now(),
            )
            .await
            .is_err());
        assert!(store
            .update_role_for_resource_as(
                setup.people["agnes"].1,
                &Resource::app("wall"),
                &code,
                role,
                setup.now(),
            )
            .await
            .is_err());
    }
    // a row written around the store still never grants admin.
    sqlx::query("UPDATE invite_codez SET grants_role = 'admin' WHERE code = ?1")
        .bind(&code)
        .execute(&setup.pool)
        .await
        .unwrap();
    assert_eq!(
        setup.ask("fritzi", InviteOp::Redeem, "wall", &code).await,
        UNAVAILABLE
    );
    assert_eq!(setup.standing("fritzi").await, None);
    assert_eq!(setup.row(&code).await.use_count, 0);
    // word codes are hub only.
    assert!(matches!(
        admin
            .generate_invites(
                AdminInviteOptions {
                    word_count: Some(3),
                    ..options(Role::Viewer)
                },
                None
            )
            .await,
        Err(AdminError::InvalidOptions)
    ));
}

#[tokio::test]
async fn admins_manage_only_their_own_resource() {
    let setup = Setup::new().await;
    let code = setup.generate(options(Role::Viewer)).await;
    let nancy = setup.peer("nancy");
    let theirs = nancy.admin(wall()).await;
    if let Ok(theirs) = theirs {
        assert!(matches!(
            theirs.generate_invites(options(Role::Viewer), None).await,
            Err(AdminError::NotAdmin)
        ));
        assert!(theirs.revoke_invite(&code, None).await.is_err());
    }
    let own = nancy.admin(other()).await.unwrap();
    assert!(matches!(
        own.revoke_invite(&code, None).await,
        Err(AdminError::NotFound)
    ));
    assert!(own
        .change_invite_role(&code, Role::Member, None)
        .await
        .is_err());
    assert!(own
        .list_invites(false)
        .await
        .unwrap()
        .iter()
        .all(|invite| invite.code != code));
    let store = SqliteInviteStore::new(setup.pool.clone());
    assert!(matches!(
        store
            .deactivate_for_resource_as(
                setup.people["nancy"].1,
                &Resource::app("wall"),
                &code,
                setup.now(),
            )
            .await,
        Err(InviteManagementError::NotAuthorized)
    ));
    assert!(setup.row(&code).await.is_active);

    let sluggo = setup.peer("sluggo");
    if let Ok(member) = sluggo.admin(wall()).await {
        assert!(matches!(
            member.generate_invites(options(Role::Viewer), None).await,
            Err(AdminError::NotAdmin)
        ));
        assert!(member.list_invites(false).await.is_err());
    }
    assert!(store
        .create_for_resource_as(
            setup.people["sluggo"].1,
            &Resource::app("wall"),
            &NewResourceInvite {
                grants_role: Role::Viewer,
                expires_hours: None,
                max_uses: 1,
                recipient: None,
            },
            &["a-member-made-code-1234".into()],
            setup.now(),
        )
        .await
        .is_err());
}

#[tokio::test]
async fn inspect_reads_without_changing_anything_and_reports_status() {
    let setup = Setup::new().await;
    let code = setup
        .generate(AdminInviteOptions {
            expires_hours: Some(1),
            ..options(Role::Member)
        })
        .await;
    let before = setup.row(&code).await;
    for _ in 0..2 {
        assert_eq!(
            setup.ask("fritzi", InviteOp::Inspect, "wall", &code).await,
            (AppInviteStatus::Available, Some(Role::Member), false)
        );
    }
    assert_eq!(setup.row(&code).await, before);
    assert_eq!(setup.standing("fritzi").await, None);

    // wrong resource, unknown code: one plain answer.
    assert_eq!(
        setup.ask("fritzi", InviteOp::Inspect, "other", &code).await,
        UNAVAILABLE
    );
    assert_eq!(
        setup
            .ask("zelda", InviteOp::Inspect, "wall", "no-such-code-0000000")
            .await,
        UNAVAILABLE
    );
    assert_eq!(
        setup.ask("zelda", InviteOp::Redeem, "other", &code).await,
        UNAVAILABLE
    );
    assert_eq!(setup.row(&code).await, before);

    let used = setup.generate(options(Role::Viewer)).await;
    setup.ask("fritzi", InviteOp::Redeem, "wall", &used).await;
    assert_eq!(
        setup.ask("zelda", InviteOp::Inspect, "wall", &used).await.0,
        AppInviteStatus::UsedUp
    );
    let revoked = setup.generate(options(Role::Viewer)).await;
    setup
        .host()
        .admin(wall())
        .await
        .unwrap()
        .revoke_invite(&revoked, None)
        .await
        .unwrap();
    assert_eq!(
        setup
            .ask("zelda", InviteOp::Inspect, "wall", &revoked)
            .await
            .0,
        AppInviteStatus::Revoked
    );
    setup.clock.advance(2 * 3_600_000).unwrap();
    assert_eq!(
        setup.ask("zelda", InviteOp::Inspect, "wall", &code).await.0,
        AppInviteStatus::Expired
    );
    assert_eq!(
        setup.ask("zelda", InviteOp::Redeem, "wall", &code).await.0,
        AppInviteStatus::Expired
    );
    assert_eq!(setup.row(&code).await.use_count, 0);
    assert_eq!(setup.standing("zelda").await, None);
    let admin = setup.host().admin(wall()).await.unwrap();
    let rows = admin.list_invites(false).await.unwrap();
    for (code, status) in [
        (&code, AppInviteStatus::Expired),
        (&used, AppInviteStatus::UsedUp),
        (&revoked, AppInviteStatus::Revoked),
    ] {
        let row = rows.iter().find(|row| row.code == *code).unwrap();
        assert_eq!((row.status, row.active), (Some(status), false));
        assert!(matches!(
            admin.invite_payload(code).await,
            Err(AdminError::NotFound)
        ));
    }
}

#[tokio::test]
async fn hub_and_app_invites_stay_apart() {
    let setup = Setup::new().await;
    let app_code = setup.generate(options(Role::Viewer)).await;
    let store = SqliteInviteStore::new(setup.pool.clone());
    let hub_code = "hubcode-hubcode-hubcode";
    store
        .create_invite(InviteCode {
            id: Uuid::new_v4(),
            code: hub_code.into(),
            code_type: InviteCodeType::Invite,
            grants_role: Role::Viewer,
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
    assert!(store
        .list_all()
        .await
        .unwrap()
        .iter()
        .all(|row| row.code != app_code));
    assert!(store
        .list_active()
        .await
        .unwrap()
        .iter()
        .all(|row| row.code != app_code));
    assert_eq!(store.find_by_code(&app_code).await.unwrap(), None);
    assert!(matches!(
        store
            .register_with_invite(&app_code, "newcomer", setup.now())
            .await,
        Err(InviteManagementError::InviteNotFound)
    ));
    assert_eq!(setup.row(&app_code).await.use_count, 0);

    assert_eq!(
        setup
            .ask("fritzi", InviteOp::Redeem, "wall", hub_code)
            .await,
        UNAVAILABLE
    );
    let hub_row = store.find_by_code(hub_code).await.unwrap().unwrap();
    assert_eq!((hub_row.use_count, hub_row.is_active), (0, true));
    assert_eq!(setup.standing("fritzi").await, None);
}

#[tokio::test]
async fn redeem_admits_once_and_honors_binding_and_standing() {
    let setup = Setup::new().await;
    let bound = setup
        .generate(AdminInviteOptions {
            recipient: Some(setup.key("fritzi").canonical_text().unwrap()),
            ..options(Role::Member)
        })
        .await;
    assert_eq!(
        setup.ask("zelda", InviteOp::Inspect, "wall", &bound).await,
        UNAVAILABLE
    );
    assert_eq!(
        setup.ask("zelda", InviteOp::Redeem, "wall", &bound).await,
        UNAVAILABLE
    );
    assert_eq!(setup.row(&bound).await.use_count, 0);
    assert_eq!(
        setup.ask("fritzi", InviteOp::Inspect, "wall", &bound).await,
        (AppInviteStatus::Available, Some(Role::Member), true)
    );
    assert_eq!(
        setup.ask("fritzi", InviteOp::Redeem, "wall", &bound).await,
        (AppInviteStatus::Joined, Some(Role::Member), true)
    );
    let grant = setup.standing("fritzi").await.unwrap();
    assert_eq!(grant.role, Role::Member);
    assert!(grant.granted_by.starts_with("invite:"));
    // a lost response retried: same answer, nothing more consumed.
    assert_eq!(
        setup.ask("fritzi", InviteOp::Redeem, "wall", &bound).await,
        (AppInviteStatus::Joined, Some(Role::Member), true)
    );
    assert_eq!(setup.row(&bound).await.use_count, 1);

    let open = setup
        .generate(AdminInviteOptions {
            uses: Some(3),
            ..options(Role::Viewer)
        })
        .await;
    for name in ["blocky", "remy"] {
        assert_eq!(
            setup.ask(name, InviteOp::Redeem, "wall", &open).await,
            UNAVAILABLE
        );
    }
    assert_eq!(setup.standing("blocky").await.unwrap().role, Role::Blocked);
    assert!(setup.standing("remy").await.unwrap().removed_at.is_some());
    // already admitted higher: no use, no lowered role.
    for name in ["sluggo", "fritzi"] {
        assert_eq!(
            setup.ask(name, InviteOp::Redeem, "wall", &open).await,
            (AppInviteStatus::Joined, Some(Role::Member), false)
        );
        assert_eq!(setup.standing(name).await.unwrap().role, Role::Member);
    }
    assert_eq!(setup.row(&open).await.use_count, 0);
    assert_eq!(
        setup.ask("zelda", InviteOp::Redeem, "wall", &open).await,
        (AppInviteStatus::Joined, Some(Role::Viewer), false)
    );
    assert_eq!(
        setup.ask("zelda", InviteOp::Redeem, "wall", &open).await,
        (AppInviteStatus::Joined, Some(Role::Viewer), false)
    );
    let row = setup.row(&open).await;
    assert_eq!((row.use_count, row.used_by), (1, None));
}

#[tokio::test]
async fn one_use_invite_admits_exactly_one_of_two_parallel_redeems() {
    let setup = Setup::new().await;
    let code = setup.generate(options(Role::Viewer)).await;
    let host = setup.authority.admission();
    let wall = Resource::app("wall");
    let (fritzi, zelda) = (setup.key("fritzi"), setup.key("zelda"));
    let now = setup.now();
    let (a, b) = tokio::join!(
        host.redeem_invite(&wall, &code, &fritzi, now),
        host.redeem_invite(&wall, &code, &zelda, now),
    );
    let joined = [&a, &b]
        .iter()
        .filter(|answer| {
            answer
                .as_ref()
                .is_ok_and(|answer| answer.status == AppInviteStatus::Joined)
        })
        .count();
    assert_eq!(joined, 1, "{a:?} {b:?}");
    let grants = [
        setup.standing("fritzi").await,
        setup.standing("zelda").await,
    ];
    assert_eq!(grants.iter().flatten().count(), 1);
    assert_eq!(setup.row(&code).await.use_count, 1);
}

#[tokio::test]
async fn a_signed_redeem_keeps_one_outcome_per_request() {
    let setup = Setup::new().await;
    let code = setup.generate(options(Role::Viewer)).await;
    let host = setup.authority.admission();
    let wall = Resource::app("wall");
    let fritzi = setup.key("fritzi");
    let now = setup.now();
    let claim = |id: &str, fingerprint: &str, deadline_ms: i64| crate::acl::AdmissionClaim {
        app: "wall".into(),
        applicant: fritzi.clone(),
        op: "redeem",
        request_id: id.into(),
        fingerprint: fingerprint.into(),
        full: true,
        deadline_ms,
    };
    let live = (now + 60) * 1000;
    let redeem = |claim: crate::acl::AdmissionClaim, code: String| {
        let (host, wall, fritzi) = (&host, &wall, &fritzi);
        async move {
            host.redeem_invite_once(wall, &code, fritzi, None, None, &claim, now)
                .await
                .unwrap()
                .status
        }
    };
    // a refusal is not kept: the same request is decided afresh once the code is right.
    assert_eq!(
        redeem(claim("r1", "a", live), "wrong".into()).await,
        AppInviteStatus::Unavailable
    );
    assert_eq!(
        redeem(claim("r1", "a", live), code.clone()).await,
        AppInviteStatus::Joined
    );
    // a resend of the same request reuses the outcome, even after the deadline.
    assert_eq!(
        redeem(claim("r1", "a", now * 1000), code.clone()).await,
        AppInviteStatus::Joined
    );
    // a changed request under a known id, or a new one past its deadline, is refused.
    assert_eq!(
        redeem(claim("r1", "b", live), code.clone()).await,
        AppInviteStatus::Unavailable
    );
    assert_eq!(
        redeem(claim("r2", "c", now * 1000), code.clone()).await,
        AppInviteStatus::Unavailable
    );
    assert_eq!(setup.row(&code).await.use_count, 1);
    // a saved join is handed back only while the applicant still holds it.
    let subject = setup.standing("fritzi").await.unwrap().subject;
    SqliteGrantStore::new(setup.pool.clone())
        .revoke(subject, wall.clone())
        .await
        .unwrap();
    assert_eq!(
        redeem(claim("r1", "a", live), code.clone()).await,
        AppInviteStatus::Unavailable
    );
}

#[tokio::test]
async fn a_failed_grant_write_consumes_nothing() {
    let setup = Setup::new().await;
    let code = setup.generate(options(Role::Viewer)).await;
    sqlx::query(
        "CREATE TRIGGER refuse_grants BEFORE INSERT ON role_grantz
         BEGIN SELECT RAISE(ABORT, 'refused'); END",
    )
    .execute(&setup.pool)
    .await
    .unwrap();
    let before = setup.row(&code).await;
    assert!(setup
        .authority
        .admission()
        .redeem_invite(
            &Resource::app("wall"),
            &code,
            &setup.key("fritzi"),
            setup.now()
        )
        .await
        .is_err());
    assert_eq!(setup.row(&code).await, before);
    assert_eq!(setup.standing("fritzi").await, None);
}

#[tokio::test]
async fn redeem_resolves_the_callers_pending_knock() {
    let setup = Setup::new().await;
    let knocks = SqliteKnockStore::new(setup.pool.clone());
    let fritzi = setup.key("fritzi").canonical_text().unwrap();
    let id = Uuid::new_v4();
    knocks
        .create_knock_with_id(
            id,
            &fritzi,
            KnockDirection::Inbound,
            KnockScope::Resource {
                resource_id: "wall".into(),
                requested_role: Some(Role::Viewer),
            },
            "let me in".into(),
            setup.now(),
            0,
            Some(json!({"app": "wall", "identity": fritzi, "username": "fritzi"})),
        )
        .await
        .unwrap();
    let code = setup.generate(options(Role::Viewer)).await;
    assert_eq!(
        setup.ask("fritzi", InviteOp::Redeem, "wall", &code).await.0,
        AppInviteStatus::Joined
    );
    assert_eq!(
        knocks.get_knock(id).await.unwrap().unwrap().status,
        KnockStatus::Accepted
    );
}

#[tokio::test]
async fn repeated_bad_codes_exhaust_the_callers_budget() {
    let setup = Setup::new().await;
    let code = setup.generate(options(Role::Viewer)).await;
    // five failed answers per caller per minute (access/invites.rs).
    for index in 0..5 {
        let guess = format!("wrong-guess-{index:08}");
        assert_eq!(
            setup.ask("fritzi", InviteOp::Inspect, "wall", &guess).await,
            UNAVAILABLE
        );
    }
    assert_eq!(
        setup.ask("fritzi", InviteOp::Redeem, "wall", &code).await,
        UNAVAILABLE
    );
    assert_eq!(setup.row(&code).await.use_count, 0);
    assert_eq!(setup.standing("fritzi").await, None);
    // another caller is unaffected, and the window passes.
    assert_eq!(
        setup.ask("zelda", InviteOp::Inspect, "wall", &code).await.0,
        AppInviteStatus::Available
    );
    setup.clock.advance(61_000).unwrap();
    assert_eq!(
        setup.ask("fritzi", InviteOp::Redeem, "wall", &code).await.0,
        AppInviteStatus::Joined
    );
}

#[cfg(feature = "seal")]
#[tokio::test]
async fn an_invite_carries_the_current_sealing_evidence() {
    use crate::relay::admission::{offer::Offer, Relay, Scope};

    let setup = Setup::new().await;
    let code = setup.generate(options(Role::Viewer)).await;
    let admin = setup.host().admin(wall()).await.unwrap();
    let payload = || async {
        let AdminInvitePayload::Invite {
            admission, inviter, ..
        } = admin.invite_payload(&code).await.unwrap();
        (admission, inviter.key)
    };
    assert_eq!(payload().await.0, None);
    let relay = Relay {
        app: "nancy-relay".into(),
        key: setup.key("nancy"),
    };
    let now = u64::try_from(setup.clock.now().get()).unwrap();
    let access = setup.host().access();
    for generation in [1, 2] {
        access
            .rotate_admission("wall", relay.clone(), now + 86_400_000)
            .await
            .unwrap();
        let (admission, authority) = payload().await;
        let scope = Scope {
            endpoint: authority,
            app: "wall".into(),
        };
        let offer = Offer::decode(&admission.unwrap(), &scope, now).unwrap();
        assert_eq!(offer.recipient.generation, generation);
        assert!(offer.delegation.relay == relay);
    }
    // only the current generation can still open anything.
    let keys: Vec<(i64, i64, bool)> = sqlx::query_as(
        "SELECT generation, length(private_key), retired_at_ms IS NULL
         FROM admission_host_keys ORDER BY generation",
    )
    .fetch_all(&setup.pool)
    .await
    .unwrap();
    assert_eq!(keys.len(), 2);
    assert_eq!((keys[0].0, keys[0].1, keys[0].2), (1, 0, false));
    assert!(keys[1].1 > 0 && keys[1].2);
}
