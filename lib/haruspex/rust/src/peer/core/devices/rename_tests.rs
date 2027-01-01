use std::sync::Arc;

use crate::{
    devices::{
        create_add_key, create_genesis, create_remove_key, DeviceOpStore, MemoryDeviceOpStore,
        NewDevice,
    },
    identity::Ed25519Signer,
    peer::core::{
        DeviceAppearance, DeviceChangeRefusal, DeviceIcon, PeerCore, PeerDeviceOptions, PeerError,
        PeerOptions,
    },
    social::{MemorySocialStore, SenderProfile, SocialStore, SqliteSocialStore, UnixMillis},
    testing::peer::{LoopbackNetwork, ManualClock, SeqIds},
};

use super::sync::PeerSyncOptions;

#[tokio::test]
async fn private_device_appearance_syncs_and_survives_reopening_without_signing() {
    let network = LoopbackNetwork::default();
    let source = Arc::new(Ed25519Signer::from_seed(&[41; 32]));
    let sibling = Arc::new(Ed25519Signer::from_seed(&[42; 32]));
    let removed = Arc::new(Ed25519Signer::from_seed(&[43; 32]));
    let identity = source.key();
    let now = UnixMillis::new(1_700_000_000_000).unwrap();
    let genesis = create_genesis(&source).unwrap();
    let add =
        |key, deps| create_add_key(identity, &source, NewDevice::Signer(key), deps, now).unwrap();
    let add_sibling = add(&sibling, vec![genesis.id.clone()]);
    let add_removed = add(&removed, vec![add_sibling.id.clone()]);
    let remove = create_remove_key(
        identity,
        &source,
        removed.key(),
        vec![add_removed.id.clone()],
        now,
    )
    .unwrap();
    let history = [genesis, add_sibling, add_removed, remove];
    let pool = crate::testing::open_in_memory().await;
    let source_ops: Arc<dyn DeviceOpStore> = Arc::new(MemoryDeviceOpStore::default());
    let sibling_ops: Arc<dyn DeviceOpStore> = Arc::new(MemoryDeviceOpStore::default());
    let removed_ops: Arc<dyn DeviceOpStore> = Arc::new(MemoryDeviceOpStore::default());
    for store in [&source_ops, &sibling_ops, &removed_ops] {
        store.put(identity, &history).await.unwrap();
    }
    let open =
        |signer: &Arc<Ed25519Signer>, ops: &Arc<dyn DeviceOpStore>, store: Arc<dyn SocialStore>| {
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
                Arc::new(SeqIds::new("device-rename-test")),
            );
            let mut devices = PeerDeviceOptions::new(identity.clone(), ops.clone());
            devices.sync = Some(PeerSyncOptions::new(vec![], Default::default()));
            options.devices = Some(devices);
            PeerCore::open(options).unwrap()
        };
    let memory = || Arc::new(MemorySocialStore::new(identity.clone()).unwrap());
    let durable = || Arc::new(SqliteSocialStore::new(pool.clone(), identity.clone()).unwrap());
    let source_core = open(&source, &source_ops, memory());
    let sibling_core = open(&sibling, &sibling_ops, durable());
    let removed_core = open(&removed, &removed_ops, memory());

    for (key, text) in [
        (removed.key(), "ghost".to_owned()),
        (sibling.key(), "\u{1f3a7}".repeat(65)),
    ] {
        let refused = source_core.rename_device(key, &text).await;
        assert!(
            matches!(
                refused,
                Err(PeerError::DeviceChange(DeviceChangeRefusal::NotActive) | PeerError::Invalid(_))
            ),
            "{refused:?}"
        );
    }
    let before = source_ops.list(identity).await.unwrap();
    assert_eq!(before.len(), history.len());

    let text = format!(" private-studio {} ", "\u{1f3a7}".repeat(47));
    let edit = DeviceAppearance::new(Some(text.clone()), Some(DeviceIcon::Tablet));
    source_core
        .edit_device_appearance(sibling.key(), edit.clone())
        .await
        .unwrap();
    let held = source_ops.list(identity).await.unwrap();
    assert_eq!(held, before, "a private edit must not enter signed history");
    let external =
        serde_json::to_string(&source_core.inner.own_device_history().await.unwrap()).unwrap();
    assert!(!external.contains("private-studio") && !external.contains("tablet"));
    source_core
        .rename_device(sibling.key(), &text)
        .await
        .unwrap();
    assert_eq!(source_ops.list(identity).await.unwrap(), held);
    source_core.idle().await.unwrap();

    sibling_core.sync_devices().await.unwrap();
    let sibling_key = sibling.key().canonical_text().unwrap();
    assert_eq!(
        sibling_core
            .device_appearances()
            .await
            .unwrap()
            .get(&sibling_key),
        Some(&edit)
    );

    sibling_core.rename_device(identity, "attic").await.unwrap();
    sibling_core.idle().await.unwrap();
    sibling_core.sync_devices().await.unwrap();
    assert_eq!(
        source_core.device_appearances().await.unwrap()[&identity.canonical_text().unwrap()]
            .label
            .as_deref(),
        Some("attic")
    );
    assert!(removed_core.device_appearances().await.is_err());
    assert!(removed_core
        .rename_device(sibling.key(), "intruder")
        .await
        .is_err());
    assert!(source_core
        .inner
        .require_sync_peer(removed.key())
        .await
        .is_err());
    sibling_core.shutdown().await.unwrap();
    let reopened = open(&sibling, &sibling_ops, durable());
    assert_eq!(
        reopened
            .device_appearances()
            .await
            .unwrap()
            .get(&sibling_key),
        Some(&edit)
    );
    reopened.shutdown().await.unwrap();
    removed_core.shutdown().await.unwrap();
    source_core.shutdown().await.unwrap();
}
