use std::{sync::Arc, time::Duration};

use serde_json::{json, Value};

use crate::{
    devices::{create_add_key, create_genesis, DeviceOpStore, MemoryDeviceOpStore, NewDevice},
    identity::{Ed25519Signer, PeerKey},
    peer::{
        core::{PeerCore, PeerDeviceOptions, PeerOptions},
        Stream, Transport,
    },
    record::RecordLimits,
    social::{
        MemorySocialStore, OpaqueSocialRecord, RecordId, SenderProfile, SocialStore, UnixMillis,
    },
    testing::peer::{LoopbackNetwork, ManualClock, SeqIds},
};

use super::PeerSyncOptions;

const NOW: u64 = 1_700_000_000_000;

fn text(key: &PeerKey) -> String {
    key.canonical_text().unwrap()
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
