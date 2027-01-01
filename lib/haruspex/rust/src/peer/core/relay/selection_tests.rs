use std::sync::{Arc, Mutex};

use serde_json::json;

use super::*;
use crate::{
    devices::{
        create_add_key, create_genesis, create_remove_key, DeviceOpStore, MemoryDeviceOpStore,
        NewDevice,
    },
    identity::Ed25519Signer,
    inbox::{AppEntry, SocialInboxStore},
    peer::{PeerCore, PeerDeviceOptions, PeerOptions, Stream, Transport},
    relay::{MemoryRelayStore, RelayStore},
    social::{MemorySocialStore, OpaqueSocialRecord, RecordId, SenderProfile, SocialStore},
    testing::peer::{LoopbackNetwork, ManualClock, SeqIds},
};

#[derive(Default)]
struct PullStream {
    frames: Mutex<Vec<Vec<u8>>>,
    reply: Mutex<Option<Vec<u8>>>,
    closed: Mutex<bool>,
}

#[async_trait::async_trait]
impl Stream for PullStream {
    async fn send(&self, frame: Vec<u8>) -> std::io::Result<()> {
        self.frames.lock().unwrap().push(frame);
        Ok(())
    }

    async fn next_frame(&self) -> std::io::Result<Option<Vec<u8>>> {
        Ok(self.reply.lock().unwrap().take())
    }

    fn close(&self) {
        *self.closed.lock().unwrap() = true;
    }
}

#[tokio::test]
async fn pull_skips_malformed_frames_and_closes_malformed_hello() {
    let network = LoopbackNetwork::default();
    let signer = Arc::new(Ed25519Signer::from_seed(&[90; 32]));
    let hub = Ed25519Signer::from_seed(&[91; 32]);
    let mut options = PeerOptions::new(
        SenderProfile {
            name: "sender".into(),
            bio: None,
            avatar: None,
            accent: None,
        },
        Arc::new(MemorySocialStore::new(signer.key().clone()).unwrap()),
        Arc::new(network.transport_for(signer.key().clone())),
        signer,
        Arc::new(ManualClock::default()),
        Arc::new(SeqIds::new("malformed-pull")),
    );
    options.relay = Some(PeerRelayOptions::new(Arc::new(MemoryRelayStore::default())));
    let peer = PeerCore::open(options).unwrap();
    let transport = network.transport_for(hub.key().clone());
    let received = Arc::new(Mutex::new(Vec::new()));
    for malformed_hello in [true, false] {
        let received = received.clone();
        let hub_text = hub.key().canonical_text().unwrap();
        let handler = transport.on_stream(Arc::new(move |_, stream| {
            let hub_text = hub_text.clone();
            let received = received.clone();
            Box::pin(async move {
                stream.next_frame().await?;
                if malformed_hello {
                    stream.send(b"not json".to_vec()).await?;
                    return Ok(());
                }
                let hello = CoreMessage::HelloOk {
                    v: 1,
                    node_id: hub_text,
                    username: None,
                    avatar_blob_id: None,
                    capabilities: Capabilities::new(BrowseCapability::Knock)
                        .with_feature(RELAY_ITEMS_FEATURE, RELAY_ITEMS_VERSION),
                };
                stream.send(encode_frame(&hello).unwrap()).await?;
                stream.send(b"not json".to_vec()).await?;
                stream
                    .send(
                        encode(&RelayMessage::Items {
                            v: 1,
                            items: vec![RelayWireItem {
                                id: "valid".into(),
                                kind: "unknown".into(),
                                payload: "YQ".into(),
                                suite: None,
                                slot: None,
                                remaining_ttl_ms: None,
                            }],
                        })
                        .unwrap(),
                    )
                    .await?;
                if let Some(frame) = stream.next_frame().await? {
                    received.lock().unwrap().push(frame);
                }
                stream.close();
                Ok(())
            })
        }));
        pull(&peer.inner, hub.key(), true).await.unwrap();
        network.settle().await.unwrap();
        handler.cancel();
    }
    let frames = received.lock().unwrap();
    assert_eq!(frames.len(), 1);
    assert!(matches!(
        decode(&frames[0]).unwrap(),
        WireMessage::Relay(RelayMessage::Taken { ids, .. }) if ids == ["valid"]
    ));
}

