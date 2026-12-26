use std::{
    future::pending,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
    time::Duration,
};

use super::*;
use crate::{
    friend::{FriendDirection, FriendEdge, FriendStatus},
    identity::Ed25519Signer,
    inbox::read_model::InboxListOptions,
    peer::{GroupCreateOptions, PeerOptions, PEER_CORE_APP},
    record::{Envelope, Enveloped},
    social::{
        AppGrantBody, DeltaOperation, Reachability, Scope, ScopedVerb, SenderProfile, SocialDelta,
        SocialRecord, SocialStore, SqliteSocialStore, Verb,
    },
    testing::peer::{LoopbackNetwork, ManualClock, SeqIds},
};
use tokio::{sync::Notify, time::timeout};

struct Delivery {
    mode: AtomicUsize,
    started: Notify,
}

async fn seed(store: &dyn SocialStore, friend: Option<(&PeerKey, FriendDirection)>) {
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
    let mut operations = vec![DeltaOperation::Upsert {
        record: SocialRecord::AppGrant(grant),
    }];
    if let Some((friend, direction)) = friend {
        operations.push(DeltaOperation::Upsert {
            record: SocialRecord::FriendEdge(FriendEdge::new(
                "friend",
                Some(friend.clone()),
                None,
                FriendStatus::Accepted,
                direction,
                1,
            )),
        });
    }
    let mut tx = store.begin().await.unwrap();
    tx.apply(SocialDelta {
        operations,
        ..Default::default()
    })
    .await
    .unwrap();
    tx.commit().await.unwrap();
}

#[async_trait]
impl OutboxKind for Delivery {
    fn max_attempts(&self) -> Option<u64> {
        (self.mode.load(Ordering::SeqCst) == 3).then_some(1)
    }

    async fn send(&self, _: &OutboxItem) -> OutboxDelivery {
        self.started.notify_one();
        match self.mode.load(Ordering::SeqCst) {
            0 => pending().await,
            1 => OutboxDelivery::Retry("offline".into()),
            2 => OutboxDelivery::Accepted,
            _ => OutboxDelivery::Retry("offline".into()),
        }
    }
}

fn open(
    store: Arc<dyn SocialStore>,
    network: &LoopbackNetwork,
    signer: Arc<Ed25519Signer>,
    clock: &ManualClock,
    chat: Option<super::super::chat::PeerChatOptions>,
) -> PeerCore {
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
        Arc::new(clock.clone()),
        Arc::new(SeqIds::new("outbox")),
    );
    options.chat = chat;
    options.reachability = Reachability::Open;
    PeerCore::open(options).unwrap()
}

