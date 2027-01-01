#![cfg(feature = "test-utils")]

use std::{fs, path::Path};

use haruspex::{
    peer::PeerBridge,
    testing::peer::{
        build_peer_world, cast_key, parse_scenario, CastName, ScenarioPeer, ScenarioStepper,
    },
};
use serde_json::{json, Value};

#[cfg(all(feature = "iroh", feature = "seal"))]
#[tokio::test]
async fn bridge_reports_waiting_when_the_friend_is_offline() {
    use haruspex::{
        peer::bootstrap::{BootstrapOptions, BootstrapState},
        testing::peer::{open_bootstrap_with_transport, LoopbackNetwork, ManualClock, SeqIds},
        testing::world::cast_seed,
    };
    use std::{sync::Arc, time::Duration};

    let network = LoopbackNetwork::default();
    let mut options = BootstrapOptions::new("unused-seed-data");
    options.memory = true;
    options.seed = Some(cast_seed("nancy").unwrap());
    options.clock = Some(Arc::new(ManualClock::default()));
    options.ids = Some(Arc::new(SeqIds::new("nancy")));
    let bootstrap = open_bootstrap_with_transport(
        options,
        Arc::new(network.transport_for(cast_key(CastName::Nancy).clone())),
    )
    .await
    .unwrap();
    let BootstrapState::Ready { peer } = bootstrap.state() else {
        panic!("nancy did not reach ready");
    };
    let bridge = PeerBridge::from_bootstrap(bootstrap.clone());
    let thread = bridge
        .handle(json!({"method": "chat_open", "params": {"friend": cast_key(CastName::Sluggo)}}))
        .await;
    assert_eq!(thread["ok"], true, "{thread}");
    let sent = bridge
        .handle(json!({"method": "chat_send", "params": {
            "thread": thread["value"], "text": "waiting for sluggo"
        }}))
        .await;
    assert_eq!(sent["ok"], true, "{sent}");
    tokio::time::timeout(Duration::from_secs(10), peer.idle())
        .await
        .expect("waiting chat did not settle")
        .unwrap();
    let snapshot = bridge.handle(json!({"method": "snapshot"})).await;
    assert!(
        snapshot["value"]["sealed"]
            .as_array()
            .unwrap()
            .iter()
            .any(|entry| {
                entry["peer"] == json!(cast_key(CastName::Sluggo))
                    && entry["state"] == "waiting_for_device"
            }),
        "{snapshot}"
    );
    bootstrap.shutdown().await.unwrap();
}