#[tokio::test]
async fn shared_pull_proof_cases() {
    let cases: Value =
        serde_json::from_str(include_str!("../../../../fixtures/relay/pull-proof.json")).unwrap();
    let main = Ed25519Signer::from_seed(&[81; 32]);
    let phone = Ed25519Signer::from_seed(&[82; 32]);
    let other = Ed25519Signer::from_seed(&[83; 32]);
    let hub = Arc::new(Ed25519Signer::from_seed(&[84; 32]));
    let now = UnixMillis::new(1_700_000_000_000).unwrap();
    let genesis = create_genesis(&main).unwrap();
    let add = create_add_key(
        main.key(),
        &main,
        NewDevice::Signer(&phone),
        vec![genesis.id.clone()],
        now,
    )
    .unwrap();
    let remove_main =
        create_remove_key(main.key(), &phone, main.key(), vec![add.id.clone()], now).unwrap();
    let remove_phone =
        create_remove_key(main.key(), &main, phone.key(), vec![add.id.clone()], now).unwrap();
    let key = |name: &str| match name {
        "main" => main.key(),
        "phone" => phone.key(),
        "other" => other.key(),
        _ => panic!("unknown fixture key"),
    };
    for case in cases.as_array().unwrap() {
        let history = case["history"].as_str().unwrap();
        let ops = Arc::new(MemoryDeviceOpStore::default());
        if history != "none" {
            let mut held = vec![genesis.clone(), add.clone()];
            if matches!(history, "removed-main" | "suspended") {
                held.push(remove_main.clone());
            }
            if matches!(history, "removed-phone" | "suspended") {
                held.push(remove_phone.clone());
            }
            ops.put(main.key(), &held).await.unwrap();
        }
        let store = Arc::new(MemoryRelayStore::default());
        let network = LoopbackNetwork::default();
        let mut options = PeerOptions::new(
            SenderProfile {
                name: "hub".into(),
                bio: None,
                avatar: None,
                accent: None,
            },
            Arc::new(MemorySocialStore::new(hub.key().clone()).unwrap()),
            Arc::new(network.transport_for(hub.key().clone())),
            hub.clone(),
            Arc::new(ManualClock::default()),
            Arc::new(SeqIds::new("pull-proof")),
        );
        options.devices = Some(PeerDeviceOptions::new(hub.key().clone(), ops));
        let mut relay = PeerRelayOptions::new(store.clone());
        relay.hosted_apps = Some(vec!["garden".into()]);
        options.relay = Some(relay);
        let hub = PeerCore::open(options).unwrap();
        let peer = key(case["peer"].as_str().unwrap());
        let device = key(case["device"].as_str().unwrap());
        let target = RelayTarget::Peer(peer.clone());
        let item = RelayItem::new(
            "haruspex:app",
            target.clone(),
            other.key().clone(),
            vec![1],
            UnixMillis::new(now.get() + 60_000).unwrap(),
            other.key().clone(),
            now,
        );
        store.put(&item, &RelayPolicy::default()).await.unwrap();
        let device_target = RelayTarget::Peer(device.clone());
        let mut ids = vec![item.id];
        if device != peer {
            let item = RelayItem::new(
                "haruspex:app",
                device_target.clone(),
                other.key().clone(),
                vec![2],
                UnixMillis::new(now.get() + 60_000).unwrap(),
                other.key().clone(),
                now,
            );
            store.put(&item, &RelayPolicy::default()).await.unwrap();
            ids.push(item.id);
        }
        let stream = PullStream::default();
        *stream.reply.lock().unwrap() = Some(encode(&RelayMessage::Taken { v: 1, ids }).unwrap());
        serve_target(&hub.inner, peer, device, &stream, false)
            .await
            .unwrap();
        let allowed = case["allowed"].as_bool().unwrap();
        let name = case["name"].as_str().unwrap();
        assert_eq!(
            stream.frames.lock().unwrap().len(),
            usize::from(allowed),
            "{name}"
        );
        assert_eq!(
            store.for_target(&target, 10).await.unwrap().is_empty(),
            allowed,
            "{name}"
        );
        assert_eq!(
            store
                .for_target(&device_target, 10)
                .await
                .unwrap()
                .is_empty(),
            allowed,
            "{name}"
        );
        assert!(*stream.closed.lock().unwrap(), "{name}");
    }
}

