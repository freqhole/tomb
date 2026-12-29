use std::sync::Arc;

use serde_json::json;

use super::*;
use crate::{
    identity::Ed25519Signer,
    inbox::{AppEntry, SocialInboxStore},
    peer::{PeerCore, PeerOptions},
    social::{MemorySocialStore, OpaqueSocialRecord, RecordId, SenderProfile, SocialStore},
    testing::peer::{LoopbackNetwork, ManualClock, SeqIds},
};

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