#[tokio::test]
async fn app_relay_registration_round_trips_over_bridge() {
    let scenario =
        parse_scenario(r#"{"name":"app-relay-bridge","cast":["nancy"],"steps":[]}"#).unwrap();
    let world = build_peer_world(&scenario).await.unwrap();
    let nancy = world.peer(CastName::Nancy).unwrap();
    let call = |method, params| nancy.bridge(json!({ "method": method, "params": params }));
    let relay = json!({"key":cast_key(CastName::Sluggo),"provides":true,"checkedAt":100});
    assert_eq!(
        call(
            "registerApp",
            json!({"app":{"id":"garden","name":"garden","relay":relay}})
        )
        .await
        .unwrap()["value"]["ok"],
        true
    );
    assert_eq!(
        call("listApps", json!({})).await.unwrap()["value"]["value"][0]["relay"],
        json!({"key":cast_key(CastName::Sluggo),"provides":false})
    );
}

#[tokio::test]
async fn leave_app_bridge_decodes_exact_route_and_preserves_failure() {
    let scenario =
        parse_scenario(r#"{"name":"leave-app-bridge","cast":["nancy","sluggo"],"steps":[]}"#)
            .unwrap();
    let world = build_peer_world(&scenario).await.unwrap();
    let nancy = world.peer(CastName::Nancy).unwrap();
    let call = |params| nancy.bridge(json!({ "method": "access_leave_app", "params": params }));
    let authority = cast_key(CastName::Sluggo);
    for invalid in [
        json!({"authority":authority}),
        json!({"authority":"not a peer key","app":"wall"}),
        json!({"app":"wall"}),
    ] {
        let response = call(invalid).await.unwrap();
        assert_eq!(response["ok"], false, "{response}");
        assert_eq!(response["error"]["code"], "bad_request", "{response}");
    }
    let response = call(json!({"authority":authority,"app":"wall"}))
        .await
        .unwrap();
    assert_eq!(response["ok"], false, "{response}");
    assert_eq!(response["error"]["code"], "refused", "{response}");
}

#[tokio::test]
async fn access_commands_expose_consent_but_no_app_principal_on_the_bridge() {
    let scenario =
        parse_scenario(r#"{"name":"access-bridge","cast":["nancy","sluggo"],"steps":[]}"#).unwrap();
    let world = build_peer_world(&scenario).await.unwrap();
    let nancy = world.peer(CastName::Nancy).unwrap();
    let call = |method, params| nancy.bridge(json!({ "method": method, "params": params }));

    let pending = call(
        "consent_request",
        json!({
            "app":"reader", "reason":"read the profile",
            "relay":cast_key(CastName::Sluggo),
            "scopes":{"read":[{"kind":"dataset","name":"profile"}],"write":[]}
        }),
    )
    .await
    .unwrap();
    let id = &pending["value"]["value"]["id"];
    assert!(id.is_string(), "{pending}");
    assert_eq!(
        call("snapshot", json!({})).await.unwrap()["value"]["access"]["consent"][0]["id"],
        *id,
    );
    let consent =
        call("snapshot", json!({})).await.unwrap()["value"]["access"]["consent"][0].clone();
    assert_eq!(consent["relay"], true);
    assert!(consent.get("relay_key").is_none());
    assert_eq!(
        call("consent_grant", json!({"id":id,"access":"read-only"}))
            .await
            .unwrap(),
        json!({"ok":true,"value":{"ok":true}}),
    );
    let access = call("snapshot", json!({})).await.unwrap()["value"]["access"].clone();
    assert_eq!(access["consent"], json!([]));
    assert_eq!(access["appGrants"][0]["app"], "reader");
    assert_eq!(
        call("readDataset", json!({"app":"reader","name":"profile"}))
            .await
            .unwrap()["error"]["code"],
        "unknown_method",
    );
    assert_eq!(
        call(
            "access_knock",
            json!({"to":cast_key(CastName::Sluggo),"scope":{"kind":"account"}})
        )
        .await
        .unwrap()["value"]["reason"],
        "unreachable",
    );
}

#[tokio::test]
async fn app_status_bridge_requires_consent_and_projects_attribution() {
    let scenario =
        parse_scenario(r#"{"name":"app-status-bridge","cast":["nancy"],"steps":[]}"#).unwrap();
    let world = build_peer_world(&scenario).await.unwrap();
    let nancy = world.peer(CastName::Nancy).unwrap();
    let call = |method, params| nancy.bridge(json!({ "method": method, "params": params }));
    let status = json!({"text":"painting","clearAt":1700000300000_i64});

    assert_eq!(
        call("app_set_status", json!({"app":"wall","status":status}))
            .await
            .unwrap()["value"]["decision"],
        "needs_prompt",
    );
    let request = call(
        "consent_request",
        json!({
            "app":"wall", "reason":"show status",
            "scopes":{"read":[],"write":[{"kind":"action","name":"status:write"}]}
        }),
    )
    .await
    .unwrap();
    let id = request["value"]["value"]["id"].as_str().unwrap();
    call("consent_grant", json!({"id":id,"access":"full"}))
        .await
        .unwrap();
    call("app_set_activity", json!({"app":"wall","enabled":true}))
        .await
        .unwrap();
    assert_eq!(
        call("app_get_activity", json!({"app":"wall"}))
            .await
            .unwrap()["value"]["value"],
        true,
    );
    assert_eq!(
        call("app_set_status", json!({"app":"wall","status":status}))
            .await
            .unwrap()["value"]["ok"],
        true,
    );
    assert_eq!(
        call("profileGet", json!({})).await.unwrap()["value"]["status"]["via"],
        "wall",
    );
    call("consent_revoke", json!({"app":"wall"})).await.unwrap();
    assert_eq!(
        call("profileGet", json!({})).await.unwrap()["value"]["status"],
        Value::Null,
    );
}

#[tokio::test]
async fn empty_access_and_app_snapshots_still_signal_bridge_support() {
    let scenario =
        parse_scenario(r#"{"name":"empty-app-access-bridge","cast":["nancy"],"steps":[]}"#)
            .unwrap();
    let world = build_peer_world(&scenario).await.unwrap();
    let nancy = world.peer(CastName::Nancy).unwrap();
    let snapshot = nancy.bridge(json!({ "method": "snapshot" })).await.unwrap();
    let value = &snapshot["value"];

    assert_eq!(
        value["access"],
        json!({"knocksIn": [], "knocksOut": [], "consent": [], "appGrants": [], "joinedApps": []}),
    );
    assert_eq!(value["registeredApps"], json!([]));
    assert_eq!(value["deviceOps"], false);
    assert_eq!(value["deviceLink"], false);
    assert!(value.get("devices").is_none());

    // the whole key set; `groupAvatars` and `devices` are absent here.
    let mut keys: Vec<_> = value
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    keys.sort_unstable();
    let mut expected = vec![
        "key",
        "deviceKey",
        "name",
        "connection",
        "edges",
        "pendingRequests",
        "outboundRequests",
        "online",
        "profile",
        "avatars",
        "friendProfileExt",
        "friendStatus",
        "versionNotices",
        "groups",
        "chat",
        "reactions",
        "sealStatus",
        "sealed",
        "limits",
        "outbox",
        "inbox",
        "shares",
        "deviceOps",
        "deviceLink",
        "wipe",
        "settings",
        "appVisibility",
        "audience",
        "reachability",
        "findings",
        "access",
        "registeredApps",
    ];
    expected.sort_unstable();
    assert_eq!(keys, expected);
    assert_eq!(value["audience"], "friends");
    assert_eq!(value["reachability"], "open");
    assert_eq!(value["edges"], json!([]));
    assert_eq!(value["online"], json!([]));
    assert_eq!(
        value["limits"].as_object().unwrap().len(),
        haruspex::social::SocialLimitName::ALL.len()
    );
}

#[tokio::test]
async fn app_bridge_commands_notify_only_on_committed_writes() {
    use haruspex::{
        identity::Ed25519Signer,
        peer::{PeerCore, PeerOptions},
        social::{MemorySocialStore, SenderProfile},
        testing::peer::{LoopbackNetwork, ManualClock, SeqIds},
    };
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };

    let network = LoopbackNetwork::default();
    let signer = Arc::new(Ed25519Signer::from_seed(&[4; 32]));
    let key = signer.key().clone();
    let mut options = PeerOptions::new(
        SenderProfile {
            name: "garden".into(),
            bio: None,
            avatar: None,
            accent: None,
        },
        Arc::new(MemorySocialStore::new(key.clone()).unwrap()),
        Arc::new(network.transport_for(key)),
        signer,
        Arc::new(ManualClock::default()),
        Arc::new(SeqIds::new("apps")),
    );
    let count = Arc::new(AtomicUsize::new(0));
    let notified = count.clone();
    options.on_change = Some(Arc::new(move || {
        notified.fetch_add(1, Ordering::Relaxed);
    }));
    let bridge = PeerBridge::new(PeerCore::open(options).unwrap());
    let register = json!({ "app": { "id": "garden", "name": "garden" } });
    let id = json!({ "id": "garden" });
    for (method, params, ok, notifications) in [
        ("registerApp", register.clone(), true, 1),
        ("registerApp", register, true, 1),
        (
            "updateApp",
            json!({ "id": "garden", "patch": { "name": "" } }),
            false,
            1,
        ),
        (
            "updateApp",
            json!({ "id": "garden", "patch": { "name": "new garden" } }),
            true,
            2,
        ),
        ("removeApp", id.clone(), true, 3),
        ("removeApp", id, true, 3),
    ] {
        assert_eq!(bridge.call(method, params).await.unwrap()["ok"], ok);
        assert_eq!(count.load(Ordering::Relaxed), notifications, "{method}");
    }
}

#[tokio::test]
async fn app_visibility_stays_local_and_filters_direct_hints() {
    let fixture: Value =
        serde_json::from_str(include_str!("../fixtures/inbox/app-visibility.json")).unwrap();
    let private = &fixture["registration"];
    let omitted = json!({ "id": private["id"], "name": private["name"] });
    let public = json!({ "id": "garden", "name": "garden", "visibility": "public" });
    let legacy = json!({ "id": "legacy", "name": "legacy" });
    let scenario =
        parse_scenario(r#"{"name":"app-visibility","cast":["nancy","sluggo","rollo"],"steps":[]}"#)
            .unwrap();
    let world = build_peer_world(&scenario).await.unwrap();
    let nancy = world.peer(CastName::Nancy).unwrap();
    let sluggo = world.peer(CastName::Sluggo).unwrap();
    let rollo = world.peer(CastName::Rollo).unwrap();
    for (peer, app) in [
        (nancy, private),
        (nancy, &omitted), // startup defaults do not change stored visibility
        (nancy, &public),
        (nancy, &legacy),
        (sluggo, &omitted),
        (sluggo, &public),
        (sluggo, &legacy),
        (rollo, &omitted),
    ] {
        assert_eq!(
            peer.bridge(json!({ "method": "registerApp", "params": { "app": app } }))
                .await
                .unwrap(),
            json!({ "ok": true, "value": { "ok": true } }),
        );
    }
    nancy.restart().await.unwrap();
    let list = nancy.bridge(json!({ "method": "listApps" })).await.unwrap();
    let mut expected = vec![public.clone(), legacy.clone(), private.clone()];
    for app in &mut expected {
        app["relayUse"] = json!("use");
    }
    assert_eq!(list["value"]["value"], json!(expected));
    let snapshot = nancy.bridge(json!({ "method": "snapshot" })).await.unwrap();
    assert_eq!(snapshot["value"]["appVisibility"], true);
    assert!(snapshot["value"]["registeredApps"].as_array().unwrap().contains(
        &json!({ "app": private["id"], "name": private["name"], "visibility": private["visibility"] }),
    ));

    for (sender, recipient) in [(nancy, CastName::Sluggo), (rollo, CastName::Nancy)] {
        let reply = sender
            .bridge(json!({ "method": "addFriend", "params": {
                "to": cast_key(recipient).canonical_text().unwrap(),
            } }))
            .await
            .unwrap();
        assert_eq!(reply["ok"], true);
    }
    world.settle().await.unwrap();
    let snapshot = sluggo
        .bridge(json!({ "method": "snapshot" }))
        .await
        .unwrap();
    assert_eq!(
        snapshot["value"]["pendingRequests"][0]["extra"]["haruspex.request_apps"],
        json!(["garden", "legacy"]),
    );
    let snapshot = nancy.bridge(json!({ "method": "snapshot" })).await.unwrap();
    assert_eq!(
        snapshot["value"]["pendingRequests"][0]["extra"]["haruspex.request_apps"],
        json!([private["id"]]),
    );
    let incoming = nancy.view().await.unwrap().requests.incoming;
    assert_eq!(incoming.len(), 1);
    assert_eq!(incoming[0].shared_apps, None);

    for visibility in [json!("unrecognized"), Value::Null] {
        let reply = nancy
            .bridge(json!({ "method": "updateApp", "params": {
                "id": private["id"], "patch": { "visibility": visibility },
            } }))
            .await
            .unwrap();
        assert_eq!(reply["error"]["code"], "bad_request");
    }
    let reply = nancy
        .bridge(json!({ "method": "updateApp", "params": {
            "id": private["id"], "patch": { "visibility": "public" },
        } }))
        .await
        .unwrap();
    assert_eq!(reply, json!({ "ok": true, "value": { "ok": true } }));
    let list = nancy.bridge(json!({ "method": "listApps" })).await.unwrap();
    assert_eq!(list["value"]["value"][2]["visibility"], "public");
}

#[tokio::test]
async fn outbox_bridge_pages_items_and_forwards_lifecycle_events() {
    use haruspex::{
        identity::Ed25519Signer,
        peer::{OutboxDelivery, OutboxItem, OutboxKind, PeerCore, PeerOptions},
        social::{MemorySocialStore, SenderProfile},
        testing::peer::{LoopbackNetwork, ManualClock, SeqIds},
    };
    use std::sync::{Arc, Mutex};

    struct Unreachable;
    #[async_trait::async_trait]
    impl OutboxKind for Unreachable {
        async fn send(&self, _: &OutboxItem) -> OutboxDelivery {
            OutboxDelivery::Retry("unreachable".into())
        }
    }

    let network = LoopbackNetwork::default();
    let signer = Arc::new(Ed25519Signer::from_seed(&[4; 32]));
    let key = signer.key().clone();
    let core = PeerCore::open(PeerOptions::new(
        SenderProfile {
            name: "garden".into(),
            bio: None,
            avatar: None,
            accent: None,
        },
        Arc::new(MemorySocialStore::new(key.clone()).unwrap()),
        Arc::new(network.transport_for(key)),
        signer,
        Arc::new(ManualClock::default()),
        Arc::new(SeqIds::new("outbox")),
    ))
    .unwrap();
    core.register_outbox_kind("note", Arc::new(Unreachable))
        .unwrap();
    let bridge = PeerBridge::new(core);
    let events = Arc::new(Mutex::new(Vec::new()));
    let received = events.clone();
    let subscription = bridge
        .subscribe_outbox(move |event| received.lock().unwrap().push(event))
        .unwrap();
    let target = cast_key(CastName::Sluggo).canonical_text().unwrap();
    let bare = target.strip_prefix("ed25519-v1:").unwrap().to_uppercase();
    for id in ["b", "a"] {
        let item = bridge
            .call(
                "outboxEnqueue",
                json!({
                    "id": id, "kind": "note", "target": bare, "payloadRef": id,
                }),
            )
            .await
            .unwrap();
        assert_eq!(item["status"], "waiting");
        assert_eq!(item["attempts"], 1);
        assert_eq!(item["target"], target);
    }
    let page = bridge
        .call(
            "outboxList",
            json!({"limit": 1, "status": "waiting", "target": bare}),
        )
        .await
        .unwrap();
    assert_eq!(page["items"][0]["id"], "a");
    assert_eq!(page["next"], "a");
    let page = bridge
        .call("outboxList", json!({"after": page["next"]}))
        .await
        .unwrap();
    assert_eq!(page["items"][0]["id"], "b");
    assert_eq!(page["next"], Value::Null);
    let retried = bridge
        .call("outboxRetry", json!({"id": "b"}))
        .await
        .unwrap();
    assert_eq!(retried["attempts"], 2);
    let cancelled = bridge
        .call("outboxCancel", json!({"id": "b"}))
        .await
        .unwrap();
    assert_eq!(cancelled["status"], "cancelled");
    assert_eq!(
        events.lock().unwrap().last().unwrap(),
        &json!({"type": "outbox.changed", "item": cancelled})
    );
    subscription.cancel();
    let count = events.lock().unwrap().len();
    bridge
        .call("outboxCancel", json!({"id": "a"}))
        .await
        .unwrap();
    assert_eq!(events.lock().unwrap().len(), count);
    assert_eq!(
        bridge.snapshot().await.unwrap()["outbox"],
        json!({"pending": 0, "failed": 0})
    );
}

fn fixture(name: &str) -> Value {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("fixtures/peer")
        .join(name);
    serde_json::from_str(&fs::read_to_string(&path).unwrap())
        .unwrap_or_else(|error| panic!("{}: {error}", path.display()))
}

#[tokio::test]
async fn notification_bridge_pages_projects_and_forwards_shared_wire_values() {
    use haruspex::{
        identity::Ed25519Signer,
        inbox::{
            InboxItem, InboxItemBody, InboxItemDelivery, InboxStore, SocialInboxStore, NO_EXPIRY_AT,
        },
        peer::{Clock, PeerCore, PeerOptions},
        record::{Envelope, ExtRegistry, RecordLimits},
        social::{MemorySocialStore, SenderProfile},
        testing::peer::{LoopbackNetwork, ManualClock, SeqIds},
    };
    use std::sync::{Arc, Mutex};

    let spec = fixture("notifications.json");
    let wire = &spec["bridge"];
    let signer = Arc::new(Ed25519Signer::from_seed(&[4; 32]));
    let key = signer.key().clone();
    let from = cast_key(CastName::Sluggo);
    let store = Arc::new(MemorySocialStore::new(key.clone()).unwrap());
    let inbox = SocialInboxStore::new(
        store.clone(),
        RecordLimits::default(),
        ExtRegistry::standard(),
        RecordLimits::new(160_000, 20),
    );
    let clock = ManualClock::default();
    let network = LoopbackNetwork::default();
    let core = PeerCore::open(PeerOptions::new(
        SenderProfile {
            name: "garden".into(),
            bio: None,
            avatar: None,
            accent: None,
        },
        store,
        Arc::new(network.transport_for(key.clone())),
        signer,
        Arc::new(clock.clone()),
        Arc::new(SeqIds::new("notification-bridge")),
    ))
    .unwrap();
    assert!(core
        .inbox()
        .list(Default::default())
        .await
        .unwrap()
        .items
        .is_empty());
    let link_hook = core.link_request_hook();
    let events = Arc::new(Mutex::new(Vec::new()));
    let captured = events.clone();
    let forwarding = Arc::new(tokio::sync::Notify::new());
    let forwarded = forwarding.clone();
    let bridge = PeerBridge::new(core);
    let subscription = bridge
        .subscribe_events(move |event| {
            captured.lock().unwrap().push(event);
            forwarded.notify_one();
        })
        .unwrap();
    for id in ["share-a", "share-b"] {
        let delivery: InboxItemDelivery = serde_json::from_value(json!({
            "source_item_id": id, "kind": "share", "app": "radio", "from": from, "to": [key],
            "summary": { "title": "a rehearsal" }, "offer": null, "open": wire["open"],
            "actions": ["open", "dismiss"], "expires_at": NO_EXPIRY_AT, "ext": {}, "extra": {},
        }))
        .unwrap();
        let mut envelope = Envelope::new(id, clock.now().get()).unwrap();
        envelope.rev = 1;
        let item = InboxItem::new(envelope, InboxItemBody::from_delivery(&delivery)).unwrap();
        inbox.insert_received(&item).await.unwrap();
    }
    // a real peer input triggers the inbox watcher; the persisted items are already committed.
    link_hook(from.clone(), clock.now());
    let page = bridge
        .call(
            "inbox_list",
            json!({"kind": ["share"], "app": "radio", "limit": 1}),
        )
        .await
        .unwrap();
    let cursor = json!({"at": wire["entry"]["createdAt"], "id": wire["entry"]["id"]});
    assert_eq!(
        page,
        json!({"items": [wire["entry"]], "next": cursor, "total": 2})
    );
    let next = bridge
        .call(
            "inbox_list",
            json!({"kind": "share", "limit": 1, "after": cursor}),
        )
        .await
        .unwrap();
    assert_eq!(next["items"][0]["id"], "item:share-b");
    assert_eq!(next["next"], Value::Null);
    assert_eq!(
        bridge.snapshot().await.unwrap()["inbox"]["byKind"]["share"],
        json!({"unread": 2, "actionable": 2}),
    );
    let listed = bridge
        .call("notifications_list", Value::Null)
        .await
        .unwrap();
    assert!(listed.as_array().unwrap().contains(&wire["notification"]));
    let entry_event = json!({"type": "inbox.entry", "entry": wire["entry"]});
    let mut live_notification = wire["notification"].clone();
    live_notification["id"] = json!("item:share-b");
    live_notification["entryId"] = json!("item:share-b");
    live_notification["target"]["id"] = json!("share-b");
    let notification_event = json!({"type": "notification", "notification": live_notification});
    let link_kind = &spec["sources"]["deviceLink"]["kind"];
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            let found = {
                let events = events.lock().unwrap();
                events.contains(&entry_event)
                    && events.contains(&notification_event)
                    && events.iter().any(|event| {
                        event["type"] == "notification"
                            && event["notification"]["kind"] == *link_kind
                    })
            };
            if found {
                break;
            }
            forwarding.notified().await;
        }
    })
    .await
    .unwrap();
    assert_eq!(
        bridge
            .call("inbox_act", json!({"id": "item:share-a", "action": "open"}))
            .await
            .unwrap(),
        json!({"open": wire["open"]}),
    );
    assert_eq!(
        bridge
            .call(
                "notifications_mark_read",
                json!({"entryId": "item:share-b"})
            )
            .await
            .unwrap(),
        json!({}),
    );
    assert_eq!(
        bridge
            .call(
                "notifications_mark_all_read",
                json!({"filter": {"kind": "device-link"}})
            )
            .await
            .unwrap(),
        json!({}),
    );
    assert_eq!(
        bridge.snapshot().await.unwrap()["inbox"]["byKind"]["device-link"]["unread"],
        0
    );
    assert_eq!(
        bridge
            .call("inbox_set_state", json!({"id": "missing", "state": "read"}))
            .await
            .unwrap_err()
            .code,
        "not_found",
    );
    let dismissed = bridge
        .call("inbox_dismiss_all", json!({"filter": {"kind": "share"}}))
        .await
        .unwrap();
    assert_eq!(dismissed["undoMs"], wire["undoMs"]);
    assert_eq!(
        bridge.snapshot().await.unwrap()["inbox"]["byKind"]["share"]["actionable"],
        0
    );
    let undo = json!({"token": dismissed["token"]});
    assert_eq!(
        bridge.call("inbox_undo", undo.clone()).await.unwrap(),
        json!({})
    );
    assert_eq!(
        bridge.call("inbox_undo", undo).await.unwrap_err().code,
        "undo_expired"
    );
    assert_eq!(
        bridge.snapshot().await.unwrap()["inbox"]["byKind"]["share"]["actionable"],
        2
    );
    let late = bridge.call("inbox_dismiss_all", Value::Null).await.unwrap();
    clock.advance(late["undoMs"].as_i64().unwrap()).unwrap();
    assert_eq!(
        bridge
            .call("inbox_undo", json!({"token": late["token"]}))
            .await
            .unwrap_err()
            .code,
        "undo_expired",
    );
    let policy = &spec["sync"]["policyWrite"]["record"]["notification_policy"];
    assert_eq!(
        bridge
            .call("notifications_set_policy", json!({"policy": policy}))
            .await
            .unwrap(),
        json!({}),
    );
    assert_eq!(
        bridge
            .call("notifications_policy", Value::Null)
            .await
            .unwrap(),
        *policy
    );
    assert_eq!(
        bridge
            .call(
                "notifications_set_policy",
                json!({"policy": {"preview": "none"}})
            )
            .await
            .unwrap_err()
            .code,
        "invalid_policy",
    );
    subscription.cancel();
    bridge.shutdown().await.unwrap();
}

// the shared calls run in order on nancy after the setup scenario; the final snapshot must equal
// snapshot.json. the typescript remote peer test reads the same files.
#[tokio::test]
async fn bridge_fixtures_match_a_scenario_run() {
    let setup = fixture("setup.json");
    let scenario = parse_scenario(&setup.to_string()).unwrap();
    let world = build_peer_world(&scenario).await.unwrap();
    let mut stepper = ScenarioStepper::new(&scenario, &world);
    while let Some(step) = stepper.next().await.unwrap() {
        assert!(
            step.ok,
            "setup step {} failed: {:?}",
            step.index, step.message
        );
    }
    let nancy = world.peer(CastName::Nancy).unwrap();
    let mut mismatches = Vec::new();
    let calls = fixture("calls.json");
    let device_calls = fixture("device-calls.json");
    for call in calls
        .as_array()
        .unwrap()
        .iter()
        .chain(device_calls["unconfiguredCalls"].as_array().unwrap())
    {
        let reply = nancy.bridge(call["request"].clone()).await.unwrap();
        world.settle().await.unwrap();
        if reply != call["reply"] {
            mismatches.push(format!("{}\n  got {reply}", call["request"]));
        }
    }
    let settings = nancy
        .bridge(json!({ "method": "settings_get" }))
        .await
        .unwrap()["value"]
        .clone();
    let mut snapshot = nancy.bridge(json!({ "method": "snapshot" })).await.unwrap();
    // a mutuals ticket carries a random nonce, a handle under a random key and a signature over
    // the nonce: check their form, then swap them for the fixture's placeholders.
    for request in snapshot["value"]["pendingRequests"].as_array_mut().unwrap() {
        let Some(ticket) = request["extra"].get_mut("haruspex.mutuals") else {
            continue;
        };
        for (path, len, placeholder) in [
            ("/nonce", 22, "random-nonce"),
            ("/handle", 43, "random-handle"),
            ("/sig/value", 86, "random-sig"),
        ] {
            let field = ticket.pointer_mut(path).unwrap();
            let text = field.as_str().unwrap();
            assert!(
                text.len() == len
                    && text
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'),
                "mutuals ticket {path} is not base64url of the right size: {text}"
            );
            *field = json!(placeholder);
        }
    }
    let mut expected_snapshot = fixture("snapshot.json");
    expected_snapshot["settings"] = settings;
    let expected = json!({ "ok": true, "value": expected_snapshot });
    if snapshot != expected {
        let keys: Vec<_> = CastName::ALL
            .iter()
            .map(|name| {
                format!(
                    "{} {}",
                    name.as_str(),
                    cast_key(*name).canonical_text().unwrap()
                )
            })
            .collect();
        mismatches.push(format!(
            "snapshot\n{}\ncast keys:\n{}",
            serde_json::to_string_pretty(&snapshot["value"]).unwrap(),
            keys.join("\n")
        ));
    }
    assert!(mismatches.is_empty(), "{}", mismatches.join("\n"));
}

#[tokio::test]
async fn app_data_bridge_sends_direct_and_forwards_subscribed_frames() {
    use haruspex::{
        identity::{Ed25519Signer, PeerKey},
        peer::{PeerCore, PeerOptions, Reachability},
        social::{MemorySocialStore, SenderProfile},
        testing::peer::{LoopbackNetwork, ManualClock, SeqIds},
    };
    use std::sync::{Arc, Mutex};

    let network = LoopbackNetwork::default();
    let open = |seed: u8, reachability: Reachability| {
        let signer = Arc::new(Ed25519Signer::from_seed(&[seed; 32]));
        let key = signer.key().clone();
        let mut options = PeerOptions::new(
            SenderProfile {
                name: format!("peer {seed}"),
                bio: None,
                avatar: None,
                accent: None,
            },
            Arc::new(MemorySocialStore::new(key.clone()).unwrap()),
            Arc::new(network.transport_for(key.clone())),
            signer,
            Arc::new(ManualClock::default()),
            Arc::new(SeqIds::new("app-data")),
        );
        options.reachability = reachability;
        (key, PeerBridge::new(PeerCore::open(options).unwrap()))
    };
    let (sender_key, sender) = open(5, Reachability::default());
    let (receiver_key, receiver) = open(6, Reachability::Open);
    let events = Arc::new(Mutex::new(Vec::new()));
    let captured = events.clone();
    let forwarding = Arc::new(tokio::sync::Notify::new());
    let forwarded = forwarding.clone();
    let _events = receiver
        .subscribe_events(move |event| {
            if event["type"] == "app.data" {
                captured.lock().unwrap().push(event);
                forwarded.notify_one();
            }
        })
        .unwrap();
    let send = |app: &str, to: &PeerKey, body: Value| {
        sender.call("app_send", json!({ "app": app, "to": to, "body": body }))
    };

    assert_eq!(
        receiver
            .call("app_subscribe", json!({ "app": "haruspex" }))
            .await
            .unwrap_err()
            .code,
        "refused",
    );
    assert_eq!(
        receiver
            .call("app_subscribe", json!({ "app": "wall" }))
            .await
            .unwrap(),
        Value::Null,
    );
    assert_eq!(
        send(
            "wall",
            &receiver_key,
            json!({ "from": "someone else", "x": 1 })
        )
        .await
        .unwrap(),
        json!("delivered"),
    );
    tokio::time::timeout(std::time::Duration::from_secs(5), forwarding.notified())
        .await
        .unwrap();
    assert_eq!(
        *events.lock().unwrap(),
        vec![json!({
            "type": "app.data",
            "item": { "app": "wall", "from": sender_key, "body": { "from": "someone else", "x": 1 } },
        })],
    );
    assert_eq!(
        send("wall", &sender_key, json!(1)).await.unwrap(),
        "refused",
    );
    assert_eq!(
        send("wall", &receiver_key, json!("x".repeat(70_000)))
            .await
            .unwrap(),
        "refused",
    );
    assert_eq!(
        send("wall", cast_key(CastName::Rollo), json!(1))
            .await
            .unwrap(),
        "unreachable",
    );

    assert_eq!(
        receiver
            .call("app_unsubscribe", json!({ "app": "wall" }))
            .await
            .unwrap(),
        Value::Null,
    );
    assert_eq!(
        send("wall", &receiver_key, json!(2)).await.unwrap(),
        "delivered",
    );
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    assert_eq!(events.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn bridge_ignores_a_request_and_reports_suppressed_retries() {
    let scenario = parse_scenario(
        r#"{"name":"bridge-ignore","cast":["nancy","sluggo"],"steps":[
            {"peer":"nancy","do":"addFriend","args":{"to":"sluggo"}},{"settle":true}
        ]}"#,
    )
    .unwrap();
    let world = build_peer_world(&scenario).await.unwrap();
    let mut stepper = ScenarioStepper::new(&scenario, &world);
    while let Some(step) = stepper.next().await.unwrap() {
        assert!(step.ok, "{:?}", step.message);
    }
    let sluggo = world.peer(CastName::Sluggo).unwrap();
    let snapshot = sluggo.bridge(json!({"method":"snapshot"})).await.unwrap();
    let request_id = &snapshot["value"]["pendingRequests"][0]["id"];
    assert_eq!(
        sluggo
            .bridge(json!({"method":"respondToRequest","params":{
                "requestId":request_id,"action":"ignore"
            }}))
            .await
            .unwrap()["ok"],
        true,
    );
    for _ in 0..2 {
        world.clock.advance(3_600_001).unwrap();
        world.settle().await.unwrap();
    }
    let snapshot = sluggo.bridge(json!({"method":"snapshot"})).await.unwrap();
    assert_eq!(snapshot["value"]["pendingRequests"][0]["status"], "ignored");
    assert_eq!(
        snapshot["value"]["findings"],
        json!([{
            "code":"requests_suppressed","count":2,"detail":"2 requests suppressed"
        }])
    );
}

#[tokio::test]
async fn ignored_identity_is_suppressed_through_a_relay() {
    let scenario = parse_scenario(
        r#"{"name":"relayed-ignore","cast":["nancy","sluggo","rollo"],
            "peers":{"nancy":{"apps":{"garden":{"name":"garden","relay":"rollo"}}},"sluggo":{"apps":{"garden":{"name":"garden","relay":"rollo"}}}},
            "steps":[
                {"peer":"rollo","do":"addFriend","args":{"to":"nancy"}},
                {"peer":"sluggo","do":"addFriend","args":{"to":"rollo"}},
                {"settle":true},
                {"peer":"nancy","do":"acceptRequest","args":{"from":"rollo"}},
                {"peer":"rollo","do":"acceptRequest","args":{"from":"sluggo"}},
                {"peer":"nancy","do":"addFriend","args":{"to":"sluggo"}},
                {"settle":true},
                {"peer":"sluggo","do":"ignoreRequest","args":{"from":"nancy"}},
                {"advance":"61d"},
                {"offline":"sluggo"},
                {"peer":"nancy","do":"addFriend","args":{"to":"sluggo"}},
                {"settle":true},
                {"online":"sluggo"},
                {"advance":"2m"},
                {"peer":"sluggo","expect":{"requests":{"open":{"$length":0}},"findings":["requests_suppressed"]}},
                {"peer":"nancy","expect":{"requests":{"outgoing":[{"to":"sluggo","status":"pending"}]}}}
            ]}"#,
    )
    .unwrap();
    let world = build_peer_world(&scenario).await.unwrap();
    let mut stepper = ScenarioStepper::new(&scenario, &world);
    while let Some(step) = stepper.next().await.unwrap() {
        assert!(step.ok, "step {}: {:?}", step.index, step.message);
    }
}

#[tokio::test]
async fn bridge_settings_methods_share_the_snapshot_and_enforce_locks() {
    let scenario = parse_scenario(
        r#"{
          "name": "bridge-settings",
          "cast": ["nancy"],
          "peers": {
            "nancy": {
              "reachability": "default",
              "locks": { "requests": { "value": "not_allowed", "reason": "a school account" } }
            }
          },
          "steps": []
        }"#,
    )
    .unwrap();
    let world = build_peer_world(&scenario).await.unwrap();
    let nancy = world.peer(CastName::Nancy).unwrap();
    let settings = nancy
        .bridge(json!({ "method": "settings_get" }))
        .await
        .unwrap();
    assert_eq!(settings["ok"], true);
    assert_eq!(settings["value"]["requests"], "not_allowed");
    assert_eq!(
        settings["value"]["locks"]["requests"],
        json!({ "value": "not_allowed", "reason": "a school account" })
    );

    let refused = nancy
        .bridge(json!({
            "method": "settings_update",
            "params": { "patch": { "requests": "allowed" } },
        }))
        .await
        .unwrap();
    assert_eq!(refused["ok"], false);
    assert_eq!(refused["error"]["code"], "locked");
    assert_eq!(refused["error"]["setting"], "requests");

    let updated = nancy
        .bridge(json!({
            "method": "settings_update",
            "params": { "patch": { "requests": "not_allowed", "presence": "nobody" } },
        }))
        .await
        .unwrap();
    assert_eq!(updated["ok"], true);
    let snapshot = nancy.bridge(json!({ "method": "snapshot" })).await.unwrap();
    assert_eq!(snapshot["value"]["settings"]["requests"], "not_allowed");
    assert_eq!(snapshot["value"]["settings"]["presence"], "nobody");
}