#[tokio::test]
async fn selection_filters_before_deduplicating_and_caps_attempts() {
    let signer = Arc::new(Ed25519Signer::from_seed(&[21; 32]));
    let store = Arc::new(MemorySocialStore::new(signer.key().clone()).unwrap());
    let network = LoopbackNetwork::default();
    let mut options = PeerOptions::new(
        SenderProfile {
            name: "sender".into(),
            bio: None,
            avatar: None,
            accent: None,
        },
        store.clone(),
        Arc::new(network.transport_for(signer.key().clone())),
        signer,
        Arc::new(ManualClock::default()),
        Arc::new(SeqIds::new("selection")),
    );
    options.relay = Some(PeerRelayOptions::new(Arc::new(
        crate::relay::MemoryRelayStore::default(),
    )));
    let peer = PeerCore::open(options).unwrap();
    let target = Ed25519Signer::from_seed(&[22; 32]).key().clone();
    let first = Ed25519Signer::from_seed(&[23; 32]).key().clone();
    let inbox = SocialInboxStore::for_peer(store.clone());
    for (index, app) in [
        "a-unshared",
        "b-shared",
        "c-duplicate",
        "d-off",
        "e-stopped",
        "f",
        "g",
        "h",
    ]
    .iter()
    .enumerate()
    {
        let mut entry = AppEntry::new(*app, *app, 1);
        entry.relay = Some(AppRelay {
            key: if index < 3 {
                first.clone()
            } else {
                Ed25519Signer::from_seed(&[30 + index as u8; 32])
                    .key()
                    .clone()
            },
            provides: *app != "e-stopped",
            checked_at: None,
        });
        inbox.register_app(&entry).await.unwrap();
    }
    let id = RecordId::new(target.canonical_text().unwrap()).unwrap();
    let mut tx = store.begin().await.unwrap();
    let row = OpaqueSocialRecord::new(
        "peer_core_friend_ext".into(), id.clone(), 0, 1, None, 1,
        json!({"b-shared":{"v":1},"c-duplicate":{"v":1},"d-off":{"v":1},"e-stopped":{"v":1},"f":{"v":1},"g":{"v":1},"h":{"v":1}}),
    ).unwrap();
    tx.compare_exchange_opaque(
        "peer_core_friend_ext",
        &id,
        None,
        row,
        crate::record::RecordLimits::DEFAULT,
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    peer.apps()
        .set_relay_use("d-off", super::super::settings::RelayUse::Off)
        .await
        .unwrap();

    let selected = candidates(&peer.inner, &RelayTarget::Peer(target.clone()), None)
        .await
        .unwrap();
    assert_eq!(
        selected
            .iter()
            .map(|(app, _)| app.as_str())
            .collect::<Vec<_>>(),
        ["b-shared", "f", "g"]
    );
    assert_eq!(selected[0].1, first);
    assert_eq!(
        candidates(&peer.inner, &RelayTarget::Peer(target), Some("c-duplicate"))
            .await
            .unwrap(),
        vec![("c-duplicate".into(), first)]
    );
    let unknown = Ed25519Signer::from_seed(&[24; 32]).key().clone();
    assert!(candidates(&peer.inner, &RelayTarget::Peer(unknown), None)
        .await
        .unwrap()
        .is_empty());
    let own = candidates(
        &peer.inner,
        &RelayTarget::Peer(peer.inner.key().clone()),
        None,
    )
    .await
    .unwrap();
    let locator = candidates(&peer.inner, &RelayTarget::Locator([1; 32]), None)
        .await
        .unwrap();
    assert_eq!(own, locator);
    assert_eq!(own[0].0, "a-unshared");
}
