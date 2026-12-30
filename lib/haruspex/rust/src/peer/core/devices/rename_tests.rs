use std::sync::Arc;

use crate::{
    devices::{
        create_add_key, create_genesis, create_remove_key, derive_device_set, sqlite,
        DeviceOpStore, MemoryDeviceOpStore, NewDevice,
    },
    identity::{Ed25519Signer, PeerKey},
    peer::core::{DeviceChangeRefusal, PeerCore, PeerDeviceOptions, PeerError, PeerOptions},
    social::{MemorySocialStore, SenderProfile, UnixMillis},
    testing::peer::{LoopbackNetwork, ManualClock, SeqIds},
};

use super::sync::PeerSyncOptions;

#[tokio::test]
async fn a_sibling_rename_is_signed_synced_and_survives_a_reopened_store() {
    let network = LoopbackNetwork::default();
    let source = Arc::new(Ed25519Signer::from_seed(&[41; 32]));
    let sibling = Arc::new(Ed25519Signer::from_seed(&[42; 32]));
    let removed = Ed25519Signer::from_seed(&[43; 32]);
    let identity = source.key();
    let now = UnixMillis::new(1_700_000_000_000).unwrap();
    let genesis = create_genesis(&source).unwrap();
    let add = |key, deps| {
        create_add_key(identity, &source, NewDevice::Signer(key), deps, now, None).unwrap()
    };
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
    let sibling_ops: Arc<dyn DeviceOpStore> =
        Arc::new(sqlite::SqliteDeviceOpStore::new(pool.clone()));
    for store in [&source_ops, &sibling_ops] {
        store.put(identity, &history).await.unwrap();
    }
    let open = |signer: &Arc<Ed25519Signer>, ops: &Arc<dyn DeviceOpStore>| {
        let mut options = PeerOptions::new(
            SenderProfile {
                name: "nancy".into(),
                bio: None,
                avatar: None,
                accent: None,
            },
            Arc::new(MemorySocialStore::new(identity.clone()).unwrap()),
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
    let label = |ops: Vec<_>, key: &PeerKey| {
        let set = derive_device_set(identity, &ops).unwrap();
        let entry = set.devices.into_iter().find(|entry| &entry.key == key);
        entry.and_then(|entry| entry.label)
    };
    let source_core = open(&source, &source_ops);
    let sibling_core = open(&sibling, &sibling_ops);

    for (key, text) in [
        (removed.key(), "ghost".to_owned()),
        (sibling.key(), "x".repeat(65)),
    ] {
        let refused = source_core.rename_device(key, &text).await;
        assert!(
            matches!(
                refused,
                Err(PeerError::DeviceChange(DeviceChangeRefusal::NotActive) | PeerError::Device(_))
            ),
            "{refused:?}"
        );
    }
    let held = source_ops.list(identity).await.unwrap();
    assert_eq!(held.len(), history.len());

    source_core
        .rename_device(sibling.key(), "studio")
        .await
        .unwrap();
    let held = source_ops.list(identity).await.unwrap();
    assert_eq!(held.len(), history.len() + 1);
    source_core
        .rename_device(sibling.key(), "studio")
        .await
        .unwrap();
    assert_eq!(source_ops.list(identity).await.unwrap(), held);
    source_core.idle().await.unwrap();

    sibling_core.sync_devices().await.unwrap();
    let reopened = sqlite::SqliteDeviceOpStore::new(pool.clone());
    let synced = reopened.list(identity).await.unwrap();
    assert_eq!(label(synced, sibling.key()).as_deref(), Some("studio"));

    sibling_core.rename_device(identity, "attic").await.unwrap();
    sibling_core.idle().await.unwrap();
    sibling_core.sync_devices().await.unwrap();
    assert_eq!(
        label(source_ops.list(identity).await.unwrap(), identity).as_deref(),
        Some("attic")
    );
    sibling_core.shutdown().await.unwrap();
    source_core.shutdown().await.unwrap();
}