#[tokio::test]
async fn bridge_app_relay_use_persists() {
    let scenario = parse_scenario(
        r#"{
            "name": "bridge-app-relay-use",
            "cast": ["nancy", "rollo"],
            "peers": {
                "nancy": { "apps": {
                    "garden": { "name": "garden", "relay": "rollo" },
                    "orchard": "orchard"
                } }
            },
            "steps": []
        }"#,
    )
    .unwrap();
    let world = build_peer_world(&scenario).await.unwrap();
    let nancy = world.peer(CastName::Nancy).unwrap();
    let before = nancy.bridge(json!({ "method": "listApps" })).await.unwrap();
    let provider = before["value"]["value"][0]["relay"].clone();
    let set = nancy
        .bridge(json!({
            "method": "apps_set_relay_use",
            "params": { "app": "garden", "use": "off" }
        }))
        .await
        .unwrap();
    assert_eq!(set, json!({ "ok": true, "value": { "ok": true } }));
    let set = nancy
        .bridge(json!({
            "method": "apps_set_relay_use",
            "params": { "app": "orchard", "use": "off" }
        }))
        .await
        .unwrap();
    assert_eq!(set, json!({ "ok": true, "value": { "ok": true } }));
    nancy.restart().await.unwrap();
    let app = nancy.bridge(json!({ "method": "listApps" })).await.unwrap();
    assert_eq!(app["value"]["value"][0]["relayUse"], "off", "{app:#}");
    assert_eq!(app["value"]["value"][0]["relay"], provider);
    assert_eq!(app["value"]["value"][1]["relayUse"], "off", "{app:#}");
    assert!(app["value"]["value"][1].get("relay").is_none());
    let unknown = nancy
        .bridge(json!({
            "method": "apps_set_relay_use",
            "params": { "app": "missing", "use": "off" }
        }))
        .await
        .unwrap();
    assert_eq!(unknown["value"]["reason"], "not_found");
    let after = nancy.bridge(json!({ "method": "listApps" })).await.unwrap();
    assert_eq!(app, after);
}