#[tokio::test]
async fn sqlite_outbox_restores_interrupted_and_offline_sends_and_failures() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("social.db");
    let network = LoopbackNetwork::default();
    let signer = Arc::new(Ed25519Signer::from_seed(&[1; 32]));
    let target = Ed25519Signer::from_seed(&[2; 32]).key().clone();
    let clock = ManualClock::default();
    let delivery = Arc::new(Delivery {
        mode: AtomicUsize::new(0),
        started: Notify::new(),
    });
    let store = Arc::new(
        SqliteSocialStore::new(
            crate::sqlite::open_at(&path).await.unwrap(),
            signer.key().clone(),
        )
        .unwrap(),
    );
    let core = Arc::new(open(store, &network, signer.clone(), &clock, None));
    core.idle().await.unwrap();
    core.register_outbox_kind("app", delivery.clone()).unwrap();
    core.idle().await.unwrap();
    let sender = core.clone();
    let sending = tokio::spawn(async move {
        sender
            .outbox()
            .enqueue(OutboxDraft {
                id: "interrupted".into(),
                kind: "app".into(),
                target,
                payload_ref: "payload".into(),
                expires_at: None,
            })
            .await
    });
    timeout(Duration::from_secs(3), delivery.started.notified())
        .await
        .unwrap();
    sending.abort();
    let _ = sending.await;
    core.shutdown().await.unwrap();
    drop(core);

    delivery.mode.store(1, Ordering::SeqCst);
    let store = Arc::new(
        SqliteSocialStore::new(
            crate::sqlite::open_at(&path).await.unwrap(),
            signer.key().clone(),
        )
        .unwrap(),
    );
    let core = open(store, &network, signer.clone(), &clock, None);
    core.idle().await.unwrap();
    assert_eq!(
        core.outbox().list(Default::default()).await.unwrap().items[0].attempts,
        1
    );
    core.register_outbox_kind("app", delivery.clone()).unwrap();
    core.idle().await.unwrap();
    let item = &core.outbox().list(Default::default()).await.unwrap().items[0];
    assert_eq!((item.status, item.attempts), (OutboxStatus::Waiting, 2));
    core.shutdown().await.unwrap();
    drop(core);

    let store = Arc::new(
        SqliteSocialStore::new(
            crate::sqlite::open_at(&path).await.unwrap(),
            signer.key().clone(),
        )
        .unwrap(),
    );
    let core = open(store, &network, signer, &clock, None);
    core.register_outbox_kind("app", delivery.clone()).unwrap();
    core.idle().await.unwrap();
    assert_eq!(
        core.outbox().list(Default::default()).await.unwrap().items[0].status,
        OutboxStatus::Waiting
    );
    delivery.mode.store(2, Ordering::SeqCst);
    core.outbox_reachable(None);
    core.idle().await.unwrap();
    let item = &core.outbox().list(Default::default()).await.unwrap().items[0];
    assert_eq!(item.status, OutboxStatus::Delivered);
    delivery.mode.store(3, Ordering::SeqCst);
    let mut failed = item.clone();
    failed.id = "failed".into();
    let failed = core
        .outbox()
        .enqueue(OutboxDraft {
            id: failed.id,
            kind: "app".into(),
            target: failed.target,
            payload_ref: "payload".into(),
            expires_at: None,
        })
        .await
        .unwrap();
    assert_eq!(failed.status, OutboxStatus::Failed);
    core.shutdown().await.unwrap();
    drop(core);

    let signer = Arc::new(Ed25519Signer::from_seed(&[1; 32]));
    let store = Arc::new(
        SqliteSocialStore::new(
            crate::sqlite::open_at(&path).await.unwrap(),
            signer.key().clone(),
        )
        .unwrap(),
    );
    let core = open(store, &network, signer, &clock, None);
    core.idle().await.unwrap();
    let page = core
        .inbox()
        .list(InboxListOptions::default())
        .await
        .unwrap();
    assert!(page
        .items
        .iter()
        .any(|entry| entry.id == "request-failed:failed"));
    core.shutdown().await.unwrap();
}

struct TestSeal(AtomicUsize);

#[async_trait]
impl super::super::chat::SealPort for TestSeal {
    async fn seal(
        &self,
        to: &PeerKey,
        _: &str,
        _: &[u8],
        _: UnixMillis,
    ) -> Result<Vec<super::super::chat::ChatCarrierEnvelope>, String> {
        use super::super::chat::{ChatCarrierEnvelope, Ciphertext};
        self.0.fetch_add(1, Ordering::SeqCst);
        Ok(vec![ChatCarrierEnvelope::new(
            to.clone(),
            "device".into(),
            1,
            Ciphertext::from_sealed(vec![42]),
        )])
    }

    async fn acked(
        &self,
        _: u64,
        _: Result<super::super::chat::CarrierReceipt, String>,
        _: UnixMillis,
    ) -> Vec<super::super::chat::ChatCarrierEnvelope> {
        Vec::new()
    }

    async fn open(
        &self,
        _: &super::super::chat::Ciphertext,
        _: UnixMillis,
    ) -> super::super::chat::OpenedItem {
        Default::default()
    }
}

struct TestCarrier(LoopbackNetwork);

