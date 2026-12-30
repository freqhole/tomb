use std::{sync::Arc, time::Duration};

use serde_json::{json, Value};

use crate::{
    devices::{
        create_add_key, create_genesis, create_remove_key, DeviceOpStore, MemoryDeviceOpStore,
        NewDevice,
    },
    identity::{Ed25519Signer, PeerKey},
    peer::{
        core::{PeerCore, PeerDeviceOptions, PeerOptions},
        Stream, Transport,
    },
    record::RecordLimits,
    social::{
        MemorySocialStore, OpaqueSocialRecord, RecordId, SenderProfile, SocialStore,
        SqliteSocialStore, UnixMillis,
    },
    sync::messages::{JOINED_APP_KIND, JOINED_APP_VERSION},
    testing::peer::{LoopbackNetwork, ManualClock, SeqIds},
};

use super::PeerSyncOptions;

const NOW: u64 = 1_700_000_000_000;

fn text(key: &PeerKey) -> String {
    key.canonical_text().unwrap()
}

#[tokio::test]
async fn joined_apps_sync_exact_rows_and_keep_tombstones_across_restart() {
    let network = LoopbackNetwork::default();
    let source = Arc::new(Ed25519Signer::from_seed(&[21; 32]));
    let sibling = Arc::new(Ed25519Signer::from_seed(&[22; 32]));
    let inactive = Ed25519Signer::from_seed(&[23; 32]);
    let stranger = Ed25519Signer::from_seed(&[24; 32]);
    let identity = source.key();
    let now = UnixMillis::new(NOW as i64).unwrap();
    let genesis = create_genesis(&source).unwrap();
    let add = |key, deps| {
        create_add_key(identity, &source, NewDevice::Signer(key), deps, now, None).unwrap()
    };
    let active_op = add(&sibling, vec![genesis.id.clone()]);
    let inactive_op = add(&inactive, vec![active_op.id.clone()]);
    let removed = create_remove_key(
        identity,
        &source,
        inactive.key(),
        vec![inactive_op.id.clone()],
        now,
    )
    .unwrap();
    let ops = Arc::new(MemoryDeviceOpStore::default());
    ops.put(identity, &[genesis, active_op, inactive_op, removed])
        .await
        .unwrap();
    let open = |signer: &Arc<Ed25519Signer>, store: Arc<dyn SocialStore>| {
        let mut options = PeerOptions::new(
            SenderProfile {
                name: "nancy".into(),
                bio: None,
                avatar: None,
                accent: None,
            },
            store,
            Arc::new(network.transport_for(signer.key().clone())),
            signer.clone(),
            Arc::new(ManualClock::default()),
            Arc::new(SeqIds::new("joined-app-test")),
        );
        let mut devices = PeerDeviceOptions::new(identity.clone(), ops.clone());
        devices.sync = Some(PeerSyncOptions::new(vec![], Default::default()));
        options.devices = Some(devices);
        PeerCore::open(options).unwrap()
    };
    let source_store = Arc::new(MemorySocialStore::new(identity.clone()).unwrap());
    let app = "\u{1f3b5}".repeat(crate::protocol::kinds::app_leave::MAX_APP_ID_CHARS);
    let hosts = [
        stranger.key().clone(),
        PeerKey::parse(&format!("future-v1:{}", "ab".repeat(20_000))).unwrap(),
    ];
    let mut tx = source_store.begin().await.unwrap();
    for authority in &hosts {
        let id = RecordId::new(format!("{}/{app}", text(authority))).unwrap();
        let value =
            json!({ "authority": authority, "app": app, "joined_at": NOW - 1, "title": "wall" });
        let row = OpaqueSocialRecord::new(
            JOINED_APP_KIND.to_owned(),
            id.clone(),
            0,
            NOW as i64 - 1,
            None,
            1,
            value,
        )
        .unwrap();
        tx.compare_exchange_opaque(JOINED_APP_KIND, &id, None, row, RecordLimits::DEFAULT)
            .await
            .unwrap();
    }
    tx.commit().await.unwrap();
    let source_core = open(&source, source_store);
    let expected = source_core.joined_apps().await.unwrap();
    assert_eq!(expected.len(), 2);
    let version = JOINED_APP_VERSION;
    let stale = source_core
        .inner
        .sync_list(version)
        .await
        .unwrap()
        .into_iter()
        .find(|row| {
            row.kind == JOINED_APP_KIND
                && row.record.fields["value"]["authority"] == text(&hosts[0])
        })
        .map(|row| super::records::wire(&row).unwrap())
        .unwrap();

    // a legacy sibling neither sees these summaries nor installs a v8 record.
    let transport = network.transport_for(sibling.key().clone());
    let stream = transport.dial(identity).await.unwrap();
    hello(stream.as_ref(), sibling.key(), version - 1).await;
    let mut unnegotiated = stale.clone();
    unnegotiated["record"]["id"] = json!(format!("{}/unnegotiated", text(&hosts[0])));
    unnegotiated["record"]["value"]["app"] = json!("unnegotiated");
    push(stream.as_ref(), json!([unnegotiated])).await;
    stream.close();
    let stream = transport.dial(identity).await.unwrap();
    hello(stream.as_ref(), sibling.key(), version - 1).await;
    let summary = empty_summary(stream.as_ref(), identity).await;
    assert!(summary["items"]
        .as_array()
        .unwrap()
        .iter()
        .all(|item| item["kind"] != JOINED_APP_KIND));
    stream.close();

    // an unrelated or removed device gets no hello, summary, or batch acknowledgement.
    for signer in [&stranger, &inactive] {
        let transport = network.transport_for(signer.key().clone());
        let stream = transport.dial(identity).await.unwrap();
        send(
            stream.as_ref(),
            json!({
                "type": "hello", "v": 1, "nodeId": text(signer.key()),
                "capabilities": { "browse": "knock", "features": { "device-sync": version } },
            }),
        )
        .await;
        assert!(
            tokio::time::timeout(Duration::from_secs(2), stream.next_frame())
                .await
                .unwrap()
                .unwrap()
                .is_none()
        );
    }
    assert_eq!(source_core.joined_apps().await.unwrap(), expected);

    let pool = crate::sqlite::test_pool().await;
    let open_sibling = || {
        open(
            &sibling,
            Arc::new(SqliteSocialStore::new(pool.clone(), identity.clone()).unwrap()),
        )
    };
    let child = open_sibling();
    child.sync_devices().await.unwrap();
    let mut inherited = child.joined_apps().await.unwrap();
    let order = |app: &crate::peer::core::access::joined_apps::JoinedApp| text(&app.authority);
    let mut expected = expected;
    expected.sort_by_key(order);
    inherited.sort_by_key(order);
    assert_eq!(inherited, expected);
    assert!(child.snapshot().await.unwrap().social.app_grants.is_empty());

    source_core
        .remove_joined_app(&hosts[0], &app)
        .await
        .unwrap();
    source_core.idle().await.unwrap();
    child.sync_devices().await.unwrap();
    let kept: Vec<_> = expected
        .into_iter()
        .filter(|app| app.authority == hosts[1])
        .collect();
    assert_eq!(child.joined_apps().await.unwrap(), kept);
    child.shutdown().await.unwrap();
    drop(child);

    let source_transport = network.transport_for(identity.clone());
    let replay = |batch: Value| {
        let transport = &source_transport;
        let key = sibling.key();
        async move {
            let stream = transport.dial(key).await.unwrap();
            hello(stream.as_ref(), identity, version).await;
            push(stream.as_ref(), batch).await;
            stream.close();
        }
    };
    let child = open_sibling();
    replay(json!([stale])).await;
    assert_eq!(child.joined_apps().await.unwrap(), kept);
    assert!(child.snapshot().await.unwrap().social.app_grants.is_empty());
    child.shutdown().await.unwrap();
    drop(child);

    // the removal can also arrive before the old join on an empty store, and stays after restart.
    let pool = crate::sqlite::test_pool().await;
    let open_sibling = || {
        open(
            &sibling,
            Arc::new(SqliteSocialStore::new(pool.clone(), identity.clone()).unwrap()),
        )
    };
    let tombstone = source_core
        .inner
        .sync_list(version)
        .await
        .unwrap()
        .into_iter()
        .find(|row| row.kind == JOINED_APP_KIND && row.record.envelope.is_deleted())
        .map(|row| super::records::wire(&row).unwrap())
        .unwrap();
    let child = open_sibling();
    replay(json!([tombstone])).await;
    child.shutdown().await.unwrap();
    drop(child);
    let child = open_sibling();
    replay(json!([stale])).await;
    assert!(child.joined_apps().await.unwrap().is_empty());
    assert!(child.snapshot().await.unwrap().social.app_grants.is_empty());
    assert!(
        crate::peer::core::access::joined_apps::accept(&source_core.inner, &hosts[0], &app)
            .await
            .unwrap()
    );
    child.sync_devices().await.unwrap();
    assert!(child
        .joined_apps()
        .await
        .unwrap()
        .iter()
        .any(|joined| joined.authority == hosts[0] && joined.app == app));
    assert!(child.snapshot().await.unwrap().social.app_grants.is_empty());
    child.shutdown().await.unwrap();
    source_core.shutdown().await.unwrap();
}