#[tokio::test]
async fn configured_device_calls_use_the_device_directory() {
    let suite = fixture("device-calls.json");
    let scenario = parse_scenario(&suite["setup"].to_string()).unwrap();
    let world = build_peer_world(&scenario).await.unwrap();
    world.settle().await.unwrap();
    let peer = world.peer(CastName::Nancy).unwrap();
    let snapshot = peer.bridge(json!({ "method": "snapshot" })).await.unwrap();
    let value = &snapshot["value"];
    assert_eq!(*value, fixture("device-snapshot.json"));
    assert_eq!(value["deviceOps"], true);
    assert_eq!(value["deviceLink"], true);
    assert_eq!(value["devices"]["currentKey"], value["deviceKey"]);
    assert_eq!(value["devices"]["history"]["set"]["identity"], value["key"]);
    assert_eq!(
        value["devices"]["history"]["set"]["devices"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert_eq!(
        value["devices"]["history"]["ops"].as_array().unwrap().len(),
        2
    );
    assert_eq!(value["devices"]["history"]["rulesTooNew"], false);
    assert_eq!(value["devices"]["history"]["frozen"], false);
    for call in suite["calls"].as_array().unwrap() {
        assert_eq!(
            peer.bridge(call["request"].clone()).await.unwrap(),
            call["reply"],
            "{}",
            call["request"]
        );
        if call["request"]["method"] == "editDeviceAppearance" {
            let after = peer.bridge(json!({ "method": "snapshot" })).await.unwrap();
            let device = value["deviceKey"].as_str().unwrap();
            let devices = &after["value"]["devices"];
            assert_eq!(
                devices["appearance"][device],
                json!({ "label": "studio", "icon": "tablet", "app": { "name": "net.freqhole.haruspex" } })
            );
            assert_eq!(devices["history"], value["devices"]["history"]);
            world.settle().await.unwrap();
            let sibling = world.peer(CastName::NancyPhone).unwrap();
            let synced = sibling
                .bridge(json!({ "method": "snapshot" }))
                .await
                .unwrap();
            assert_eq!(
                synced["value"]["devices"]["appearance"][device],
                devices["appearance"][device]
            );
        }
    }
    let after = peer.bridge(json!({ "method": "snapshot" })).await.unwrap();
    assert_eq!(after["ok"], false, "{after}");
    assert_eq!(after["error"]["code"], "refused");
    assert!(!after.to_string().contains("studio") && !after.to_string().contains("tablet"));
}

#[cfg(feature = "backup")]
#[tokio::test]
async fn bridge_exports_a_backup_file_and_takes_the_copy_down_on_destroy() {
    use haruspex::backup::{open_file, parse_recovery_string, BackupScope};
    let base64url_decode = |text: &str| data_encoding::BASE64URL_NOPAD.decode(text.as_bytes()).ok();

    let scenario = parse_scenario(
            r#"{"name":"destroy-backup","cast":["nancy","nancy.phone","rollo"],
                "peers":{"nancy":{"apps":{"garden":{"name":"garden","relay":"rollo"}}},"nancy.phone":{"identity":"nancy","device":"phone"},
                         "rollo":{"resourcePolicies":{"garden":{"v":1,"knock":"friends","memberInvites":false}}}},
                "steps":[
                    {"peer":"nancy","do":"addFriend","args":{"to":"rollo"}},
                    {"settle":true},
                    {"peer":"rollo","do":"acceptRequest","args":{"from":"nancy"}},
                    {"settle":true},
                    {"peer":"nancy","do":"knock","args":{"to":"rollo","app":"garden","scope":{"kind":"resource","resourceId":"garden"}}},
                    {"settle":true},
                    {"peer":"rollo","do":"answerKnock","args":{"app":"garden","decision":"accept","role":"member"}},
                    {"settle":true}
                ]}"#,
        ).unwrap();
    let world = build_peer_world(&scenario).await.unwrap();
    let mut stepper = ScenarioStepper::new(&scenario, &world);
    while let Some(step) = stepper.next().await.unwrap() {
        assert!(step.ok, "{:?}", step.message);
    }
    let nancy = world.peer(CastName::Nancy).unwrap();
    let phone = world.peer(CastName::NancyPhone).unwrap();
    let edit = nancy
        .bridge(json!({ "method": "editDeviceAppearance", "params": {
            "key": cast_key(CastName::NancyPhone),
            "appearance": { "label": "backup-private-studio", "icon": "tablet" },
        }}))
        .await
        .unwrap();
    assert_eq!(edit["ok"], true);
    let export = nancy
        .bridge(json!({"method":"backup_export_file","params":{"scope":"full"}}))
        .await
        .unwrap();
    assert_eq!(export["ok"], true, "{export}");
    let value = &export["value"];
    assert_eq!(value["scope"], "full");
    assert_eq!(value["summary"]["friends"], 1);
    let bytes = base64url_decode(value["file"].as_str().unwrap()).unwrap();
    let (code, _hubs) = parse_recovery_string(value["recoveryCode"].as_str().unwrap()).unwrap();
    let (scope, payload) = open_file(&bytes, &code).unwrap();
    assert_eq!(scope, BackupScope::Full);
    // names are private: only `device_names` carries them, never the signed history.
    assert!(!payload["device_ops"]
        .to_string()
        .contains("backup-private-studio"));
    assert_eq!(
        payload["device_names"],
        json!([{"key":cast_key(CastName::NancyPhone),"label":"backup-private-studio","icon":"tablet"}])
    );
    assert_eq!(
        payload["friends"],
        json!([{"peer":cast_key(CastName::Rollo),"status":"accepted"}])
    );
    assert_eq!(payload["identity"], json!(cast_key(CastName::Nancy)));
    for field in ["device_ops", "apps", "groups", "chat"] {
        assert!(payload[field].is_array(), "{field}");
    }
    world.clock.advance(60_000).unwrap();
    let copy = nancy
        .bridge(json!({"method":"backup_set_copy","params":{"app":"garden","on":true}}))
        .await
        .unwrap();
    assert_eq!(copy["ok"], true, "{copy}");
    world.settle().await.unwrap();
    // destroying in the same clock millisecond as the put still takes the copy down.
    assert_eq!(
        phone.bridge(json!({"method":"wipeLocal"})).await.unwrap()["error"]["code"],
        "not_active"
    );
    let report = nancy
        .bridge(json!({"method":"destroyIdentity"}))
        .await
        .unwrap();
    assert_eq!(report["ok"], true, "{report}");
    assert_eq!(
        report["value"]["backup"],
        json!([{"hub":cast_key(CastName::Rollo),"outcome":"retracted"}])
    );
    assert_eq!(report["value"]["wiped"], true);
    world.settle().await.unwrap();
    let local = phone.bridge(json!({"method":"wipeLocal"})).await.unwrap();
    assert_eq!(
        local,
        json!({"ok":true,"value":{"notified":[],"backup":[],"wiped":true}})
    );
}

#[tokio::test]
async fn bridge_snapshot_reports_newer_device_rules() {
    use haruspex::{
        devices::{
            create_genesis, create_remove_key, device_op_id, device_op_statement_bytes,
            DeviceOpStore, MemoryDeviceOpStore, DEVICE_RULES,
        },
        identity::Ed25519Signer,
        peer::{PeerCore, PeerDeviceOptions, PeerOptions},
        social::{MemorySocialStore, SenderProfile, UnixMillis},
        testing::peer::{LoopbackNetwork, ManualClock, SeqIds},
    };
    use std::sync::Arc;

    let signer = Arc::new(Ed25519Signer::from_seed(&[4; 32]));
    let key = signer.key().clone();
    let genesis = create_genesis(&signer).unwrap();
    let mut newer = create_remove_key(
        &key,
        &signer,
        &key,
        vec![genesis.id.clone()],
        UnixMillis::new(1).unwrap(),
    )
    .unwrap();
    newer.statement.rules = Some(DEVICE_RULES + 1);
    let bytes = device_op_statement_bytes(&newer.statement).unwrap();
    newer.id = device_op_id(&bytes);
    newer.signature = signer.sign(&bytes);
    let devices = Arc::new(MemoryDeviceOpStore::default());
    devices.put(&key, &[genesis, newer]).await.unwrap();
    let mut options = PeerOptions::new(
        SenderProfile {
            name: "garden".into(),
            bio: None,
            avatar: None,
            accent: None,
        },
        Arc::new(MemorySocialStore::new(key.clone()).unwrap()),
        Arc::new(LoopbackNetwork::default().transport_for(key.clone())),
        signer,
        Arc::new(ManualClock::default()),
        Arc::new(SeqIds::new("new-rules")),
    );
    options.devices = Some(PeerDeviceOptions::new(key, devices));
    let bridge = PeerBridge::new(PeerCore::open(options).unwrap());
    let snapshot = bridge.snapshot().await.unwrap();
    assert_eq!(
        snapshot["devices"]["history"],
        json!({ "set": null, "ops": [], "frozen": true, "rulesTooNew": true })
    );
    assert!(snapshot["findings"]
        .as_array()
        .unwrap()
        .iter()
        .any(|finding| finding["code"] == "device_rules_too_new"));
    assert!(bridge.call("notifications_list", Value::Null).await.is_ok());
}

#[tokio::test]
async fn bridge_group_commands_update_the_group_snapshot() {
    let scenario =
        parse_scenario(r#"{ "name": "bridge-groups", "cast": ["nancy"], "steps": [] }"#).unwrap();
    let world = build_peer_world(&scenario).await.unwrap();
    let nancy = world.peer(CastName::Nancy).unwrap();
    let created = nancy
        .bridge(json!({
            "method": "groupCreate",
            "params": { "name": "garden", "options": {
                "description": "seed swap", "accent": 123, "avatar": "data:image/png;base64,AA==",
            } },
        }))
        .await
        .unwrap();
    assert_eq!(created["ok"], true);
    assert!(created["value"].as_str().is_some());

    let snapshot = nancy.bridge(json!({ "method": "snapshot" })).await.unwrap();
    let card = &snapshot["value"]["groups"]["owned"][0]["body"]["card"];
    assert_eq!(card["name"], "garden");
    assert!(card["created_at"].as_u64().is_some());
    let hash = card["avatar"].as_str().unwrap();
    assert_eq!(
        snapshot["value"]["groupAvatars"][hash],
        json!({ "avatar": "data:image/png;base64,AA==" })
    );
    assert_eq!(
        snapshot["value"]["groups"]["owned"][0]["body"]["card"]["description"],
        "seed swap"
    );
    assert_eq!(
        snapshot["value"]["groups"]["owned"][0]["row"]["recordKind"],
        "peer_group"
    );
}

#[tokio::test]
async fn bridge_rejects_the_65th_owned_group() {
    let scenario =
        parse_scenario(r#"{ "name": "bridge-group-limit", "cast": ["nancy"], "steps": [] }"#)
            .unwrap();
    let world = build_peer_world(&scenario).await.unwrap();
    let nancy = world.peer(CastName::Nancy).unwrap();
    for index in 0..64 {
        let reply = nancy
            .bridge(json!({
                "method": "groupCreate",
                "params": { "name": format!("garden {index}") },
            }))
            .await
            .unwrap();
        assert_eq!(reply["ok"], true);
    }

    let overflow = nancy
        .bridge(json!({
            "method": "groupCreate",
            "params": { "name": "overflow" },
        }))
        .await
        .unwrap();
    assert_eq!(
        overflow,
        json!({ "ok": false, "error": {
            "code": "limit_reached", "message": "groups limit reached (64 of 64)",
            "limit": "groups", "max": 64, "current": 64,
        } })
    );
}

#[tokio::test]
async fn bridge_refuses_a_friend_past_the_limit_and_reports_the_limits() {
    let scenario = parse_scenario(
        r#"{ "name": "bridge-friend-limit", "cast": ["nancy", "sluggo", "fritzi"],
            "peers": { "nancy": { "limits": { "friends": 1 } } },
            "steps": [
              { "peer": "nancy", "do": "addFriend", "args": { "to": "sluggo" } },
              { "settle": true },
              { "peer": "sluggo", "do": "acceptRequest", "args": { "from": "nancy" } },
              { "settle": true }
            ] }"#,
    )
    .unwrap();
    let world = build_peer_world(&scenario).await.unwrap();
    let mut stepper = ScenarioStepper::new(&scenario, &world);
    while let Some(step) = stepper.next().await.unwrap() {
        assert!(
            step.ok,
            "setup step {} failed: {:?}",
            step.index, step.message
        );
    }
    let nancy = world.peer(CastName::Nancy).unwrap();
    let reply = nancy
        .bridge(json!({
            "method": "addFriend",
            "params": { "to": cast_key(CastName::Fritzi).canonical_text().unwrap() },
        }))
        .await
        .unwrap();
    assert_eq!(
        reply,
        json!({ "ok": false, "error": {
            "code": "limit_reached", "message": "friends limit reached (1 of 1)",
            "limit": "friends", "max": 1, "current": 1,
        } })
    );
    let snapshot = nancy.bridge(json!({ "method": "snapshot" })).await.unwrap();
    assert_eq!(snapshot["value"]["limits"]["friends"], 1);
    assert_eq!(snapshot["value"]["limits"]["groups"], 64);
}

#[tokio::test]
async fn malformed_requests_reply_with_an_error() {
    let scenario =
        parse_scenario(r#"{ "name": "bridge-errors", "cast": ["nancy"], "steps": [] }"#).unwrap();
    let world = build_peer_world(&scenario).await.unwrap();
    let nancy = world.peer(CastName::Nancy).unwrap();
    for request in [json!(null), json!({ "params": {} }), json!({ "method": 7 })] {
        let reply = nancy.bridge(request).await.unwrap();
        assert_eq!(reply["ok"], false);
        assert_eq!(reply["error"]["code"], "bad_request");
    }
}

#[allow(dead_code)]
fn handle_is_send(bridge: &PeerBridge) {
    fn send<T: Send>(_: T) {}
    send(bridge.handle(Value::Null));
    send(bridge.call("snapshot", Value::Null));
}