#[async_trait]
impl super::super::chat::CiphertextCarrier for TestCarrier {
    async fn deliver(
        &self,
        envelope: &super::super::chat::ChatCarrierEnvelope,
    ) -> Result<super::super::chat::CarrierReceipt, String> {
        if self.0.is_online(&envelope.to) {
            Ok(super::super::chat::CarrierReceipt::Delivered)
        } else {
            Err("offline".into())
        }
    }
}

#[tokio::test]
async fn sqlite_outbox_restores_friend_group_and_sealed_chat() {
    use super::super::chat::PeerChatOptions;
    use crate::social::MemorySocialStore;

    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("social.db");
    let network = LoopbackNetwork::default();
    let clock = ManualClock::default();
    let signer = Arc::new(Ed25519Signer::from_seed(&[1; 32]));
    let friend = Arc::new(Ed25519Signer::from_seed(&[2; 32]));
    let other = Arc::new(Ed25519Signer::from_seed(&[3; 32]));
    let make_store = || async {
        Arc::new(
            SqliteSocialStore::new(
                crate::sqlite::open_at(&path).await.unwrap(),
                signer.key().clone(),
            )
            .unwrap(),
        )
    };
    let store = make_store().await;
    seed(
        store.as_ref(),
        Some((friend.key(), FriendDirection::Outbound)),
    )
    .await;
    let seal = Arc::new(TestSeal(AtomicUsize::new(0)));
    let chat = PeerChatOptions::new(seal.clone(), Some(Arc::new(TestCarrier(network.clone()))));
    let core = open(store, &network, signer.clone(), &clock, Some(chat.clone()));
    let friend_store = Arc::new(MemorySocialStore::new(friend.key().clone()).unwrap());
    seed(
        friend_store.as_ref(),
        Some((signer.key(), FriendDirection::Inbound)),
    )
    .await;
    let receiver = open(friend_store, &network, friend.clone(), &clock, None);
    let other_store = Arc::new(MemorySocialStore::new(other.key().clone()).unwrap());
    seed(other_store.as_ref(), None).await;
    let other_receiver = open(other_store, &network, other.clone(), &clock, None);
    let group = core
        .create_group("garden", GroupCreateOptions::default())
        .await
        .unwrap();
    let thread = core.chat().open(friend.key()).await.unwrap();
    network.set_online(friend.key(), false);
    network.set_online(other.key(), false);
    core.add_friend(other.key().clone(), None).await.unwrap();
    assert!(
        core.invite_to_group_with_delivery(&group, friend.key().clone())
            .await
            .unwrap()
            .queued
    );
    core.chat().send(&thread, "hello").await.unwrap();
    core.idle().await.unwrap();
    let pending = core
        .outbox()
        .list(OutboxFilter {
            status: Some(OutboxStatus::Waiting),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(pending.items.len(), 3);
    core.shutdown().await.unwrap();
    drop(core);

    let core = open(
        make_store().await,
        &network,
        signer.clone(),
        &clock,
        Some(chat),
    );
    core.idle().await.unwrap();
    assert_eq!(
        core.outbox()
            .list(OutboxFilter {
                status: Some(OutboxStatus::Waiting),
                ..Default::default()
            })
            .await
            .unwrap()
            .items
            .len(),
        3
    );
    network.set_online(friend.key(), true);
    network.set_online(other.key(), true);
    core.idle().await.unwrap();
    network.settle().await.unwrap();
    receiver.idle().await.unwrap();
    other_receiver.idle().await.unwrap();
    let items = core.outbox().list(Default::default()).await.unwrap().items;
    assert!(items
        .iter()
        .any(|item| item.kind == "group-invite" && item.status == OutboxStatus::Delivered));
    assert!(items
        .iter()
        .any(|item| item.kind == "chat-message" && item.status == OutboxStatus::Delivered));
    assert_eq!(
        other_receiver
            .snapshot()
            .await
            .unwrap()
            .social
            .pending_requests
            .len(),
        1
    );
    assert_eq!(seal.0.load(Ordering::SeqCst), 1);
    core.shutdown().await.unwrap();
    receiver.shutdown().await.unwrap();
    other_receiver.shutdown().await.unwrap();
}