fn hlc(wall: u64, origin: &PeerKey) -> String {
    format!("{wall:016}:0000000000000000:{}", text(origin))
}

fn edge(wall: u64, origin: &PeerKey, friend: &PeerKey, tags: &[&str]) -> Value {
    json!({
        "kind": "friend_edge",
        "record": {
            "id": "edge-0", "v": 1, "rev": 1, "updated_at": wall, "deleted_at": null,
            "hlc": hlc(wall, origin), "origin": text(origin),
            "peer_key": text(friend), "peer_key_status": "resolved", "status": "accepted",
            "direction": "outbound", "alias": "fritz", "tags": tags, "created_at": NOW,
        },
    })
}

async fn send(stream: &dyn Stream, message: Value) {
    stream
        .send(serde_json::to_vec(&message).unwrap())
        .await
        .unwrap();
}

async fn read(stream: &dyn Stream) -> Value {
    let frame = tokio::time::timeout(Duration::from_secs(2), stream.next_frame())
        .await
        .unwrap()
        .unwrap()
        .expect("the sync stream closed early");
    serde_json::from_slice(&frame).unwrap()
}

async fn hello(stream: &dyn Stream, from: &PeerKey, version: u32) {
    send(
        stream,
        json!({
            "type": "hello", "v": 1, "nodeId": text(from),
            "capabilities": { "browse": "knock", "features": { "device-sync": version } },
        }),
    )
    .await;
    assert_eq!(read(stream).await["type"], "hello-ok");
}

