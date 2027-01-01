use std::path::Path;

use async_trait::async_trait;

use crate::{
    devices::{sqlite::SqliteDeviceOpStore, DeviceOpStore, MemoryDeviceOpStore},
    peer::avatar::{sqlite::SqliteAvatarStore, AvatarStore, MemoryAvatarStore},
    social::{MemorySocialStore, SqliteSocialStore, UnixMillis},
    sqlite::open_at,
    testing::peer::{LoopbackNetwork, ManualClock, SeqIds},
};

use super::super::*;

const NAME: &str = "é🎉 ünïcode";
const PICTURE: &str = "data:image/png;base64,ü";

fn open(
    store: Arc<dyn SocialStore>,
    avatars: Arc<dyn AvatarStore>,
    seed: u8,
    chat: Option<PeerChatOptions>,
) -> PeerCore {
    let network = LoopbackNetwork::default();
    let signer = Arc::new(Ed25519Signer::from_seed(&[seed; 32]));
    let mut options = PeerOptions::new(
        SenderProfile {
            name: "peer".into(),
            bio: None,
            avatar: None,
            accent: None,
        },
        store,
        Arc::new(network.transport_for(signer.key().clone())),
        signer,
        Arc::new(ManualClock::default()),
        Arc::new(SeqIds::new("test")),
    );
    options.avatar_store = avatars;
    options.chat = chat;
    PeerCore::open(options).unwrap()
}

fn key(seed: u8) -> PeerKey {
    Ed25519Signer::from_seed(&[seed; 32]).key().clone()
}

/// a multibyte profile write, a held friend picture, and a picture nothing references.
async fn fill(core: &PeerCore, avatars: &dyn AvatarStore) {
    core.profile_update(ProfilePatch {
        name: Some(NAME.into()),
        ..ProfilePatch::default()
    })
    .await
    .unwrap();
    core.storage_report().await.unwrap();
    avatars.put("blake3:friend", PICTURE).await.unwrap();
    avatars
        .put("blake3:stray", "data:unreferenced")
        .await
        .unwrap();
    core.inner
        .state
        .lock()
        .await
        .verified_avatars
        .insert(key(9), "blake3:friend".into());
}

fn bytes(report: &StorageReport, kind: StorageKind) -> u64 {
    report
        .kinds
        .iter()
        .find(|usage| usage.kind == kind)
        .unwrap()
        .bytes
}

async fn sqlite_report(dir: &Path, split: bool) -> StorageReport {
    let shared = open_at(&dir.join("haruspex.db")).await.unwrap();
    let avatars_db = if split {
        open_at(&dir.join("avatars.db")).await.unwrap()
    } else {
        shared.clone()
    };
    let avatars = Arc::new(SqliteAvatarStore::new(avatars_db));
    // another peer in the same database must not count toward this one.
    open(
        Arc::new(SqliteSocialStore::new(shared.clone(), key(2)).unwrap()),
        avatars.clone(),
        2,
        None,
    )
    .profile_update(ProfilePatch {
        name: Some("someone else entirely".into()),
        ..ProfilePatch::default()
    })
    .await
    .unwrap();
    let core = open(
        Arc::new(SqliteSocialStore::new(shared, key(1)).unwrap()),
        avatars.clone(),
        1,
        None,
    );
    fill(&core, avatars.as_ref()).await;
    core.storage_report().await.unwrap()
}

#[tokio::test]
async fn report_counts_exact_stored_bytes_in_shared_and_split_stores() {
    let avatars = Arc::new(MemoryAvatarStore::default());
    let memory = open(
        Arc::new(MemorySocialStore::new(key(1)).unwrap()),
        avatars.clone(),
        1,
        None,
    );
    fill(&memory, avatars.as_ref()).await;
    let expected = memory.storage_report().await.unwrap();
    assert_eq!(bytes(&expected, StorageKind::Cache), PICTURE.len() as u64);
    assert!(bytes(&expected, StorageKind::Profile) > 0);
    assert_eq!(
        expected.total_bytes,
        expected.kinds.iter().map(|usage| usage.bytes).sum::<u64>()
    );

    // SQLite measures the stored text as bytes; a character count would fall short of memory.
    for split in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(
            sqlite_report(dir.path(), split).await,
            expected,
            "split {split}"
        );
    }
}

#[tokio::test]
async fn device_evidence_counts_one_identity_as_stored() {
    let dir = tempfile::tempdir().unwrap();
    let sqlite = SqliteDeviceOpStore::new(open_at(&dir.path().join("d.db")).await.unwrap());
    let memory = MemoryDeviceOpStore::default();
    crate::testing::conformance::devices::run(&sqlite).await;
    crate::testing::conformance::devices::run(&memory).await;
    let identities = sqlite.identities().await.unwrap();
    assert!(identities.len() > 1);
    for identity in identities {
        let held = sqlite.stored_bytes(&identity).await.unwrap();
        assert!(held > 0);
        assert_eq!(held, memory.stored_bytes(&identity).await.unwrap());
    }
}

struct UnmeasuredSeal;

#[async_trait]
impl SealPort for UnmeasuredSeal {
    async fn seal(
        &self,
        _: &PeerKey,
        _: &str,
        _: &[u8],
        _: UnixMillis,
    ) -> Result<Vec<ChatCarrierEnvelope>, String> {
        Ok(Vec::new())
    }
    async fn acked(
        &self,
        _: u64,
        _: Result<CarrierReceipt, String>,
        _: UnixMillis,
    ) -> Vec<ChatCarrierEnvelope> {
        Vec::new()
    }
    async fn open(&self, _: &Ciphertext, _: UnixMillis) -> OpenedItem {
        OpenedItem::default()
    }
}

#[tokio::test]
async fn an_unmeasured_store_gives_no_partial_total() {
    let core = open(
        Arc::new(MemorySocialStore::new(key(1)).unwrap()),
        Arc::new(MemoryAvatarStore::default()),
        1,
        Some(PeerChatOptions::new(Arc::new(UnmeasuredSeal), None)),
    );
    assert!(matches!(
        core.storage_report().await,
        Err(StorageReportError::NotAvailable("seal"))
    ));
}

#[cfg(feature = "seal")]
#[tokio::test]
async fn sealed_state_counts_its_stored_blob() {
    use crate::seal::{sqlite::SqliteSealStore, DeviceSeed, SealOptions, SealRng, SealStore};
    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(SqliteSealStore::new(
        open_at(&dir.path().join("seal.db")).await.unwrap(),
    ));
    let me = DeviceSeed {
        seed: [3; 32],
        identity: key(1).canonical_text().unwrap(),
    };
    let seal = ManagedSeal::open(
        store.clone(),
        me,
        SealOptions::default(),
        SealRng::Seeded([4; 32]),
    )
    .await
    .unwrap();
    let blob = [0xff, 0x00, 0xc3, 0x28, 0x80];
    store.save(seal.device(), &blob, 0).await.unwrap();
    let core = open(
        Arc::new(MemorySocialStore::new(key(1)).unwrap()),
        Arc::new(MemoryAvatarStore::default()),
        1,
        Some(PeerChatOptions::new(Arc::new(seal), None)),
    );
    let report = core.storage_report().await.unwrap();
    assert_eq!(bytes(&report, StorageKind::Chat), blob.len() as u64);
}