async fn push(stream: &dyn Stream, records: Value) {
    send(
        stream,
        json!({ "type": "haruspex:sync-records", "v": 1, "records": records, "more": false }),
    )
    .await;
    assert_eq!(read(stream).await["type"], "haruspex:sync-skew");
}

async fn empty_summary(stream: &dyn Stream, identity: &PeerKey) -> Value {
    send(
        stream,
        json!({ "type": "haruspex:sync-ops", "v": 1, "ops": [] }),
    )
    .await;
    send(
        stream,
        json!({
            "type": "haruspex:sync-summary", "v": 1, "identity": text(identity),
            "page": 0, "items": [], "more": false,
        }),
    )
    .await;
    assert_eq!(read(stream).await["type"], "haruspex:sync-ops");
    read(stream).await
}

#[tokio::test]
async fn a_version_2_sibling_gets_edges_without_label_clocks_and_its_edits_merge_back() {
    let network = LoopbackNetwork::default();
    let tap = network.tap();
    let identity = Arc::new(Ed25519Signer::from_seed(&[1; 32]));
    let sibling = Ed25519Signer::from_seed(&[2; 32]);
    let friend = Ed25519Signer::from_seed(&[3; 32]).key().clone();
    let genesis = create_genesis(&identity).unwrap();
    let added = create_add_key(
        identity.key(),
        &identity,
        NewDevice::Signer(&sibling),
        vec![genesis.id.clone()],
        UnixMillis::new(0).unwrap(),
        None,
    )
    .unwrap();
    let ops = Arc::new(MemoryDeviceOpStore::default());
    ops.put(identity.key(), &[genesis, added]).await.unwrap();
    let mut devices = PeerDeviceOptions::new(identity.key().clone(), ops);
    devices.sync = Some(PeerSyncOptions::new(
        vec![sibling.key().clone()],
        Default::default(),
    ));
    let store = Arc::new(MemorySocialStore::new(identity.key().clone()).unwrap());
    let id = RecordId::new("local").unwrap();
    let row = OpaqueSocialRecord::new(
        "backup_state".into(),
        id.clone(),
        0,
        NOW as i64,
        None,
        1,
        json!({
            "control": { "write_seed": "test-write-seed" },
            "key": "test-bundle-key",
            "recovery_code": "test-recovery-code",
        }),
    )
    .unwrap();
    let mut tx = store.begin().await.unwrap();
    tx.compare_exchange_opaque("backup_state", &id, None, row, RecordLimits::DEFAULT)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let mut options = PeerOptions::new(
        SenderProfile {
            name: "nancy".into(),
            bio: None,
            avatar: None,
            accent: None,
        },
        store,
        Arc::new(network.transport_for(identity.key().clone())),
        identity.clone(),
        Arc::new(ManualClock::default()),
        Arc::new(SeqIds::new("test")),
    );
    options.devices = Some(devices);
    let core = PeerCore::open(options).unwrap();
    let transport = network.transport_for(sibling.key().clone());
    let dial = || async { transport.dial(identity.key()).await.unwrap() };

    // a version 3 write leaves the edge with label clocks on this device.
    let mut clocked = edge(NOW - 2000, sibling.key(), &friend, &["work", "school"]);
    clocked["record"]["alias_hlc"] = json!(hlc(NOW - 2000, sibling.key()));
    clocked["record"]["tag_hlc"] = json!({
        "work": hlc(NOW - 2000, sibling.key()),
        "school": hlc(NOW - 2000, sibling.key()),
    });
    let stream = dial().await;
    hello(stream.as_ref(), sibling.key(), 3).await;
    push(stream.as_ref(), json!([clocked])).await;
    stream.close();

    // a version 2 sibling pulls it and gets the old shape with the same labels.
    let stream = dial().await;
    let stream = stream.as_ref();
    hello(stream, sibling.key(), 2).await;
    let summary = empty_summary(stream, identity.key()).await;
    assert!(summary["items"]
        .as_array()
        .unwrap()
        .iter()
        .all(|item| matches!(
            item["kind"].as_str(),
            Some(
                "friend_edge"
                    | "pending_request"
                    | "outbound_request"
                    | "own_profile"
                    | "peer_settings"
                    | "device_activity"
            )
        )));
    let item = summary["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["kind"] == "friend_edge")
        .expect("the edge is offered")
        .clone();
    push(stream, json!([])).await;
    let want = json!([{ "kind": "friend_edge", "id": item["id"] }]);
    send(
        stream,
        json!({ "type": "haruspex:sync-want", "v": 1, "items": want }),
    )
    .await;
    send(
        stream,
        json!({ "type": "haruspex:sync-want", "v": 1, "items": [] }),
    )
    .await;
    let records = read(stream).await;
    assert_eq!(records["type"], "haruspex:sync-records");
    let received = &records["records"][0]["record"];
    assert_eq!(received["tags"], json!(["work", "school"]));
    assert_eq!(received["alias"], "fritz");
    assert!(received.get("alias_hlc").is_none() && received.get("tag_hlc").is_none());
    send(
        stream,
        json!({ "type": "haruspex:sync-skew", "v": 1, "items": [] }),
    )
    .await;
    stream.close();

    // its edit, without clocks, merges back over the clocked edge and keeps every label it states.
    let stream = dial().await;
    hello(stream.as_ref(), sibling.key(), 2).await;
    push(
        stream.as_ref(),
        json!([edge(
            NOW - 1000,
            sibling.key(),
            &friend,
            &["work", "school", "gym"]
        )]),
    )
    .await;
    stream.close();

    // a current sibling does not receive the unprojected backup state either.
    let stream = dial().await;
    let stream = stream.as_ref();
    hello(stream, sibling.key(), 6).await;
    let summary = empty_summary(stream, identity.key()).await;
    assert!(summary["items"]
        .as_array()
        .unwrap()
        .iter()
        .all(|item| item["kind"] != "backup_state"));
    push(stream, json!([])).await;
    send(
        stream,
        json!({ "type": "haruspex:sync-want", "v": 1, "items": [] }),
    )
    .await;
    assert_eq!(read(stream).await["type"], "haruspex:sync-records");
    send(
        stream,
        json!({ "type": "haruspex:sync-skew", "v": 1, "items": [] }),
    )
    .await;
    stream.close();

    network.settle().await.unwrap();
    let snapshot = core.snapshot().await.unwrap();
    let held = snapshot
        .social
        .edges
        .iter()
        .find(|edge| edge.peer_key.as_ref() == Some(&friend))
        .expect("the edge is held");
    assert_eq!(held.tags, ["work", "school", "gym"]);
    assert_eq!(held.alias.as_deref(), Some("fritz"));
    assert!(snapshot
        .findings
        .iter()
        .all(|finding| finding.code != "sync_records_ignored"));
    core.shutdown().await.unwrap();
    for frame in tap.lock().unwrap().iter() {
        let frame = String::from_utf8_lossy(frame);
        for secret in ["test-write-seed", "test-bundle-key", "test-recovery-code"] {
            assert!(!frame.contains(secret));
        }
    }
}
